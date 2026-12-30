// The two-file SSH daemon can run on machines with only Node and the vendor CLI.
// Keep the process and its record stream owned by the daemon across connections.
import { isRecord, parseJson } from "@yuki/json";
import {
  createSessionKernel,
  sealSession,
  type RuntimeEventBody,
  type SessionOptions,
  type TurnOutcome,
} from "@yuki/runtimes";
import { guardProcessGroup, stopProcessGroup } from "@yuki/runtimes/process";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  cliArguments,
  claudeEvents,
  initializeClaude,
  openCodex,
} from "./cli-protocol";
import type { DaemonSession } from "./daemon-state";

type Frame = Record<string, unknown>;

export async function openDaemonCli(
  runtime: "claude" | "codex",
  command: string,
  options: SessionOptions,
): Promise<DaemonSession> {
  const claude = runtime === "claude";
  let id = options.resume ?? crypto.randomUUID();
  const env = { ...process.env };
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === null) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  const dir = claude ? await mkdtemp(join(tmpdir(), "yuki-cli-")) : undefined;
  const cleanup = async (): Promise<void> => {
    if (dir !== undefined) {
      try {
        await rm(dir, { force: true, recursive: true });
      } catch {
        // A cleanup error after exit must not mask the CLI failure.
      }
    }
  };
  try {
    const args = await cliArguments(runtime, options, id, dir);
    const child = spawn(command, args, {
      cwd: options.cwd,
      env,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "ignore"],
    });
    const guard = guardProcessGroup(child);
    const stop = (): void => {
      if (child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      stopProcessGroup(child);
      guard.release();
    };
    child.once("close", () => {
      guard.release();
      void cleanup();
    });
    child.stdin.on("error", stop);
    const lines = createInterface({ input: child.stdout })[
      Symbol.asyncIterator
    ]();
    const send = (message: Frame): void => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      const timer = setTimeout(stop, 15_000);
      try {
        if (claude) {
          await initializeClaude(send, lines);
        } else {
          id = await openCodex(options, send, lines);
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      stop();
      throw error;
    }
    const kernel = createSessionKernel(id);
    kernel.opened({ requested: "auto", placement: "isolated" });
    let active = false;
    let aborted = false;
    let turnId = "";
    let seq = 3;
    let inputId = "";
    let commandId = "";
    let queued = false;
    const receive = (message: Frame): void => {
      const events: RuntimeEventBody[] = claude ? claudeEvents(message) : [];
      let end: TurnOutcome | undefined = undefined;
      if (
        claude &&
        message.type === "command_lifecycle" &&
        active &&
        message.command_uuid === commandId
      ) {
        if (message.state === "queued") {
          queued = true;
          events.push({ kind: "input_queued", inputId });
        } else if (message.state === "started") {
          queued = false;
          events.push({ kind: "turn_active", inputId });
        }
      }
      // A background notification can finish before a queued resume starts.
      if (claude && message.type === "result" && active && !queued) {
        end =
          message.is_error === false && message.subtype === "success"
            ? { kind: "completed" }
            : {
                kind: "failed",
                failure: "provider",
                reason: "Claude turn failed",
              };
      }
      if (!claude && active) {
        if (message.id === seq && message.method === undefined) {
          if (
            isRecord(message.result) &&
            isRecord(message.result.turn) &&
            typeof message.result.turn.id === "string"
          ) {
            turnId = message.result.turn.id;
          } else {
            end = {
              kind: "failed",
              failure: "provider",
              reason: "Codex rejected turn",
            };
          }
        }
        const p = message.params;
        if (isRecord(p) && p.threadId === id && turnId) {
          if (
            message.method === "item/completed" &&
            p.turnId === turnId &&
            isRecord(p.item) &&
            p.item.type === "agentMessage" &&
            typeof p.item.text === "string"
          ) {
            events.push({ kind: "text_delta", text: p.item.text });
          }
          if (
            message.method === "turn/completed" &&
            isRecord(p.turn) &&
            p.turn.id === turnId
          ) {
            end =
              p.turn.status === "completed"
                ? { kind: "completed" }
                : {
                    kind: "failed",
                    failure: "provider",
                    reason: "Codex turn failed",
                  };
          }
        }
      }
      if (end) {
        active = false;
        events.push({
          kind: "turn_ended",
          outcome: aborted ? { kind: "aborted" } : end,
        });
      }
      if (events.length > 0) {
        kernel.frame(
          { type: runtime, native: message, events },
          typeof message.parent_tool_use_id === "string"
            ? { agentPath: [message.parent_tool_use_id] }
            : {},
        );
      }
    };
    const pump = async (): Promise<void> => {
      try {
        for (;;) {
          const line = await lines.next();
          if (line.done === true) {
            return;
          }
          const message = parseJson(line.value);
          if (!isRecord(message)) {
            continue;
          }
          receive(message);
        }
      } catch {
        stop();
      } finally {
        kernel.processExited(child.exitCode);
      }
    };
    void pump();
    return sealSession({
      id,
      capabilities: {
        queue: { durable: false },
        images: false,
        attribution: "none",
      },
      prompt: async (input, opts) => {
        const result = await kernel.control(
          { kind: "prompt", input, ...opts },
          () => {
            if (active) {
              return {
                kind: "rejected",
                code: "busy",
                reason: "A turn is running",
              };
            }
            if ((opts?.images?.length ?? 0) > 0) {
              return {
                kind: "rejected",
                code: "unsupported",
                reason: "This CLI accepts text only",
              };
            }
            active = true;
            aborted = false;
            turnId = "";
            commandId = crypto.randomUUID();
            inputId = opts?.inputId ?? commandId;
            queued = false;
            send(
              claude
                ? {
                    type: "user",
                    uuid: commandId,
                    session_id: id,
                    parent_tool_use_id: null,
                    message: {
                      role: "user",
                      content: [{ type: "text", text: input }],
                    },
                  }
                : {
                    id: ++seq,
                    method: "turn/start",
                    params: {
                      threadId: id,
                      input: [{ type: "text", text: input }],
                    },
                  },
            );
            return { kind: "accepted" };
          },
        );
        return result;
      },
      queue: async (input, opts) => {
        const result = await kernel.control(
          { kind: "queue", input, ...opts },
          () => ({
            kind: "rejected",
            code: "unsupported",
            reason: "No native queue",
          }),
        );
        return result;
      },
      abort: async () => {
        const result = await kernel.control({ kind: "abort" }, () => {
          if (!active) {
            return {
              kind: "rejected",
              code: "no_active_turn",
              reason: "No active turn",
            };
          }
          aborted = true;
          if (claude) {
            send({
              type: "control_request",
              request_id: crypto.randomUUID(),
              request: { subtype: "interrupt" },
            });
          } else if (turnId) {
            send({
              method: "turn/interrupt",
              id: 0,
              params: { threadId: id, turnId },
            });
          } else {
            stop();
          }
          return { kind: "accepted" };
        });
        return result;
      },
      rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
      graph: () => kernel.graph(),
      records: () => kernel.records(),
      dispose: async () => {
        await kernel.dispose(stop);
      },
    });
  } catch (error) {
    await cleanup();
    throw error;
  }
}

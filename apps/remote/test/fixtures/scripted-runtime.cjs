/*
 * The scripted runtime of the tests: a runtime in oar's sense, registered in the daemon under
 * the id `scripted` when the daemon is started with `--with-runtimes <this file>`, so that a
 * session can be opened on a remote machine with no coding CLI on it. It is built on oar's
 * public kernel SPI (`createSessionKernel`, `sealSession`, `defineRuntime`) as the community
 * runtimes are, and it owns a real child process (scripted-cli.mjs beside this file) with a
 * real pid, its own process group and a real exit; only what the child says is scripted.
 *
 * The daemon loads this file as a CommonJS module and calls what it exports with oar's
 * namespace and oar's kernel namespace; it returns the runtimes to add. Nothing in it is in
 * the program itself (`apps/remote/src`): the daemon's own build knows no scripted runtime.
 */
"use strict";
const { dirname, join } = require("node:path");
const { StringDecoder } = require("node:string_decoder");

/** How long a stopped child has to go before it is killed. */
const KILL_GRACE_MS = 5000;

const REFUSED = {
  systemPrompt: "the scripted runtime has no system prompt",
  appendSystemPrompt: "the scripted runtime has no system prompt",
  modelRequests: "the scripted runtime captures nothing",
  fork: "no fork for the scripted runtime",
  goals: "no goals for the scripted runtime",
  endTurnProcessesOnAbort: "not for the scripted runtime",
  sessionLogUpload: "the scripted runtime uploads nothing",
  nativeMemoryDefault: "no memory for the scripted runtime",
  outputSchema: "no structured output for the scripted runtime",
  launchArgs: "no launch args for the scripted runtime",
  userConfiguration: "no user configuration for the scripted runtime",
  additionalDirectories: "one directory for the scripted runtime",
  nativePermissions: "no permissions for the scripted runtime",
  serviceTier: "no service tier for the scripted runtime",
  mcpServerCredentials:
    "the scripted runtime takes MCP servers over stdio only, without credentials",
};

/** Newline-delimited text, as the CLI's frames come. */
class LineReader {
  #buffer = "";
  #decoder = new StringDecoder("utf8");
  constructor(onLine) {
    this.onLine = onLine;
  }
  write(chunk) {
    this.#buffer += this.#decoder.write(chunk);
    for (;;) {
      const cut = this.#buffer.indexOf("\n");
      if (cut === -1) {
        break;
      }
      const line = this.#buffer.slice(0, cut).replace(/\r$/u, "");
      this.#buffer = this.#buffer.slice(cut + 1);
      if (line.trim() !== "") {
        this.onLine(line);
      }
    }
  }
}

module.exports = async function scripted({ oar, kernel: kernelNamespace }) {
  const { defineRuntime, UnsupportedOptionError } = oar;
  const { createSessionKernel, sealSession } = kernelNamespace;
  const cli = join(dirname(__filename), "scripted-cli.mjs");

  const session = async (installation, sessionOptions, context) => {
    if (installation.via !== "executable") {
      throw new Error("the scripted runtime needs an executable installation");
    }
    if (
      sessionOptions.effort !== undefined &&
      !["low", "high"].includes(sessionOptions.effort)
    ) {
      throw new UnsupportedOptionError(
        "effort",
        `the scripted runtime has no effort ${sessionOptions.effort}`,
      );
    }
    for (const server of sessionOptions.mcpServers ?? []) {
      if (server.type === "http") {
        throw new UnsupportedOptionError(
          "mcpServers",
          "the scripted runtime takes stdio MCP servers only",
        );
      }
    }
    const kernel = createSessionKernel();
    kernel.opened(context ?? { requested: "auto", placement: "isolated" });

    let child = null;
    let active = null;
    let disposed = false;
    const held = [];
    const capabilities = {
      queue: { durable: false },
      attribution: "none",
      images: false,
    };
    const exited = Promise.withResolvers();
    let stderr = "";
    const readyHooks = [];

    const write = (message) => {
      const target = child;
      if (
        target === null ||
        target.stdin === null ||
        target.stdin.writableEnded
      ) {
        return;
      }
      target.stdin.write(`${JSON.stringify(message)}\n`);
    };

    /** The child in its own process group and session, as oar's adapters start theirs. */
    const start = () => {
      const { spawn } = require("node:child_process");
      const spawned = spawn(process.execPath, [cli], {
        cwd: sessionOptions.cwd,
        env: { ...process.env, ...(sessionOptions.env ?? {}) },
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
      child = spawned;
      spawned.stderr.on("data", (chunk) => {
        stderr = `${stderr}${chunk.toString("utf8")}`.slice(-8192);
      });
      spawned.stdin.on("error", () => undefined);
      const reader = new LineReader((line) => {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          kernel.frame({
            type: "scripted/unparsed",
            native: { line },
            events: [],
          });
          return;
        }
        native(message);
      });
      spawned.stdout.on("data", (chunk) => {
        reader.write(chunk);
      });
      spawned.stdout.on("error", () => undefined);
      spawned.on("exit", (code, signal) => {
        const reason = signal === null ? undefined : `killed by ${signal}`;
        if (stderr.trim() !== "") {
          kernel.frame({
            type: "scripted/stderr",
            native: { stderr: stderr.slice(-2000) },
            events: [],
          });
        }
        // One exit record, whether or not anyone asked for it (the kernel answers an open dispose).
        kernel.processExited(code, reason);
        exited.resolve({ code, reason });
      });
      // In manual mode the test opens the bridge sockets itself. A second,
      // automatically spawned server would replace the currently attached shim.
      const manual = sessionOptions.env?.YUKI_SCRIPT_MCP === "manual";
      write({
        type: "mcp",
        servers: manual ? [] : (sessionOptions.mcpServers ?? []),
      });
    };

    const native = (message) => {
      const hooks = [...readyHooks];
      for (const hook of hooks) {
        hook(message);
      }
      const kind = String(message.n ?? "unknown");
      switch (kind) {
        case "ready":
          kernel.frame({
            type: "scripted/ready",
            native: message,
            events: [
              { kind: "model", model: String(message.model ?? "scripted-1") },
              { kind: "effort", effort: sessionOptions.effort ?? "default" },
            ],
          });
          break;
        case "text":
          kernel.frame({
            type: "scripted/text",
            native: message,
            events: [
              {
                kind: "text_delta",
                text: String(message.text ?? ""),
                ...(typeof message.messageId === "string"
                  ? { messageId: message.messageId }
                  : {}),
              },
            ],
          });
          break;
        case "tool": {
          const callId = String(message.callId ?? "");
          const tool = String(message.tool ?? "");
          if (message.phase === "started") {
            kernel.frame({
              type: "scripted/tool_started",
              native: message,
              events: [
                {
                  kind: "tool_call_started",
                  callId,
                  tool,
                  ...(typeof message.input === "string"
                    ? { input: message.input }
                    : {}),
                },
              ],
            });
          } else {
            kernel.frame({
              type: "scripted/tool_ended",
              native: message,
              events: [
                {
                  kind: "tool_call_ended",
                  callId,
                  ...(typeof message.text === "string"
                    ? { content: [{ type: "text", text: message.text }] }
                    : {}),
                  ...(message.ok === false
                    ? { result: "failed" }
                    : message.ok === true
                      ? { result: "ok" }
                      : {}),
                },
              ],
            });
          }
          break;
        }
        case "usage":
          kernel.frame({
            type: "scripted/usage",
            native: message,
            events: [
              {
                kind: "usage",
                usage: {
                  tokens: {
                    input: Number(message.input ?? 0),
                    output: Number(message.output ?? 0),
                  },
                  context: {
                    tokens: Number(message.tokens ?? 0),
                    contextWindow: Number(message.contextWindow ?? 200_000),
                    percent: Math.round(
                      (Number(message.tokens ?? 0) /
                        Number(message.contextWindow ?? 200_000)) *
                        100,
                    ),
                  },
                },
              },
            ],
          });
          break;
        case "end": {
          const outcome =
            message.outcome === "aborted"
              ? { kind: "aborted" }
              : message.outcome === "failed"
                ? {
                    kind: "failed",
                    failure: "unknown",
                    reason: String(
                      message.reason ?? "the scripted runtime failed",
                    ),
                  }
                : { kind: "completed" };
          active = null;
          kernel.frame({
            type: "scripted/end",
            native: message,
            events: [{ kind: "turn_ended", outcome }],
          });
          void drain();
          break;
        }
        default:
          kernel.frame({
            type: `scripted/${kind}`,
            native: message,
            events: [],
          });
      }
    };

    /** One input to the child as the start of a turn. */
    const begin = async (input, body) =>
      kernel.control({ kind: "prompt", input, ...body }, (request) => {
        if (
          child === null ||
          child.exitCode !== null ||
          child.signalCode !== null
        ) {
          return {
            kind: "rejected",
            code: "runtime_exited",
            reason: "the scripted runtime exited",
          };
        }
        if (active !== null || held.length > 0) {
          return { kind: "rejected", code: "busy", reason: "busy" };
        }
        active = request;
        write({
          type: "prompt",
          text: input,
          ...(typeof body.inputId === "string"
            ? { inputId: body.inputId }
            : {}),
        });
        return { kind: "accepted" };
      });

    const drain = async () => {
      if (disposed || active !== null || kernel.unreachable() !== null) {
        return;
      }
      const next = held.shift();
      if (next === undefined) {
        return;
      }
      await begin(next.input, { carries: [next.inputId] });
    };

    const sealed = sealSession({
      id: kernel.sessionId,
      capabilities,
      prompt: async (input, inputOptions) =>
        begin(input, { ...(inputOptions ?? {}) }),
      steer: async (input, inputOptions) =>
        kernel.control(
          { kind: "steer", input, ...(inputOptions ?? {}) },
          () => {
            if (active === null) {
              return {
                kind: "rejected",
                code: "no_active_turn",
                reason: "not_steerable: no active turn",
              };
            }
            write({ type: "steer", text: input });
            return { kind: "accepted" };
          },
        ),
      queue: async (input, inputOptions) => {
        const inputId = inputOptions?.inputId ?? globalThis.crypto.randomUUID();
        const result = await kernel.control(
          { kind: "queue", input, inputId },
          () => {
            held.push({ input, inputId });
            return { kind: "accepted", queued: "adapter" };
          },
        );
        void drain();
        return result;
      },
      abort: async () =>
        kernel.control({ kind: "abort" }, () => {
          if (active === null) {
            return {
              kind: "rejected",
              code: "no_active_turn",
              reason: "no active turn",
            };
          }
          write({ type: "abort" });
          return { kind: "accepted" };
        }),
      rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
      records: () => kernel.records(),
      graph: () => kernel.graph(),
      dispose: async () => {
        await kernel.dispose(async (request) => {
          disposed = true;
          held.length = 0;
          await stop();
          // The child's exit was recorded by its exit handler, answering this request with `exited`.
          if (kernel.unreachable()?.code !== "runtime_exited") {
            kernel.respond(request.id, { kind: "accepted" });
          }
        });
      },
    });

    /** The child's process group ended: TERM, then KILL after the grace. Resolves when it is gone. */
    const stop = async () => {
      const target = child;
      if (
        target === null ||
        target.exitCode !== null ||
        target.signalCode !== null
      ) {
        return;
      }
      const pid = target.pid;
      const signal = (name) => {
        if (pid === undefined) {
          return;
        }
        try {
          process.kill(-pid, name);
        } catch {
          target.kill(name);
        }
      };
      target.stdin.end();
      signal("SIGTERM");
      const gone = await Promise.race([
        exited.promise,
        new Promise((resolve) => {
          setTimeout(() => {
            resolve(null);
          }, KILL_GRACE_MS).unref();
        }),
      ]);
      if (gone === null) {
        signal("SIGKILL");
      }
      await exited.promise;
    };

    // Opened once the child said it is ready (a real adapter waits for its own handshake).
    const ready = Promise.withResolvers();
    const onReady = (message) => {
      if (message.n === "ready") {
        ready.resolve();
      }
    };
    readyHooks.push(onReady);
    try {
      start();
      const first = await Promise.race([
        exited.promise.then((gone) => ({ gone })),
        ready.promise.then(() => ({ gone: null })),
        new Promise((resolve) => {
          setTimeout(() => {
            resolve({ gone: null });
          }, 10_000).unref();
        }),
      ]);
      if (first.gone !== null) {
        throw new Error(
          `the scripted runtime exited before it was opened (code ${first.gone?.code})`,
        );
      }
    } finally {
      readyHooks.splice(readyHooks.indexOf(onReady), 1);
    }
    return sealed;
  };

  return [
    defineRuntime({
      id: "scripted",
      refusedSessionOptions: REFUSED,
      verifiedPlatforms: [],
      async installation() {
        return {
          kind: "available",
          via: "executable",
          command: process.execPath,
          version: "0.0.0-test",
        };
      },
      listModels: async () => ({
        kind: "ok",
        models: [
          {
            id: "scripted-1",
            displayName: "Scripted One",
            default: true,
            effortLevels: ["low", "high"],
          },
        ],
      }),
      sessionCapabilities: () => ({
        steer: true,
        images: false,
        mcpTransports: ["stdio"],
        taskEventTypes: [],
        fileChanges: false,
        nativeSessionFile: false,
      }),
      session,
    }),
  ];
};

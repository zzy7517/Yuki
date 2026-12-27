/*
 * Cursor CLI (`cursor-agent`) as one oar runtime, the one this repository writes. The others are
 * oar's, asked for beside this file in `runtimes.ts`. Callers use `cursorRuntime` and nothing else:
 * install probe, model list, and a session whose id exists before the first prompt.
 *
 * Each prompt is its own process. The session object stays open, and the chat id from
 * `create-chat` (or `resume`) is what the next process passes to `--resume`. Login stays in the
 * user's `XDG_CONFIG_HOME`; this session's MCP servers are written only under a temporary HOME,
 * so the project and the user's own `~/.cursor/mcp.json` are left alone.
 */
import {
  defineRuntime,
  createCursorRuntime,
  UnsupportedOptionError,
  type AdapterSession,
  type AvailableInstallation,
  type ResponseBody,
  type Session,
  type SessionOpenContext,
  type RuntimeEventBody,
  type SessionOptions,
  type TurnOutcome,
} from "@botiverse/oar";
import {
  cursorHooksInstallable,
  cursorVersionSupportsSteer,
  hookContextsOf,
  cursorCallId,
  startCursorHookSession,
  SteerIdleError,
  type CursorHookSession,
} from "./cursor-hooks";
import { cursorAccountUsage } from "./cursor-account-usage";
import {
  createSessionKernel,
  sealSession,
  withdrawHeld,
  type HeldInput,
  type SessionKernel,
} from "@botiverse/oar/kernel";
import {
  guardProcessGroup,
  stopProcessGroup,
  type ProcessGuard,
} from "./process";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

import { isRecord, parseJson } from "@yuki/json";
import { createCursorHome, disposeCursorHome } from "./cursor-home";
import {
  CURSOR_COMMAND,
  installation,
  listModels,
  modelForSession,
  createChat,
  executable,
} from "./cursor-probe";
/** How long the process may stay alive after its `result`: it has said the turn is over. */
const LINGER_MS = 5000;
/** Then how long it has to go on its own before it is made to. */
const LINGER_KILL_MS = 2000;

/** An input held for a later turn: what to send, under the id its queue request carried. */
interface Held extends HeldInput {
  readonly input: string;
}

const REFUSED = {
  systemPrompt: "Cursor CLI has no system prompt flag",
  appendSystemPrompt: "Cursor CLI has no system prompt flag",
  // Effort is taken: mapped into the concrete model id Cursor's `--model` wants
  // (`cursor-models.ts`), the way magpie hangs the level on the model family.
  name: "Cursor CLI has no session name flag",
  launchArgs: "Cursor CLI arguments are fixed by this runtime",
  serviceTier: "Cursor CLI has no service tier flag",
  serviceTierFallback: "Cursor CLI has no service tier flag",
  outputSchema: "Cursor CLI has no output schema",
  goals: "Cursor CLI has no goal channel",
  fork: "Cursor CLI cannot fork a chat",
  additionalDirectories: "Cursor CLI sessions use one workspace",
  userQuestions: "Cursor CLI has no host question channel",
  userConfiguration: "Cursor CLI sessions keep the user's own configuration",
  disallowedTools: "Cursor CLI cannot disable individual tools",
} as const;

type RefusedKey = keyof typeof REFUSED;

export const cursorRuntime = defineRuntime(
  {
    id: "cursor",
    brand: { name: "Cursor CLI", icon: null },
    refusedSessionOptions: REFUSED,
    sessionCapabilities: (found) => ({
      images: false,
      mcpTransports: ["stdio", "http"],
      compactionEvents: { started: true, ended: true },
      // Optimistic: cwd hooks are only known at open. The session omits `steer`
      // when managed hooks could not be installed.
      ...("version" in found && cursorVersionSupportsSteer(found.version)
        ? { steer: true }
        : {}),
    }),
    // OAR's directory reader needs no SDK. The CLI may expose a different subset,
    // so these discoveries carry no claim of direct invocation.
    skills: createCursorRuntime({
      execution: "subprocess",
      sdkModule: "@cursor/sdk",
    }).skills,
    installation,
    listModels,
    // The plan's two pools, from the sign-in the CLI keeps here: read only, no turn spent.
    accountUsage: cursorAccountUsage,
    session: openSession,
  },
  { execution: "process" },
);

async function openSession(
  found: AvailableInstallation,
  options: SessionOptions,
  context?: SessionOpenContext,
): Promise<Session> {
  refuse(options);
  const cwd = options.cwd;
  if (cwd === undefined || cwd === "") {
    throw new Error("Cursor CLI needs a working directory");
  }
  const model = await modelForSession(found, options.model, options.effort);
  const command = executable(found);
  const { home, env } = createCursorHome(options);
  let hooks: CursorHookSession | undefined;
  try {
    if (
      "version" in found &&
      cursorVersionSupportsSteer(found.version) &&
      cursorHooksInstallable(cwd)
    ) {
      try {
        hooks = await startCursorHookSession(cwd);
        Object.assign(env, hooks.env);
      } catch {
        // Unmanaged or unwritable hooks: session stays queue-only.
        hooks = undefined;
      }
    }
    const resume = options.resume;
    const id =
      resume === undefined
        ? await createChat(command, cwd)
        : checkedResume(resume);
    return startSession({
      id,
      command,
      cwd,
      env,
      home,
      model,
      inherit: options.nativePermissions === "inherit",
      hooks,
      context,
    });
  } catch (error) {
    hooks?.close();
    disposeCursorHome(home);
    throw error;
  }
}

function startSession(ready: {
  id: string;
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  home: string;
  model: string | undefined;
  inherit: boolean;
  hooks: CursorHookSession | undefined;
  context: SessionOpenContext | undefined;
}): Session {
  const kernel = createSessionKernel(ready.id);
  if (ready.context !== undefined) {
    kernel.opened(ready.context);
  }
  const live = new Live(kernel, ready);
  return sealSession(live.adapter());
}

/** One open chat. A turn is one `cursor-agent` process; the chat id outlives it. */
class Live {
  #child: ChildProcess | undefined;
  #guard: ProcessGuard | undefined;
  #turn = false;
  #ended = false;
  #aborted = false;
  #pending: TurnOutcome | undefined;
  #disposed = false;
  #said = false;
  #held: Held[] = [];
  #linger: NodeJS.Timeout | undefined;
  #spent = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

  constructor(
    private readonly kernel: SessionKernel,
    private readonly ready: {
      id: string;
      command: string;
      cwd: string;
      env: NodeJS.ProcessEnv;
      home: string;
      model: string | undefined;
      inherit: boolean;
      hooks: CursorHookSession | undefined;
    },
  ) {}

  adapter(): AdapterSession {
    const hooks = this.ready.hooks;
    return {
      id: this.ready.id,
      capabilities: {
        queue: { durable: false },
        attribution: "none",
        images: false,
      },
      prompt: (input, options) =>
        this.kernel.control(
          {
            kind: "prompt",
            input,
            ...(options?.inputId === undefined
              ? {}
              : { inputId: options.inputId }),
            ...(options?.images === undefined
              ? {}
              : { images: options.images }),
            ...(options?.origin === undefined
              ? {}
              : { origin: options.origin }),
          },
          () => this.#begin(input, options?.images),
        ),
      ...(hooks === undefined
        ? {}
        : {
            steer: (
              input: string,
              options?: { images?: readonly { path: string }[] },
            ) =>
              this.kernel.control(
                {
                  kind: "steer",
                  input,
                  ...(options?.images === undefined
                    ? {}
                    : { images: options.images }),
                },
                () => this.#steer(input, options?.images),
              ),
          }),
      queue: (input, options) =>
        this.kernel.control(
          {
            kind: "queue",
            input,
            ...(options?.inputId === undefined
              ? {}
              : { inputId: options.inputId }),
          },
          () => {
            if ((options?.images?.length ?? 0) > 0) {
              return {
                kind: "rejected",
                code: "unsupported",
                reason: "Cursor CLI takes no images",
              };
            }
            this.#held.push({
              input,
              ...(options?.inputId === undefined
                ? {}
                : { inputId: options.inputId }),
            });
            // After this response: the prompt a drain records must come behind the queue it
            // answers, or the stream would read the other way round.
            if (!this.#turn) {
              queueMicrotask(() => {
                this.#drain();
              });
            }
            return { kind: "accepted", queued: "adapter" };
          },
        ),
      withdraw: (inputId) =>
        this.kernel.control({ kind: "withdraw", inputId }, () =>
          withdrawHeld(this.#held, inputId),
        ),
      abort: () =>
        this.kernel.control({ kind: "abort" }, () => {
          if (!this.#turn) {
            return {
              kind: "rejected",
              code: "no_active_turn",
              reason: "nothing is running",
            };
          }
          this.#aborted = true;
          kill(this.#child);
          return { kind: "accepted" };
        }),
      rawEvents: (observer, cursor) => this.kernel.rawEvents(observer, cursor),
      records: () => this.kernel.records(),
      graph: () => this.kernel.graph(),
      dispose: () =>
        this.kernel.dispose(async () => {
          this.#disposed = true;
          this.#clearLinger();
          kill(this.#child);
          this.#guard?.release();
          this.#guard = undefined;
          this.ready.hooks?.close();
          disposeCursorHome(this.ready.home);
        }),
    };
  }

  #begin(input: string, images?: readonly { path: string }[]): ResponseBody {
    if ((images?.length ?? 0) > 0) {
      return {
        kind: "rejected",
        code: "unsupported",
        reason: "Cursor CLI takes no images",
      };
    }
    if (this.#turn) {
      return {
        kind: "rejected",
        code: "busy",
        reason: "a turn is already running",
      };
    }
    this.#turn = true;
    this.#ended = false;
    this.#aborted = false;
    this.#pending = undefined;
    this.#said = false;
    this.ready.hooks?.beginTurn(this.ready.id);
    const prompt =
      this.ready.hooks === undefined
        ? input
        : `${input}${this.ready.hooks.promptNote}`;
    let child: ChildProcess;
    try {
      child = spawn(this.ready.command, this.#args(), {
        cwd: this.ready.cwd,
        env: this.ready.env,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      this.#turn = false;
      this.ready.hooks?.endTurn();
      return {
        kind: "rejected",
        code: "error",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    this.#child = child;
    this.#guard?.release();
    this.#guard = guardProcessGroup(child);
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(prompt);
    void this.#pump(child);
    return { kind: "accepted" };
  }

  async #steer(
    input: string,
    images?: readonly { path: string }[],
  ): Promise<ResponseBody> {
    if ((images?.length ?? 0) > 0) {
      return {
        kind: "rejected",
        code: "unsupported",
        reason: "Cursor CLI steers with text only",
      };
    }
    const hooks = this.ready.hooks;
    if (hooks === undefined || !this.#turn) {
      return {
        kind: "rejected",
        code: "no_active_turn",
        reason: "nothing is running",
      };
    }
    try {
      await hooks.steer(input);
      return { kind: "accepted" };
    } catch (error) {
      if (error instanceof SteerIdleError) {
        return {
          kind: "rejected",
          code: "no_active_turn",
          reason: "the turn ended before Cursor took the guidance",
        };
      }
      return {
        kind: "rejected",
        code: "error",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  #args(): string[] {
    // `--trust` is not one of the bypass flags: it is what lets `-p` run in a workspace the CLI has
    // not seen before, so it is passed whatever the permission mode. The other three are the
    // bypass, and `inherit` means the CLI's own configuration decides instead
    // (`apps/remote/src/daemon/permissions.ts`).
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--stream-partial-output",
      "--trust",
      "--workspace",
      this.ready.cwd,
      "--resume",
      this.ready.id,
    ];
    if (!this.ready.inherit) {
      args.push("--force", "--approve-mcps", "--sandbox", "disabled");
    }
    // A display name ("Grok 4.7 256K High") is not an id. Leaving it off is
    // safer than passing the label Cursor just refused.
    if (
      this.ready.model !== undefined &&
      this.ready.model !== "" &&
      !/\s/u.test(this.ready.model)
    ) {
      args.push("--model", this.ready.model);
    }
    return args;
  }

  async #pump(child: ChildProcess): Promise<void> {
    const stderr: Buffer[] = [];
    let stderrBytes = 0;
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= 8 * 1024) {
        stderr.push(chunk);
      }
    });
    child.on("error", (error) => {
      this.#finish({
        kind: "failed",
        failure: "unknown",
        reason: error.message,
      });
    });
    if (child.stdout !== null && child.stdout !== undefined) {
      const lines = createInterface({ input: child.stdout });
      for await (const line of lines) {
        this.#line(line);
      }
    }
    const code = await new Promise<number | null>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve(child.exitCode);
        return;
      }
      child.on("close", (status) => {
        resolve(status);
      });
    });
    if (!this.#ended) {
      const detail = Buffer.concat(stderr).toString("utf8").trim();
      this.#finish(
        this.#aborted
          ? { kind: "aborted" }
          : (this.#pending ??
              (code === 0
                ? { kind: "completed" }
                : failedTurn(
                    detail || `${CURSOR_COMMAND} exited ${code}`,
                    true,
                  ))),
      );
    }
    this.#clearLinger();
    this.#guard?.release();
    this.#guard = undefined;
    this.#pending = undefined;
    this.#child = undefined;
    this.#turn = false;
    this.ready.hooks?.endTurn();
    if (!this.#disposed) {
      this.#drain();
    }
  }

  /**
   * A held input becomes a turn of its own, recorded as the prompt it is: oar says a queue the
   * adapter holds is dispatched as a new prompt carrying the input's identity, never as a second
   * answer to the queue request.
   */
  #drain(): void {
    if (this.#disposed || this.#turn) {
      return;
    }
    const next = this.#held.shift();
    if (next === undefined) {
      return;
    }
    void this.kernel
      .control(
        {
          kind: "prompt",
          input: next.input,
          ...(next.inputId === undefined ? {} : { inputId: next.inputId }),
        },
        () => {
          const taken = this.#begin(next.input);
          // A turn that never started leaves the input where it was.
          if (taken.kind === "rejected") {
            this.#held.unshift(next);
          }
          return taken;
        },
        // A drain has no caller to answer: the turn's own outcome is what the stream says.
      )
      .catch(() => undefined);
  }

  #line(line: string): void {
    const trimmed = line.trim();
    if (trimmed === "") {
      return;
    }
    let event: unknown;
    try {
      event = parseJson(trimmed);
    } catch {
      return;
    }
    if (event === null || typeof event !== "object") {
      return;
    }
    const record = event as Record<string, unknown>;
    const sessionId =
      typeof record.session_id === "string"
        ? record.session_id
        : typeof record.conversation_id === "string"
          ? record.conversation_id
          : undefined;
    if (sessionId !== undefined) {
      this.ready.hooks?.activate(sessionId);
    }
    if (record.type === "system") {
      this.#system(record);
    } else if (record.type === "thinking") {
      this.#thinking(record);
    } else if (record.type === "assistant") {
      this.#assistant(record);
    } else if (record.type === "tool_call") {
      this.#tool(record);
    } else if (record.type === "result") {
      this.#result(record);
    }
  }

  #system(record: Record<string, unknown>): void {
    if (record.subtype === "init" && typeof record.model === "string") {
      this.#emit(record, [{ kind: "model", model: record.model }]);
    } else if (record.subtype === "status" && record.status === "compacting") {
      this.#emit(record, [{ kind: "compaction_started" }]);
    } else if (record.subtype === "compact_boundary") {
      this.#emit(record, [{ kind: "compaction_ended", outcome: "completed" }]);
    }
  }

  /** The model's reasoning, as the CLI streams it: one `thinking` record per piece. */
  #thinking(record: Record<string, unknown>): void {
    if (record.subtype !== "delta") {
      return;
    }
    const text = record.text;
    if (typeof text !== "string" || text === "") {
      return;
    }
    this.#emit(record, [
      { kind: "reasoning", content: { kind: "text", text } },
    ]);
  }

  #assistant(record: Record<string, unknown>): void {
    const message = asObject(record.message);
    const content = message?.content;
    if (!Array.isArray(content)) {
      return;
    }
    // The reply comes piece by piece, each piece stamped with when it was said, and the turn is
    // closed by one more record carrying the whole of it, unstamped. Saying both would say every
    // reply twice.
    const echo = number(record.timestamp_ms) === undefined;
    const events: RuntimeEventBody[] = [];
    for (const block of content) {
      const item = asObject(block);
      if (
        item?.type === "text" &&
        typeof item.text === "string" &&
        item.text !== ""
      ) {
        if (echo && this.#said) {
          continue;
        }
        this.#said = true;
        events.push({ kind: "text_delta", text: item.text });
      } else if (
        item?.type === "thinking" &&
        typeof item.thinking === "string" &&
        item.thinking !== ""
      ) {
        events.push({
          kind: "reasoning",
          content: { kind: "text", text: item.thinking },
        });
      }
    }
    if (events.length > 0) {
      this.#emit(record, events);
    }
  }

  #tool(record: Record<string, unknown>): void {
    const callId = typeof record.call_id === "string" ? record.call_id : "";
    if (callId === "") {
      return;
    }
    const call = toolCall(record.tool_call);
    if (record.subtype === "started") {
      this.#emit(record, [
        {
          kind: "tool_call_started",
          callId,
          tool: call.name,
          input: JSON.stringify(call.input),
        },
      ]);
    } else if (record.subtype === "completed") {
      this.ready.hooks?.receipt(
        cursorCallId(callId),
        hookContextsOf(record.tool_call),
      );
      const text = toolText(record.tool_call);
      this.#emit(record, [
        {
          kind: "tool_call_ended",
          callId,
          ...(call.ok === undefined
            ? {}
            : { result: call.ok ? "ok" : "failed" }),
          ...(call.exitCode === undefined ? {} : { exitCode: call.exitCode }),
          ...(text === undefined ? {} : { content: [{ type: "text", text }] }),
        },
      ]);
    }
  }

  #result(record: Record<string, unknown>): void {
    this.ready.hooks?.endTurn();
    this.#noteUsage(record);
    const failed = record.is_error === true || record.subtype !== "success";
    const reason =
      (typeof record.result === "string" && record.result.trim()) ||
      "Cursor CLI reported a failed turn";
    this.#pending = this.#aborted
      ? { kind: "aborted" }
      : failed
        ? failedTurn(reason, false)
        : { kind: "completed" };
    this.#settle();
  }

  /**
   * The turn is over in the stream, but its process may not be: a CLI that started MCP servers of
   * its own keeps them as its children, and a process still here after `result` would hold the
   * turn open for good — the next prompt would wait on a chat nobody is working in. Ask it to go,
   * then make it: the close that ends the turn follows either way.
   */
  #settle(): void {
    const child = this.#child;
    if (child === undefined || this.#linger !== undefined) {
      return;
    }
    this.#linger = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // already gone
      }
      this.#linger = setTimeout(() => {
        kill(child);
      }, LINGER_KILL_MS);
    }, LINGER_MS);
  }

  #clearLinger(): void {
    if (this.#linger === undefined) {
      return;
    }
    clearTimeout(this.#linger);
    this.#linger = undefined;
  }

  #noteUsage(record: Record<string, unknown>): void {
    const usage = asObject(record.usage);
    if (usage === undefined) {
      return;
    }
    const input = number(usage.inputTokens);
    const output = number(usage.outputTokens);
    if (input === undefined && output === undefined) {
      return;
    }
    this.#spent = {
      input: this.#spent.input + (input ?? 0),
      output: this.#spent.output + (output ?? 0),
      cacheRead: this.#spent.cacheRead + (number(usage.cacheReadTokens) ?? 0),
      cacheWrite:
        this.#spent.cacheWrite + (number(usage.cacheWriteTokens) ?? 0),
    };
    this.#emit(record, [
      {
        kind: "usage",
        usage: {
          tokens: {
            input: this.#spent.input,
            output: this.#spent.output,
            ...(this.#spent.cacheRead === 0
              ? {}
              : { cacheRead: this.#spent.cacheRead }),
            ...(this.#spent.cacheWrite === 0
              ? {}
              : { cacheWrite: this.#spent.cacheWrite }),
          },
        },
      },
    ]);
  }

  #finish(outcome: TurnOutcome): void {
    if (this.#ended) {
      return;
    }
    this.#ended = true;
    this.#emit({ type: "turn_ended", outcome }, [
      { kind: "turn_ended", outcome },
    ]);
  }

  #emit(native: unknown, events: readonly RuntimeEventBody[]): void {
    const named = asObject(native);
    const type =
      typeof named?.type === "string"
        ? typeof named.subtype === "string"
          ? `${named.type}/${named.subtype}`
          : named.type
        : "cursor";
    this.kernel.frame({ type, native, events });
  }
}

function failureAuth(text: string): boolean {
  return /not logged in|login required/iu.test(text);
}

function failedTurn(reason: string, exited: boolean): TurnOutcome {
  if (failureAuth(reason)) {
    return { kind: "failed", failure: "auth", credential: "missing", reason };
  }
  return {
    kind: "failed",
    failure: exited ? "runtime_exited" : "unknown",
    reason,
  };
}

function refuse(options: SessionOptions): void {
  for (const key of Object.keys(REFUSED) as RefusedKey[]) {
    const value = options[key];
    if (value === undefined) {
      continue;
    }
    if (Array.isArray(value) && value.length === 0) {
      continue;
    }
    throw new UnsupportedOptionError(key, REFUSED[key]);
  }
}

function checkedResume(resume: string): string {
  if (resume === "" || resume.startsWith("-") || resume.includes("\0")) {
    throw new UnsupportedOptionError(
      "resume",
      "resume must be a Cursor chat id",
    );
  }
  return resume;
}

function kill(child: ChildProcess | undefined): void {
  if (!child) {
    return;
  }
  try {
    stopProcessGroup(child);
  } catch {
    // Cursor may have exited while the linger timer was firing.
  }
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function toolCall(value: unknown): {
  name: string;
  input: unknown;
  ok?: boolean;
  exitCode?: number;
} {
  const root = asObject(value) ?? {};
  for (const [key, body] of Object.entries(root)) {
    const entry = asObject(body);
    if (entry === undefined) {
      continue;
    }
    if (key === "function") {
      return {
        name: typeof entry.name === "string" ? entry.name : "unknown_tool",
        input: entry.arguments ?? {},
      };
    }
    if (!key.endsWith("ToolCall")) {
      continue;
    }
    const kind = key.slice(0, -"ToolCall".length);
    const args = asObject(entry.args) ?? {};
    const result = asObject(entry.result);
    const variant = result === undefined ? undefined : Object.keys(result)[0];
    const detail = asObject(
      variant === undefined ? undefined : result?.[variant],
    );
    const exitCode = number(detail?.exitCode);
    const ok =
      variant === undefined
        ? undefined
        : variant === "success"
          ? detail?.isError !== true
          : false;
    return {
      name:
        kind === "mcp"
          ? typeof args.toolName === "string"
            ? args.toolName
            : "mcp"
          : kind,
      input: kind === "mcp" ? (args.args ?? args) : args,
      ...(ok === undefined ? {} : { ok }),
      ...(exitCode === undefined ? {} : { exitCode }),
    };
  }
  return { name: "unknown_tool", input: {} };
}

function toolText(value: unknown): string | undefined {
  const root = asObject(value);
  if (root === undefined) {
    return undefined;
  }
  for (const body of Object.values(root)) {
    const result = asObject(asObject(body)?.result);
    if (result === undefined) {
      continue;
    }
    const detail = asObject(Object.values(result)[0]);
    if (typeof detail?.stdout === "string") {
      return detail.stdout;
    }
    if (typeof detail?.output === "string") {
      return detail.output;
    }
  }
  return undefined;
}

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
  type InstallationSnapshot,
  type ListModelsResult,
  type McpServer,
  type ResponseBody,
  type Session,
  type SessionOpenContext,
  type RuntimeEventBody,
  type SessionOptions,
  type TurnOutcome,
} from "@botiverse/oar";
import {
  projectCursorModels,
  resolveCursorModelId,
  type CursorListedModel,
} from "./cursor-models";
import {
  cursorHooksInstallable,
  cursorVersionSupportsSteer,
  hookContextsOf,
  cursorCallId,
  startCursorHookSession,
  SteerIdleError,
  type CursorHookSession,
} from "./cursor-hooks";
import { cursorAccountUsage, cursorEnvironment } from "./cursor-account-usage";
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
import { StringDecoder } from "node:string_decoder";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const COMMAND = "cursor-agent";
const VERSION_MS = 10_000;
const MODELS_MS = 30_000;
/** How long a `cursor-agent models` listing is reused when opening sessions. */
const MODELS_CACHE_MS = 60_000;
const CREATE_CHAT_MS = 20_000;
const OUTPUT_CAP = 1024 * 1024;
/** How long the process may stay alive after its `result`: it has said the turn is over. */
const LINGER_MS = 5_000;
/** Then how long it has to go on its own before it is made to. */
const LINGER_KILL_MS = 2_000;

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

function installation(): Promise<InstallationSnapshot> {
  const command = findCommand(process.env);
  if (command === undefined) return Promise.resolve({ kind: "not_found" });
  return readVersion(command).then((version) => ({
    kind: "available",
    via: "executable",
    command,
    ...(version === undefined ? {} : { version }),
  }));
}

type RawModelsResult =
  | { kind: "ok"; models: CursorListedModel[] }
  | { kind: "unauthenticated"; detail?: string };

const modelsCache = new Map<
  string,
  { models: CursorListedModel[]; at: number }
>();
const modelsInflight = new Map<string, Promise<RawModelsResult>>();

async function listModels(
  found: AvailableInstallation,
): Promise<ListModelsResult> {
  const listed = await rawModels(found, false);
  if (listed.kind !== "ok") return listed;
  return { kind: "ok", models: projectCursorModels(listed.models) };
}

/** The CLI's own lines, before families are folded for the picker. */
async function rawModels(
  found: AvailableInstallation,
  allowCache = true,
): Promise<RawModelsResult> {
  const command = executable(found);
  if (allowCache) {
    const cached = modelsCache.get(command);
    if (cached !== undefined && Date.now() - cached.at < MODELS_CACHE_MS) {
      return { kind: "ok", models: cached.models };
    }
    const existing = modelsInflight.get(command);
    if (existing !== undefined) return existing;
  }
  const run = (async (): Promise<RawModelsResult> => {
    const result = await capture(command, ["models"], { timeoutMs: MODELS_MS });
    const text = `${result.stdout}\n${result.stderr}`;
    if (/not logged in|login required|please log in|sign in/i.test(text)) {
      modelsCache.delete(command);
      return { kind: "unauthenticated", detail: text.trim() };
    }
    if (result.code !== 0) {
      throw new Error(text.trim() || `${COMMAND} models exited ${result.code}`);
    }
    const models = parseModels(result.stdout);
    modelsCache.set(command, { models, at: Date.now() });
    return { kind: "ok", models };
  })();
  modelsInflight.set(command, run);
  try {
    return await run;
  } finally {
    if (modelsInflight.get(command) === run) modelsInflight.delete(command);
  }
}

/**
 * The `--model` id Cursor takes: a family plus effort becomes the variant id
 * (effort hangs on the model in the picker); a lone id is left alone.
 */
async function modelForSession(
  found: AvailableInstallation,
  model: string | undefined,
  effort: string | undefined,
): Promise<string | undefined> {
  if (model === undefined || model === "") {
    if (effort !== undefined) {
      throw new Error(
        `Cursor CLI needs a model before it can take effort ${effort}`,
      );
    }
    return undefined;
  }
  if (effort === undefined) {
    // Still fold a family onto its default variant: `--model grok-4.7` is not
    // one of Cursor's ids when the list only has `grok-4.7-medium`, …
    try {
      const listed = await rawModels(found);
      if (listed.kind === "ok") {
        return resolveCursorModelId(listed.models, model);
      }
    } catch {
      // Listing failed: send the id as asked and let Cursor refuse if it must.
    }
    return model;
  }
  const listed = await rawModels(found);
  if (listed.kind !== "ok") {
    throw new Error(
      listed.detail?.trim() ||
        "Cursor CLI could not list models to resolve effort",
    );
  }
  return resolveCursorModelId(listed.models, model, effort);
}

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
  const home = newHome();
  let hooks: CursorHookSession | undefined;
  try {
    const xdg = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
    writeMcp(home, options.mcpServers ?? []);
    const env = childEnv(process.env, options.env, home, xdg);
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
    rmSync(home, { recursive: true, force: true });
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
  if (ready.context !== undefined) kernel.opened(ready.context);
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
            if (!this.#turn) queueMicrotask(() => this.#drain());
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
          rmSync(this.ready.home, { recursive: true, force: true });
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
      if (stderrBytes <= 8 * 1024) stderr.push(chunk);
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
      for await (const line of lines) this.#line(line);
    }
    const code = await new Promise<number | null>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve(child.exitCode);
        return;
      }
      child.on("close", (status) => resolve(status));
    });
    if (!this.#ended) {
      const detail = Buffer.concat(stderr).toString("utf8").trim();
      this.#finish(
        this.#aborted
          ? { kind: "aborted" }
          : (this.#pending ??
              (code === 0
                ? { kind: "completed" }
                : failedTurn(detail || `${COMMAND} exited ${code}`, true))),
      );
    }
    this.#clearLinger();
    this.#guard?.release();
    this.#guard = undefined;
    this.#pending = undefined;
    this.#child = undefined;
    this.#turn = false;
    this.ready.hooks?.endTurn();
    if (!this.#disposed) this.#drain();
  }

  /**
   * A held input becomes a turn of its own, recorded as the prompt it is: oar says a queue the
   * adapter holds is dispatched as a new prompt carrying the input's identity, never as a second
   * answer to the queue request.
   */
  #drain(): void {
    if (this.#disposed || this.#turn) return;
    const next = this.#held.shift();
    if (next === undefined) return;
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
          if (taken.kind === "rejected") this.#held.unshift(next);
          return taken;
        },
        // A drain has no caller to answer: the turn's own outcome is what the stream says.
      )
      .catch(() => undefined);
  }

  #line(line: string): void {
    const trimmed = line.trim();
    if (trimmed === "") return;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (event === null || typeof event !== "object") return;
    const record = event as Record<string, unknown>;
    const sessionId =
      typeof record.session_id === "string"
        ? record.session_id
        : typeof record.conversation_id === "string"
          ? record.conversation_id
          : undefined;
    if (sessionId !== undefined) this.ready.hooks?.activate(sessionId);
    if (record.type === "system") this.#system(record);
    else if (record.type === "thinking") this.#thinking(record);
    else if (record.type === "assistant") this.#assistant(record);
    else if (record.type === "tool_call") this.#tool(record);
    else if (record.type === "result") this.#result(record);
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
    if (record.subtype !== "delta") return;
    const text = record.text;
    if (typeof text !== "string" || text === "") return;
    this.#emit(record, [
      { kind: "reasoning", content: { kind: "text", text } },
    ]);
  }

  #assistant(record: Record<string, unknown>): void {
    const message = asObject(record.message);
    const content = message?.content;
    if (!Array.isArray(content)) return;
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
        if (echo && this.#said) continue;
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
    if (events.length > 0) this.#emit(record, events);
  }

  #tool(record: Record<string, unknown>): void {
    const callId = typeof record.call_id === "string" ? record.call_id : "";
    if (callId === "") return;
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
    if (child === undefined || this.#linger !== undefined) return;
    this.#linger = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // already gone
      }
      this.#linger = setTimeout(() => kill(child), LINGER_KILL_MS);
    }, LINGER_MS);
  }

  #clearLinger(): void {
    if (this.#linger === undefined) return;
    clearTimeout(this.#linger);
    this.#linger = undefined;
  }

  #noteUsage(record: Record<string, unknown>): void {
    const usage = asObject(record.usage);
    if (usage === undefined) return;
    const input = number(usage.inputTokens);
    const output = number(usage.outputTokens);
    if (input === undefined && output === undefined) return;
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
    if (this.#ended) return;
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
  return /not logged in|login required/i.test(text);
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
    if (value === undefined) continue;
    if (Array.isArray(value) && value.length === 0) continue;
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

/**
 * A chat id from the CLI. It runs with this host's own environment, not the session's: under a
 * temporary HOME `create-chat` prints the id and then keeps running, and the capture would wait
 * for an exit that never comes. The id is the account's, and a turn under the session's HOME
 * resumes it (measured: 2.5 s against the 2026.11 build, temp HOME: never).
 */
async function createChat(command: string, cwd: string): Promise<string> {
  const result = await capture(command, ["create-chat"], {
    cwd,
    timeoutMs: CREATE_CHAT_MS,
  });
  const id = result.stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? "";
  if (result.code !== 0 || id === "") {
    throw new Error(
      `${result.stderr.trim() || result.stdout.trim() || `${COMMAND} create-chat exited ${result.code}`}`,
    );
  }
  return id;
}

function findCommand(env: NodeJS.ProcessEnv): string | undefined {
  const path = env.PATH ?? "";
  const names =
    process.platform === "win32"
      ? [`${COMMAND}.cmd`, `${COMMAND}.exe`, COMMAND]
      : [COMMAND];
  for (const dir of path.split(delimiter)) {
    if (dir === "") continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (!existsSync(candidate)) continue;
      return candidate;
    }
  }
  return undefined;
}

async function readVersion(command: string): Promise<string | undefined> {
  const result = await capture(command, ["--version"], {
    timeoutMs: VERSION_MS,
  });
  if (result.code !== 0) {
    throw new Error(
      result.stderr.trim() ||
        result.stdout.trim() ||
        `${COMMAND} --version exited ${result.code}`,
    );
  }
  const line = result.stdout
    .trim()
    .split(/\r?\n/)
    .find((item) => item.trim() !== "");
  return line?.trim();
}

function capture(
  command: string,
  args: readonly string[],
  options: {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    timeoutMs: number;
  },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // Each pipe is decoded across its chunks: the bytes of one character can arrive split
    // between two of them, and decoded one chunk at a time they read as broken ones.
    const out = { text: "", decoding: new StringDecoder("utf8") };
    const err = { text: "", decoding: new StringDecoder("utf8") };
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Bytes a pipe left undecoded are a character its last chunk cut: written out as that one.
      resolve({
        code,
        stdout: out.text + out.decoding.end(),
        stderr: err.text + err.decoding.end(),
      });
    };
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      kill(child);
      if (!settled) {
        settled = true;
        reject(new Error(`${COMMAND} ${args[0] ?? ""} timed out`));
      }
    }, options.timeoutMs);
    const take = (pipe: typeof out) => (chunk: Buffer) => {
      const next = pipe.text + pipe.decoding.write(chunk);
      if (next.length > OUTPUT_CAP) {
        kill(child);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`${COMMAND} ${args[0] ?? ""} wrote too much`));
        }
        return;
      }
      pipe.text = next;
    };
    child.stdout?.on("data", take(out));
    child.stderr?.on("data", take(err));
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", finish);
  });
}

function childEnv(
  base: NodeJS.ProcessEnv,
  overlay: SessionOptions["env"],
  home: string,
  xdg: string,
): NodeJS.ProcessEnv {
  const env = cursorEnvironment(overlay, base);
  env.HOME = home;
  env.XDG_CONFIG_HOME = xdg;
  if (process.platform === "win32") env.USERPROFILE = home;
  return env;
}

/** Where a session's temporary HOME goes: named for the host that made it, so a later one can tell whose it was. */
const HOME_PREFIX = "yuki-cursor-";

function newHome(): string {
  sweepHomes();
  return mkdtempSync(join(tmpdir(), `${HOME_PREFIX}${process.pid}-`));
}

/**
 * Take away the temporary HOMEs of hosts that are gone. Only `dispose` removes one, so a host that
 * is stopped before it can (`kill -9`, a crash) leaves one per session behind; the pid in the name
 * says whose it was, and a pid that is not running is nobody's.
 */
function sweepHomes(): void {
  let entries: string[];
  try {
    entries = readdirSync(tmpdir());
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.startsWith(HOME_PREFIX)) continue;
    const pid = Number(/^\d+/.exec(entry.slice(HOME_PREFIX.length))?.[0]);
    if (!Number.isInteger(pid) || pid === process.pid || alive(pid)) continue;
    rmSync(join(tmpdir(), entry), { recursive: true, force: true });
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Another user's process: there, but not ours to signal.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Session MCP servers, merged over the user's own file, written only under `home`. */
function writeMcp(home: string, servers: readonly McpServer[]): void {
  const dir = join(home, ".cursor");
  mkdirSync(dir, { recursive: true });
  const real = join(homedir(), ".cursor");
  if (existsSync(real)) {
    for (const name of readdirSync(real)) {
      if (name === "mcp.json" || name === "mcp.json.bak") continue;
      const from = join(real, name);
      const to = join(dir, name);
      if (!existsSync(to)) symlinkSync(from, to);
    }
  }
  const mcpServers: Record<string, unknown> = { ...readMcpServers(real) };
  for (const server of servers) {
    mcpServers[server.name] =
      "command" in server
        ? {
            command: server.command,
            ...(server.args === undefined ? {} : { args: [...server.args] }),
            ...(server.env === undefined ? {} : { env: { ...server.env } }),
          }
        : {
            url: server.url,
            ...(server.headers === undefined
              ? {}
              : { headers: { ...server.headers } }),
          };
  }
  writeFileSync(
    join(dir, "mcp.json"),
    `${JSON.stringify({ mcpServers }, null, 2)}\n`,
    {
      mode: 0o600,
    },
  );
}

function readMcpServers(realCursor: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(realCursor, "mcp.json"), "utf8"),
    );
    const servers = asObject(parsed)?.mcpServers;
    return asObject(servers) ?? {};
  } catch {
    return {};
  }
}

function parseModels(output: string): CursorListedModel[] {
  const models: CursorListedModel[] = [];
  for (const raw of output.replace(/\u001b\[[0-9;]*m/g, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || /^available models$/i.test(line) || /^tip:/i.test(line))
      continue;
    if (
      /^no models available/i.test(line) ||
      /^failed to load models:/i.test(line)
    )
      continue;
    let text = line;
    const marker = text.match(/\s+\(([^)]+)\)$/);
    const marks =
      marker?.[1]?.split(",").map((part) => part.trim().toLowerCase()) ?? [];
    if (
      marks.length > 0 &&
      marks.every((part) => part === "current" || part === "default")
    ) {
      text = text.slice(0, marker?.index ?? text.length).trim();
    }
    const match = text.match(/^(\S+)(?:\s+-\s+(.+))?$/);
    const id = match?.[1]?.trim();
    if (id === undefined || id === "" || id.startsWith("-")) continue;
    // Cursor sometimes pads Fast names with zero-width spaces; strip them so
    // effort words still match when folding families (magpie does the same).
    const name = (match?.[2]?.trim() || id)
      .replace(/\u200b/g, "")
      .split(/\s+/)
      .filter(Boolean)
      .join(" ");
    models.push({
      id,
      name,
      ...(marks.includes("default") ? { default: true } : {}),
    });
  }
  return models;
}

function executable(found: AvailableInstallation): string {
  if (found.via !== "executable") {
    throw new Error("Cursor CLI runs the cursor-agent executable");
  }
  return found.command;
}

function kill(child: ChildProcess | undefined): void {
  if (!child) return;
  try {
    stopProcessGroup(child);
  } catch {
    // Cursor may have exited while the linger timer was firing.
  }
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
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
    if (entry === undefined) continue;
    if (key === "function") {
      return {
        name: typeof entry.name === "string" ? entry.name : "unknown_tool",
        input: entry.arguments ?? {},
      };
    }
    if (!key.endsWith("ToolCall")) continue;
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
  if (root === undefined) return undefined;
  for (const body of Object.values(root)) {
    const result = asObject(asObject(body)?.result);
    if (result === undefined) continue;
    const detail = asObject(Object.values(result)[0]);
    if (typeof detail?.stdout === "string") return detail.stdout;
    if (typeof detail?.output === "string") return detail.output;
  }
  return undefined;
}

/** Runtime management stays on the machine that owns the installation.
 * No executable, environment, command, or installer flags come from the client.
 * Only the matching login ticket can read or answer a pending challenge. */
import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { isRecord, isOneOf, parseJson } from "@yuki/json";
import { SignIn } from "./sign-in";
import type {
  AvailableInstallation,
  ProviderLoginInteraction,
  RuntimeAdminRuntime as Runtime,
  SessionEnvOverlay,
} from "./contracts";
import {
  DEFAULT_MAX_STDERR,
  DEFAULT_MAX_STDOUT,
  guardProcessGroup,
  runBoundedProcess,
  stopProcessGroup,
} from "./process";
import { supportsIsolatedAccountUsage } from "./account-usage";
import {
  AGENT_RUNTIMES,
  type AgentRuntimeAccount,
  type RuntimeAdminRequest,
  type RuntimeAdminResult,
  type RuntimeProvider,
} from "@yuki/client-contracts";

const PROVIDER_AUTH_TIMEOUT_MS = 30_000;
const PROVIDER_LOGIN_TIMEOUT_MS = 10 * 60_000;
const PI_DEFAULT_PROVIDER_ID = "google-antigravity";

interface QwenProviderAuthFacade {
  listProviders(signal?: AbortSignal): Promise<
    readonly {
      readonly id: string;
      readonly label: string;
      readonly existingConfig?: unknown;
    }[]
  >;
  connect(options: {
    readonly providerId: string;
    readonly apiKey: string;
    readonly scope: "user";
    readonly signal?: AbortSignal;
  }): Promise<unknown>;
}

interface ProviderLoginMethodDescriptor {
  readonly method: "api_key" | "oauth";
  readonly ambient?: boolean;
}

interface ProviderLoginDescriptor {
  readonly providerId: string;
  readonly name: string;
  readonly methods: readonly ProviderLoginMethodDescriptor[];
}

interface ProviderStatusEntry {
  readonly providerId: string;
  readonly configured: boolean;
  readonly label?: string;
}

interface NativeProviderAuthFacade {
  loginProviders(): readonly ProviderLoginDescriptor[];
  listProviders?(options: {
    readonly resolve: boolean;
  }): Promise<readonly ProviderStatusEntry[]>;
  status(providerId: string): Promise<{ readonly configured: boolean }>;
  login(
    providerId: string,
    method: "api_key" | "oauth",
    interaction: ProviderLoginInteraction,
  ): Promise<{ readonly configured: boolean }>;
  logout(providerId: string): Promise<void>;
  close?(): Promise<void>;
}

interface OpencodeProviderAuthFacade extends NativeProviderAuthFacade {
  listProviders(options: {
    readonly resolve: boolean;
  }): Promise<readonly ProviderStatusEntry[]>;
  close(): Promise<void>;
}

function providerCliEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...(process.platform === "win32" ? {} : { BROWSER: "true" }),
    ...extra,
  };
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function parseProviderMethodList(
  raw: unknown,
): readonly ProviderLoginMethodDescriptor[] {
  if (!isUnknownArray(raw)) {
    return [];
  }
  const methods: ProviderLoginMethodDescriptor[] = [];
  for (const item of raw) {
    if (item === "oauth" || item === "api_key") {
      methods.push({ method: item });
      continue;
    }
    if (!isRecord(item)) {
      continue;
    }
    const method = item.method;
    if (method !== "oauth" && method !== "api_key") {
      continue;
    }
    methods.push({
      method,
      ...(item.ambient === true ? { ambient: true } : {}),
    });
  }
  return methods;
}

interface ParsedCliProvider {
  readonly providerId: string;
  readonly name: string;
  readonly configured: boolean;
  readonly label?: string;
  readonly methods: readonly ProviderLoginMethodDescriptor[];
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function extractProviderArray(parsed: unknown): readonly unknown[] | null {
  if (isUnknownArray(parsed)) {
    return parsed;
  }
  if (isRecord(parsed) && isUnknownArray(parsed.providers)) {
    return parsed.providers;
  }
  return null;
}

function tryParseJson(text: string): unknown {
  if (text === "") {
    return null;
  }
  try {
    return parseJson(text);
  } catch {
    return null;
  }
}

function attachBoundedLineReader(
  stream: Readable,
  maxBytes: number,
  onLine: (line: string) => void,
  onOverflow: () => void,
): () => void {
  let totalBytes = 0;
  let carry = "";
  let closed = false;
  const isClosed = (): boolean => closed;

  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    carry = "";
    stream.off("data", onData);
    stream.off("end", onEnd);
    stream.destroy();
  };

  const onData = (chunk: Buffer | string): void => {
    if (isClosed()) {
      return;
    }
    const bytes =
      typeof chunk === "string"
        ? Buffer.byteLength(chunk, "utf8")
        : chunk.length;
    totalBytes += bytes;
    if (totalBytes > maxBytes) {
      close();
      onOverflow();
      return;
    }
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const combined = carry + text;
    const lines = combined.split(/\r?\n/u);
    carry = lines.pop() ?? "";
    for (const line of lines) {
      if (isClosed()) {
        return;
      }
      onLine(line);
    }
  };

  const onEnd = (): void => {
    if (isClosed()) {
      return;
    }
    const remainder = carry;
    carry = "";
    if (remainder !== "") {
      onLine(remainder);
    }
  };

  stream.on("error", () => {});
  stream.on("data", onData);
  stream.on("end", onEnd);
  return close;
}

function parseCliProviderList(stdout: string): readonly ParsedCliProvider[] {
  const rawList = extractProviderArray(tryParseJson(stdout.trim()));
  if (rawList === null) {
    return [];
  }
  const entries: ParsedCliProvider[] = [];
  for (const item of rawList) {
    if (!isRecord(item)) {
      continue;
    }
    const providerId =
      nonEmptyString(item.providerId) ?? nonEmptyString(item.id);
    if (providerId === undefined) {
      continue;
    }
    const label = nonEmptyString(item.label);
    const name = nonEmptyString(item.name) ?? label ?? providerId;
    entries.push({
      providerId,
      name,
      configured: item.configured === true,
      ...(label === undefined ? {} : { label }),
      methods: parseProviderMethodList(item.methods),
    });
  }
  return entries;
}

function emitLoginLine(
  line: string,
  interaction: ProviderLoginInteraction,
): void {
  const trimmed = line.trim();
  if (trimmed === "") {
    return;
  }
  const parsed = tryParseJson(trimmed);
  if (isRecord(parsed)) {
    if (parsed.kind === "auth_url" && typeof parsed.url === "string") {
      interaction.onEvent({
        kind: "auth_url",
        url: parsed.url,
        ...(typeof parsed.instructions === "string"
          ? { instructions: parsed.instructions }
          : {}),
      });
      return;
    }
    if (
      parsed.kind === "device_code" &&
      typeof parsed.userCode === "string" &&
      typeof parsed.verificationUri === "string"
    ) {
      interaction.onEvent({
        kind: "device_code",
        userCode: parsed.userCode,
        verificationUri: parsed.verificationUri,
      });
      return;
    }
    if (parsed.kind === "info" && typeof parsed.message === "string") {
      interaction.onEvent({ kind: "info", message: parsed.message });
      return;
    }
  }
  const urlMatch = /https?:\/\/[^\s"'<>]+/u.exec(trimmed);
  if (urlMatch !== null) {
    interaction.onEvent({ kind: "auth_url", url: urlMatch[0] });
  }
}

async function runInteractiveLoginProcess(
  command: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly interaction: ProviderLoginInteraction;
    readonly stdinSecret?: string;
    readonly activeChildren: Set<ChildProcess>;
  },
): Promise<boolean> {
  const { interaction, stdinSecret, activeChildren } = options;
  interaction.signal?.throwIfAborted();

  const succeeded = await new Promise<boolean>((resolve, reject) => {
    const child = spawn(command, [...args], {
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    activeChildren.add(child);
    const guard = guardProcessGroup(child);
    let settled = false;
    let aborted = false;

    child.stdin.on("error", () => {});

    const closeStdout = attachBoundedLineReader(
      child.stdout,
      DEFAULT_MAX_STDOUT,
      (line) => {
        if (!settled) {
          emitLoginLine(line, interaction);
        }
      },
      () => {
        finish(false, new Error("Provider login output exceeded limit"));
      },
    );
    const closeStderr = attachBoundedLineReader(
      child.stderr,
      DEFAULT_MAX_STDERR,
      (line) => {
        if (!settled) {
          emitLoginLine(line, interaction);
        }
      },
      () => {
        finish(false, new Error("Provider login output exceeded limit"));
      },
    );

    const finish = (ok: boolean, error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      interaction.signal?.removeEventListener("abort", onAbort);
      closeStdout();
      closeStderr();
      activeChildren.delete(child);
      stopProcessGroup(child);
      guard.release();
      if (error !== undefined) {
        reject(error);
      } else {
        resolve(ok);
      }
    };

    const onAbort = (): void => {
      aborted = true;
      finish(false, new Error("Login cancelled"));
    };

    const timer = setTimeout(() => {
      finish(false, new Error("Login timed out"));
    }, PROVIDER_LOGIN_TIMEOUT_MS);
    timer.unref();

    interaction.signal?.addEventListener("abort", onAbort, { once: true });

    child.once("error", () => {
      finish(false, new Error("Provider login process failed to start"));
    });
    child.once("close", (code) => {
      if (aborted) {
        finish(false, new Error("Login cancelled"));
        return;
      }
      finish(code === 0);
    });

    if (stdinSecret !== undefined) {
      child.stdin.write(`${stdinSecret}\n`);
    }
    child.stdin.end();
  });
  return succeeded;
}

async function runQwenAcpRpc(
  command: string,
  method: string,
  params: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  const response = await new Promise<unknown>((resolve, reject) => {
    const child = spawn(command, ["--acp"], {
      env: providerCliEnv(),
      stdio: ["pipe", "pipe", "ignore"],
      detached: process.platform !== "win32",
    });
    const guard = guardProcessGroup(child);
    let settled = false;
    let initialized = false;

    const closeStdout = attachBoundedLineReader(
      child.stdout,
      DEFAULT_MAX_STDOUT,
      (line) => {
        if (settled) {
          return;
        }
        const message = tryParseJson(line.trim());
        if (!isRecord(message) || message.jsonrpc !== "2.0") {
          return;
        }
        if (message.id === 1 && !initialized) {
          if ("error" in message && message.error !== undefined) {
            done(undefined, new Error("Qwen initialize failed"));
            return;
          }
          initialized = true;
          send(2, method, params);
          return;
        }
        if (message.id === 2) {
          if ("error" in message && message.error !== undefined) {
            done(undefined, new Error(`Qwen ${method} failed`));
            return;
          }
          done(message.result);
        }
      },
      () => {
        done(undefined, new Error(`Qwen ${method} failed: output_too_large`));
      },
    );

    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      closeStdout();
      stopProcessGroup(child);
      guard.release();
    };

    const done = (value?: unknown, error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (error !== undefined) {
        reject(error);
      } else {
        resolve(value);
      }
    };

    const onAbort = (): void => {
      done(undefined, new Error("Login cancelled"));
    };

    child.stdin.on("error", () => {
      done(undefined, new Error(`Qwen ${method} failed: stdin_error`));
    });

    const send = (id: number, rpcMethod: string, rpcParams: unknown): void => {
      if (settled || child.stdin.destroyed) {
        done(undefined, new Error(`Qwen ${method} failed: stdin closed`));
        return;
      }
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: rpcMethod,
          params: rpcParams,
        })}\n`,
      );
    };

    const timer = setTimeout(() => {
      done(undefined, new Error(`Qwen ${method} failed: timeout`));
    }, PROVIDER_AUTH_TIMEOUT_MS);
    timer.unref();

    signal?.addEventListener("abort", onAbort, { once: true });

    child.once("error", () => {
      done(undefined, new Error(`Qwen ${method} failed: launch_failed`));
    });
    child.once("close", () => {
      if (!settled) {
        done(undefined, new Error(`Qwen ${method} failed: process_exited`));
      }
    });

    send(1, "initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    });
  });
  return response;
}

function openQwenProviderAuth(
  found: Extract<AvailableInstallation, { via: "executable" }>,
): QwenProviderAuthFacade {
  const { command } = found;
  return {
    async listProviders(signal) {
      const result = await runQwenAcpRpc(
        command,
        "qwen/providers/list",
        {},
        signal,
      );
      const rawEntries = extractProviderArray(result);
      if (rawEntries === null) {
        throw new Error("Qwen qwen/providers/list failed: invalid_response");
      }
      const parsed: {
        readonly id: string;
        readonly label: string;
        readonly existingConfig?: unknown;
      }[] = [];
      for (const item of rawEntries) {
        if (
          !isRecord(item) ||
          typeof item.id !== "string" ||
          typeof item.label !== "string"
        ) {
          throw new Error("Qwen qwen/providers/list failed: invalid_response");
        }
        parsed.push(
          item.existingConfig === undefined
            ? { id: item.id, label: item.label }
            : {
                id: item.id,
                label: item.label,
                existingConfig: item.existingConfig,
              },
        );
      }
      return parsed;
    },
    async connect(options) {
      const result = await runQwenAcpRpc(
        command,
        "qwen/providers/connect",
        {
          providerId: options.providerId,
          apiKey: options.apiKey,
          scope: options.scope,
        },
        options.signal,
      );
      if (!isRecord(result) || result.success !== true) {
        throw new Error("Qwen qwen/providers/connect failed: invalid_response");
      }
      return result;
    },
  };
}

async function openOpencodeProviderAuth(
  found: AvailableInstallation,
): Promise<OpencodeProviderAuthFacade> {
  if (found.via !== "executable") {
    throw new Error("OpenCode provider auth requires the opencode executable");
  }
  const { command } = found;
  const env = providerCliEnv({
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
  });
  const activeChildren = new Set<ChildProcess>();

  const queryProviders = async (): Promise<readonly ParsedCliProvider[]> => {
    const result = await runBoundedProcess(
      command,
      ["auth", "list", "--json"],
      {
        env,
        limitMs: PROVIDER_AUTH_TIMEOUT_MS,
        settleOnTimeout: true,
      },
    );
    if (result.timedOut || result.tooMuch || result.code !== 0) {
      throw new Error("OpenCode could not list providers");
    }
    return parseCliProviderList(result.stdout);
  };

  const initial = await queryProviders();

  const readStatus = async (
    providerId: string,
  ): Promise<{ readonly configured: boolean }> => {
    const result = await runBoundedProcess(
      command,
      ["auth", "status", providerId, "--json"],
      {
        env,
        limitMs: PROVIDER_AUTH_TIMEOUT_MS,
        settleOnTimeout: true,
      },
    );
    if (!result.timedOut && !result.tooMuch && result.code === 0) {
      const parsed = tryParseJson(result.stdout.trim());
      if (isRecord(parsed) && typeof parsed.configured === "boolean") {
        return { configured: parsed.configured };
      }
    }
    const latest = await queryProviders();
    return {
      configured: latest.some(
        (entry) => entry.providerId === providerId && entry.configured,
      ),
    };
  };

  return {
    loginProviders: () =>
      initial.map(({ providerId, name, methods }) => ({
        providerId,
        name,
        methods,
      })),
    async listProviders() {
      const entries = await queryProviders();
      const listed: ProviderStatusEntry[] = [];
      for (const { providerId, configured, label } of entries) {
        listed.push(
          label === undefined
            ? { providerId, configured }
            : { providerId, configured, label },
        );
      }
      return listed;
    },
    status: readStatus,
    async login(providerId, method, interaction) {
      const stdinSecret =
        method === "api_key"
          ? await interaction.prompt({
              kind: "secret",
              message: "API key",
            })
          : undefined;
      if (stdinSecret !== undefined) {
        interaction.signal?.throwIfAborted();
      }
      const ok = await runInteractiveLoginProcess(
        command,
        ["auth", "login", "--provider", providerId, "--method", method],
        {
          env,
          interaction,
          activeChildren,
          ...(stdinSecret === undefined ? {} : { stdinSecret }),
        },
      );
      if (!ok) {
        throw new Error("OpenCode provider login failed");
      }
      return readStatus(providerId);
    },
    async logout(providerId) {
      const result = await runBoundedProcess(
        command,
        ["auth", "logout", providerId],
        {
          env,
          limitMs: PROVIDER_AUTH_TIMEOUT_MS,
          settleOnTimeout: true,
        },
      );
      if (result.timedOut || result.tooMuch || result.code !== 0) {
        throw new Error("OpenCode provider logout failed");
      }
    },
    async close() {
      await Promise.resolve();
      const running = [...activeChildren];
      activeChildren.clear();
      for (const child of running) {
        stopProcessGroup(child);
      }
    },
  };
}

async function openPiProviderAuth(
  found: AvailableInstallation,
): Promise<NativeProviderAuthFacade> {
  if (found.via !== "executable") {
    return {
      loginProviders: () => [],
      status: async () => {
        await Promise.resolve();
        return { configured: false };
      },
      login: async () => {
        await Promise.resolve();
        throw new Error("Pi provider auth requires the pi executable");
      },
      logout: async () => {
        await Promise.resolve();
        throw new Error("Pi provider auth requires the pi executable");
      },
    };
  }
  const { command } = found;
  const env = providerCliEnv();
  const activeChildren = new Set<ChildProcess>();

  const listResult = await runBoundedProcess(
    command,
    ["auth", "list", "--json"],
    {
      env,
      limitMs: PROVIDER_AUTH_TIMEOUT_MS,
      settleOnTimeout: true,
    },
  );
  const parsedList =
    !listResult.timedOut && !listResult.tooMuch && listResult.code === 0
      ? parseCliProviderList(listResult.stdout)
      : [];
  const providersList: readonly ProviderLoginDescriptor[] =
    parsedList.length > 0
      ? parsedList.map(({ providerId, name, methods }) => ({
          providerId,
          name,
          methods,
        }))
      : [
          {
            providerId: PI_DEFAULT_PROVIDER_ID,
            name: "Google AI Ultra plan",
            methods: [{ method: "oauth" }],
          },
        ];

  const checkStatus = async (
    providerId: string,
  ): Promise<{ readonly configured: boolean }> => {
    const result = await runBoundedProcess(
      command,
      ["auth", "check", "--provider", providerId, "--json", "--no-refresh"],
      {
        env,
        limitMs: PROVIDER_AUTH_TIMEOUT_MS,
        settleOnTimeout: true,
      },
    );
    if (result.timedOut || result.tooMuch) {
      throw new Error("Pi could not check local sign-in");
    }
    const data = tryParseJson(result.stdout.trim());
    if (isRecord(data) && data.provider === providerId) {
      if (result.code === 0 && data.status === "ready") {
        return { configured: true };
      }
      if (
        result.code === 1 &&
        data.status === "not_ready" &&
        data.reason === "credentials_not_configured"
      ) {
        return { configured: false };
      }
    }
    throw new Error("Pi could not check local sign-in");
  };

  return {
    loginProviders: () => providersList,
    status: checkStatus,
    async login(providerId, method, interaction) {
      const stdinSecret =
        method === "api_key"
          ? await interaction.prompt({
              kind: "secret",
              message: "API key",
            })
          : undefined;
      if (stdinSecret !== undefined) {
        interaction.signal?.throwIfAborted();
      }
      const ok = await runInteractiveLoginProcess(
        command,
        ["auth", "login", "--provider", providerId, "--method", method],
        {
          env,
          interaction,
          activeChildren,
          ...(stdinSecret === undefined ? {} : { stdinSecret }),
        },
      );
      if (!ok) {
        throw new Error("Pi provider login failed");
      }
      return checkStatus(providerId);
    },
    async logout(providerId) {
      const result = await runBoundedProcess(
        command,
        ["auth", "logout", providerId],
        {
          env,
          limitMs: PROVIDER_AUTH_TIMEOUT_MS,
          settleOnTimeout: true,
        },
      );
      if (result.timedOut || result.tooMuch || result.code !== 0) {
        throw new Error("Pi could not sign out");
      }
    },
    async close() {
      await Promise.resolve();
      const running = [...activeChildren];
      activeChildren.clear();
      for (const child of running) {
        stopProcessGroup(child);
      }
    },
  };
}

type ProviderAuthKind = "qwen" | "opencode" | "pi" | "none";

/**
 * Compile-time exhaustive mapping from every built-in `AgentRuntime` to its native provider-auth
 * facade. Unknown custom runtimes (e.g. `acp.*`) return `"none"`.
 */
function providerAuthKind(runtimeId: string): ProviderAuthKind {
  if (!isOneOf(runtimeId, AGENT_RUNTIMES)) {
    return "none";
  }
  switch (runtimeId) {
    case "qwen":
      return "qwen";
    case "opencode":
      return "opencode";
    case "pi":
      return "pi";
    case "claude":
    case "codex":
    case "antigravity":
    case "grok":
    case "cursor":
    case "vibe":
    case "bottega":
    case "codebuddy":
    case "devin":
    case "dsh":
    case "factory":
    case "kimi":
    case "muse":
    case "qoder":
      return "none";
    default: {
      const exhaustive: never = runtimeId;
      return exhaustive;
    }
  }
}

type Request = RuntimeAdminRequest;
const duration = 15 * 60_000;
const failure = (reason: string): RuntimeAdminResult => ({
  kind: "failed",
  reason,
});
const unsupported = (): RuntimeAdminResult => failure("unsupported");
const done = (status: string): RuntimeAdminResult => ({ kind: "done", status });

export function adminRequest(value: unknown): Request {
  if (!isRecord(value)) {
    throw new Error("Invalid runtime request");
  }
  const req = value;
  const required = (field: string, limit = 256): string => {
    const text = req[field];
    if (
      typeof text !== "string" ||
      !text.trim() ||
      text.length > limit ||
      text.includes("\0")
    ) {
      throw new Error("Invalid " + field);
    }
    return text;
  };
  const action = required("action");
  if (
    ["install", "upgrade", "logout", "login"].includes(action) &&
    req.confirmed !== true
  ) {
    throw new Error("Confirmation required");
  }
  switch (action) {
    case "account":
    case "check":
    case "providers":
      return { action };
    case "upgrade":
      return { action, confirmed: true };
    case "plan":
    case "install":
      return {
        action,
        ...(action === "install" ? { confirmed: true } : {}),
        ...(req.line === undefined ? {} : { line: required("line") }),
      };
    case "login":
    case "logout": {
      if (req.provider === undefined) {
        return { action, confirmed: true };
      }
      const provider = required("provider");
      if (action === "logout") {
        return { action, confirmed: true, provider };
      }
      if (req.method !== "api_key" && req.method !== "oauth") {
        throw new Error("Select a sign-in method");
      }
      return { action, confirmed: true, provider, method: req.method };
    }
    case "poll":
    case "cancel":
      return { action, ticket: required("ticket") };
    case "answer":
      return {
        action,
        ticket: required("ticket"),
        promptId: required("promptId"),
        answer: required("answer", 16_384),
      };
    default:
      throw new Error("Unknown runtime action");
  }
}

export interface RuntimeAdminRunOptions {
  /** Scopes account/login/logout locks and actions to one isolated profile. */
  readonly profileId?: string;
  /** Environment overlay for an isolated account profile. */
  readonly env?: SessionEnvOverlay;
}

async function account(
  runtime: Runtime,
  found?: AvailableInstallation,
  options?: RuntimeAdminRunOptions,
): Promise<AgentRuntimeAccount> {
  const result: AgentRuntimeAccount = {};
  if (!found) {
    return result;
  }
  const env = options?.env;
  const isolated = options?.profileId !== undefined;
  const usageReader =
    runtime.accountUsage === undefined
      ? undefined
      : isolated && !supportsIsolatedAccountUsage(runtime, env)
        ? Promise.resolve({
            kind: "unsupported" as const,
            reason: "capability_unavailable" as const,
          })
        : runtime.accountUsage(found, {
            timeoutMs: 30_000,
            limitResetDetails: false,
            ...(env === undefined ? {} : { env }),
          });
  await Promise.all([
    runtime
      .authStatus?.(found, {
        timeoutMs: 30_000,
        ...(env === undefined ? {} : { env }),
      })
      .then((auth) => {
        if (auth.kind === "logged_in") {
          const { email, plan, method } = auth.account ?? {};
          result.auth = {
            kind: auth.kind,
            ...(email !== undefined ? { email } : {}),
            ...(plan !== undefined ? { plan } : {}),
            ...(method !== undefined ? { method } : {}),
          };
        } else {
          result.auth = { kind: auth.kind };
        }
      })
      .catch(() => {
        result.auth = { kind: "unknown" };
      }),
    usageReader
      ?.then((usage) => {
        if (usage.kind === "available") {
          const { plan, email, rateLimited, windows, credits } = usage;
          const resetsAvailable = usage.limitResets?.available;
          result.usage = {
            kind: "available",
            ...(plan !== undefined ? { plan } : {}),
            ...(email !== undefined ? { email } : {}),
            rateLimited,
            windows: windows.map(({ label, usedRatio, resetsAt }) => ({
              label,
              usedRatio,
              ...(resetsAt !== undefined ? { resetsAt } : {}),
            })),
            ...(resetsAvailable !== undefined ? { resetsAvailable } : {}),
            ...(credits
              ? {
                  credits: {
                    available: credits.available,
                    ...(credits.unlimited !== undefined
                      ? { unlimited: credits.unlimited }
                      : {}),
                    ...(credits.balance !== undefined
                      ? { balance: credits.balance }
                      : {}),
                  },
                }
              : {}),
          };
        } else if (
          usage.kind === "unavailable" ||
          usage.kind === "reauth_required"
        ) {
          const reason = usage.reason;
          result.usage = {
            kind: "reauth_required",
            ...(reason !== undefined ? { reason } : {}),
          };
        } else {
          const reason = usage.reason;
          result.usage = {
            kind: usage.kind,
            ...(reason !== undefined ? { reason } : {}),
          };
        }
      })
      .catch(() => {
        result.usage = { kind: "error", detail: "usage_unavailable" };
      }),
  ]);
  return result;
}

async function accountWithActions(
  runtime: Runtime,
  found: AvailableInstallation | undefined,
  options: RuntimeAdminRunOptions | undefined,
  installation: { missing: boolean; updatable: boolean },
): Promise<RuntimeAdminResult> {
  const isolated = options?.profileId !== undefined;
  const view = await account(runtime, found, options);
  const actions: NonNullable<AgentRuntimeAccount["actions"]> = [];
  if (!isolated) {
    if (installation.missing && runtime.installPlan && runtime.install) {
      actions.push("plan");
      const lines = runtime.installLines?.map(({ line, description }) => ({
        line,
        description,
      }));
      if (lines !== undefined) {
        view.lines = lines;
      }
    }
    if (installation.updatable && runtime.checkUpdate) {
      actions.push("check");
    }
    if (installation.updatable && runtime.upgrade) {
      actions.push("upgrade");
    }
  }
  if (
    found &&
    runtime.login &&
    !(process.platform === "win32" && runtime.id === "grok")
  ) {
    actions.push("login");
  }
  if (found && runtime.logout) {
    actions.push("logout");
  }
  if (
    !isolated &&
    found &&
    (runtime.providers || providerAuthKind(runtime.id) !== "none")
  ) {
    actions.push("providers");
  }
  return { kind: "account", account: { ...view, actions } };
}

/** Project native providers onto public fields only. In particular Qwen's
 * existingConfig, which may carry account data, never crosses the wire. */
async function providers(
  runtime: Runtime,
  found: AvailableInstallation,
  request: RuntimeAdminRequest,
  login?: SignIn,
): Promise<RuntimeAdminResult> {
  const { provider, method, action } = request;
  const authKind = providerAuthKind(runtime.id);
  if (authKind === "qwen" && found.via === "executable") {
    const qwen = openQwenProviderAuth(found);
    const entries = await qwen.listProviders(login?.controller.signal);
    if (action === "providers") {
      return {
        kind: "providers",
        providers: entries.map(({ id, label, existingConfig }) => ({
          id,
          name: label,
          methods: ["api_key"],
          configured: existingConfig !== undefined,
          canLogout: false,
        })),
      };
    }
    if (
      !login ||
      method !== "api_key" ||
      provider === undefined ||
      provider === "" ||
      !entries.some((entry) => entry.id === provider)
    ) {
      return unsupported();
    }
    const apiKey = await login.interaction.prompt({
      kind: "secret",
      message: "API key",
    });
    login.controller.signal.throwIfAborted();
    await qwen.connect({
      providerId: provider,
      apiKey,
      scope: "user",
      signal: login.controller.signal,
    });
    return done("logged_in");
  }
  const opencode =
    authKind === "opencode" ? await openOpencodeProviderAuth(found) : undefined;
  const facade = opencode
    ? opencode
    : authKind === "pi"
      ? await openPiProviderAuth(found)
      : undefined;
  try {
    if (action === "providers") {
      const statuses = runtime.providers
        ? await runtime.providers(found, { resolve: false, timeoutMs: 30_000 })
        : opencode
          ? await opencode.listProviders({ resolve: false })
          : [];
      const rows = new Map<string, RuntimeProvider>();
      for (const entry of facade?.loginProviders() ?? []) {
        rows.set(entry.providerId, {
          id: entry.providerId,
          name: entry.name,
          canLogout: true,
          methods: entry.methods
            .filter((m) => m.method !== "api_key" || !m.ambient)
            .map((m) => m.method),
        });
      }
      for (const { providerId: id, configured, label } of statuses) {
        const row = rows.get(id);
        if (row) {
          row.configured = configured;
        } else {
          rows.set(id, {
            id,
            configured,
            name: label ?? id,
            methods: [],
            canLogout: !!facade,
          });
        }
      }
      return { kind: "providers", providers: [...rows.values()] };
    }
    if (!facade || provider === undefined || provider === "") {
      return unsupported();
    }
    if (action === "logout") {
      const status = await facade.status(provider);
      if (!status.configured) {
        return failure("not_configured");
      }
      await facade.logout(provider);
      return done("logged_out");
    }
    if (
      !login ||
      !method ||
      !facade
        .loginProviders()
        .some(
          (p) =>
            p.providerId === provider &&
            p.methods.some(
              (m) =>
                m.method === method && (m.method !== "api_key" || !m.ambient),
            ),
        )
    ) {
      return unsupported();
    }
    login.controller.signal.throwIfAborted();
    const status = await facade.login(provider, method, login.interaction);
    return status.configured ? done("logged_in") : failure("not_configured");
  } finally {
    await facade?.close?.();
  }
}

export class RuntimeAdmin {
  readonly #logins = new Map<
    string,
    { lockKey: string; flow: SignIn; timer: NodeJS.Timeout }
  >();
  readonly #activeLogins = new Map<string, Promise<unknown>>();
  readonly #revokedProfiles = new Set<string>();
  readonly #changing = new Set<string>();
  #remove(ticket: string): void {
    const record = this.#logins.get(ticket);
    if (!record) {
      return;
    }
    clearTimeout(record.timer);
    this.#logins.delete(ticket);
    record.flow.finish(done("cancelled"));
  }
  dispose(): void {
    for (const ticket of this.#logins.keys()) {
      this.#remove(ticket);
    }
  }

  /**
   * Revoke any in-flight or probing login associated with one isolated profile
   * and wait (bounded) for the running login process to unwind before deletion
   * runs native logout and wipes `<profileDir>/home`.
   */
  async cancelProfile(
    runtimeId: string,
    profileId: string,
    graceMs = 5000,
  ): Promise<void> {
    const target = `${runtimeId}\u0000${profileId}`;
    this.#revokedProfiles.add(target);
    for (const [ticket, record] of this.#logins.entries()) {
      if (record.lockKey === target) {
        this.#remove(ticket);
      }
    }
    const inflight = this.#activeLogins.get(target);
    if (inflight) {
      await Promise.race([
        inflight.catch(() => undefined),
        new Promise<void>((resolve) => {
          setTimeout(resolve, graceMs).unref();
        }),
      ]);
    }
  }

  #handleTicket(lockKey: string, req: Request): RuntimeAdminResult {
    if (req.ticket === undefined) {
      return failure("expired");
    }
    const record = this.#logins.get(req.ticket);
    if (!record || record.lockKey !== lockKey) {
      return failure("expired");
    }
    const { flow } = record;
    if (req.action === "cancel") {
      this.#remove(flow.ticket);
    }
    if (req.action === "answer") {
      if (req.promptId === undefined || req.answer === undefined) {
        return failure("stale_prompt");
      }
      return flow.answer(req.promptId, req.answer);
    }
    if (flow.result.kind !== "pending") {
      this.#remove(flow.ticket);
    }
    return flow.result;
  }

  async run(
    runtime: Runtime,
    raw: unknown,
    options?: RuntimeAdminRunOptions,
  ): Promise<RuntimeAdminResult> {
    return this.runValidated(runtime, adminRequest(raw), options);
  }

  /** Execute an already-validated `RuntimeAdminRequest` without running `adminRequest` a second time. */
  async runValidated(
    runtime: Runtime,
    req: RuntimeAdminRequest,
    options?: RuntimeAdminRunOptions,
  ): Promise<RuntimeAdminResult> {
    const isolated = options?.profileId !== undefined;
    const lockKey = isolated
      ? `${runtime.id}\u0000${options.profileId}`
      : runtime.id;
    const env = options?.env;
    if (
      req.action === "poll" ||
      req.action === "answer" ||
      req.action === "cancel"
    ) {
      return this.#handleTicket(lockKey, req);
    }
    const changes = ["install", "upgrade", "login", "logout"].includes(
      req.action,
    );
    if (isolated && this.#revokedProfiles.has(lockKey)) {
      return req.action === "login" ? done("cancelled") : failure("expired");
    }
    if (changes && this.#changing.has(lockKey)) {
      return failure("busy");
    }
    if (changes) {
      this.#changing.add(lockKey);
    }
    let deferred = false;
    try {
      const snapshot = await runtime.installation?.({ timeoutMs: 20_000 });
      if (isolated && this.#revokedProfiles.has(lockKey)) {
        return req.action === "login" ? done("cancelled") : failure("expired");
      }
      const found = snapshot?.kind === "available" ? snapshot : undefined;
      const updatable =
        found ??
        (snapshot?.kind === "unsupported" &&
        snapshot.code === "version_unsupported"
          ? snapshot
          : undefined);
      if (req.action === "account") {
        return await accountWithActions(runtime, found, options, {
          missing: snapshot?.kind === "not_found",
          updatable: updatable !== undefined,
        });
      }
      if (
        isolated &&
        (req.action === "plan" ||
          req.action === "install" ||
          req.action === "check" ||
          req.action === "upgrade" ||
          req.action === "providers" ||
          req.provider !== undefined)
      ) {
        return unsupported();
      }
      if (req.action === "plan" || req.action === "install") {
        if (
          snapshot?.kind !== "not_found" ||
          !runtime.installPlan ||
          !runtime.install
        ) {
          return unsupported();
        }
        if (
          req.line !== undefined &&
          runtime.installLines?.some((l) => l.line === req.line) !== true
        ) {
          return failure("unknown_line");
        }
        const opts =
          req.line !== undefined && req.line !== "" ? { line: req.line } : {};
        const plan = await runtime.installPlan(opts);
        if (plan.kind !== "plan") {
          return failure(plan.reason);
        }
        if (req.action === "plan") {
          return {
            kind: "plan",
            steps: plan.steps.map((s) => s.display),
            source: plan.source,
            ...opts,
          };
        }
        const result = await runtime.install({ ...opts, timeoutMs: duration });
        return result.kind === "installed" ||
          result.kind === "already_installed"
          ? done(result.kind)
          : failure(result.reason ?? "install_failed");
      }
      if (req.action === "check" && updatable && runtime.checkUpdate) {
        const check = await runtime.checkUpdate(updatable);
        return check.kind === "ok"
          ? {
              kind: "update",
              installed: check.installed,
              latest: check.latest,
              available: check.updateAvailable,
            }
          : failure(check.reason);
      }
      if (req.action === "upgrade" && updatable && runtime.upgrade) {
        const result = await runtime.upgrade(updatable, {
          timeoutMs: duration,
        });
        return result.kind === "failed" || result.kind === "unsupported"
          ? failure(result.reason ?? "upgrade_failed")
          : done(result.kind);
      }
      if (!found) {
        return unsupported();
      }
      if (req.action === "login") {
        if (
          (req.provider === undefined || req.provider === "") &&
          !runtime.login
        ) {
          return unsupported();
        }
        const flow = new SignIn();
        const timer = setTimeout(() => {
          this.#remove(flow.ticket);
        }, duration).unref();
        this.#logins.set(flow.ticket, { flow, lockKey, timer });
        deferred = true;
        const task = async (): Promise<RuntimeAdminResult> => {
          if (req.provider !== undefined && req.provider !== "") {
            return providers(runtime, found, req, flow);
          }
          if (runtime.login === undefined) {
            return unsupported();
          }
          const result = await runtime.login(found, flow.interaction, {
            openBrowser: false,
            timeoutMs: duration,
            ...(env === undefined ? {} : { env }),
          });
          if (result.kind === "logged_in" || result.kind === "cancelled") {
            return done(result.kind);
          }
          return failure(result.reason);
        };
        const running = task()
          .then(
            (value) => flow.finish(value),
            () => flow.finish(failure("login_failed")),
          )
          .finally(() => {
            if (this.#activeLogins.get(lockKey) === running) {
              this.#activeLogins.delete(lockKey);
            }
            this.#changing.delete(lockKey);
          });
        this.#activeLogins.set(lockKey, running);
        return flow.result;
      }
      if (
        req.action === "providers" ||
        (req.action === "logout" &&
          req.provider !== undefined &&
          req.provider !== "")
      ) {
        return await providers(runtime, found, req);
      }
      if (req.action === "logout" && runtime.logout) {
        const result = await runtime.logout(found, {
          timeoutMs: 30_000,
          ...(env === undefined ? {} : { env }),
        });
        return result.kind === "logged_out"
          ? done(result.kind)
          : failure(result.reason);
      }
      return unsupported();
    } catch {
      // CLI errors and installer output can carry the user's credentials.
      return failure("runtime_error");
    } finally {
      if (changes && !deferred) {
        this.#changing.delete(lockKey);
      }
    }
  }
}

/** Runtime management stays on the machine that owns the installation.
 * No executable, environment, command, or installer flags come from the client.
 * Only the matching login ticket can read or answer a pending challenge. */
import { isRecord, isOneOf } from "@yuki/json";
import { randomUUID } from "node:crypto";
import {
  createOpencodeProviderAuth,
  createPiProviderAuth,
  createPiCliProviderAuth,
  createQwenProviderAuth,
  type AvailableInstallation,
  type Runtime,
  type ProviderLoginInteraction,
  type ProviderLoginPrompt,
  type SessionOptions,
} from "@botiverse/oar";
import { supportsIsolatedAccountUsage } from "./account-usage";
import {
  AGENT_RUNTIMES,
  type AgentRuntimeAccount,
  type RuntimeAdminRequest,
  type RuntimeAdminResult,
  type RuntimeProvider,
} from "@yuki/client-contracts";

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
      const _exhaustive: never = runtimeId;
      return _exhaustive;
    }
  }
}

type Request = RuntimeAdminRequest;
type Pending = Extract<RuntimeAdminResult, { kind: "pending" }>;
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
  readonly env?: SessionOptions["env"];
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

class SignIn {
  readonly controller = new AbortController();
  readonly ticket = randomUUID();
  #view: Pending = { kind: "pending", ticket: this.ticket };
  #finish: RuntimeAdminResult | undefined;
  #answer: ((text: string) => void) | undefined = undefined;
  get result(): RuntimeAdminResult {
    return this.#finish ?? this.#view;
  }
  finish(value: RuntimeAdminResult): void {
    this.#finish ??= value;
    this.#view = { kind: "pending", ticket: this.ticket };
    this.controller.abort();
  }
  answer(id: string, text: string): RuntimeAdminResult {
    const ask = this.#view.prompt;
    if (
      !ask ||
      ask.id !== id ||
      !this.#answer ||
      (ask.options && !ask.options.some((o) => o.id === text))
    ) {
      return failure("stale_prompt");
    }
    this.#answer(text);
    return this.result;
  }
  readonly interaction: ProviderLoginInteraction = {
    signal: this.controller.signal,
    onEvent: (event) => {
      if (this.#finish) {
        return;
      }
      if (event.kind === "info") {
        if (this.#view.code !== undefined && this.#view.code !== "") {
          this.#view = { ...this.#view, instructions: event.message };
        }
        return;
      }
      const url = event.kind === "auth_url" ? event.url : event.verificationUri;
      if (!/^https?:\/\//iu.test(url)) {
        return;
      }
      const code = event.kind === "device_code" ? event.userCode : undefined;
      const instructions =
        event.kind === "auth_url" ? event.instructions : undefined;
      const prompt = this.#view.prompt;
      this.#view = {
        kind: "pending",
        ticket: this.ticket,
        url,
        ...(prompt !== undefined ? { prompt } : {}),
        ...(code !== undefined ? { code } : {}),
        ...(instructions !== undefined ? { instructions } : {}),
      };
    },
    prompt: (ask: ProviderLoginPrompt) =>
      new Promise<string>((resolve, reject) => {
        const signal = ask.signal
          ? AbortSignal.any([ask.signal, this.controller.signal])
          : this.controller.signal;
        if (signal.aborted || this.#answer) {
          reject(new Error("Login cancelled"));
          return;
        }
        this.#view = {
          ...this.#view,
          prompt: {
            id: randomUUID(),
            kind: ask.kind,
            message: ask.message,
            ...(ask.kind === "select"
              ? { options: ask.options.map(({ id, label }) => ({ id, label })) }
              : {}),
          },
        };
        const clear = (): void => {
          signal.removeEventListener("abort", abort);
          this.#answer = undefined;
          delete this.#view.prompt;
        };
        const abort = (): void => {
          clear();
          reject(new Error("Login cancelled"));
        };
        signal.addEventListener("abort", abort, { once: true });
        this.#answer = (text): void => {
          clear();
          resolve(text);
        };
      }),
  };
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
    const qwen = await createQwenProviderAuth(found);
    const entries = await qwen.listProviders();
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
    await qwen.connect({ providerId: provider, apiKey, scope: "user" });
    return done("logged_in");
  }
  const opencode =
    authKind === "opencode"
      ? await createOpencodeProviderAuth(found)
      : undefined;
  const facade = opencode
    ? opencode
    : authKind === "pi"
      ? found.via === "executable"
        ? createPiCliProviderAuth(found)
        : await createPiProviderAuth()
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
      if (!(await facade.status(provider)).configured) {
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
    await opencode?.close();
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
    if (req.ticket === undefined) return failure("expired");
    const record = this.#logins.get(req.ticket);
    if (!record || record.lockKey !== lockKey) {
      return failure("expired");
    }
    const { flow } = record;
    if (req.action === "cancel") {
      this.#remove(flow.ticket);
    }
    if (req.action === "answer") {
      if (req.promptId === undefined || req.answer === undefined)
        return failure("stale_prompt");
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
          if (runtime.login === undefined) return unsupported();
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
            (value) => {
              flow.finish(value);
            },
            () => {
              flow.finish(failure("login_failed"));
            },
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

/*
 * Isolated OAR runtime & provider-auth boundary for `@yuki/runtimes`.
 *
 * This is the SOLE file in `packages/runtimes/src/` that imports `@botiverse/oar`.
 * It isolates the surfaces that genuinely still require OAR right now:
 * 1. Built-in Tier-2/3 & legacy OAR runtimes (`defaultRuntimes`, `createPiRuntime`,
 *    `createVibeRuntime`) consumed by `offer.ts` (host/remote registry & tests).
 * 2. Provider-auth CLI facades (`qwen`, `opencode`, `pi`) consumed by `admin.ts`.
 * 3. Branded `UtcInstant` conversion while legacy consumers & tests still typecheck
 *    against OAR's nominal `UtcInstant` symbol.
 *
 * Delete this file once Tier-2/3 runtimes, remote daemon, and test suites finish OAR exit.
 */
import {
  createOpencodeProviderAuth,
  createPiCliProviderAuth,
  createPiProviderAuth,
  createPiRuntime,
  createQwenProviderAuth,
  defaultRuntimes,
  UnsupportedOptionError as OarUnsupportedOptionError,
  utcInstantFromDate,
  type AccountUsageReader as OarAccountUsageReader,
  type AccountUsageSnapshot as OarAccountUsageSnapshot,
  type AgentStatus as OarAgentStatus,
  type AvailableInstallation as OarAvailableInstallation,
  type ControlOutcome as OarControlOutcome,
  type DeliverResult as OarDeliverResult,
  type Event as OarEvent,
  type RawEvent as OarRawEvent,
  type Runtime as OarRuntime,
  type RuntimeEventBody as OarRuntimeEventBody,
  type Session as OarSession,
  type SteerOrQueueResult as OarSteerOrQueueResult,
  type TurnOutcome as OarTurnOutcome,
  type UtcInstant as OarUtcInstant,
} from "@botiverse/oar";
import { createVibeRuntime } from "@botiverse/oar/community";
import {
  UnsupportedOptionError,
  type AccountUsageReader,
  type AccountUsageSnapshot,
  type AgentStatus,
  type AvailableInstallation,
  type ControlOutcome,
  type DeliverResult,
  type LocalRuntime,
  type LocalSession,
  type ProviderLoginInteraction,
  type RawEvent,
  type RuntimeEventBody,
  type SessionEvent,
  type SteerOrQueueResult,
  type TurnOutcome,
} from "./contracts";

export type {
  AccountUsageReader as OarAccountUsageReader,
  AccountUsageSnapshot as OarAccountUsageSnapshot,
  AccountUsageWindow as OarAccountUsageWindow,
  Runtime as OarRuntime,
  UtcInstant as OarUtcInstant,
} from "@botiverse/oar";

/** Branded UTC instant helper for legacy OAR `AccountUsageWindow` compatibility. */
export function oarUtcInstantFromDate(value: Date): OarUtcInstant | null {
  return utcInstantFromDate(value);
}

function toOarUtc(iso: string | undefined): OarUtcInstant | undefined {
  if (iso === undefined) {
    return undefined;
  }
  return utcInstantFromDate(new Date(iso)) ?? undefined;
}

function toOarUsageSnapshot(
  snapshot: AccountUsageSnapshot,
): OarAccountUsageSnapshot {
  if (snapshot.kind !== "available") {
    return snapshot;
  }
  return {
    kind: "available",
    rateLimited: snapshot.rateLimited,
    ...(snapshot.plan === undefined ? {} : { plan: snapshot.plan }),
    ...(snapshot.email === undefined ? {} : { email: snapshot.email }),
    ...(snapshot.displayName === undefined
      ? {}
      : { displayName: snapshot.displayName }),
    ...(snapshot.credits === undefined ? {} : { credits: snapshot.credits }),
    windows: snapshot.windows.map((window) => {
      const brandedReset = toOarUtc(window.resetsAt);
      return {
        label: window.label,
        usedRatio: window.usedRatio,
        ...(window.id === undefined ? {} : { id: window.id }),
        ...(window.durationMs === undefined
          ? {}
          : { durationMs: window.durationMs }),
        ...(window.scope === undefined ? {} : { scope: window.scope }),
        ...(brandedReset === undefined ? {} : { resetsAt: brandedReset }),
      };
    }),
  };
}

function toOarTurnOutcome(outcome: TurnOutcome): OarTurnOutcome {
  if (outcome.kind !== "failed" || outcome.failure !== "quota") {
    return outcome;
  }
  const resetsAt = toOarUtc(outcome.resetsAt);
  return {
    kind: "failed",
    failure: "quota",
    reason: outcome.reason,
    ...(outcome.status === undefined ? {} : { status: outcome.status }),
    ...(resetsAt === undefined ? {} : { resetsAt }),
    ...(outcome.rateLimitType === undefined
      ? {}
      : { rateLimitType: outcome.rateLimitType }),
  };
}

function toOarRuntimeEventBody(body: RuntimeEventBody): OarRuntimeEventBody {
  if (body.kind !== "turn_ended") {
    return body;
  }
  return {
    ...body,
    outcome: toOarTurnOutcome(body.outcome),
  };
}

function toOarEvent(event: SessionEvent): OarEvent {
  if (event.kind !== "turn_ended") {
    return event;
  }
  return {
    ...event,
    outcome: toOarTurnOutcome(event.outcome),
  };
}

function toOarRawEvent(record: RawEvent): OarRawEvent {
  if (record.kind !== "frame") {
    return record;
  }
  return {
    ...record,
    body: {
      ...record.body,
      events: record.body.events.map((ev) => toOarRuntimeEventBody(ev)),
    },
  };
}

function toOarAgentStatus(status: AgentStatus): OarAgentStatus {
  if (status.kind !== "idle") {
    return status;
  }
  const { lastTurnOutcome, ...rest } = status;
  return lastTurnOutcome === undefined
    ? rest
    : { ...rest, lastTurnOutcome: toOarTurnOutcome(lastTurnOutcome) };
}

function toOarControlOutcome(outcome: ControlOutcome): OarControlOutcome {
  return outcome;
}

function toOarSteerOrQueue(result: SteerOrQueueResult): OarSteerOrQueueResult {
  return result;
}

function toOarDeliverResult(result: DeliverResult): OarDeliverResult {
  return result;
}

function toOarSession(session: LocalSession): OarSession {
  const steer = session.steer?.bind(session);
  const withdraw = session.withdraw?.bind(session);
  const stopTask = session.stopTask?.bind(session);
  const configure = session.configure?.bind(session);
  const nativeSessionFile = session.nativeSessionFile?.bind(session);
  const contextBreakdown = session.contextBreakdown?.bind(session);

  return {
    id: session.id,
    capabilities: session.capabilities,
    placement: session.placement,
    async prompt(input, options) {
      return toOarControlOutcome(await session.prompt(input, options));
    },
    ...(steer === undefined
      ? {}
      : {
          async steer(input, options) {
            return toOarControlOutcome(await steer(input, options));
          },
        }),
    async queue(input, options) {
      return toOarControlOutcome(await session.queue(input, options));
    },
    ...(withdraw === undefined
      ? {}
      : {
          async withdraw(inputId) {
            return toOarControlOutcome(await withdraw(inputId));
          },
        }),
    ...(stopTask === undefined
      ? {}
      : {
          async stopTask(taskId) {
            return toOarControlOutcome(await stopTask(taskId));
          },
        }),
    ...(configure === undefined
      ? {}
      : {
          async configure(configuration) {
            return toOarControlOutcome(await configure(configuration));
          },
        }),
    async abort() {
      return toOarControlOutcome(await session.abort());
    },
    rawEvents(observer, cursor) {
      return session.rawEvents((record) => {
        observer(toOarRawEvent(record));
      }, cursor);
    },
    records() {
      return session.records().map((record) => toOarRawEvent(record));
    },
    graph() {
      return session.graph();
    },
    events(observer, options) {
      return session.events((event) => {
        observer(toOarEvent(event));
      }, options);
    },
    model() {
      return session.model();
    },
    effort() {
      return session.effort();
    },
    serviceTier() {
      return session.serviceTier();
    },
    usage() {
      return session.usage();
    },
    contextUsage() {
      return session.contextUsage();
    },
    status() {
      const current = session.status();
      return { seq: current.seq, value: toOarAgentStatus(current.value) };
    },
    async steerOrQueue(input, options) {
      return toOarSteerOrQueue(await session.steerOrQueue(input, options));
    },
    async deliver(input, options) {
      return toOarDeliverResult(await session.deliver(input, options));
    },
    ...(nativeSessionFile === undefined
      ? {}
      : {
          async nativeSessionFile() {
            const path = await nativeSessionFile();
            return path;
          },
        }),
    ...(contextBreakdown === undefined
      ? {}
      : {
          async contextBreakdown() {
            const breakdown = await contextBreakdown();
            return breakdown;
          },
        }),
    async dispose() {
      await session.dispose();
    },
  };
}

/** Adapt a local unbranded `AccountUsageReader` to OAR's branded `AccountUsageReader`. */
export function toOarAccountUsageReader(
  reader: AccountUsageReader,
): OarAccountUsageReader {
  return async (installation, options) => {
    const normalized =
      options === undefined
        ? undefined
        : {
            ...(options.env === undefined ? {} : { env: options.env }),
            ...(options.timeoutMs === undefined
              ? {}
              : { timeoutMs: options.timeoutMs }),
            ...(options.limitResetDetails === undefined
              ? {}
              : { limitResetDetails: options.limitResetDetails }),
          };
    return toOarUsageSnapshot(await reader(installation, normalized));
  };
}

type OarUnsupportedOptionName = ConstructorParameters<
  typeof OarUnsupportedOptionError
>[0];

const OAR_OPTION_NAMES: ReadonlySet<string> = new Set<OarUnsupportedOptionName>(
  [
    "placement",
    "telemetry",
    "resumeCwdPageTimeoutMs",
    "modelRequests",
    "retainedBytes",
    "retainedRecords",
    "ephemeral",
    "goals",
    "endTurnProcessesOnAbort",
    "cwd",
    "additionalDirectories",
    "model",
    "maxTokens",
    "effort",
    "effortFallback",
    "serviceTier",
    "serviceTierFallback",
    "outputSchema",
    "name",
    "resume",
    "fork",
    "env",
    "userConfiguration",
    "systemPrompt",
    "appendSystemPrompt",
    "mcpServers",
    "disallowedTools",
    "launchArgs",
    "nativeMemoryDefault",
    "sessionLogUpload",
    "nativePermissions",
    "userQuestions",
    "approvals",
  ],
);

function isOarUnsupportedOptionName(
  option: string,
): option is OarUnsupportedOptionName {
  return OAR_OPTION_NAMES.has(option);
}

/** Adapt a locally defined Yuki runtime to the legacy OAR `Runtime` registry contract. */
export function toOarRuntime(runtime: LocalRuntime): OarRuntime {
  const probeInstallation = runtime.installation;
  const accountUsage = runtime.accountUsage;
  return {
    id: runtime.id,
    brand: runtime.brand,
    execution: runtime.execution,
    placement: runtime.placement,
    skills: runtime.skills,
    commands: runtime.commands,
    mcpServers: runtime.mcpServers,
    tools: runtime.tools,
    ...(runtime.refusedSessionOptions === undefined
      ? {}
      : { refusedSessionOptions: runtime.refusedSessionOptions }),
    ...(runtime.manualCompaction === undefined
      ? {}
      : { manualCompaction: runtime.manualCompaction }),
    ...(runtime.sessionCapabilities === undefined
      ? {}
      : { sessionCapabilities: runtime.sessionCapabilities }),
    ...(runtime.listModels === undefined
      ? {}
      : { listModels: runtime.listModels }),
    withPlacement: (placement) =>
      toOarRuntime(runtime.withPlacement(placement)),
    async session(installation, options, context) {
      try {
        return toOarSession(
          await runtime.session(installation, options, context),
        );
      } catch (error) {
        if (
          error instanceof UnsupportedOptionError &&
          isOarUnsupportedOptionName(error.option)
        ) {
          throw new OarUnsupportedOptionError(error.option, error.message);
        }
        throw error;
      }
    },
    ...(probeInstallation === undefined
      ? {}
      : {
          async installation(options) {
            const normalized =
              options === undefined
                ? undefined
                : {
                    ...(options.env === undefined ? {} : { env: options.env }),
                    ...(options.timeoutMs === undefined
                      ? {}
                      : { timeoutMs: options.timeoutMs }),
                  };
            const snapshot = await probeInstallation(normalized);
            return snapshot;
          },
        }),
    ...(accountUsage === undefined
      ? {}
      : { accountUsage: toOarAccountUsageReader(accountUsage) }),
  };
}

/** Return the built-in OAR runtimes (plus community Mistral Vibe) for `offered()`. */
export function oarBuiltinRuntimes(options: {
  readonly shouldInclude: (id: string) => boolean;
  readonly piSubprocess: boolean;
  readonly vibeAccountUsage: AccountUsageReader;
}): OarRuntime[] {
  const own = defaultRuntimes
    .list()
    .filter((runtime) => options.shouldInclude(runtime.id))
    .map((runtime) =>
      runtime.id === "pi" && options.piSubprocess
        ? createPiRuntime({ execution: "subprocess" })
        : runtime,
    );
  const vibe: OarRuntime = {
    ...createVibeRuntime(),
    accountUsage: toOarAccountUsageReader(options.vibeAccountUsage),
  };
  return [...own, vibe];
}

export interface QwenProviderAuthFacade {
  listProviders(): Promise<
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
  }): Promise<unknown>;
}

export interface NativeProviderAuthFacade {
  loginProviders(): readonly {
    readonly providerId: string;
    readonly name: string;
    readonly methods: readonly {
      readonly method: "api_key" | "oauth";
      readonly ambient?: boolean;
    }[];
  }[];
  listProviders?(options: { readonly resolve: boolean }): Promise<
    readonly {
      readonly providerId: string;
      readonly configured: boolean;
      readonly label?: string;
    }[]
  >;
  status(providerId: string): Promise<{ readonly configured: boolean }>;
  login(
    providerId: string,
    method: "api_key" | "oauth",
    interaction: ProviderLoginInteraction,
  ): Promise<{ readonly configured: boolean }>;
  logout(providerId: string): Promise<void>;
  close?(): Promise<void>;
}

export interface OpencodeProviderAuthFacade extends NativeProviderAuthFacade {
  listProviders(options: { readonly resolve: boolean }): Promise<
    readonly {
      readonly providerId: string;
      readonly configured: boolean;
      readonly label?: string;
    }[]
  >;
  close(): Promise<void>;
}

export async function openQwenProviderAuth(
  found: Extract<AvailableInstallation, { via: "executable" }>,
): Promise<QwenProviderAuthFacade> {
  const facade = await createQwenProviderAuth(found);
  return facade;
}

export async function openOpencodeProviderAuth(
  found: OarAvailableInstallation,
): Promise<OpencodeProviderAuthFacade> {
  const facade = await createOpencodeProviderAuth(found);
  return facade;
}

export async function openPiProviderAuth(
  found: OarAvailableInstallation,
): Promise<NativeProviderAuthFacade> {
  if (found.via === "executable") {
    return createPiCliProviderAuth(found);
  }
  const facade = await createPiProviderAuth();
  return facade;
}

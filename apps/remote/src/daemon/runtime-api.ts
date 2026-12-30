import { createRequire } from "node:module";
import {
  createRuntimeRegistry,
  createSessionKernel,
  defineRuntime,
  sealSession,
  UnsupportedOptionError,
  utcInstantFromDate,
  withdrawHeld,
  type CompactionOptions,
  type CompactionOutcome,
  type ControlOutcome,
  type ControlResult,
  type Seat,
} from "@yuki/runtimes";

export type Runtime = Seat["runtime"];

export type PluginAdapterSession = Omit<
  Parameters<typeof sealSession>[0],
  "compact"
> & {
  readonly compact?: (
    options?: CompactionOptions,
  ) => Promise<CompactionOutcome | ControlResult>;
};

export interface RuntimePluginNamespace {
  readonly defineRuntime: typeof defineRuntime;
  readonly UnsupportedOptionError: typeof UnsupportedOptionError;
  readonly createRuntimeRegistry: typeof createRuntimeRegistry;
  readonly utcInstantFromDate: typeof utcInstantFromDate;
}

export interface RuntimeKernelNamespace {
  readonly createSessionKernel: typeof createSessionKernel;
  readonly sealSession: (
    adapterSession: PluginAdapterSession,
  ) => ReturnType<typeof sealSession>;
  readonly withdrawHeld: typeof withdrawHeld;
}

/**
 * Runtime and session-kernel helpers supplied to `--with-runtimes` CommonJS modules.
 * Exposes `runtimes` alongside the legacy `oar` key so existing CJS test fixtures keep working.
 */
export interface RuntimePluginContext {
  readonly runtimes: RuntimePluginNamespace;
  readonly oar: RuntimePluginNamespace;
  readonly kernel: RuntimeKernelNamespace;
}

const OPTIONAL_SESSION_METHODS = [
  "resources",
  "answerQuestion",
  "answerApproval",
  "lastModelRequest",
] as const;

const GOAL_METHODS = ["set", "read", "clear"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isControlResult(value: unknown): value is ControlResult {
  return (
    isRecord(value) &&
    isRecord(value.request) &&
    typeof value.request.id === "string" &&
    typeof value.request.seq === "number" &&
    isRecord(value.response) &&
    isRecord(value.response.body) &&
    typeof value.response.body.kind === "string"
  );
}

function toControlOutcome(value: unknown): unknown {
  if (isRecord(value) && typeof value.kind === "string") {
    return value;
  }
  if (!isControlResult(value)) {
    return value;
  }
  const { request, response } = value;
  const at = { request, response, seq: request.seq, requestId: request.id };
  if (response.body.kind === "rejected") {
    const { failure } = response.body;
    return {
      kind: "rejected",
      code: response.body.code,
      reason: response.body.reason,
      ...(failure === undefined ? {} : { failure }),
      ...at,
    } satisfies ControlOutcome;
  }
  if (response.body.kind === "exited" || response.body.kind === "released") {
    return {
      kind: "rejected",
      code:
        response.body.kind === "released"
          ? "session_released"
          : "runtime_exited",
      reason:
        response.body.kind === "released"
          ? "session released; native work may continue"
          : "runtime exited",
      ...at,
    } satisfies ControlOutcome;
  }
  return { kind: "accepted", ...at } satisfies ControlOutcome;
}

function wrapGoalMember(rawGoal: unknown): Record<string, unknown> | undefined {
  if (!isRecord(rawGoal)) {
    return undefined;
  }
  const wrapped: Record<string, unknown> = {};
  for (const name of GOAL_METHODS) {
    const fn: unknown = Reflect.get(rawGoal, name);
    if (typeof fn === "function") {
      wrapped[name] = async (...args: unknown[]): Promise<unknown> =>
        toControlOutcome(await Reflect.apply(fn, rawGoal, args));
    }
  }
  return Object.keys(wrapped).length === 0 ? undefined : wrapped;
}

function withoutCompact(
  adapterSession: PluginAdapterSession,
): Parameters<typeof sealSession>[0] {
  const prompt = adapterSession.prompt.bind(adapterSession);
  const steer = adapterSession.steer?.bind(adapterSession);
  const queue = adapterSession.queue.bind(adapterSession);
  const withdraw = adapterSession.withdraw?.bind(adapterSession);
  const stopTask = adapterSession.stopTask?.bind(adapterSession);
  const configure = adapterSession.configure?.bind(adapterSession);
  const abort = adapterSession.abort.bind(adapterSession);
  const rawEvents = adapterSession.rawEvents.bind(adapterSession);
  const records = adapterSession.records.bind(adapterSession);
  const graph = adapterSession.graph.bind(adapterSession);
  const nativeSessionFile =
    adapterSession.nativeSessionFile?.bind(adapterSession);
  const resources = adapterSession.resources?.bind(adapterSession);
  const lastModelRequest =
    adapterSession.lastModelRequest?.bind(adapterSession);
  const contextBreakdown =
    adapterSession.contextBreakdown?.bind(adapterSession);
  const answerQuestion = adapterSession.answerQuestion?.bind(adapterSession);
  const answerApproval = adapterSession.answerApproval?.bind(adapterSession);
  const dispose = adapterSession.dispose.bind(adapterSession);
  return {
    id: adapterSession.id,
    capabilities: adapterSession.capabilities,
    ...(adapterSession.goal === undefined ? {} : { goal: adapterSession.goal }),
    ...(answerQuestion === undefined ? {} : { answerQuestion }),
    ...(answerApproval === undefined ? {} : { answerApproval }),
    prompt,
    ...(steer === undefined ? {} : { steer }),
    queue,
    ...(withdraw === undefined ? {} : { withdraw }),
    ...(stopTask === undefined ? {} : { stopTask }),
    ...(configure === undefined ? {} : { configure }),
    abort,
    rawEvents,
    records,
    graph,
    ...(nativeSessionFile === undefined ? {} : { nativeSessionFile }),
    ...(resources === undefined ? {} : { resources }),
    ...(lastModelRequest === undefined ? {} : { lastModelRequest }),
    ...(contextBreakdown === undefined ? {} : { contextBreakdown }),
    dispose,
  };
}

const sealPluginSession = (
  adapterSession: PluginAdapterSession,
): ReturnType<typeof sealSession> => {
  const sealed = sealSession(withoutCompact(adapterSession));
  const extras: Record<string, unknown> = {};
  for (const key of OPTIONAL_SESSION_METHODS) {
    if (key in adapterSession && !(key in sealed)) {
      const member: unknown = Reflect.get(adapterSession, key);
      if (typeof member === "function") {
        extras[key] = member.bind(adapterSession);
      }
    }
  }
  if ("compact" in adapterSession) {
    const compactFn: unknown = Reflect.get(adapterSession, "compact");
    if (typeof compactFn === "function") {
      extras.compact = async (...args: unknown[]): Promise<unknown> =>
        toControlOutcome(await Reflect.apply(compactFn, adapterSession, args));
    }
  }
  if ("goal" in adapterSession && !("goal" in sealed)) {
    const goal = wrapGoalMember(Reflect.get(adapterSession, "goal"));
    if (goal !== undefined) {
      extras.goal = goal;
    }
  }
  return Object.keys(extras).length === 0 ? sealed : { ...sealed, ...extras };
};

export function createRuntimePluginContext(): RuntimePluginContext {
  const runtimes: RuntimePluginNamespace = {
    defineRuntime,
    UnsupportedOptionError,
    createRuntimeRegistry,
    utcInstantFromDate,
  };
  const kernel: RuntimeKernelNamespace = {
    createSessionKernel,
    sealSession: sealPluginSession,
    withdrawHeld,
  };
  return { runtimes, oar: runtimes, kernel };
}

function isRuntime(value: unknown): value is Runtime {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "session" in value &&
    typeof value.session === "function"
  );
}

/**
 * Loads a CommonJS `--with-runtimes` module and invokes its exported factory with Yuki's
 * zero-OAR runtime and session-kernel helpers.
 */
export async function loadExtraRuntimes(
  specifier: string,
  baseUrl: string,
): Promise<readonly Runtime[]> {
  const factory: unknown = createRequire(baseUrl)(specifier);
  if (typeof factory !== "function") {
    throw new TypeError(
      `withRuntimes module ${specifier} must export a factory function`,
    );
  }
  const result: unknown = await Reflect.apply(factory, undefined, [
    createRuntimePluginContext(),
  ]);
  if (!Array.isArray(result)) {
    throw new TypeError(
      `withRuntimes module ${specifier} must return an array of runtimes`,
    );
  }
  const runtimes: Runtime[] = [];
  for (const entry of result) {
    if (!isRuntime(entry)) {
      throw new TypeError(
        `withRuntimes module ${specifier} returned an invalid runtime entry`,
      );
    }
    runtimes.push(entry);
  }
  return runtimes;
}

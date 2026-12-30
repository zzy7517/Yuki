import { createRequire } from "node:module";
import {
  createRuntimeRegistry,
  createSessionKernel,
  defineRuntime,
  sealSession,
  UnsupportedOptionError,
  utcInstantFromDate,
  withdrawHeld,
  type Seat,
} from "@yuki/runtimes";

export type Runtime = Seat["runtime"];

export interface RuntimePluginNamespace {
  readonly defineRuntime: typeof defineRuntime;
  readonly UnsupportedOptionError: typeof UnsupportedOptionError;
  readonly createRuntimeRegistry: typeof createRuntimeRegistry;
  readonly utcInstantFromDate: typeof utcInstantFromDate;
}

export interface RuntimeKernelNamespace {
  readonly createSessionKernel: typeof createSessionKernel;
  readonly sealSession: typeof sealSession;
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

const OPTIONAL_SESSION_MEMBERS = [
  "resources",
  "compact",
  "answerQuestion",
  "answerApproval",
  "goal",
  "lastModelRequest",
] as const;

const sealPluginSession: typeof sealSession = (adapterSession) => {
  const sealed = sealSession(adapterSession);
  const extras: Record<string, unknown> = {};
  for (const key of OPTIONAL_SESSION_MEMBERS) {
    if (key in adapterSession && !(key in sealed)) {
      const member: unknown = Reflect.get(adapterSession, key);
      if (typeof member === "function") {
        extras[key] = member.bind(adapterSession);
      }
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

/*
 * What a process offers: the runtimes it can run, and what it is asked for but cannot.
 *
 * The host and the remote program ask one question and differ by one rule — the remote program's
 * bundle carries no Pi SDK — so the rule lives in `BUILDS` and both answers come from `offered()`.
 * A caller reads `registry` (what it can open), `seats` (what a page is offered, in draw order) or
 * `withheld` (why a runtime some registry has is in neither), and `rows()` for what a page draws.
 *
 * The runtime this repository writes (`cursor-cli.ts`) is beside oar's, in the same registry.
 * Mistral Vibe is not in `defaultRuntimes`: it is oar's community runtime, added here with
 * `createVibeRuntime()` (vibe-acp, no mid-turn steer). This is still the one place both programs ask.
 *
 * The vocabulary is the client's (`AGENT_RUNTIMES`, plus a user's own `acp.*`). This
 * is the one place that knows a runtime missing from that list is invisible on purpose, and it says
 * so once rather than leaving a caller to find `undefined`.
 */
import {
  createRuntimeRegistry,
  defaultRuntimes,
  type Runtime,
} from "@botiverse/oar";
import { createVibeRuntime } from "@botiverse/oar/community";
import { AGENT_RUNTIMES, type AgentRuntimeInfo } from "@eta/client-contracts";
import { cursorRuntime } from "./cursor-cli";

/** What a registry has to answer, as oar's own does: a test's scripted one, or a build's. */
export interface Registry {
  get(id: string): Runtime | undefined;
  list(): readonly Runtime[];
}

/** Which process is asking. The two differ by one rule, and by nothing else. */
export type Build = "host" | "remote";

/**
 * What each build cannot run, in the words a refusal gives it: the host's oar carries Pi, and the
 * remote program's bundle leaves its SDK out (a single file with it is 20 MB), so a session on it
 * there would only fail. One entry is `<id> <reason>`.
 */
const BUILDS: Readonly<Record<Build, Readonly<Record<string, string>>>> = {
  host: {},
  remote: { pi: "is not in this build of the remote program" },
};

/** The ids a page can draw, in the order it draws them: the contract's. */
const DRAWN: readonly string[] = AGENT_RUNTIMES;

/** How long an answer to `rows()` stands before the runtimes are asked again. */
const STANDS_MS = 60_000;

export interface Seat {
  readonly runtime: Runtime;
  /** What a sentence calls it; `RUNTIME_UNNAMED` when its brand only repeats its id. */
  readonly label: string;
}

export type WithheldReason = "not in this build" | "no client can draw it";

/** A runtime a registry has, and this process does not offer, with the sentence for it. */
export interface Withheld {
  readonly why: WithheldReason;
  readonly say: string;
}

export interface Offering {
  readonly build: Build;
  /** What this process can open a session on, in the registry's own order. */
  readonly registry: Registry;
  /** What a page is offered: the drawable ones, in draw order, after which `rows()` follows. */
  readonly seats: ReadonlyMap<string, Seat>;
  /** The registry's runtimes that are not offered, and why: a refusal and an inventory read this. */
  readonly withheld: ReadonlyMap<string, Withheld>;
  /** One row per seat, probed and kept for `STANDS_MS`; `fresh` asks the runtimes again. */
  rows(fresh?: boolean): Promise<readonly AgentRuntimeInfo[]>;
}

export interface OfferOptions {
  /** Which process is asking. Default `host`: the one rule the two builds differ by. */
  build?: Build;
  /** A registry to answer for instead of this build's own: a test's scripted one. */
  registry?: Registry;
  /** Runtimes to add: the file a machine was started with (`--with-runtimes`). */
  extra?: readonly Runtime[];
  warn?: (message: string) => void;
  now?: () => number;
}

/**
 * What this process offers. Construction is where a duplicate id is found (oar's registry refuses
 * one), so a user's file that redefines a runtime fails at start, not at the first session.
 */
export function offered(options: OfferOptions = {}): Offering {
  const build = options.build ?? "host";
  const lacks = BUILDS[build];
  const warn = options.warn ?? (() => undefined);
  const extra = options.extra ?? [];
  const own = defaultRuntimes
    .list()
    .filter((runtime) => lacks[runtime.id] === undefined);
  const registry: Registry =
    options.registry ??
    createRuntimeRegistry([
      ...own,
      cursorRuntime,
      createVibeRuntime(),
      ...extra,
    ]);
  const runtimes =
    options.registry === undefined
      ? registry.list()
      : [...registry.list(), ...extra];

  const byId = new Map(runtimes.map((runtime) => [runtime.id, runtime]));
  const seats = new Map<string, Seat>();
  for (const id of DRAWN) {
    const runtime = byId.get(id);
    if (runtime !== undefined) seats.set(id, seatOf(runtime));
  }
  // A user's own agent (an `acp.` one, or one their file adds) is drawn by the name it was given,
  // after the built ones, in the order it arrived.
  for (const runtime of runtimes) {
    if (seats.has(runtime.id) || !runtime.id.startsWith("acp.")) continue;
    seats.set(runtime.id, seatOf(runtime));
  }

  const withheld = new Map<string, Withheld>();
  for (const [id, reason] of Object.entries(lacks)) {
    if (byId.has(id)) continue;
    withheld.set(id, { why: "not in this build", say: `${id} ${reason}` });
  }
  for (const runtime of runtimes) {
    if (seats.has(runtime.id) || withheld.has(runtime.id)) continue;
    withheld.set(runtime.id, {
      why: "no client can draw it",
      say: `${runtime.id} is on this machine, but no client can draw it`,
    });
  }

  // What a page draws: a seat, and every id it can draw that this process has no runtime for — a
  // registry handed in (a test's) holds one runtime, and a page still lists the rest as missing.
  // An id this build withholds is not drawn: the page is told why instead (`withheld`).
  const drawn: readonly { id: string; runtime: Runtime | undefined }[] = [
    ...DRAWN.map((id) => ({ id, runtime: seats.get(id)?.runtime })),
    ...[...seats]
      .filter(([id]) => !DRAWN.includes(id))
      .map(([id, seat]) => ({ id, runtime: seat.runtime })),
  ].filter((entry) => withheld.has(entry.id) === false);

  const now = options.now ?? Date.now;
  let cached: { at: number; rows: readonly AgentRuntimeInfo[] } | undefined;
  let probing: Promise<readonly AgentRuntimeInfo[]> | undefined;
  const rows = (fresh = false): Promise<readonly AgentRuntimeInfo[]> => {
    if (!fresh && cached !== undefined && now() - cached.at < STANDS_MS)
      return Promise.resolve(cached.rows);
    // Two pages asking at once start one round of probes, not two.
    probing ??= (async () => {
      try {
        const probed: AgentRuntimeInfo[] = [];
        for (const entry of drawn)
          probed.push(
            entry.runtime === undefined
              ? missing(entry.id, entry.id)
              : await rowOf(entry.runtime, warn),
          );
        cached = { at: now(), rows: probed };
        return probed;
      } finally {
        probing = undefined;
      }
    })();
    return probing;
  };

  return { build, registry, seats, withheld, rows };
}

/**
 * The effort a runtime is asked for at a thinking level: the level itself where the model takes it,
 * `minimal` falling back to `low`. `off` is the runtime's `none` (or `off`) where the model lists
 * one; otherwise `off` (and a level the model lacks) asks for nothing, and the runtime runs its own
 * default. `efforts` is what the runtime lists for the model, or undefined when that is not known,
 * and then the level is passed on as asked.
 *
 * Ported from eta's `packages/eta-runtime-oar/src/models.ts` (MIT; see VENDORED.md).
 */
export function effortFor(
  level: string | null,
  efforts: readonly string[] | undefined,
): string | undefined {
  if (level === null) return undefined;
  if (level === "off")
    return ["none", "off"].find((word) => efforts?.includes(word) === true);
  if (efforts === undefined) return level;
  if (efforts.includes(level)) return level;
  if (level === "minimal" && efforts.includes("low")) return "low";
  return undefined;
}

/** The effort levels a model of a runtime takes, from the rows a page draws; undefined if unknown. */
export async function effortsFor(
  offering: Offering,
  runtimeId: string,
  model: string | null,
): Promise<readonly string[] | undefined> {
  if (model === null) return undefined;
  const listed = (await offering.rows())
    .find((info) => info.id === runtimeId)
    ?.models.find((entry) => entry.id === model);
  return listed === undefined || listed.effortsUnknown === true
    ? undefined
    : listed.efforts;
}

/**
 * What a runtime is called in a sentence when nothing gives it a name: a runtime of a test's, or one
 * another machine lists under an id no registry here knows. Not the id itself, which a person
 * reading a timeline would not know.
 */
export const RUNTIME_UNNAMED = "its runtime";

/** A runtime a page draws as not installed: one this process has no registry entry for. */
function missing(id: string, label: string): AgentRuntimeInfo {
  return {
    id: id as AgentRuntimeInfo["id"],
    label,
    status: "missing",
    models: [],
  };
}

function seatOf(runtime: Runtime): Seat {
  const name = runtime.brand?.name;
  return {
    runtime,
    label: name === undefined || name === runtime.id ? RUNTIME_UNNAMED : name,
  };
}

/**
 * One runtime as a page draws it. Its `label` is the name it was registered under, id and all,
 * because a list is the place an unknown name is worth saying — a sentence says `RUNTIME_UNNAMED`
 * instead (`seatOf`). Asking a runtime of another machine is what it declares itself, read after
 * its installation is asked for.
 */
export async function rowOf(
  runtime: Runtime,
  warn: (message: string) => void,
): Promise<AgentRuntimeInfo> {
  const id = runtime.id as AgentRuntimeInfo["id"];
  const label = (): string => runtime.brand?.name ?? id;
  let installation;
  try {
    installation = await runtime.installation?.();
  } catch (error) {
    const detail = messageOf(error);
    warn(`runtime ${id}: asking whether it is installed failed: ${detail}`);
    return { id, label: label(), status: "error", detail, models: [] };
  }
  if (installation === undefined)
    return {
      id,
      label: label(),
      status: "error",
      detail: "this runtime cannot be looked for",
      models: [],
    };
  if (installation.kind === "not_found")
    return { id, label: label(), status: "missing", models: [] };
  if (installation.kind !== "available")
    return {
      id,
      label: label(),
      status: "error",
      detail: installation.reason,
      models: [],
    };
  const info: AgentRuntimeInfo = {
    id,
    label: label(),
    status: "available",
    ...(installation.via === "executable" && installation.version !== undefined
      ? { version: installation.version }
      : {}),
    models: [],
  };
  if (runtime.listModels === undefined) return info;
  try {
    const listed = await runtime.listModels(installation);
    if (listed.kind === "ok") {
      info.models = listed.models.map((model) => ({
        id: model.id,
        name: model.displayName ?? model.id,
        default: model.default === true,
        efforts: [...(model.effortLevels ?? [])],
        ...(model.effortUnavailableReason === undefined
          ? {}
          : { effortsUnknown: true }),
      }));
    } else if (listed.kind === "unauthenticated") {
      info.status = "unauthenticated";
      if (listed.detail !== undefined) info.detail = listed.detail;
    } else {
      info.detail = listed.reason;
    }
  } catch (error) {
    const detail = messageOf(error);
    warn(`runtime ${id}: listing its models failed: ${detail}`);
    info.detail = detail;
  }
  return info;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

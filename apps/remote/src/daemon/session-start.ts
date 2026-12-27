import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Session } from "@botiverse/oar";
import type { RustSessionActivation } from "@yuki/client-contracts";
import {
  ErrorCode,
  type SessionAlreadyExistsData,
  type SessionOpening,
  type ReplyOf,
} from "@yuki/remote-protocol";
import {
  isLeaderLaunch,
  isValidProfileId,
  SessionWork,
  YUKI_MCP_BRIDGE_NAME,
} from "@yuki/runtimes";
import type { Client, DaemonState, Entry } from "./daemon-state";
import type { Delivery } from "./session-delivery";
import type { McpBridges } from "./mcp-bridges";
import { Refused, remoteError } from "./errors";
import { Ring } from "./records";
import { text } from "./rpc";
import {
  trackPendingRequest,
  type SessionLifecycle,
} from "./session-lifecycle";
import {
  prepareSession,
  type SessionPreparation,
  type SessionPlan,
} from "./session-options";
import { membersOf } from "./session-rpc";
import type { DaemonInstance } from "./daemon-instance";

interface StartDeps {
  instance: DaemonInstance;
  machine: SessionPreparation["machine"];
  state: DaemonState;
  delivery: Pick<Delivery, "notify">;
  bridges: Pick<McpBridges, "register" | "lostPending" | "endSession">;
  observe: SessionLifecycle["observe"];
}

interface Started {
  sessionId: string;
  targetSeq: number;
  reply: () => ReplyOf<"session.start">;
}

interface OpenSession {
  session: Session;
  rust: RustSessionActivation;
  began: number;
  bridgeIds: string[];
  plan: SessionPlan;
}

function sessionRing(deps: StartDeps, sessionId: string): Ring {
  const {
    instance: { log, retainBytes, journalBytes, at },
    state: { hostClients },
    delivery: { notify },
  } = deps;
  // Runtime IDs are opaque and can collide after path normalization. The directory
  // belongs to this one ring; only its live instance will ever read it.
  return new Ring(
    retainBytes,
    (seq, bytes, record) => {
      const info = { sessionId, seq, bytes, kind: record.kind };
      log(
        "session",
        "a record too large for the connection was left out",
        info,
      );
      for (const host of hostClients()) {
        if (host.attached.has(sessionId)) {
          notify(host, "session.record_left_out", info);
        }
      }
    },
    journalBytes > 0
      ? { dir: join(at.journal, randomUUID()), maxBytes: journalBytes }
      : undefined,
  );
}

function publish(
  deps: StartDeps,
  client: Client,
  params: SessionOpening,
  opened: OpenSession,
): Started {
  const {
    instance: { log },
    state,
    observe,
  } = deps;
  const { entries } = state;
  const {
    hostId,
    runtimeId,
    options: given = { cwd: process.cwd() },
    mcp = [],
  } = params;
  const {
    session,
    rust: rustActivation,
    began,
    bridgeIds,
    plan: { profile: requestedProfile, closeLocalMcp },
  } = opened;
  const previous = entries.get(session.id);
  if (previous && !previous.dead) {
    throw new Refused(
      ErrorCode.already_exists,
      "The runtime returned a session id that is still active.",
    );
  }
  const initial = session.records();
  const ring = sessionRing(deps, session.id);
  const work = new SessionWork(runtimeId);
  const entry: Entry = {
    work,
    restricted: isLeaderLaunch(given),
    additionalDirectories: given.additionalDirectories ?? [],
    rustSignature:
      typeof params.rustSignature === "string" ? params.rustSignature : "off",
    profileId:
      requestedProfile?.id ??
      (typeof params.profileId === "string" &&
      isValidProfileId(params.profileId)
        ? params.profileId
        : null),
    gaps: new WeakMap(),
    sessionId: session.id,
    hostId,
    runtimeId,
    session,
    startedAt: began,
    cwd: typeof given.cwd === "string" ? given.cwd : null,
    ops: new Map(),
    bridges: bridgeIds,
    closeLocalMcp,
    ring,
    pendingRequests: new Map(),
    dead: false,
    diedAt: null,
    reason: null,
    unsubscribe: () => undefined,
    quietSince: null,
    lettingGo: false,
    readTo: -1,
  };

  try {
    for (const record of initial) {
      work.seeRecord(record);
      ring.push(record);
      trackPendingRequest(entry, record);
    }
    observe(entry);
  } catch (error) {
    ring.forget();
    throw error;
  }
  previous?.ring.forget();
  entries.set(entry.sessionId, entry);
  client.attached.set(entry.sessionId, -1);
  log("session", "opened", {
    sessionId: entry.sessionId,
    hostId,
    runtimeId,
    ms: Date.now() - began,
    records: ring.length,
    bridges: mcp.map((each) => each.name),
  });
  state.idleSince = null;
  const targetSeq = ring.lastSeq;
  return {
    sessionId: entry.sessionId,
    targetSeq,
    reply: () => {
      return {
        sessionId: entry.sessionId,
        hostId,
        runtimeId,
        capabilities: session.capabilities,
        placement: session.placement,
        members: membersOf(entry),
        lastSeq: entry.ring.lastSeq,
        rustAcceleration: rustActivation,
      };
    },
  };
}

async function open(
  deps: StartDeps,
  client: Client,
  params: SessionOpening,
  plan: SessionPlan,
): Promise<Started> {
  const {
    bridges,
    instance: { log },
    state,
  } = deps;
  const {
    hostId,
    runtimeId,
    options: given = { cwd: process.cwd() },
    mcp = [],
  } = params;
  const bridgeIds = bridges.register(hostId, client, mcp);
  const began = Date.now();
  let session: Session | undefined;
  try {
    if (state.stopping) {
      throw new Refused(ErrorCode.busy, "Daemon is stopping.");
    }
    const launched = await plan.open();
    session = launched.session;
    if (state.stopping) {
      throw new Refused(ErrorCode.busy, "Daemon is stopping.");
    }
    // Antigravity can report a successful resume after abandoning MCP preload.
    // Only reject before publishing any records, when no prompt has been sent.
    if (
      runtimeId === "antigravity" &&
      isLeaderLaunch(given) &&
      bridges.lostPending(bridgeIds, YUKI_MCP_BRIDGE_NAME)
    ) {
      throw new Refused(
        ErrorCode.leader_mcp_preload,
        "Antigravity lost the Yuki MCP connection during startup. The message was not sent.",
      );
    }

    return publish(deps, client, params, {
      ...launched,
      bridgeIds,
      began,
      plan,
    });
  } catch (error) {
    // The launcher owns everything until the ring and observer are both published.
    let shaped = error instanceof Refused ? error.shape : remoteError(error);
    try {
      await session?.dispose();
    } catch (releaseError) {
      // The host may retry leader_mcp_preload only after a confirmed release.
      shaped = remoteError(releaseError);
    }
    bridges.endSession(bridgeIds);
    log("session", "open failed", {
      hostId,
      runtimeId,
      ms: Date.now() - began,
      error: shaped.data,
      message: shaped.message,
    });
    throw new Refused(shaped.code, shaped.message, shaped.data);
  }
}

/** Reserve host IDs synchronously, before the first call out to a runtime or machine service. */
export function sessionLauncher(
  deps: StartDeps,
): (client: Client, params: SessionOpening) => Promise<Started> {
  const {
    state: { entries },
  } = deps;
  const startingHostIds = new Set<string>();
  return async (client, params) => {
    const hostId = text(params, "hostId");
    text(params, "runtimeId");
    const existing = [...entries.values()].find(
      (entry) => entry.hostId === hostId && !entry.dead,
    );
    if (existing !== undefined) {
      throw new Refused(
        ErrorCode.already_exists,
        `a session for ${hostId} is already open`,
        {
          sessionId: existing.sessionId,
          restricted: existing.restricted,
          runtimeId: existing.runtimeId,
          cwd: existing.cwd,
          ...(existing.profileId === null
            ? {}
            : { profileId: existing.profileId }),
        } satisfies SessionAlreadyExistsData,
      );
    }
    if (startingHostIds.has(hostId)) {
      throw new Refused(
        ErrorCode.already_exists,
        `a session for ${hostId} is already starting`,
      );
    }
    startingHostIds.add(hostId);
    try {
      const plan = await prepareSession({
        params,
        instance: deps.instance,
        machine: deps.machine,
      });
      try {
        return await open(deps, client, params, plan);
      } catch (error) {
        await plan.closeLocalMcp?.().catch(() => undefined);
        throw error;
      }
    } finally {
      startingHostIds.delete(hostId);
    }
  };
}

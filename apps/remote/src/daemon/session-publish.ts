import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { SessionOpening, ReplyOf } from "@yuki/remote-protocol";
import { isLeaderLaunch, isValidProfileId, SessionWork } from "@yuki/runtimes";
import type { DaemonRuntime } from "./daemon-lifecycle";
import type { Client, Entry } from "./daemon-state";
import { Ring } from "./records";
import { trackPendingRequest } from "./session-lifecycle";
import type { Opened, SessionPlan } from "./session-options";
import { membersOf } from "./session-rpc";

export interface Started {
  sessionId: string;
  targetSeq: number;
  reply: () => ReplyOf<"session.start">;
}

interface OpenSession extends Opened {
  began: number;
  bridgeIds: string[];
  plan: SessionPlan;
}

function sessionRing(deps: DaemonRuntime, sessionId: string): Ring {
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

export function publish(
  deps: DaemonRuntime,
  client: Client,
  params: SessionOpening,
  opened: OpenSession,
): Started {
  const {
    instance: { log },
    state,
    sessions: { observe },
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
    unsubscribe: () => {},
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
    reply: () => ({
      sessionId: entry.sessionId,
      hostId,
      runtimeId,
      capabilities: session.capabilities,
      placement: session.placement,
      members: membersOf(entry),
      lastSeq: entry.ring.lastSeq,
      rustAcceleration: rustActivation,
    }),
  };
}

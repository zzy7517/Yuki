import type { McpServer, Runtime, Session } from "./runtime-contracts";
import type { SessionMcp } from "@yuki/machine-library/mcp/session";
import { promptEvents } from "./prompt-events";
import type { RemoteRuntimes, Taken } from "../ssh/runtimes";
import { messageOf } from "@yuki/host-core/store";
import type { SessionStore, SessionRecord } from "./store";
import type { SessionTools, LiveStart } from "./live";
import { declaredImages, sessionImages } from "./launch";

/**
 * Whether a turn of the session's own ended in what its stream says after `seq`: one that went
 * on while nobody read it, and is over now. A subagent's steps say nothing of the turn itself.
 * Synchronous, and nothing is left subscribed.
 */
function turnEndedIn(
  session: Session,
  seq: number | null,
  runtime: string,
): boolean {
  let ended = false;
  const off = promptEvents(
    session,
    runtime,
    (event) => {
      if (event.agentPath.length > 0 || event.sessionId !== session.id) {
        return;
      }
      if (event.kind === "turn_ended") {
        ended = true;
      }
    },
    // What the machine keeps after that record: replayed at the subscribing, and synchronous.
    { sessionId: session.id, afterSeq: seq ?? -1 },
  );
  off();
  return ended;
}
export interface ResumeOptions {
  tools: SessionTools | undefined;
  taskRunId: string | null | undefined;
  observing: boolean;
  browserServer: McpServer | undefined;
}

/** Resume a daemon-owned session without launching a second process. */
export async function resumeStream(
  record: SessionRecord,
  remote: {
    get: (id: string) => Runtime | undefined;
    servedOf: RemoteRuntimes["servedOf"];
    resume: RemoteRuntimes["resume"];
  },
  policy: {
    records: SessionStore;
    mcp: SessionMcp | undefined;
    closing: () => boolean;
    isLeader: () => boolean;
    bugReview: () => boolean;
    reconcile: (session: Session) => Promise<void>;
    stopped: () => void;
  },
  { tools, taskRunId, observing, browserServer }: ResumeOptions,
): Promise<
  { gone: true; why: string } | { closed: string | undefined; start: LiveStart }
> {
  if (record.nativeId === null) {
    return { gone: true, why: "the session is not on a daemon machine" };
  }
  const runtime = remote.get(record.runtime);
  if (runtime === undefined) {
    return {
      gone: true,
      why: `${record.runtime} is not a runtime that machine has`,
    };
  }
  let taken: Taken;
  const named = new Map<
    string,
    { url: string; headers: Readonly<Record<string, string>> }
  >();
  const primaryServer = tools?.server;
  const yukiServed =
    primaryServer === undefined ? undefined : remote.servedOf(primaryServer);
  if (primaryServer !== undefined && yukiServed !== undefined) {
    named.set(primaryServer.name, yukiServed);
  }
  if (!policy.isLeader() && browserServer !== undefined) {
    const served = remote.servedOf(browserServer);
    if (served !== undefined) {
      named.set(browserServer.name, served);
    }
  }
  for (const server of policy.isLeader() || policy.bugReview()
    ? []
    : (policy.mcp?.serversFor(record.agentId, record.runtime) ?? [])) {
    if (!("type" in server)) {
      continue;
    }
    const served = remote.servedOf(server);
    if (served !== undefined) {
      named.set(server.name, served);
    }
  }
  try {
    taken = await remote.resume(
      record.nativeId,
      yukiServed,
      named.size === 0 ? undefined : named,
    );
  } catch (error) {
    return { gone: true, why: messageOf(error) };
  }
  const over = taken.reason ?? "the session is over on the machine";
  if (
    policy.closing() ||
    policy.records.get(record.id)?.nativeId !== record.nativeId
  ) {
    return { gone: true, why: "the owner of the session changed" };
  }
  const ringLastSeq = taken.session.records().at(-1)?.seq ?? -1;
  policy.records.checkRemoteCursor(record, ringLastSeq);
  const ended =
    !observing && turnEndedIn(taken.session, record.remoteSeq, record.runtime);
  if (!observing && !ended && !taken.underWay) {
    await policy.reconcile(taken.session);
  }
  if (
    policy.closing() ||
    policy.records.get(record.id)?.nativeId !== record.nativeId
  ) {
    return { gone: true, why: "the owner of the session changed" };
  }
  if (taken.dead && !ended) {
    policy.stopped();
    return { gone: true, why: over };
  }
  return {
    closed: taken.dead ? over : undefined,
    start: {
      session: taken.session,
      nativeWorkPrefix: taken.nativeWorkPrefix,
      replayFromSeq: taken.replayFromSeq,
      directories: taken.additionalDirectories,
      rustSignature: taken.rustSignature,
      profileId: taken.profileId ?? null,
      leader: policy.isLeader(),
      resumed: true,
      instructed: true,
      skipBefore: record.remoteSeq ?? -1,
      // The turn is begun before the replay, as one still going there is, so that what it said
      // from where the transcript stood is folded into it and not passed over.
      underWay: !observing && (taken.underWay || ended),
      taskRunId: taskRunId ?? null,
      pendingRequests: taken.pendingRequests,
      tools,
      images: sessionImages(taken.session, declaredImages(runtime)),
    },
  };
}

// Per-daemon state shared by the transport, session handlers and resource monitor.
import type { ReplyOf } from "@yuki/remote-protocol";
import type { Seat, SessionWork } from "@yuki/runtimes";
import type { Socket } from "node:net";
import type { RefusalShape } from "./errors";
import type { Ring } from "./records";
import type { Writer } from "./writer";

export type DaemonSession = Awaited<ReturnType<Seat["runtime"]["session"]>>;
export type DaemonRawEvent = ReturnType<DaemonSession["records"]>[number];

export interface Entry {
  readonly work: SessionWork;
  readonly additionalDirectories: readonly string[];
  readonly rustSignature: string;
  readonly profileId: string | null;
  readonly restricted: boolean;
  /** A missing record invalidates replies for this reader until its next attach. */
  readonly gaps: WeakMap<Client, RefusalShape>;
  readonly sessionId: string;
  readonly hostId: string;
  readonly runtimeId: string;
  readonly session: DaemonSession;
  readonly startedAt: number;
  /** The directory it was asked to work in (the host's `options.cwd`), for `daemon.status`. */
  readonly cwd: string | null;
  readonly ops: Map<
    string,
    { fingerprint: string; result: ReplyOf<"session.control"> }
  >;
  /** The bridges the host asked for it (`mcp` of its `session.start`): the session's, closed with it. */
  readonly bridges: readonly string[];
  /** Per-session local credential-free stdio socket bridges for remote library MCP servers. */
  closeLocalMcp: (() => Promise<void>) | undefined;
  readonly ring: Ring;
  /** Unresolved `toApp` interactive requests (user questions / approvals) waiting for a host answer. */
  readonly pendingRequests: Map<string, DaemonRawEvent>;
  dead: boolean;
  diedAt: number | null;
  reason: string | null;
  unsubscribe: () => void;
  /** Since when it has been open with nothing under way and no host connected; null when it is not so now. */
  quietSince: number | null;
  /** Being let go by the daemon: not to be let go twice. */
  lettingGo: boolean;
  /** The last record a host was sent, or said it had read; what comes after it no host has read. */
  readTo: number;
}

interface Deferred {
  readonly sessionId: string;
  readonly targetSeq: number;
  readonly run: (gap?: RefusalShape) => void;
}

export interface Client {
  scheduleScope?: string;
  readonly id: number;
  kind: "host" | "shim";
  pid?: number;
  ppid?: number;
  readonly socket: Socket;
  readonly writer: Writer;
  /** sessionId to the last record seq sent. */
  readonly attached: Map<string, number>;
  readonly deferred: Deferred[];
  readonly bridges: Set<string>;
  readonly places: Set<string>;
  sentRecords: number;
  acked: number;
  closed: boolean;
  readonly connectedAt: number;
  framesIn: number;
  bytesIn: number;
}

export type DaemonLog = (
  scope: string,
  message: string,
  extra?: Record<string, unknown>,
) => void;
export type Shutdown = (why: string, force: boolean) => void;

export const underWay = (entry: Entry): boolean =>
  entry.work.busy(entry.session);
export const unread = (entry: Entry): boolean =>
  entry.readTo < entry.ring.lastSeq;

/** All streams and connections for one process. Session and client identities survive across RPC handlers. */
export class DaemonState {
  readonly entries = new Map<string, Entry>();
  readonly clients = new Set<Client>();
  idleSince: number | null = null;
  startingOrControlling = 0;
  stopping = false;

  readonly hostClients = (): Client[] =>
    [...this.clients].filter(
      (client) => client.kind === "host" && !client.closed,
    );

  readonly liveSessions = (): Entry[] =>
    [...this.entries.values()].filter((entry) => !entry.dead);

  /** A host joining or leaving resets both daemon and unattended-session timers. */
  countAnew(): void {
    this.idleSince = null;
    for (const entry of this.entries.values()) {
      entry.quietSince = null;
    }
  }
}

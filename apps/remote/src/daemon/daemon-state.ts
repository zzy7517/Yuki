// Per-daemon state shared by the transport, session handlers and resource monitor.
import type { RawEvent, Session } from "@botiverse/oar";
import type { ReplyOf } from "@yuki/remote-protocol";
import type { SessionWork } from "@yuki/runtimes";
import type { Socket } from "node:net";
import type { RefusalShape } from "./errors";
import type { Ring } from "./records";
import type { Writer } from "./writer";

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
  readonly session: Session;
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
  readonly pendingRequests: Map<string, RawEvent>;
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

interface HeldMcp {
  readonly data: string;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly why: "disconnected" | "offline";
}

export interface Bridge {
  readonly bridgeId: string;
  readonly name: string;
  readonly hostId: string;
  owner: Client | null;
  shim: Client | null;
  /** The latest shim went away before its host answered. An ordinary completed probe is fine. */
  lostPending: boolean;
  /** True once the current owner has registered its local bridge handlers and is ready to receive traffic. */
  claimed: boolean;
  /** Timestamp when the host disconnected; bounds the grace hold window across sequential calls. */
  disconnectedAt: number | null;
  /** Request ids forwarded to the host, mapped to their raw JSON-RPC line so they can be replayed if the host drops mid-call. */
  readonly pending: Map<number | string, string>;
  /** Requests held during the reconnect grace window (`mcpHoldMs`) waiting for a host to return. */
  readonly held: Map<number | string, HeldMcp>;
  /** Notifications (no JSON-RPC id) queued while the host is away. */
  readonly heldNotifications: string[];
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

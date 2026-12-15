import type { PromptImage } from "./operations";
import type { MachinePlaceOp } from "./places/types";
import type { ProcessStep, ToolActivity } from "./product";

/**
 * The link between the primary and a machine that runs the daemon.
 *
 * One outbound WebSocket, dialed by the daemon, carrying three kinds of traffic in a JSON
 * envelope:
 *
 * - `pipe`: the eta wire protocol. The daemon is a pipe server (it hosts the sessions that run on
 *   its machine) and the primary is its client, so frames go primary to daemon as client frames
 *   (call, subscribe, unsubscribe) and daemon to primary as server frames (hello, reply, state,
 *   event, error). Nothing here knows what those frames say.
 * - `svc`: calls the other way round, which the primary answers. The daemon has no provider keys,
 *   no database and no product plugins, so it asks the primary to generate with a model, to run
 *   a product tool, and to hear about a question. A call has an id, may stream events back, may
 *   be cancelled, and is never replayed: a call cut by a lost link fails as an unknown outcome.
 * - `ctl`: the link itself: who you are talking to, whether the machine has been approved, and
 *   heartbeats.
 *
 * Everything is bounded: a frame, the calls in flight, how long a call may take, how long the
 * other side may be silent.
 */

/**
 * How a daemon was started, which decides whether it can replace itself: only a compiled binary
 * that a service manager brings back up after it exits can.
 */
export type DaemonInstall = "service" | "binary" | "source";

/** What the primary asks of the daemon that may take a while (`svc` calls). */
export interface DaemonServiceParams {
  skillFiles: import("./skill-files").SkillFileRequest;
  /** Give the session some words as its next run and wait until it is quiet. */
  run: {
    session: string;
    text: string;
    images?: PromptImage[];
    /** Stream low-frequency liveness events back while the run is in flight. */
    activity?: boolean;
  };
  /** Run a script on the machine, the way the SSH transport does. */
  exec: { script: string; inputBase64?: string; timeoutMs?: number };
  /**
   * Replace yourself with this build: fetch it, check it is
   * these bytes and that it runs and says this version, swap it in keeping the old one, and exit
   * for the service manager to start the new one. A daemon that cannot (not a service, not a
   * compiled binary) refuses.
   */
  upgrade: { version: string; sha256: string };
  /** The external agent runtimes this machine has, with their models; `fresh` asks them again. */
  runtimes: { fresh?: boolean };
  /** One of this machine's runtimes' sign-in and plan usage, as it reports them. */
  runtimeAccount: { runtime: string };
  /**
   * Answer a question about this machine's directories with `@eta/places`, the code the primary
   * runs for its own. A clone streams its progress as events and stops when the call is cancelled.
   */
  places: MachinePlaceOp;
}

export interface RunOutcome {
  status: "completed" | "aborted" | "failed";
  error?: string;
  /** The provider or host's classified failure, when the run had one. */
  failure?: RunFailureView | undefined;
  text: string;
  thinking: string;
  /** The tool calls the run made, shortened for the reply's row; absent when there were none. */
  activity?: ToolActivity[];
  /** Its thoughts, words and calls in order; absent from a daemon too old to say. */
  process?: ProcessStep[];
  /**
   * What each assistant message of the run used, as its transcript tells it: only for a session on
   * an external runtime (Claude Code, Codex, an ACP agent), whose requests never pass through the
   * host's model layer. A session on eta's own loop is counted there instead, so it leaves this
   * out, and so does a daemon too old to say.
   */
  usage?: RunMessageUsage[];
}

/** One assistant message's tokens, as its runtime reported them. */
interface RunMessageUsage {
  /** When the message was written. */
  at: number;
  provider: string;
  /** The model that answered, as the runtime reported it (not the one asked for). */
  model: string;
  /** Null when the runtime reported no tokens for it: not a count of zero. */
  tokens: TokenCounts | null;
}

/** Tokens, split the way eta counts them: cache reads and writes beside `input`, not in it. */
interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** A subset of `output`; absent when the runtime gives no reasoning breakdown. */
  reasoning?: number;
}

interface RunFailureView {
  code: string;
  provider?: string | undefined;
  modelId?: string | undefined;
  httpStatus?: number | undefined;
  providerMessage?: string | undefined;
  attempt: number;
  retryable: boolean;
  remedy?: string | undefined;
}

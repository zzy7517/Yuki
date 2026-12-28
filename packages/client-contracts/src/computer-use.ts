/**
 * Computer use: the host's own engine for letting an agent operate the apps of the Mac it runs
 * on. The host declares `computerUse.*` only where its helper can run, so a client draws the page
 * and its switches only on such a host (`hello.ops`, never the client's own platform).
 *
 * Two rules live in these shapes.
 *
 * - Loosening needs a person. Turning the feature on, switching to `auto` and resuming carry
 *   `proof`: a short code the person reads on screen and types back. No tool of the agent's
 *   shows it, and the native app is never a target the helper may look at. That holds only for
 *   a client of its own: a web client is a page in a browser, which may be on the very Mac the
 *   helper captures, so only a native client that is not a phone offers to loosen anything.
 * - Tightening never does. Anyone may refuse, pause, switch off or revoke an app.
 */

/** The actions of the `computerUse` target. */
export const COMPUTER_USE_ACTIONS = [
  "status",
  "requestPermission",
  "setEnabled",
  "setApproval",
  "revokeApp",
  "pause",
  "resume",
] as const;

/**
 * Whether the user is asked before the agent operates an app it has not been allowed to.
 * `auto` skips the question; the forbidden list and the pause still hold.
 */
export type ComputerUseApproval = "ask" | "auto";

/**
 * What the host knows about its helper.
 *
 * - `ok`: it answered the handshake with a protocol this host understands. It exits on its own
 *   after ten idle minutes and is started again when something needs it; the state stays `ok`.
 * - `idle`: it is there and has not been started in this run of the host. Nothing is wrong: the
 *   host starts it when something needs it, and asking for the status is one such thing.
 * - `missing`: this install ships no helper, or it is not where the host expects it.
 * - `mismatch`: the helper speaks a protocol this host cannot talk to (older or newer).
 * - `error`: it would not start, or it keeps failing.
 */
export type ComputerUseHelperState =
  | "ok"
  | "idle"
  | "missing"
  | "mismatch"
  | "error";

/** The two macOS permissions only the helper holds. */
export interface ComputerUsePermissions {
  /** Accessibility: reading an app's element tree and performing its actions. */
  accessibility: boolean;
  /** Screen Recording: capturing one window for the agent. */
  screenRecording: boolean;
}

/** Why nothing can run right now, as a code the client words itself. */
export type ComputerUseProblem =
  | "helper_missing"
  | "helper_mismatch"
  | "helper_error"
  | "accessibility_missing"
  | "screen_recording_missing"
  | "screen_recording_expired";

/**
 * The problem codes a loosening call is refused with when its `proof` is missing or is not the
 * code on screen. A client words them itself; a refusal for any other reason is the host's to say.
 */
export const COMPUTER_USE_PROOF_PROBLEMS = [
  "proof_required",
  "proof_wrong",
] as const;

/** What stopped the engine in its tracks. Only a person pauses it, from the settings page. */
export type ComputerUsePauseReason = "user";

/** What the settings page and the switches read. */
export interface ComputerUseStatus {
  helper: ComputerUseHelperState;
  /** The helper's own version and protocol number; null until it has answered a handshake. */
  helperVersion: string | null;
  helperProtocol: number | null;
  /** The master switch. Off by default; nothing is offered to agents while off. */
  enabled: boolean;
  approval: ComputerUseApproval;
  /** Paused: every action is refused until a person resumes. */
  paused: boolean;
  /** Why it was paused; null while not paused. */
  pausedReason: ComputerUsePauseReason | null;
  /** Null until the host has talked to its helper; `idle` and `missing` say nothing of them. */
  permissions: ComputerUsePermissions | null;
  /**
   * Screen Recording was granted once and macOS now wants the person to confirm it again.
   * macOS 15 asks about once a month; nothing can be captured until they do.
   */
  screenRecordingExpired: boolean;
  /** The first thing standing in the way, in order; null when an agent could be let loose. */
  problem: ComputerUseProblem | null;
  /**
   * Four digits a person reads on screen and types to loosen the rules. The same for as long as
   * the host runs, so every screen showing it agrees; an approval card carries a code of its own
   * (`ComputerUseAsk.proofCode`).
   */
  proofCode: string;
}

/** An app the user allowed the agent to operate with "always allow". */
export interface ComputerUseApp {
  bundleId: string;
  appName: string;
  /** The code-signing identity the approval is bound to; absent for an unsigned or ad-hoc app. */
  signer?: string;
  approvedAt: number;
  lastUsedAt: number | null;
  useCount: number;
}

export interface ComputerUseArgs {
  status: Record<string, never>;
  /** Asks the helper to show the system prompt, or to open the pane that has the switch. */
  requestPermission: { kind: "accessibility" | "screenRecording" };
  /** Turning on needs `proof`; turning off does not. */
  setEnabled: { enabled: boolean; proof?: string };
  /** Switching to `auto` needs `proof`; switching back to `ask` does not. */
  setApproval: { approval: ComputerUseApproval; proof?: string };
  revokeApp: { bundleId: string };
  pause: { reason?: ComputerUsePauseReason };
  /** Needs `proof`. */
  resume: { proof?: string };
}

export interface ComputerUseResults {
  status: ComputerUseStatus;
  requestPermission: ComputerUseStatus;
  setEnabled: ComputerUseStatus;
  setApproval: ComputerUseStatus;
  revokeApp: ComputerUseStatus;
  pause: ComputerUseStatus;
  resume: ComputerUseStatus;
}

/** The sections the host pushes for the `computerUse` target. */
export interface ComputerUseSections {
  status: ComputerUseStatus;
  apps: ComputerUseApp[];
}

/**
 * The three answers to an approval question, as the host lists them in the interaction's
 * `options`, in this order. They are codes, not words: a client words them in its own language,
 * and sends the code back. Which is which must not depend on the host's or the client's wording.
 */
export const COMPUTER_USE_DECISIONS = [
  "allow_once",
  "allow_always",
  "refuse",
] as const;
export type ComputerUseDecision = (typeof COMPUTER_USE_DECISIONS)[number];

/**
 * A question that is really the host asking a person to let the agent operate an app. The
 * agent's tool has already returned by then; the answer is what lets its next call through.
 * The interaction's `options` are `COMPUTER_USE_DECISIONS`; a question with `computerUse` and
 * any other options is not one to answer here.
 */
export interface ComputerUseAsk {
  appName: string;
  bundleId: string;
  /** The app's code-signing identity, so a look-alike does not borrow an approval. */
  signer?: string;
  /** The tool the agent wanted to use first, such as `computer_click`. */
  tool: string;
  /** The code the person types back to allow; refusing needs none. */
  proofCode: string;
}

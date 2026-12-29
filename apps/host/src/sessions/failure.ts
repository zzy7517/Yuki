/*
 * Why a run failed, in a sentence a person can read.
 *
 * oar sorts a failed turn into a class (`FailureClass`) and keeps the runtime's own words beside
 * it. Those words are for whoever looks further — a status, a request id, a path, a stack — and
 * the client keeps such words off the timeline (the client's `services/problem-text.ts`:
 * a failed reply shows what the host wrote only when it is a sentence, never a code or a status;
 * anything else goes to the browser's console). So the reply's row gets one sentence per class,
 * saying what happened and what to do about it, written to be read by that rule: one line, at most
 * 240 characters, no word in capitals that reads as a code, no number of three digits that reads
 * as a status. The runtime's own words go to the host's log and the row's data (`error`).
 *
 * The sentence says what happened, to whom, and what to do, and it never invents a reason the
 * provider did not give.
 */
import type { CredentialProblem, FailureClass } from "@yuki/runtimes";
import type { RunEnd } from "./fold";

/**
 * The runtime could not be opened or could not take the turn: not installed, not signed in, or it failed to start.
 *
 * One with a `cause` wraps what the runtime said after a colon ("… could not open the session: spawn … ENOENT"):
 * those words are for the host's log, not for a timeline. One without is a sentence of the host's own.
 */
export class UnavailableError extends Error {
  readonly code = "unavailable" as const;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "UnavailableError";
  }
}

/**
 * The machine an agent runs on, as a sentence names it when it is not this one (an SSH host's):
 * what the host's list calls it, or "that machine". Null for this machine.
 */
export type Elsewhere = string | null;

/** What names a machine in a sentence: a word, then letters, digits, spaces and the marks of a name; no run of three digits, which reads as a status. */
const READS_AS_A_NAME = /^(?!.*\d{3})[\p{L}][\p{L}\d .'_-]*$/u;

/**
 * An SSH host as a failed run's sentence names it: what the host's list calls it, when that reads
 * in a sentence (a page shows one only when it does, `test/sentence.ts`), and else "that machine".
 */
export function machineInSentence(label: string): Exclude<Elsewhere, null> {
  return READS_AS_A_NAME.test(label) ? label : "that machine";
}

/** What a failed run is said as, and what it said itself. */
interface Explained {
  /** For the timeline: one sentence for a person. */
  text: string;
  /** The runtime's own words, as they came: for the log and the row's data. */
  detail: string;
}

/** One class, one sentence: what happened to `runtime`, and what to do. */
const SAID: Readonly<
  Record<
    FailureClass,
    (
      runtime: string,
      credential: CredentialProblem | undefined,
      elsewhere: Elsewhere,
    ) => string
  >
> = {
  auth: (runtime, credential, elsewhere) =>
    credential === "missing"
      ? elsewhere === null
        ? `${runtime} has no sign-in on this machine. Sign in to it (or set its key) in a terminal, then retry.`
        : `${runtime} has no sign-in on ${elsewhere}. Sign in to it in a terminal on that machine (or set its key there), then retry.`
      : credential === "rejected"
        ? `The model service refused ${runtime}'s sign-in or key. Check it, then retry.`
        : `${runtime} could not sign in to its model service. Check its sign-in or key, then retry.`,
  quota: (runtime) =>
    `${runtime} used up a limit on its model service. Retry when the limit has reset.`,
  rate_limited: (runtime) =>
    `${runtime} was rate limited by its model service. Wait a little, then retry.`,
  billing: (runtime) =>
    `The model service says the account behind ${runtime} is out of credit. Top it up, then retry.`,
  model_unavailable: (runtime) =>
    `The model service has no such model for ${runtime}. Choose another model for this agent.`,
  input_too_large: () =>
    "This conversation no longer fits the model's context window. Reset the context, then retry.",
  model_refused: () => "The model declined to answer this message.",
  invalid_request: (runtime) =>
    `The model service rejected what ${runtime} sent. Retry, and if it repeats, the request itself is what it refuses.`,
  overloaded: () =>
    "The model service was too busy. Wait a little, then retry.",
  provider: () =>
    "The model service failed on its own side. Wait a little, then retry.",
  runtime_exited: (runtime) =>
    `${runtime} closed before this reply finished. Retry.`,
  limit_reached: (runtime) =>
    `${runtime} stopped at a limit set for this reply.`,
  output_schema: (runtime) =>
    `${runtime} could not produce the output this reply asked for.`,
  unknown: (runtime) =>
    `${runtime} stopped before this reply finished. Its own words are in the host's log.`,
};

/** A failed run as the timeline reads it. One the host itself could not start (no class) is "unknown". */
export function explain(
  end: Extract<RunEnd, { status: "failed" }>,
  runtime: string,
  elsewhere: Elsewhere = null,
): Explained {
  return {
    text: SAID[end.failure ?? "unknown"](runtime, end.credential, elsewhere),
    detail: end.error,
  };
}

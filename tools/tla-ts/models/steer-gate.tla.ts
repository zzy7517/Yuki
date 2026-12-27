// The steer gate of one turn — REAL code: apps/host/src/conversations/execution.ts (class `Running`),
// the readiness gate merge e547e1be added so that a steer sent while the runtime is still opening
// the turn waits for the first prompt to be accepted instead of falling back to a queued turn.
//
// What is modeled here rather than checked: the runtime. `Running` takes `{ steer, stop }` in its
// constructor; the model's fakes record every call and answer each steer when an action says so,
// which is what makes "a steer is waiting", "the runtime accepts the turn", "the user stops" and
// "the turn ends" explorable in every order.
//
// `conversations/engine.ts` (who calls these, and in which order) is not checkable as real code:
// its methods await sqlite and runtime I/O. The rules below are the ones `Running` itself claims.
import { Running } from "../../../apps/host/src/conversations/execution.ts";

/** `<sessionId>:<text>` for every steer the fake runtime was asked for, in call order. */
let sent: string[] = [];
let stops = 0;
/** What each `Running.steer()` call answered: `null` while it is still waiting. */
let answers: (boolean | null)[] = [];
/** The texts steered, in the order the user sent them. */
let steered: string[] = [];
/** Fakes still waiting for the runtime. */
let waiting: ((ok: boolean) => void)[] = [];
let closed = false;
let sentWhenClosed = 0;
let startedWith: string | null = null;
/** Counted as each send happens: before the turn was accepted, or to a session that is not the live one. */
let sentBeforeAccepted = 0;
let sentToAStaleSession = 0;

const turn: Running = new Running(
  {
    steer: (sessionId: string, text: string): Promise<boolean> => {
      if (startedWith === null) {
        sentBeforeAccepted += 1;
      } else if (sessionId !== startedWith) {
        sentToAStaleSession += 1;
      }
      sent.push(`${sessionId}:${text}`);
      return new Promise<boolean>((resolve) => {
        waiting.push((ok) => {
          resolve(ok);
        });
      });
    },
    stop: (): Promise<void> => {
      stops += 1;
      return Promise.resolve();
    },
  } as never,
  "reply-1",
  "session-at-open",
  { started: false },
);

export const userSteers = (text: "a" | "b") => {
  if (steered.length >= 2) {
    return;
  }
  const at = steered.length;
  steered.push(text);
  answers.push(null);
  void turn.steer(text).then((ok) => {
    answers[at] = ok;
  });
};

/** The runtime accepted this turn's first prompt; the live session may be a different one. */
export const runtimeAcceptsTurn = (session: "session-at-open" | "reopened") => {
  if (closed) {
    return;
  }
  turn.markStarted(session);
  startedWith = session;
};

export const userStops = () => {
  if (closed) {
    return;
  }
  closed = true;
  sentWhenClosed = sent.length;
  turn.stop();
};

/** The turn ended on its own; the engine drains the steers before it collects what did not land. */
export const turnEnds = () => {
  if (closed) {
    return;
  }
  closed = true;
  sentWhenClosed = sent.length;
  void turn.finish();
};

/** What the runtime answered for each steer it was asked, in order. */
let runtimeSaid: boolean[] = [];

export const runtimeAnswers = (ok: boolean) => {
  if (waiting.length === 0) {
    return;
  }
  const [head, ...rest] = waiting;
  waiting = rest;
  runtimeSaid.push(ok);
  head(ok);
};

/** Nothing is sent to the runtime before it accepted the turn. */
export const nothingBeforeTheTurnIsAccepted = () =>
  sent.length === 0 || startedWith !== null;

/** Each steer reaches the runtime at most once. */
export const atMostOneSendPerSteer = () => sent.length <= steered.length;

/** Steers reach the runtime in the order the user sent them. */
export const sentInOrder = () =>
  sent.every((entry, at) => entry.endsWith(`:${steered[at] ?? ""}`));

/** After the turn is stopped or ended, nothing more is sent to the runtime. */
export const nothingAfterTheTurnCloses = () =>
  !closed || sent.length === sentWhenClosed;

/** Each send goes to the session the turn was accepted on at that moment, never to the one it was opened with. */
export const sentToTheLiveSession = () => sentToAStaleSession === 0;

/** No send happens before the turn is accepted (counted as the send happens). */
export const nothingSentBeforeAccepted = () => sentBeforeAccepted === 0;

/** Once the turn closed and the runtime answered, no steer is left waiting for an answer. */
export const noSteerLeftHanging = () =>
  !closed || waiting.length > 0 || answers.every((answer) => answer !== null);

/** A steer the runtime took answers what the runtime said about it. */
export const landedSteersAnswerWhatTheRuntimeSaid = () =>
  sent.every((_entry, at) => answers[at] === (runtimeSaid[at] ?? null));

/**
 * A steer that never reached the runtime, because the turn closed first, is refused — once no
 * earlier steer is still waiting for the runtime, since each steer waits for the one before it.
 */
export const steersThatNeverLandedAreRefused = () =>
  steered.every(
    (_text, at) =>
      at < sent.length ||
      !closed ||
      answers[at] === false ||
      waiting.length > 0,
  );

/** Stop reaches the runtime at most once. */
export const atMostOneStop = () => stops <= 1;

/** Once the turn is accepted and the runtime keeps answering, every steer is delivered. */
export const everySteerIsDeliveredOnceAccepted = () =>
  startedWith === null ||
  closed ||
  waiting.length > 0 ||
  sent.length === steered.length;

// Native child step budget — REAL code: apps/host/src/sessions/native-children.ts (`NativeChildren`).
//
// What is modeled: one agent child is started, then a few text deltas arrive, in the same message
// (merged into the last text step) or in a new one (a new step). The texts are chosen for how JSON
// serialises them: plain characters cost what they weigh, a quote costs two bytes and a control
// character six. At most four texts are fed.
//
// The rules under test are the ones the file states:
//   - native-children.ts:29 `MAX_CHILD_TOTAL_BYTES` is the "Maximum serialized UTF-8 byte budget for
//     a single native child's steps payload" (the limits are injected here, small, to reach it);
//   - text that was not kept is declared, on the child or on the step, and a budget drop carries `size_limit`;
//
// One stand-in: the file weighs text with `Buffer.byteLength(text, "utf8")`, which the checker's realm
// leaves out. It is loaded from `.scratch/native/`, which run.mjs builds from the current source before
// every run: a copy that differs from the original in that one name (every call site, and a local function
// with its documented behaviour, the UTF-8 length of the string) and in the two relative import paths;
// `redact.ts` and `text.ts` are copied unchanged.
import { NativeChildren } from "../.scratch/native/native-children.ts";

const BUDGET = 150;
/** Plain text, quotes and control characters. JSON charges a quote two bytes and a control character six. */
const TEXTS = [
  "ab",
  '""""""""""',
  "\u0001\u0001\u0001\u0001\u0001\u0001\u0001\u0001\u0001\u0001",
];
const CHILD = "child";

const children = new NativeChildren("", {
  limits: {
    maxChildren: 1,
    maxSteps: 30,
    maxStepTextChars: 24,
    maxToolInputChars: 8,
    maxToolOutputChars: 8,
    maxTotalBytes: BUDGET,
  },
});

let started = false;
let fed = 0;
/** Everything the child said, in order. */
let said = "";

export const start = () => {
  if (started) {
    return;
  }
  started = true;
  children.observe(
    {
      kind: "task_started",
      sessionId: "root",
      agentPath: [],
      taskId: "t",
      toolCallId: "c",
      childSessionId: CHILD,
      taskType: "agent",
      seq: 0,
      receivedAt: 1,
    } as never,
    "root",
  );
};

/** The child says one of the texts, in the same message as before or in a new one. */
export const text = (which: 0 | 1 | 2, same: boolean) => {
  if (!started || fed >= 4) {
    return;
  }
  fed += 1;
  const body = TEXTS[which];
  said += body;
  children.observe(
    {
      kind: "text_delta",
      sessionId: CHILD,
      agentPath: [],
      messageId: same ? "m" : `m${fed}`,
      text: body,
      seq: fed,
      receivedAt: 1,
    } as never,
    "root",
  );
};

const record = (): ReturnType<NativeChildren["persisted"]> => {
  const first = children.view()[0];
  return first === undefined ? undefined : children.persisted(first.id);
};

/** The serialized steps payload, in bytes. Everything here is ASCII, so characters are bytes. */
const payloadBytes = (steps: unknown): number => JSON.stringify(steps).length;

const textSteps = (
  steps: readonly { kind: string; text?: string }[],
): readonly string[] =>
  steps.filter((step) => step.kind === "text").map((step) => step.text ?? "");

/** The serialized steps payload never costs more than the budget. */
export const payloadWithinBudget = () => {
  const rec = record();
  return rec === undefined || payloadBytes(rec.steps) <= BUDGET;
};

// Not a rule here: "what is recorded is the beginning of what was said". It does not hold by design:
// once text is dropped for the budget, later text of the same message can still be merged into the
// earlier step, so the record has a gap, and the gap is what `size_limit` declares.
/**
 * Text that was not kept is declared: on the child when a limit of the child's did it
 * (`NativeChildView.truncated`, runtime-inventory.ts:113), or on the step when only that step's own
 * text bound did it (`NativeChildStep.truncated`, runtime-inventory.ts:128).
 */
export const droppedTextIsDeclared = () => {
  const rec = record();
  if (rec === undefined) {
    return true;
  }
  const recorded = textSteps(rec.steps).join("");
  if (recorded.length === said.length) {
    return true;
  }
  const last = rec.steps[rec.steps.length - 1];
  return (
    rec.truncated === true || (last?.kind === "text" && last.truncated === true)
  );
};

/** `size_limit` is declared only when text was left out. */
export const sizeLimitMeansTextWasLeftOut = () => {
  const rec = record();
  if (rec === undefined) {
    return true;
  }
  const recorded = textSteps(rec.steps).join("");
  return (
    !rec.truncationReasons.includes("size_limit") ||
    recorded.length < said.length
  );
};

/** A child whose steps were refused for the step count says so. */
export const stepCountWithinLimit = () => {
  const rec = record();
  return rec === undefined || rec.steps.length <= 30;
};

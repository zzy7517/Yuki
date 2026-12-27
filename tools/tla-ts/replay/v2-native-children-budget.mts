// Replays V2 (native child step budget) of docs/tla-ts-findings.md on the real
// apps/host/src/sessions/native-children.ts under plain Node: does a child's serialized steps payload
// stay within maxTotalBytes when text is merged into the last text step of the same message?
//
// The file admits a merge by the text's raw UTF-8 bytes and accounts for it by its JSON bytes, and a
// quote or a backslash costs two bytes in JSON while a control character costs six.
//
//   A. the file's own limits (MAX_CHILD_TOTAL_BYTES = 128 KiB, MAX_STEP_TEXT_CHARS = 8_000)
//   B. the small limits of models/v2-native-children-budget.tla.ts (budget 150 bytes, 24 characters
//      per text step), which is the sequence the checker finds
//
// In memory only: no file, no database, no timer. The finding reproduces when a line says OVER BUDGET.
import {
  NativeChildren,
  type PersistedNativeChild,
} from "../../../apps/host/src/sessions/native-children.ts";

type Record = PersistedNativeChild;
type Feed = readonly (readonly [message: string, body: string])[];

const payloadBytes = (record: Record): number =>
  Buffer.byteLength(JSON.stringify(record.steps), "utf8");

const start = (limits: {
  maxTotalBytes: number;
  maxStepTextChars: number;
}): NativeChildren => {
  const children = new NativeChildren("", {
    limits: { ...limits, maxChildren: 1 },
  });
  children.observe(
    {
      kind: "task_started",
      sessionId: "root",
      agentPath: [],
      taskId: "t",
      toolCallId: "c",
      childSessionId: "child",
      taskType: "agent",
      seq: 0,
      receivedAt: 1,
    } as never,
    "root",
  );
  return children;
};

/** Feed the texts; print the payload after each and whether the child declares a truncation. */
const run = (
  label: string,
  limits: { maxTotalBytes: number; maxStepTextChars: number },
  feed: Feed,
): void => {
  const children = start(limits);
  console.log(`=== ${label}: budget ${limits.maxTotalBytes} bytes`);
  let at = 0;
  for (const [message, body] of feed) {
    at += 1;
    children.observe(
      {
        kind: "text_delta",
        sessionId: "child",
        agentPath: [],
        messageId: message,
        text: body,
        seq: at,
        receivedAt: 1,
      } as never,
      "root",
    );
    const first = children.view()[0];
    const record =
      first === undefined ? undefined : children.persisted(first.id);
    if (record === undefined) {
      throw new Error("the child was not started");
    }
    const bytes = payloadBytes(record);
    const raw = Buffer.byteLength(body, "utf8");
    const json = Buffer.byteLength(JSON.stringify(body), "utf8") - 2;
    console.log(
      `text ${at}: message ${message}, ${body.length} characters (raw ${raw} bytes, as JSON ${json} bytes)`,
    );
    console.log(
      `   payload ${bytes}; steps ${record.steps.length}; child truncated ${record.truncated} ${JSON.stringify(record.truncationReasons)}${
        bytes > limits.maxTotalBytes
          ? `   <-- OVER BUDGET by ${bytes - limits.maxTotalBytes} bytes`
          : ""
      }`,
    );
  }
};

// Each message opens a short text step, then the long text is merged into it: "ab" twice as a new
// step would not fit, and a merge is where the admission and the accounting disagree.
const ctrl = "\u0001".repeat(7998);
const quote = '"'.repeat(7998);
run(
  "A. the file's own limits",
  { maxTotalBytes: 128 * 1024, maxStepTextChars: 8000 },
  [
    ["m1", "ab"],
    ["m2", ctrl],
    ["m3", "ab"],
    ["m3", ctrl],
    ["m4", "ab"],
    ["m4", quote],
    ["m5", "ab"],
    ["m5", ctrl],
  ],
);
run(
  "B. the model's small limits",
  { maxTotalBytes: 150, maxStepTextChars: 24 },
  [
    ["m", "\u0001".repeat(10)],
    ["m", "\u0001".repeat(10)],
  ],
);

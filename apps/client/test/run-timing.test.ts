import { expectPresent } from "../../../test/expect-present";
import type { AgentMessage, ViewMessageRow } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import { replyRun, transcriptTiming } from "../src/pages/chat/run/run-timing";

const at = Date.UTC(2026, 10, 21, 9, 30);
const stamp = (seq: number) => at + seq * 1000;

function row(seq: number, message: Record<string, unknown>): ViewMessageRow {
  return {
    entryId: `e${seq}`,
    seq,
    at: stamp(seq),
    message: { timestamp: stamp(seq), ...message } as unknown as AgentMessage,
  };
}

const user = (seq: number, text: string) =>
  row(seq, { role: "user", content: text });
const said = (seq: number, text: string) =>
  row(seq, { role: "assistant", content: [{ type: "text", text }] });
const call = (seq: number, id: string) =>
  row(seq, {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id,
        name: "read",
        arguments: { path: "config.json" },
      },
    ],
  });
const result = (seq: number, id: string) =>
  row(seq, {
    role: "toolResult",
    toolCallId: id,
    content: [{ type: "text", text: "baseUrl: https://example.invalid" }],
    isError: false,
  });

/** The turn before the reply's: its briefing, its words, its call and what it found. */
const before = [
  user(1, "Why does the model return 401?"),
  said(2, "I'll check config.json first."),
  call(3, "t1"),
  result(4, "t1"),
  said(5, "Here is what I found."),
];
/** The reply's own run: its briefing, then what it said. */
const own = [
  user(6, "And the key?"),
  said(7, "The key is in the environment."),
];
/** A turn begun after the reply was saved. */
const later = [
  user(8, "Thanks. Now the headers?"),
  said(9, "The headers are fine."),
];

const seqs = (rows: ViewMessageRow[] | undefined) =>
  rows?.map((row) => row.seq);

/** A reply's row: whether it says where its run starts, and when it was last written. */
const reply = (runFrom: number | undefined, updatedAt = stamp(7) + 500) => ({
  data: runFrom === undefined ? {} : { runFrom },
  updatedAt,
});

// The host says a reply is at work before the runtime has taken its briefing, and says where
// its run starts in the session only then. Until it does, the session's newest rows are the
// turn before: nothing in it is the reply's.

test("a reply at work whose row does not say where its run starts has no rows", () => {
  expect(replyRun(before, reply(undefined), true, undefined)).toEqual([]);
  // A call the reply kept does not stand in for it while the reply is at work.
  expect(replyRun(before, reply(undefined), true, "t1")).toEqual([]);
});

test("a reply at work has its run's rows once its row says where the run starts", () => {
  const steered = [
    ...before,
    ...own,
    user(8, "Also the port."),
    said(9, "The port is 8080."),
  ];
  expect(
    seqs(replyRun([...before, ...own], reply(5), true, undefined)),
  ).toEqual([6, 7]);
  // The words the user put into the run are the reply's, where they arrived.
  expect(seqs(replyRun(steered, reply(5), true, undefined))).toEqual([
    6, 7, 8, 9,
  ]);
});

test("a finished reply has its run's rows up to the next turn's briefing", () => {
  expect(
    seqs(replyRun([...before, ...own, ...later], reply(5), false, undefined)),
  ).toEqual([6, 7]);
});

// The session's view can be a frame behind the row: with no row of the run in it, what it holds
// is the last run's, the stream included. The host commits the run's briefing before it says
// where the run starts, so a row of the run in the view says the view is the run's own.

test("a reply at work is not read from a view that holds no row of its run", () => {
  expect(replyRun(before, reply(5), true, undefined)).toEqual([]);
  expect(replyRun([], reply(5), true, undefined)).toEqual([]);
  // The view holds the run's briefing: from then on what it holds is the reply's.
  expect(
    seqs(
      replyRun([...before, user(6, "And the key?")], reply(5), true, undefined),
    ),
  ).toEqual([6]);
  // A finished reply's rows are all committed, so its reading does not wait for the view.
  expect(replyRun(before, reply(5), false, undefined)).toEqual([]);
  // A run that began before the oldest row the view holds is still not all there.
  expect(
    replyRun(
      [said(7, "The key is in the environment.")],
      reply(5),
      true,
      undefined,
    ),
  ).toBeUndefined();
});

test("a finished reply whose row lost where its run starts is read from a call it kept", () => {
  // The run that made `t1` was briefed at 3: the reply's run is that one.
  const rows = [
    user(1, "Why does the model return 401?"),
    said(2, "I'll check config.json first."),
    user(3, "And the key?"),
    call(4, "t1"),
    result(5, "t1"),
    said(6, "The key is in the environment."),
  ];
  expect(
    seqs(replyRun(rows, reply(undefined, stamp(6) + 500), false, "t1")),
  ).toEqual([3, 4, 5, 6]);
  // A briefing of several user messages in a row: the run starts before the first.
  const twice = [
    user(1, "First."),
    said(2, "Done."),
    user(3, "And?"),
    user(4, "Please?"),
    call(5, "t1"),
    result(6, "t1"),
    said(7, "Here."),
  ];
  expect(
    seqs(replyRun(twice, reply(undefined, stamp(7) + 500), false, "t1")),
  ).toEqual([3, 4, 5, 6, 7]);
});

test("a finished reply that says neither where its run starts nor a call it made has no rows to read", () => {
  expect(
    replyRun([...before, ...own], reply(undefined), false, undefined),
  ).toBeUndefined();
  // Nor one whose call the rows do not hold.
  expect(
    replyRun([...before, ...own], reply(undefined), false, "t9"),
  ).toBeUndefined();
});

test("a run that began before the oldest row the view holds is not all there", () => {
  expect(replyRun(own, reply(5), true, undefined)).toEqual(own);
  expect(
    replyRun([expectPresent(own[1])], reply(5), true, undefined),
  ).toBeUndefined();
});

test("process elapsed time counts parallel calls once and omits unknown timings", () => {
  const rows = [
    user(1, "Check both"),
    row(2, {
      role: "assistant",
      content: ["a", "b"].map((id) => ({
        type: "toolCall",
        id,
        name: "read",
        arguments: {},
      })),
    }),
    row(4, { role: "toolResult", toolCallId: "a", content: [] }),
    row(5, { role: "toolResult", toolCallId: "b", content: [] }),
  ];
  const timing = expectPresent(transcriptTiming(rows, undefined, undefined));
  expect(timing.elapsed).toBe(4000);
  expect(timing.totals.get("read")).toBe(5000);
  expect(transcriptTiming([], undefined, undefined)).toBeUndefined();
});

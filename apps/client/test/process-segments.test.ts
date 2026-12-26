import type { MessageView, RunBlock } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import {
  processFoldKeys,
  processPieces,
  processSegments,
  runFlowPieces,
} from "../src/pages/chat/process-segments";

const thinking = (id: string): RunBlock => ({
  type: "thinking",
  id,
  text: id,
});
const steer = (id: string): RunBlock => ({ type: "steer", id });
const tool = (
  id: string,
  name: string,
  status: "running" | "completed" | "failed" = "completed",
): RunBlock => ({
  type: "tool",
  id,
  name,
  input: {},
  status,
});
const msg = (id: string, seq: number, text = id): MessageView => ({
  id,
  conversationId: "c1",
  seq,
  kind: "message",
  author: "agent",
  agentId: "xiaowan",
  text,
  thinking: "",
  status: "done",
  revision: 1,
  mentions: [],
  rootMessageId: id,
  replyToId: null,
  data: {},
  createdAt: seq * 1000,
  updatedAt: seq * 1000,
});

test("one process when nothing was inserted", () => {
  expect(
    processSegments([thinking("a")], false).map((segment) => segment.id),
  ).toEqual(["start"]);
});

test("an insert starts another process and keeps the steps before it", () => {
  const segments = processSegments(
    [thinking("a"), steer("s"), thinking("b")],
    false,
  );
  expect(
    segments.map((segment) => [
      segment.id,
      segment.steps.map((step) => step.id),
    ]),
  ).toEqual([
    ["start", ["a"]],
    ["s", ["b"]],
  ]);
});

test("a finished reply does not keep an empty process after an insert", () => {
  expect(
    processSegments([thinking("a"), steer("s")], false).map(
      (segment) => segment.id,
    ),
  ).toEqual(["start"]);
});

test("a live reply keeps the new process before its first step", () => {
  expect(
    processSegments([thinking("a"), steer("s")], true).map((segment) => [
      segment.id,
      segment.steps.length,
    ]),
  ).toEqual([
    ["start", 1],
    ["s", 0],
  ]);
});

test("an insert before any step is only the new process", () => {
  expect(
    processSegments([steer("s"), thinking("b")], false).map(
      (segment) => segment.id,
    ),
  ).toEqual(["s"]);
});

test("a live reply with no steps yet is one empty process", () => {
  expect(processSegments([], true)).toEqual([{ id: "start", steps: [] }]);
});

test("the pieces keep the same processes, and put an insert at each steer", () => {
  const steps = [thinking("a"), steer("s1"), thinking("b"), steer("s2")];
  expect(
    processPieces(steps, 2, true).map((piece) =>
      piece.type === "segment"
        ? [
            "segment",
            piece.segment.id,
            piece.segment.steps.map((step) => step.id),
          ]
        : ["insert", piece.index],
    ),
  ).toEqual([
    ["segment", "start", ["a"]],
    ["insert", 0],
    ["segment", "s1", ["b"]],
    ["insert", 1],
    ["segment", "s2", []],
  ]);
  expect(
    processPieces(steps, 0, false)
      .flatMap((piece) => (piece.type === "segment" ? [piece.segment] : []))
      .map((segment) => segment.id),
  ).toEqual(processSegments(steps, false).map((segment) => segment.id));
});

test("an insert before any step is placed before the first process", () => {
  expect(
    processPieces([steer("s"), thinking("b")], 1, false).map((piece) =>
      piece.type === "segment" ? piece.segment.id : piece.index,
    ),
  ).toEqual([0, "s"]);
});

test("two inserts with nothing between them stay at that one boundary", () => {
  expect(
    processPieces(
      [thinking("a"), steer("s1"), steer("s2"), thinking("b")],
      2,
      false,
    ).map((piece) =>
      piece.type === "segment" ? piece.segment.id : piece.index,
    ),
  ).toEqual(["start", 0, 1, "s2"]);
});

test("inserts the run has not marked yet sit at the open end", () => {
  expect(
    processPieces([thinking("a")], 1, true).map((piece) => piece.type),
  ).toEqual(["segment", "insert"]);
  expect(processPieces([], 1, true).map((piece) => piece.type)).toEqual([
    "insert",
    "segment",
  ]);
});

test("inserts in a row leave the steps in the process the last one started", () => {
  const segments = processSegments(
    [thinking("a"), steer("s1"), steer("s2"), thinking("b")],
    false,
  );
  expect(
    segments.map((segment) => [
      segment.id,
      segment.steps.map((step) => step.id),
    ]),
  ).toEqual([
    ["start", ["a"]],
    ["s2", ["b"]],
  ]);
});

test("runFlowPieces interleaves Task #105 progress reports, steers, and live tail in strict chronological order", () => {
  const c1 = msg("c1", 3, "Initial report");
  const u2 = msg("u2", 4, "User question");
  const l1 = msg("l1", 5, "Leader instruction");
  const c2 = msg("c2", 6, "Second report");
  const steps: RunBlock[] = [
    tool("t1", "commandExecution"),
    tool("t2", "mcp__yuki__comment_task"),
    tool("t3", "commandExecution"),
    steer("s1"),
    tool("t4", "commandExecution"),
    steer("s2"),
    tool("t5", "commandExecution"),
    tool("t6", "mcp__yuki__comment_task"),
    tool("t7", "commandExecution", "running"),
  ];

  const live = runFlowPieces({ steps }, [u2, l1], [c1, c2], true);
  expect(
    live.map((piece) =>
      piece.type === "segment"
        ? ["segment", piece.segment.id, piece.segment.steps.map((s) => s.id)]
        : [piece.type, piece.message.id],
    ),
  ).toEqual([
    ["segment", "start", ["t1", "t2"]],
    ["progress", "c1"],
    ["segment", "after-progress-c1", ["t3"]],
    ["insert", "u2"],
    ["segment", "s1", ["t4"]],
    ["insert", "l1"],
    ["segment", "s2", ["t5", "t6"]],
    ["progress", "c2"],
    ["segment", "after-progress-c2", ["t7"]],
  ]);

  // Right after c2 completes before the next tool starts, an empty live segment stays at the bottom.
  const rightAfterC2 = runFlowPieces(
    { steps: steps.slice(0, -1) },
    [u2, l1],
    [c1, c2],
    true,
  );
  expect(rightAfterC2.at(-2)).toMatchObject({ type: "progress", message: c2 });
  expect(rightAfterC2.at(-1)).toEqual({
    type: "segment",
    segment: { id: "after-progress-c2", steps: [] },
  });

  // Once finished, empty trailing segment after c2 is omitted.
  const finished = runFlowPieces(
    { steps: steps.slice(0, -1) },
    [u2, l1],
    [c1, c2],
    false,
  );
  expect(finished.at(-1)).toMatchObject({ type: "progress", message: c2 });
});

test("runFlowPieces preserves strict seq order even when comment_task tool calls are missing or failed", () => {
  const c1 = msg("c1", 3, "Initial report");
  const u2 = msg("u2", 4, "User question");
  const l1 = msg("l1", 5, "Leader instruction");
  const c2 = msg("c2", 6, "Second report");
  const steps: RunBlock[] = [
    tool("t1", "commandExecution"),
    tool("t-fail", "mcp__yuki__comment_task", "failed"),
    steer("s1"),
    tool("t2", "commandExecution"),
    steer("s2"),
    tool("t3", "commandExecution"),
  ];

  // Even without completed comment_task calls in steps, c1 precedes u2 and c2 sits after t3
  // with an empty live segment below c2 while running.
  const live = runFlowPieces({ steps }, [u2, l1], [c1, c2], true);
  expect(
    live.map((piece) =>
      piece.type === "segment"
        ? ["segment", piece.segment.id, piece.segment.steps.map((s) => s.id)]
        : [piece.type, piece.message.id],
    ),
  ).toEqual([
    ["segment", "start", ["t1", "t-fail"]],
    ["progress", "c1"],
    ["insert", "u2"],
    ["segment", "s1", ["t2"]],
    ["insert", "l1"],
    ["segment", "s2", ["t3"]],
    ["progress", "c2"],
    ["segment", "after-progress-c2", []],
  ]);
});

test("logs combine multiple notes and tools without crossing inserts or hiding a task report", () => {
  const note = (id: string): RunBlock => ({ type: "text", id, text: id });
  const reportStep = note("report");
  const log = [
    note("first"),
    tool("a", "read"),
    note("second"),
    tool("b", "read"),
  ];
  const insert = msg("question", 5);
  const after = tool("c", "commandExecution");
  const pieces = runFlowPieces(
    {
      steps: [...log, steer("cut"), after, reportStep],
      reportStep,
      answer: "Done.",
    },
    [insert],
    [],
    false,
  );
  expect(pieces).toMatchObject([
    { type: "segment", segment: { steps: log } },
    { type: "insert", message: insert },
    { type: "segment", segment: { steps: [after] } },
    { type: "segment", segment: { note: "report" } },
  ]);
  expect(processFoldKeys(pieces)).toEqual([[0, 1], [], [2], []]);
  const stopped = runFlowPieces({ steps: log }, [], [], false);
  expect(stopped).toHaveLength(4);
  expect(stopped[0]).toMatchObject({ segment: { note: "first" } });
  expect(stopped[2]).toMatchObject({ segment: { note: "second" } });
});

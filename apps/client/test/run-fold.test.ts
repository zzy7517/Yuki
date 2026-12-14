import type { TaskRunView } from "@eta/client-contracts";
import { expect, test } from "nsh/test";
import {
  earlierStepLimit,
  latestSteps,
  pageTimeline,
  quietFoldAt,
  runOutcome,
  runningActivity,
  type TimelineEntry,
} from "../src/pages/tasks/run-fold";

function run(
  id: string,
  status: TaskRunView["status"],
  createdAt: number,
  extra: Partial<TaskRunView> = {},
): TaskRunView {
  const finished =
    status === "completed" || status === "failed" || status === "interrupted";
  return {
    id,
    agentId: null,
    status,
    queueReason: null,
    machineId: null,
    sessionId: id,
    continuesRunId: null,
    workspace: null,
    nudged: false,
    error: null,
    createdAt,
    startedAt: createdAt,
    finishedAt: finished ? createdAt + 1_000 : null,
    ...extra,
  };
}

function comment(
  id: string,
  createdAt: number,
  agentId = "ada",
): TimelineEntry {
  return {
    id,
    kind: "comment",
    createdAt,
    actor: { kind: "agent", agentId },
    runId: null,
  };
}

test("two quiet runs fold, and one does not", () => {
  expect(quietFoldAt).toBe(2);
  const one = pageTimeline([], [run("a", "completed", 1_000)], "ada");
  expect(one.pieces.map((piece) => piece.kind)).toEqual(["run"]);
  const two = pageTimeline(
    [],
    [run("a", "completed", 1_000), run("b", "completed", 3_000)],
    "ada",
  );
  expect(two.pieces.map((piece) => piece.kind)).toEqual(["quiet"]);
  const quiet = two.pieces[0];
  expect(quiet?.kind === "quiet" && quiet.runs.map((item) => item.id)).toEqual([
    "a",
    "b",
  ]);
});

test("a failed or interrupted run never folds, and it splits quiet runs", () => {
  const failed = pageTimeline(
    [],
    [
      run("a", "completed", 1_000),
      run("b", "failed", 3_000),
      run("c", "completed", 5_000),
    ],
    "ada",
  );
  expect(failed.pieces.map((piece) => piece.kind)).toEqual([
    "run",
    "run",
    "run",
  ]);
  const stopped = pageTimeline(
    [],
    [run("a", "interrupted", 1_000), run("b", "interrupted", 3_000)],
    "ada",
  );
  expect(stopped.pieces.map((piece) => piece.kind)).toEqual(["run", "run"]);
});

test("a published reply is the comment, not another run row", () => {
  const reply = comment("c1", 5_000);
  const { pieces, logOn } = pageTimeline(
    [reply],
    [
      run("pub", "completed", 1_000, { finishedAt: 8_000 }),
      run("q1", "completed", 10_000),
      run("q2", "completed", 12_000),
    ],
    "ada",
  );
  expect(logOn.get("c1")?.id).toBe("pub");
  expect(pieces.map((piece) => piece.kind)).toEqual(["entry", "quiet"]);
  expect(
    pieces.some((piece) => piece.kind === "run" && piece.run.id === "pub"),
  ).toBe(false);
});

test("a comment between two quiet runs keeps them apart", () => {
  const { pieces } = pageTimeline(
    [comment("mid", 4_000)],
    [run("a", "completed", 1_000), run("b", "completed", 8_000)],
    "ada",
  );
  expect(pieces.map((piece) => piece.kind)).toEqual(["run", "entry", "run"]);
});

test("file and command counts come only from the tools that say them", () => {
  expect(
    runOutcome([
      { type: "tool", name: "bash" },
      {
        type: "tool",
        name: "str_replace",
        input: { old_string: "a\nb", new_string: "a\nb\nc" },
      },
      { type: "tool", name: "mystery" },
    ]),
  ).toEqual({ files: 1, added: 1, removed: 0, commands: 1 });
  expect(runOutcome([{ type: "tool", name: "write" }])).toEqual({
    files: 1,
    added: null,
    removed: null,
    commands: 0,
  });
});

test("a long step list shows the latest 12 until earlier is asked for", () => {
  const steps = Array.from(
    { length: earlierStepLimit + 2 },
    (_, index) => index,
  );
  expect(latestSteps(steps, false).shown).toEqual(steps.slice(2));
  expect(latestSteps(steps, false).hidden).toBe(2);
  expect(latestSteps(steps, true).shown).toHaveLength(steps.length);
  expect(latestSteps(steps, true).hidden).toBe(0);
});

test("a running row names the current tool, else the latest words", () => {
  expect(
    runningActivity([
      { type: "text", text: "hello" },
      { type: "tool", name: "bash", status: "running" },
    ]),
  ).toBe("bash");
  expect(
    runningActivity([
      { type: "thinking", text: "hmm" },
      { type: "text", text: "done now" },
    ]),
  ).toBe("done now");
});

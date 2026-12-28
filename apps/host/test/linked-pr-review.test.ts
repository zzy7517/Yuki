import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type {
  CodeReviewReport,
  LinkedPullRequestDiff,
  PullRequestReviewSnapshot,
} from "@yuki/client-contracts";
import { TaskWorkspace } from "../src/tasks/task-workspace";
import { registryOf, runtimeOf, World } from "./world";
import { expectPresent } from "../../../test/expect-present";

const api = "https://github.com/other/api/pull/12";
const web = "https://gitlab.com/example/web/-/merge_requests/12";

function change(url: string, rev = "a"): LinkedPullRequestDiff {
  return {
    url,
    headSha: rev.repeat(40),
    baseSha: "b".repeat(40),
    truncated: false,
    diffs: [
      {
        path: "src/index.ts",
        from: null,
        change: "modified",
        binary: false,
        truncated: false,
        plus: 1,
        minus: 0,
        hunks: [
          {
            oldStart: 1,
            oldLines: 0,
            newStart: 1,
            newLines: 1,
            heading: "",
            lines: [
              {
                kind: "add",
                text:
                  url === api
                    ? "export const userId = 1;"
                    : "const userId = '1';",
              },
            ],
          },
        ],
      },
    ],
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

async function fixture() {
  const prompts: string[] = [];
  const read = vi
    .spyOn(TaskWorkspace.prototype, "pullRequestDiff")
    .mockImplementation(async (_id, url) => change(url));
  const dir = mkdtempSync(join(tmpdir(), "linked-review-"));
  const world = await World.start({
    taskRuns: false,
    runtimes: registryOf(
      runtimeOf("claude", (turn) => {
        turn.say("worker");
      }),
      runtimeOf("codex", (turn) => {
        prompts.push(turn.input);
        turn.say(
          JSON.stringify({
            summary: "Check contract compatibility.",
            guide: [
              { filePath: "example/web!12/src/index.ts", note: "Consumer" },
              { filePath: "other/api#12/src/index.ts", note: "Producer" },
            ],
            findings: [
              "other/api#12/src/index.ts",
              "example/web!12/src/index.ts",
              "src/index.ts",
            ].map((filePath) => ({
              filePath,
              lineStart: 1,
              lineEnd: 1,
              side: "new",
              title: "Type mismatch",
              body: "Check the ID type",
              severity: "high",
            })),
          }),
        );
      }),
    ),
  });
  onTestFinished(async () => {
    await world.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const worker = await world.agent("Worker", "claude");
  await world.agent("Reviewer", "codex");
  const { project } = await world.project(dir);
  const created = await world.call("tasks", "create", {
    projectId: project.id,
    tasks: [{ title: "Cross-repo ID", assignee: worker.id }],
  });
  const task = expectPresent(created.tasks[0]);
  const taskId = task.id;
  const link = async (url: string, remove = false) =>
    world.call("tasks", "linkPullRequest", { taskId, url, remove });
  await link(api);
  await link(web);
  const load = async (urls: string[]) =>
    world.call<PullRequestReviewSnapshot>("codeReview", "pullRequests", {
      taskId,
      urls,
    });
  const review = async (snapshotId: string) => {
    const reply = await world.call<{ report: CodeReviewReport }>(
      "codeReview",
      "reviewPullRequests",
      {
        taskId,
        snapshotId,
      },
    );
    return reply.report;
  };
  return { load, review, read, prompts, world, link, taskId };
}

it("reviews two linked repositories in one read-only session, isolates matching paths and keeps the checkout report clean", async () => {
  const { load, review, prompts, read, taskId, world } = await fixture();
  const snapshot = await load([api, web]);
  expect(snapshot.sources.map((source) => source.url)).toEqual([api, web]);
  expect(prompts).toHaveLength(0);
  const [report, duplicate] = await Promise.all([
    review(snapshot.id),
    review(snapshot.id),
  ]);
  expect(duplicate.id).toBe(report.id);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("other/api#12/src/index.ts");
  expect(prompts[0]).toContain("example/web!12/src/index.ts");
  expect(prompts[0]).toContain("compatibility");
  expect(report.reviewerLabel).toBe("Reviewer");
  expect(report.guide).toHaveLength(2);
  expect(report.findings.map((f) => f.filePath).toSorted()).toEqual([
    "example/web!12/src/index.ts",
    "other/api#12/src/index.ts",
  ]);
  expect(await world.call("codeReview", "get", { taskId })).toEqual({
    report: null,
  });
  const same = await load([api, web]);
  const repeated = await review(same.id);
  expect(repeated.cached).toBe(true);
  const one = await load([api]);
  const solo = await review(one.id);
  expect(solo.findings).toHaveLength(1);
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).not.toContain("example/web!");
  read.mockResolvedValueOnce(change(api, "c"));
  const updated = await load([api]);
  expect(updated.id).not.toBe(one.id);
  const refreshed = await review(updated.id);
  expect(refreshed.cached).toBe(false);
  expect(prompts).toHaveLength(3);
});

it("verifies every task link before reading and never reviews an inaccessible or unlinked selection", async () => {
  const { load, review, read, prompts, link } = await fixture();
  const foreign = "https://github.com/no/access/pull/9";
  expect(await load([api, foreign])).toEqual({
    url: foreign,
    error: "unlinked",
  });
  expect(read).not.toHaveBeenCalled();
  await expect(load([])).rejects.toMatchObject({
    problem: { code: "bad_args" },
  });
  await expect(load([api, api])).rejects.toMatchObject({
    problem: { code: "bad_args" },
  });
  read.mockResolvedValueOnce({ error: "unavailable" });
  expect(await load([api, web])).toEqual({ url: api, error: "unavailable" });
  const snapshot = await load([web]);
  await link(web, true);
  await expect(review(snapshot.id)).rejects.toMatchObject({
    problem: { code: "stale_comparison" },
  });
  expect(prompts).toHaveLength(0);
});

it("shares unused space with a larger PR and still covers the last PR when the first is clipped", async () => {
  const { load, review, read, prompts } = await fixture();
  const large = (length: number) => {
    const source = change(api);
    const hunk = expectPresent(expectPresent(source.diffs[0]).hunks[0]);
    hunk.lines = [
      { kind: "add", text: `${"x".repeat(length)}end-of-producer` },
    ];
    return source;
  };
  read.mockResolvedValueOnce(large(20_000));
  const first = await load([api, web]);
  const fits = await review(first.id);
  expect(fits.complete).toBe(true);
  expect(prompts[0]).toContain("end-of-producer");
  read.mockResolvedValueOnce(large(48_000));
  const clipped = await load([api, web]);
  const partial = await review(clipped.id);
  expect(partial.complete).toBe(false);
  expect(prompts[1]).not.toContain("end-of-producer");
  expect(prompts[1]).toContain("const userId = '1'");
  const repeated = await review(clipped.id);
  expect(repeated.cached).toBe(false);
  expect(prompts).toHaveLength(3);
});

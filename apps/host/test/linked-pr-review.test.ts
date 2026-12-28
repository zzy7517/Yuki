import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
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
const linkedFiles = [
  { filePath: "example/web!12/src/index.ts", note: "Consumer" },
  { filePath: "other/api#12/src/index.ts", note: "Producer" },
];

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
  const replies: string[] = [];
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
        const reply = replies.shift();
        if (reply !== undefined) {
          turn.say(reply);
          return;
        }
        const files = linkedFiles.filter(({ filePath }) =>
          turn.input.includes(filePath),
        );
        turn.say(
          JSON.stringify({
            summary: "Check contract compatibility.",
            guide: files,
            findings: files.map(({ filePath }) => ({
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
  return { load, review, read, prompts, replies, world, link, taskId };
}

it("loads a full task in selection order with at most three concurrent PR reads", async () => {
  const { load, read, link, world } = await fixture();
  const urls = [api, web];
  for (let i = 1; i <= 30; i++) {
    const url = `https://github.com/team/repo/pull/${i}`;
    await link(url);
    urls.push(url);
  }
  let active = 0;
  let peak = 0;
  read.mockImplementation(async (_id, url) => {
    active++;
    peak = Math.max(peak, active);
    await setImmediate();
    active--;
    return change(url);
  });
  const details = vi.spyOn(world.host.product.tasks.board, "detail");
  const snapshot = await load(urls);
  expect(peak).toBe(3);
  expect(details.mock.calls.length).toBeLessThanOrEqual(2);
  expect(snapshot.sources.map((source) => source.url)).toEqual(urls);
});

it("retries the same linked PR snapshot after missing, invalid or incomplete reviewer output", async () => {
  const { load, review, replies, prompts } = await fixture();
  replies.push(
    "",
    "{}",
    JSON.stringify({
      summary: "Checked the API only.",
      guide: [{ filePath: "other/api#12/src/index.ts", note: "Producer" }],
      findings: [],
    }),
  );
  const snapshot = await load([api, web]);
  for (const label of ["Static analyzer", "Static analyzer", "Reviewer"]) {
    const partial = await review(snapshot.id);
    expect(partial).toMatchObject({
      reviewerLabel: label,
      complete: false,
      cached: false,
    });
  }
  const full = await review(snapshot.id);
  expect(full).toMatchObject({
    reviewerLabel: "Reviewer",
    complete: true,
    cached: false,
  });
  expect(full.guide).toHaveLength(2);
  const cached = await review(snapshot.id);
  expect(cached.cached).toBe(true);
  expect(prompts).toHaveLength(4);
});

it("keeps usable findings but retries a report that lost an issue even with a full guide", async () => {
  const { load, review, replies } = await fixture();
  const snapshot = await load([api, web]);
  const issue = { filePath: "other/api#12/src/index.ts", title: "Mismatch" };
  replies.push(
    JSON.stringify({ guide: linkedFiles, findings: [issue] }),
    JSON.stringify({
      guide: linkedFiles,
      findings: [
        { ...issue, body: "Check the ID type" },
        { ...issue, body: "Ambiguous path", filePath: "src/index.ts" },
      ],
    }),
  );
  const invalid = await review(snapshot.id);
  expect(invalid.summary).not.toContain("No blocking issues");
  expect(invalid.complete).toBe(false);
  const partial = await review(snapshot.id);
  expect(partial.findings.map((f) => f.filePath)).toEqual([issue.filePath]);
  expect(partial.complete).toBe(false);
  expect(await review(snapshot.id)).toMatchObject({
    complete: true,
    cached: false,
  });
  const repeated = await review(snapshot.id);
  expect(repeated.cached).toBe(true);
});

it("keeps the last repository's findings and guide across a full batch and a cached read", async () => {
  const { load, review, replies, read, prompts } = await fixture();
  const source = change(api);
  const template = expectPresent(source.diffs[0]);
  source.diffs = Array.from({ length: 32 }, (_, i) => ({
    ...template,
    path: `src/api-${i}.ts`,
  }));
  read.mockResolvedValueOnce(source);
  const last = { filePath: "example/web!12/src/index.ts", note: "Consumer" };
  const guide = [
    ...source.diffs.map((file) => ({
      filePath: `other/api#12/${file.path}`,
      note: "Producer",
    })),
    last,
  ];
  replies.push(
    JSON.stringify({
      summary: "All producers and the consumer.",
      guide,
      findings: guide.map(({ filePath, note }) => ({
        filePath,
        title: note,
        body: "Check the ID type.",
      })),
    }),
  );
  const snapshot = await load([api, web]);
  const first = await review(snapshot.id);
  expect(prompts[0]).toContain(last.filePath);
  expect(first.guide).toHaveLength(33);
  expect(first.findings).toHaveLength(33);
  const repeated = await review(snapshot.id);
  expect(repeated.cached).toBe(true);
  expect(repeated.guide?.at(-1)).toEqual(last);
  expect(repeated.findings).toContainEqual(
    expect.objectContaining({ filePath: last.filePath, title: "Consumer" }),
  );
});

it("shows both names of a pure rename to the reviewer and anchors findings to the new name", async () => {
  const { load, review, read, prompts } = await fixture();
  const renamed = change(api);
  renamed.diffs = [
    {
      ...expectPresent(renamed.diffs[0]),
      from: "src/legacy.ts",
      change: "renamed",
      plus: 0,
      minus: 0,
      hunks: [],
    },
  ];
  read.mockResolvedValueOnce(renamed);
  const snapshot = await load([api, web]);
  const report = await review(snapshot.id);
  expect(prompts[0]).toContain("other/api#12/src/legacy.ts");
  expect(prompts[0]).toContain("other/api#12/src/index.ts");
  expect(report.guide?.map((step) => step.filePath)).toContain(
    "other/api#12/src/index.ts",
  );
});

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
    problem: { code: "pr_unlinked" },
  });
  expect(prompts).toHaveLength(0);
});

it("rejects a PR unlinked while its diff is in flight and distinguishes an evicted snapshot", async () => {
  const { load, review, read, link, prompts } = await fixture();
  read.mockImplementationOnce(async () => {
    await link(web, true);
    return change(web);
  });
  expect(await load([web])).toEqual({ url: web, error: "unlinked" });
  const oldest = await load([api]);
  for (const rev of "12345678") {
    read.mockResolvedValueOnce(change(api, rev));
    await load([api]);
  }
  await expect(review(oldest.id)).rejects.toMatchObject({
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

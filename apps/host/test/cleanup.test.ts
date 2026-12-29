/*
 * What the worktrees' rules do with one worktree, on its own: the rules in their order, the one
 * that matches first, the two protections, and what a rule that counts days says before it is due.
 *
 * There is no filesystem here and no git: the facts a machine would have said are handed in, since
 * what this decides is what those facts mean. What a machine says of a worktree is
 * `packages/reposcan/test/cleanup.test.ts`; what a run does with the answer is
 * `task-8`'s own end-to-end test.
 */
import { expectPresent } from "../../../test/expect-present";
import {
  type WorkspaceChanges,
  type WorkspaceCleanupSettings,
  type WorkspaceFactsView,
  DEFAULT_WORKSPACE_CLEANUP_SETTINGS,
} from "@yuki/client-contracts";

import { describe, expect, it } from "vitest";
import { anyRuleOn, type VerdictInput, verdictOf } from "../src/tasks/cleanup";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

const clean: WorkspaceChanges = { staged: 0, unstaged: 0, untracked: 0 };

function facts(over: Partial<WorkspaceFactsView> = {}): WorkspaceFactsView {
  return {
    state: "present",
    branch: "yuki/task-1",
    changes: clean,
    ahead: 0,
    atRisk: { count: 0, samplePaths: [], complete: true },
    sizeBytes: 1024,
    ...over,
  };
}

/**
 * The settings a case starts from: only the finished rule on, so a group that tests one rule is
 * not answered by another. The shipped defaults are pinned on their own, and the order the rules
 * are looked for has its own group.
 */
function settings(
  over: Partial<WorkspaceCleanupSettings> = {},
): WorkspaceCleanupSettings {
  return {
    ...DEFAULT_WORKSPACE_CLEANUP_SETTINGS,
    merged: null,
    idle: null,
    ...over,
  };
}

function input(over: Partial<VerdictInput> = {}): VerdictInput {
  return {
    kind: "task",
    machineOnline: true,
    facts: facts(),
    task: {
      status: "done",
      archived: false,
      updatedAt: NOW - 10 * DAY,
      hasChildren: false,
      running: false,
    },
    settings: settings(),
    ...over,
  };
}

describe("the rules a host starts with", () => {
  it("has the finished and merged rules on, and the idle one off", () => {
    expect(DEFAULT_WORKSPACE_CLEANUP_SETTINGS).toEqual({
      finished: true,
      merged: 1,
      idle: null,
      keepIgnoredFiles: true,
      deleteMergedBranch: false,
    });
  });
});

describe("what is not the rules' to decide", () => {
  it("keeps a worktree on a machine that is not linked", () => {
    expect(verdictOf(input({ machineOnline: false }), NOW)).toEqual({
      action: "keep",
      cause: "machine-offline",
    });
  });

  it("keeps a directory that is gone, so the host drops the path of it", () => {
    expect(
      verdictOf(
        input({
          facts: facts({ state: "missing", changes: null, atRisk: null }),
        }),
        NOW,
      ),
    ).toEqual({ action: "keep", cause: "missing" });
  });

  it("keeps one a run is going in, whatever the rules say", () => {
    const at = input();
    expect(
      verdictOf(
        { ...at, task: { ...expectPresent(at.task), running: true } },
        NOW,
      ),
    ).toEqual({ action: "keep", cause: "run-going" });
  });

  it("keeps one git would not say of", () => {
    expect(
      verdictOf(
        input({ facts: facts({ state: "unreadable", changes: null }) }),
        NOW,
      ),
    ).toEqual({ action: "keep", cause: "unreadable" });
  });

  it("keeps one no scan has asked about yet", () => {
    expect(verdictOf(input({ facts: null }), NOW)).toEqual({
      action: "keep",
      cause: "unreadable",
    });
  });

  it("keeps a directory no task claims, for the user to remove by hand", () => {
    expect(verdictOf(input({ kind: "leftover", task: null }), NOW)).toEqual({
      action: "keep",
      cause: "leftover",
    });
  });

  it("keeps everything when no rule is switched on", () => {
    const off = settings({ finished: false, merged: null, idle: null });
    expect(anyRuleOn(off)).toBe(false);
    expect(verdictOf(input({ settings: off }), NOW)).toEqual({
      action: "keep",
      cause: "rules-off",
    });
  });
});

describe("the finished rule", () => {
  it("takes a done task's worktree when nothing in it is uncommitted", () => {
    expect(verdictOf(input(), NOW)).toEqual({
      action: "remove",
      rule: "finished",
    });
  });

  it("takes a cancelled task's and an archived one's", () => {
    const at = input();
    expect(
      verdictOf(
        { ...at, task: { ...expectPresent(at.task), status: "cancelled" } },
        NOW,
      ),
    ).toEqual({ action: "remove", rule: "finished" });
    expect(
      verdictOf(
        {
          ...at,
          task: {
            ...expectPresent(at.task),
            status: "in_review",
            archived: true,
          },
        },
        NOW,
      ),
    ).toEqual({ action: "remove", rule: "finished" });
  });

  it("leaves a task that is done only because its subtasks are, until it is archived", () => {
    const at = input();
    const parent = { ...expectPresent(at.task), hasChildren: true };
    expect(verdictOf({ ...at, task: parent }, NOW)).toEqual({
      action: "keep",
      cause: "no-rule-matched",
    });
    expect(
      verdictOf({ ...at, task: { ...parent, archived: true } }, NOW),
    ).toEqual({
      action: "remove",
      rule: "finished",
    });
  });

  it("is off when the user turns it off, even for a finished task", () => {
    // Another rule is on, so this is the finished rule being off rather than every rule: the task
    // is done, and its branch still has commits the checkout does not.
    const off = settings({ finished: false, merged: 1 });
    expect(
      verdictOf(input({ settings: off, facts: facts({ ahead: 3 }) }), NOW),
    ).toEqual({ action: "keep", cause: "no-rule-matched" });
  });
});

describe("what a rule never does", () => {
  it("leaves work that is not committed", () => {
    expect(
      verdictOf(
        input({
          facts: facts({ changes: { staged: 0, unstaged: 1, untracked: 0 } }),
        }),
        NOW,
      ),
    ).toEqual({ action: "keep", cause: "uncommitted", rule: "finished" });
  });

  it("leaves ignored files the project's checkout has no copy of", () => {
    expect(
      verdictOf(
        input({
          facts: facts({
            atRisk: { count: 1, samplePaths: [".env"], complete: true },
          }),
        }),
        NOW,
      ),
    ).toEqual({ action: "keep", cause: "ignored-files", rule: "finished" });
  });

  it("leaves one whose check of those files was cut short: doubt keeps it", () => {
    expect(
      verdictOf(
        input({
          facts: facts({
            atRisk: { count: 0, samplePaths: [], complete: false },
          }),
        }),
        NOW,
      ),
    ).toEqual({ action: "keep", cause: "ignored-files", rule: "finished" });
  });

  it("takes one with ignored files once the user turns that protection off", () => {
    expect(
      verdictOf(
        input({
          facts: facts({
            atRisk: { count: 1, samplePaths: [".env"], complete: true },
          }),
          settings: settings({ keepIgnoredFiles: false }),
        }),
        NOW,
      ),
    ).toEqual({ action: "remove", rule: "finished" });
  });

  it("leaves one git could not measure against any base, for the merged rule", () => {
    const only = settings({ finished: false, merged: 1, idle: null });
    const task = expectPresent(input().task);
    expect(
      verdictOf(
        input({
          settings: only,
          facts: facts({ ahead: null }),
          task: { ...task, status: "in_progress" },
        }),
        NOW,
      ),
    ).toEqual({ action: "keep", cause: "no-rule-matched" });
  });
});

describe("the merged rule", () => {
  const only = settings({ finished: false, merged: 1, idle: null });

  it("takes a worktree whose work has landed, once the task is quiet for its days", () => {
    const at = input({ settings: only });
    expect(
      verdictOf(
        { ...at, task: { ...expectPresent(at.task), status: "in_review" } },
        NOW,
      ),
    ).toEqual({ action: "remove", rule: "merged" });
  });

  it("says how many days are left when it is not due yet", () => {
    const at = input({ settings: only });
    expect(
      verdictOf(
        {
          ...at,
          task: {
            ...expectPresent(at.task),
            status: "in_review",
            updatedAt: NOW - DAY / 2,
          },
        },
        NOW,
      ),
    ).toEqual({
      action: "keep",
      cause: "waiting",
      rule: "merged",
      waiting: { elapsedDays: 0, afterDays: 1 },
    });
  });

  it("leaves a worktree whose branch still has commits of its own", () => {
    const at = input({ settings: only, facts: facts({ ahead: 2 }) });
    expect(
      verdictOf(
        { ...at, task: { ...expectPresent(at.task), status: "in_review" } },
        NOW,
      ),
    ).toEqual({ action: "keep", cause: "no-rule-matched" });
  });
});

describe("the idle rule", () => {
  const only = settings({ finished: false, merged: null, idle: 30 });

  it("takes a worktree of a task that has been quiet for its days", () => {
    const at = input({ settings: only });
    expect(
      verdictOf(
        {
          ...at,
          task: {
            ...expectPresent(at.task),
            status: "in_review",
            updatedAt: NOW - 40 * DAY,
          },
        },
        NOW,
      ),
    ).toEqual({ action: "remove", rule: "idle" });
  });

  it("says how many days are left when it is not due yet", () => {
    const at = input({ settings: only });
    expect(
      verdictOf(
        {
          ...at,
          task: {
            ...expectPresent(at.task),
            status: "in_progress",
            updatedAt: NOW - 10 * DAY,
          },
        },
        NOW,
      ),
    ).toEqual({
      action: "keep",
      cause: "waiting",
      rule: "idle",
      waiting: { elapsedDays: 10, afterDays: 30 },
    });
  });

  it("never takes one with work not committed, however quiet", () => {
    const at = input({
      settings: only,
      facts: facts({ changes: { staged: 1, unstaged: 0, untracked: 0 } }),
    });
    expect(
      verdictOf(
        {
          ...at,
          task: { ...expectPresent(at.task), updatedAt: NOW - 40 * DAY },
        },
        NOW,
      ),
    ).toEqual({ action: "keep", cause: "uncommitted", rule: "idle" });
  });
});

describe("the order the rules are looked for", () => {
  it("takes a finished task by the finished rule, not a rule that counts days", () => {
    const all = settings({ finished: true, merged: 1, idle: 7 });
    const at = input({ settings: all });
    expect(
      verdictOf(
        {
          ...at,
          task: { ...expectPresent(at.task), updatedAt: NOW - 40 * DAY },
        },
        NOW,
      ),
    ).toEqual({ action: "remove", rule: "finished" });
  });

  it("takes a merged worktree before the idle rule is asked", () => {
    const all = settings({ finished: false, merged: 1, idle: 7 });
    const at = input({ settings: all });
    expect(
      verdictOf(
        {
          ...at,
          task: {
            ...expectPresent(at.task),
            status: "in_review",
            updatedAt: NOW - 40 * DAY,
          },
        },
        NOW,
      ),
    ).toEqual({ action: "remove", rule: "merged" });
  });

  it("never falsely removes when task timestamps produce non-finite quiet days", () => {
    const only = settings({ finished: false, merged: 1, idle: null });
    const at = input({ settings: only });
    for (const updatedAt of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      const verdict = verdictOf(
        {
          ...at,
          task: {
            ...expectPresent(at.task),
            status: "in_review",
            updatedAt,
          },
        },
        NOW,
      );
      expect(verdict.action).toBe("keep");
      expect(verdict).toMatchObject({
        action: "keep",
        cause: "waiting",
        rule: "merged",
      });
    }
  });
});

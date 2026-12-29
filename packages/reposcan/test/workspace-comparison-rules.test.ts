import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatComparisonSnapshot } from "@yuki/client-contracts";
import {
  classifyComparisonDecision,
  filterIgnoredFiles,
  gitCleanupCounts,
  isRegenerableIgnoredEntry,
  parseRemoteRefs,
  rankAtRiskPaths,
  resolveDefaultRemoteCandidate,
  selectAutomaticComparisonTarget,
  selectFallbackNonTaskRemote,
  splitRemoteShortName,
} from "@yuki/native";
import { keptForIgnoredFiles } from "../src/ignored-files";
import {
  chooseComparisonTarget,
  classifyComparisonHead,
  classifyComparisonState,
  classifyMergeBase,
  needsTreeComparison,
  resolveComparisonTarget,
  selectFetchRemote,
} from "../src/workspace-comparison";
import { rowsOf } from "../src/workspace-output";
import {
  canFallbackToCachedRemote,
  classifyBaseSyncKind,
  classifyLocalBranchAncestry,
  isValidRemoteFetchTarget,
  parseRemoteNames,
  parseRemoteTrackingRefs,
  parseUpstreamTrackingRef,
} from "../src/worktree-base";
import {
  AT_RISK_RANK_GOLDEN,
  COMPARISON_STATE_GOLDEN,
  IGNORED_FILTER_GOLDEN,
  IGNORED_RETENTION_GOLDEN,
  PARSE_REMOTE_REFS_GOLDEN,
  TARGET_SELECTION_GOLDEN,
  WORKTREE_DEFAULT_REMOTE_GOLDEN,
} from "./fixtures/workspace-comparison-golden";

describe("pure rule boundary isolation (G2/P4)", () => {
  it("calls @yuki/native directly across reposcan modules with no pass-through *-rules files or dead automaticTarget", () => {
    for (const removed of [
      "workspace-comparison-rules.ts",
      "worktree-base-rules.ts",
    ]) {
      expect(existsSync(join(import.meta.dirname, "..", "src", removed))).toBe(
        false,
      );
    }
    for (const file of [
      "workspace-comparison.ts",
      "worktree-base.ts",
      "workspace-ops.ts",
      "remote-git.ts",
      "branches.ts",
      "ignored-files.ts",
      "cleanup.ts",
    ]) {
      const source = readFileSync(
        join(import.meta.dirname, "..", "src", file),
        "utf8",
      );
      expect(source).toMatch(/from\s+["']@yuki\/native["']/u);
    }
    for (const file of [
      "workspace-comparison.ts",
      "workspace-ops.ts",
      "index.ts",
    ]) {
      const source = readFileSync(
        join(import.meta.dirname, "..", "src", file),
        "utf8",
      );
      expect(source).not.toContain("automaticTarget");
    }
  });
});

describe("workspace-comparison-rules (pure)", () => {
  it.each(PARSE_REMOTE_REFS_GOLDEN)(
    "parseRemoteRefs: $name",
    ({ stdout, expectedRefs, expectedDefaults }) => {
      const parsed = parseRemoteRefs(stdout);
      expect([...parsed.refs.entries()]).toEqual(expectedRefs);
      expect([...parsed.defaults.entries()]).toEqual(expectedDefaults);
    },
  );

  it.each(TARGET_SELECTION_GOLDEN)(
    "target selection priority: $name",
    ({ refs, defaults, options, expectedAutomatic, expectedChosen }) => {
      const available = {
        refs: new Map(refs),
        defaults: new Map(defaults),
      };
      expect(selectAutomaticComparisonTarget(available, options)).toBe(
        expectedAutomatic,
      );
      expect(chooseComparisonTarget(available, options)).toBe(expectedChosen);
    },
  );

  it("resolves target in linear time with 5,000 task branches and one non-task ref", () => {
    const refs = new Map<string, string>();
    for (let i = 1; i <= 5000; i++) {
      refs.set(`origin/yuki/task-${String(i)}`, String(i).padStart(40, "0"));
    }
    refs.set("origin/trunk", "f".repeat(40));
    const available = { refs, defaults: new Map<string, string>() };
    const started = performance.now();
    expect(selectAutomaticComparisonTarget(available, {})).toBe("origin/trunk");
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("selects the fetch remote and validates refspec-safe branch names", () => {
    const remotes = "upstream\norigin\n-bad\nbad name\nfork\n";
    expect(selectFetchRemote(remotes, "fork/release/v1", "upstream")).toEqual({
      remote: "fork",
      safeBranch: "release/v1",
    });
    expect(selectFetchRemote(remotes, "fork/bad:refspec", "upstream")).toEqual({
      remote: "fork",
      safeBranch: null,
    });
    expect(selectFetchRemote(remotes, null, "upstream")).toEqual({
      remote: "upstream",
      safeBranch: null,
    });
    expect(selectFetchRemote(remotes, null, undefined)).toEqual({
      remote: "origin",
      safeBranch: null,
    });
    expect(selectFetchRemote("upstream\nfork\n", null, undefined)).toEqual({
      remote: "upstream",
      safeBranch: null,
    });
    expect(
      selectFetchRemote(remotes, "missing/main", undefined),
    ).toBeUndefined();
    expect(selectFetchRemote("", null, undefined)).toBeUndefined();
  });

  it("resolves target OID, unborn/error HEAD, and unique/unrelated/crossed merge-bases", () => {
    const available = parseRemoteRefs(
      [
        "refs/remotes/origin/main\taaa\t",
        "refs/remotes/origin/HEAD\taaa\trefs/remotes/origin/main",
      ].join("\n"),
    );
    expect(resolveComparisonTarget(available, {})).toEqual({
      branches: ["origin/main"],
      target: "origin/main",
      oid: "aaa",
    });
    expect(
      resolveComparisonTarget(available, { savedComparison: "origin/gone" }),
    ).toEqual({
      branches: ["origin/main"],
      target: "origin/gone",
      oid: undefined,
    });

    expect(
      classifyComparisonHead({ ok: true, stdout: "  bbb\n", said: "" }),
    ).toEqual({ ok: true, head: "bbb" });
    expect(
      classifyComparisonHead({
        ok: false,
        stdout: "",
        said: "reading HEAD (exit 1)",
      }),
    ).toEqual({ ok: false, state: "unborn" });
    expect(
      classifyComparisonHead({ ok: false, stdout: "", said: "fatal: corrupt" }),
    ).toEqual({ ok: false, state: "error" });

    expect(
      classifyMergeBase(
        { ok: true, stdout: "ccc\n", said: "" },
        "origin/main",
        "aaa",
        "bbb",
      ),
    ).toEqual({
      ok: true,
      range: {
        base: "ccc",
        head: "bbb",
        oid: "aaa",
        snapshot: formatComparisonSnapshot({
          target: "origin/main",
          oid: "aaa",
          base: "ccc",
          head: "bbb",
        }),
      },
    });
    expect(
      classifyMergeBase(
        { ok: false, stdout: "", said: "finding common ancestor (exit 1)" },
        "origin/main",
        "aaa",
        "bbb",
      ),
    ).toEqual({ ok: false, state: "unrelated" });
    expect(
      classifyMergeBase(
        { ok: true, stdout: "ccc\nddd\n", said: "" },
        "origin/main",
        "aaa",
        "bbb",
      ),
    ).toEqual({ ok: false, state: "error", cause: "crossed" });
    expect(
      classifyMergeBase(
        { ok: true, stdout: "", said: "" },
        "origin/main",
        "aaa",
        "bbb",
      ),
    ).toEqual({ ok: false, state: "error" });
  });

  it.each(COMPARISON_STATE_GOLDEN)(
    "comparison state classification: $name",
    ({ input, expectedNeedsTree, expectedState }) => {
      expect(needsTreeComparison(input)).toBe(expectedNeedsTree);
      expect(classifyComparisonState(input)).toBe(expectedState);
    },
  );

  it("rowsOf splits LF lines and drops only a single trailing empty sentinel", () => {
    expect(rowsOf("")).toEqual([]);
    expect(rowsOf("a\nb\n")).toEqual(["a", "b"]);
    expect(rowsOf("a\n\nb\n")).toEqual(["a", "", "b"]);
  });
});

describe("worktree-base-rules (pure)", () => {
  it.each(WORKTREE_DEFAULT_REMOTE_GOLDEN)(
    "resolveDefaultRemoteCandidate: $name",
    ({
      remotes,
      refs,
      defaults,
      configuredDefaultBranch,
      taskBranchPrefix,
      expected,
    }) => {
      expect(
        resolveDefaultRemoteCandidate(
          remotes,
          new Map(refs),
          new Map(defaults),
          configuredDefaultBranch,
          taskBranchPrefix,
        ),
      ).toEqual(expected);
    },
  );

  it("parses remote names, tracking refs, and upstream refs without I/O", () => {
    expect(parseRemoteNames(" origin \n\nupstream\n")).toEqual([
      "origin",
      "upstream",
    ]);
    const parsed = parseRemoteTrackingRefs(
      "origin\nupstream\n",
      "refs/remotes/origin/HEAD\t111\trefs/remotes/origin/main\nrefs/remotes/origin/main\t111\t\n",
    );
    expect(parsed.remotes).toEqual(["origin", "upstream"]);
    expect([...parsed.refs.entries()]).toEqual([["origin/main", "111"]]);
    expect([...parsed.defaults.entries()]).toEqual([
      ["origin/HEAD", "origin/main"],
    ]);
    expect(
      parseRemoteTrackingRefs("", "refs/remotes/origin/main\t111\t"),
    ).toEqual({
      remotes: [],
      refs: new Map(),
      defaults: new Map(),
    });

    expect(
      parseUpstreamTrackingRef(
        "refs/heads/main\trefs/remotes/upstream/main\n",
        "main",
        "origin",
        "main",
      ),
    ).toBe("refs/remotes/upstream/main");
    expect(
      parseUpstreamTrackingRef(
        "refs/heads/main\trefs/heads/other\n",
        "main",
        "origin",
        "main",
      ),
    ).toBe("refs/remotes/origin/main");
  });

  it("splits remote short names longest-first and rejects HEAD or empty branch", () => {
    expect(
      splitRemoteShortName(["team", "team/corp"], "team/corp/release/v1"),
    ).toEqual({
      remote: "team/corp",
      remoteBranch: "release/v1",
      trackingRef: "refs/remotes/team/corp/release/v1",
      shortName: "team/corp/release/v1",
    });
    expect(splitRemoteShortName(["origin"], "origin/HEAD")).toBeUndefined();
    expect(splitRemoteShortName(["origin"], "origin/")).toBeUndefined();
    expect(splitRemoteShortName(["origin"], "other/main")).toBeUndefined();
  });

  it("selects a sole fallback non-task remote only when unique", () => {
    expect(
      selectFallbackNonTaskRemote(
        ["origin"],
        new Map([
          ["origin/yuki/task-1", "1"],
          ["origin/team/feature", "2"],
          ["origin/trunk", "3"],
        ]),
        "team",
      ),
    ).toEqual({
      remote: "origin",
      remoteBranch: "trunk",
      trackingRef: "refs/remotes/origin/trunk",
      shortName: "origin/trunk",
    });
    expect(
      selectFallbackNonTaskRemote(
        ["origin"],
        new Map([
          ["origin/trunk", "1"],
          ["origin/staging", "2"],
        ]),
      ),
    ).toBeUndefined();
  });

  it("validates remote fetch targets, classifies base kinds, ancestry, and cached fallback safety", () => {
    expect(
      isValidRemoteFetchTarget({
        remote: "origin",
        remoteBranch: "release/v1",
        trackingRef: "refs/remotes/origin/release/v1",
      }),
    ).toBe(true);
    expect(
      isValidRemoteFetchTarget({
        remote: "--upload-pack=evil",
        remoteBranch: "main",
        trackingRef: "refs/remotes/origin/main",
      }),
    ).toBe(false);
    expect(
      isValidRemoteFetchTarget({
        remote: "origin",
        remoteBranch: "main:refs/heads/pwn",
        trackingRef: "refs/remotes/origin/main",
      }),
    ).toBe(false);
    expect(
      isValidRemoteFetchTarget({
        remote: "origin",
        remoteBranch: "main",
        trackingRef: "refs/heads/main",
      }),
    ).toBe(false);

    expect(classifyBaseSyncKind(undefined)).toBe("default");
    expect(classifyBaseSyncKind("")).toBe("default");
    expect(classifyBaseSyncKind("custom/branch", 42)).toBe("task_branch");
    expect(classifyBaseSyncKind("yuki/task-9")).toBe("task_branch");
    expect(classifyBaseSyncKind("refs/tags/v1.0")).toBe("tag_ref");
    expect(classifyBaseSyncKind("refs/heads/main")).toBe("local_ref");
    expect(classifyBaseSyncKind("refs/remotes/origin/main")).toBe("remote_ref");
    expect(classifyBaseSyncKind("develop")).toBe("unqualified");

    expect(
      classifyLocalBranchAncestry({
        localOid: "aaa",
        remoteOid: "aaa",
        localIsAncestorOfRemote: true,
        remoteIsAncestorOfLocal: true,
      }),
    ).toBe("up_to_date");
    expect(
      classifyLocalBranchAncestry({
        localOid: "aaa",
        remoteOid: "bbb",
        localIsAncestorOfRemote: true,
        remoteIsAncestorOfLocal: false,
      }),
    ).toBe("fast_forwarded");
    expect(
      classifyLocalBranchAncestry({
        localOid: "aaa",
        remoteOid: "bbb",
        localIsAncestorOfRemote: false,
        remoteIsAncestorOfLocal: true,
      }),
    ).toBe("local_ahead");
    expect(
      classifyLocalBranchAncestry({
        localOid: "aaa",
        remoteOid: "bbb",
        localIsAncestorOfRemote: false,
        remoteIsAncestorOfLocal: false,
      }),
    ).toBe("diverged");

    // Offline network failure with cached OID falls back safely.
    expect(
      canFallbackToCachedRemote({
        isWorktreeFailure: true,
        isGitMissing: false,
        failureSaid: "fatal: unable to access 'origin': Could not resolve host",
        hasCachedOid: true,
      }),
    ).toBe(true);
    // Authoritative rejections (missing git, auth, missing remote ref) never fall back.
    expect(
      canFallbackToCachedRemote({
        isWorktreeFailure: true,
        isGitMissing: true,
        failureSaid: "git could not be run",
        hasCachedOid: true,
      }),
    ).toBe(false);
    expect(
      canFallbackToCachedRemote({
        isWorktreeFailure: true,
        isGitMissing: false,
        failureSaid: "fatal: Authentication failed for 'https://example.com'",
        hasCachedOid: true,
      }),
    ).toBe(false);
    expect(
      canFallbackToCachedRemote({
        isWorktreeFailure: true,
        isGitMissing: false,
        failureSaid: "fatal: couldn't find remote ref release/v3",
        hasCachedOid: true,
      }),
    ).toBe(false);
    expect(
      canFallbackToCachedRemote({
        isWorktreeFailure: true,
        isGitMissing: false,
        failureSaid: "fatal: unable to access 'origin': Could not resolve host",
        hasCachedOid: false,
      }),
    ).toBe(false);
  });
});

describe("ignored-files, cleanup counting, and worktree lifecycle retention rules (P4)", () => {
  it.each(IGNORED_FILTER_GOLDEN)(
    "filterIgnoredFiles: $name",
    ({ stdout, maxRows, expectedRows, expectedTruncated }) => {
      expect(filterIgnoredFiles(stdout, maxRows)).toEqual({
        rows: [...expectedRows],
        truncated: expectedTruncated,
      });
    },
  );

  it("matches single-entry regenerable checks for directories, custom hooks, and file lookalikes", () => {
    expect(isRegenerableIgnoredEntry("node_modules", undefined, true)).toBe(
      true,
    );
    expect(isRegenerableIgnoredEntry(".umi-production", "front", true)).toBe(
      true,
    );
    expect(isRegenerableIgnoredEntry(".umi-production", "front", false)).toBe(
      false,
    );
    expect(isRegenerableIgnoredEntry("_", ".husky", true)).toBe(true);
    expect(isRegenerableIgnoredEntry("_", ".husky", false)).toBe(false);
    expect(isRegenerableIgnoredEntry("_", "other", true)).toBe(false);
    expect(isRegenerableIgnoredEntry("pre-commit", ".husky", false)).toBe(
      false,
    );
    expect(isRegenerableIgnoredEntry(".env", undefined, false)).toBe(false);
    expect(isRegenerableIgnoredEntry("app.log", undefined, false)).toBe(true);
  });

  it.each(AT_RISK_RANK_GOLDEN)(
    "rankAtRiskPaths: $name",
    ({ paths, sampleLimit, expected }) => {
      expect(rankAtRiskPaths(paths, sampleLimit)).toEqual([...expected]);
    },
  );

  it("enforces conservative ignored-file retention, comparison decisions, and cleanup counting", () => {
    for (const c of IGNORED_RETENTION_GOLDEN) {
      expect(keptForIgnoredFiles(c.input), c.name).toBe(c.expected);
    }
    expect(
      classifyComparisonDecision({
        freshness: "fetched",
        branch: "topic",
        target: "origin/main",
        base: "111",
        head: "222",
        oid: "333",
        hasCommittedChanges: true,
        treesEqual: true,
      }),
    ).toEqual({ state: "equivalent", needsTree: true });
    expect(gitCleanupCounts("")).toEqual({
      staged: 0,
      unstaged: 0,
      untracked: 0,
    });
    expect(gitCleanupCounts("?? .hidden\n!! ignored\nMM both\n")).toEqual({
      staged: 1,
      unstaged: 1,
      untracked: 1,
    });
  });
});

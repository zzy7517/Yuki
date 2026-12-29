import type { WorkspaceComparison } from "@yuki/client-contracts";
import type { NativeRemoteCandidate } from "@yuki/native";
import type { AtRiskFiles } from "../../src/ignored-files";
import type { ComparisonOptions } from "../../src/workspace-types";

export interface ParseRemoteRefsCase {
  readonly name: string;
  readonly stdout: string;
  readonly expectedRefs: readonly (readonly [string, string])[];
  readonly expectedDefaults: readonly (readonly [string, string])[];
}

export interface TargetSelectionCase {
  readonly name: string;
  readonly refs: readonly (readonly [string, string])[];
  readonly defaults: readonly (readonly [string, string])[];
  readonly options: ComparisonOptions;
  readonly expectedAutomatic: string | null;
  readonly expectedChosen: string | null;
}

export interface ComparisonStateCase {
  readonly name: string;
  readonly input: {
    readonly freshness: WorkspaceComparison["freshness"];
    readonly branch: string | null;
    readonly target: string;
    readonly base: string;
    readonly head: string;
    readonly oid: string;
    readonly hasCommittedChanges: boolean;
    readonly treesEqual: boolean;
  };
  readonly expectedNeedsTree: boolean;
  readonly expectedState: WorkspaceComparison["state"];
}

export interface WorktreeDefaultRemoteCase {
  readonly name: string;
  readonly remotes: readonly string[];
  readonly refs: readonly (readonly [string, string])[];
  readonly defaults: readonly (readonly [string, string])[];
  readonly configuredDefaultBranch?: string | null;
  readonly taskBranchPrefix?: string;
  readonly expected: NativeRemoteCandidate | undefined;
}

/** Shared golden vectors for `parseRemoteRefs` across local, remote, and Blood `comparison.blood` parity. */
export const PARSE_REMOTE_REFS_GOLDEN: readonly ParseRemoteRefsCase[] = [
  {
    name: "empty output",
    stdout: "",
    expectedRefs: [],
    expectedDefaults: [],
  },
  {
    name: "multiple remotes with symbolic HEADs, slash branches, and Unicode branch names",
    stdout: [
      "refs/remotes/origin/HEAD\t1111111111111111111111111111111111111111\trefs/remotes/origin/main",
      "refs/remotes/origin/main\t1111111111111111111111111111111111111111\t",
      "refs/remotes/origin/release/v3\t2222222222222222222222222222222222222222\t",
      "refs/remotes/upstream/HEAD\t3333333333333333333333333333333333333333\trefs/remotes/upstream/develop",
      "refs/remotes/upstream/develop\t3333333333333333333333333333333333333333\t",
      "refs/remotes/fork/特性/中文-🌳\t4444444444444444444444444444444444444444\t",
      "",
    ].join("\n"),
    expectedRefs: [
      ["origin/main", "1111111111111111111111111111111111111111"],
      ["origin/release/v3", "2222222222222222222222222222222222222222"],
      ["upstream/develop", "3333333333333333333333333333333333333333"],
      ["fork/特性/中文-🌳", "4444444444444444444444444444444444444444"],
    ],
    expectedDefaults: [
      ["origin/HEAD", "origin/main"],
      ["upstream/HEAD", "upstream/develop"],
    ],
  },
  {
    name: "ignores detached remote HEAD without symref, cross-namespace symrefs, and non-remote lines",
    stdout: [
      "refs/heads/main\taaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\t",
      "refs/remotes/origin/HEAD\tbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\t",
      "refs/remotes/origin/HEAD\tbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/heads/main",
      "refs/remotes/origin/main\tdddddddddddddddddddddddddddddddddddddddd\trefs/heads/main",
      "refs/remotes/origin/trunk\tcccccccccccccccccccccccccccccccccccccccc\t",
      "\t\t",
      "refs/remotes/origin/empty-oid\t\t",
    ].join("\n"),
    expectedRefs: [
      ["origin/trunk", "cccccccccccccccccccccccccccccccccccccccc"],
    ],
    expectedDefaults: [],
  },
];

const MULTI_REMOTE_REFS: readonly (readonly [string, string])[] = [
  ["origin/main", "111"],
  ["origin/master", "112"],
  ["origin/develop", "113"],
  ["origin/release/stable", "114"],
  ["origin/yuki/task-245", "115"],
  ["origin/team/add-chat", "116"],
  ["upstream/main", "211"],
  ["upstream/develop", "212"],
  ["fork/hotfix", "311"],
];

const MULTI_REMOTE_DEFAULTS: readonly (readonly [string, string])[] = [
  ["origin/HEAD", "origin/main"],
  ["upstream/HEAD", "upstream/develop"],
];

/**
 * Shared priority matrix for `selectAutomaticComparisonTarget` and `chooseComparisonTarget`.
 * Priority: savedComparison > explicitBase > defaultBranch > bound remote HEAD > other remote HEAD
 * > origin/main > origin/master > other main|master > safe base hint > unique non-task ref.
 */
export const TARGET_SELECTION_GOLDEN: readonly TargetSelectionCase[] = [
  {
    name: "saved comparison overrides explicit base, defaultBranch, and bound remote",
    refs: MULTI_REMOTE_REFS,
    defaults: MULTI_REMOTE_DEFAULTS,
    options: {
      savedComparison: "fork/hotfix",
      remoteName: "upstream",
      defaultBranch: "develop",
      base: "origin/main",
      explicitBase: true,
    },
    expectedAutomatic: "origin/main",
    expectedChosen: "fork/hotfix",
  },
  {
    name: "saved comparison pointing to deleted branch is still returned so caller reports missing",
    refs: MULTI_REMOTE_REFS,
    defaults: MULTI_REMOTE_DEFAULTS,
    options: {
      savedComparison: "origin/deleted-branch",
      defaultBranch: "main",
    },
    expectedAutomatic: "origin/main",
    expectedChosen: "origin/deleted-branch",
  },
  {
    name: "explicitBase overrides defaultBranch even across remotes when full remote ref exists",
    refs: MULTI_REMOTE_REFS,
    defaults: MULTI_REMOTE_DEFAULTS,
    options: {
      remoteName: "upstream",
      defaultBranch: "develop",
      base: "refs/remotes/fork/hotfix",
      explicitBase: true,
    },
    expectedAutomatic: "fork/hotfix",
    expectedChosen: "fork/hotfix",
  },
  {
    name: "explicitBase sharing taskBranchPrefix is preserved, while legacy yuki/task-N falls back",
    refs: MULTI_REMOTE_REFS,
    defaults: MULTI_REMOTE_DEFAULTS,
    options: {
      taskBranchPrefix: "release",
      defaultBranch: "main",
      base: "release/stable",
      explicitBase: true,
    },
    expectedAutomatic: "origin/release/stable",
    expectedChosen: "origin/release/stable",
  },
  {
    name: "explicitBase pointing to legacy task branch falls through to defaultBranch",
    refs: MULTI_REMOTE_REFS,
    defaults: MULTI_REMOTE_DEFAULTS,
    options: {
      defaultBranch: "develop",
      base: "origin/yuki/task-245",
      explicitBase: true,
    },
    expectedAutomatic: "origin/develop",
    expectedChosen: "origin/develop",
  },
  {
    name: "missing explicitBase falls through to configured defaultBranch",
    refs: MULTI_REMOTE_REFS,
    defaults: MULTI_REMOTE_DEFAULTS,
    options: {
      defaultBranch: "develop",
      base: "nonexistent",
      explicitBase: true,
    },
    expectedAutomatic: "origin/develop",
    expectedChosen: "origin/develop",
  },
  {
    name: "configured defaultBranch missing on bound remote returns null without falling back",
    refs: MULTI_REMOTE_REFS,
    defaults: MULTI_REMOTE_DEFAULTS,
    options: {
      remoteName: "upstream",
      defaultBranch: "release/stable",
    },
    expectedAutomatic: null,
    expectedChosen: null,
  },
  {
    name: "bound remote uses its own remote HEAD ahead of origin/HEAD and origin/main",
    refs: MULTI_REMOTE_REFS,
    defaults: MULTI_REMOTE_DEFAULTS,
    options: {
      remoteName: "upstream",
    },
    expectedAutomatic: "upstream/develop",
    expectedChosen: "upstream/develop",
  },
  {
    name: "unbound checkout prefers origin/HEAD ahead of upstream/HEAD",
    refs: MULTI_REMOTE_REFS,
    defaults: MULTI_REMOTE_DEFAULTS,
    options: {},
    expectedAutomatic: "origin/main",
    expectedChosen: "origin/main",
  },
  {
    name: "other remote HEAD beats origin/main when origin/HEAD is absent",
    refs: MULTI_REMOTE_REFS,
    defaults: [["upstream/HEAD", "upstream/develop"]],
    options: {},
    expectedAutomatic: "upstream/develop",
    expectedChosen: "upstream/develop",
  },
  {
    name: "remote HEAD pointing to a task branch is skipped in favor of origin/main",
    refs: [
      ["origin/yuki/fix-ui", "1"],
      ["origin/team/add-chat", "2"],
      ["origin/main", "3"],
    ],
    defaults: [["origin/HEAD", "origin/yuki/fix-ui"]],
    options: {
      taskBranchPrefix: "team",
      base: "team/add-chat",
    },
    expectedAutomatic: "origin/main",
    expectedChosen: "origin/main",
  },
  {
    name: "origin/master is used when origin/HEAD and origin/main are absent",
    refs: [
      ["upstream/main", "1"],
      ["origin/master", "2"],
      ["origin/develop", "3"],
    ],
    defaults: [],
    options: {},
    expectedAutomatic: "origin/master",
    expectedChosen: "origin/master",
  },
  {
    name: "other remote main/master beats safe base hint when origin has neither",
    refs: [
      ["upstream/master", "1"],
      ["origin/develop", "2"],
    ],
    defaults: [],
    options: { base: "develop" },
    expectedAutomatic: "upstream/master",
    expectedChosen: "upstream/master",
  },
  {
    name: "safe non-task base hint breaks tie among custom non-main branches",
    refs: [
      ["origin/trunk", "1"],
      ["origin/staging", "2"],
    ],
    defaults: [],
    options: { base: "refs/heads/staging" },
    expectedAutomatic: "origin/staging",
    expectedChosen: "origin/staging",
  },
  {
    name: "sole non-task remote ref is chosen when no HEAD, main/master, or hint matches",
    refs: [
      ["origin/yuki/task-9", "1"],
      ["origin/yuki-2/fix-bug", "2"],
      ["origin/trunk", "3"],
    ],
    defaults: [],
    options: {},
    expectedAutomatic: "origin/trunk",
    expectedChosen: "origin/trunk",
  },
  {
    name: "ambiguous multiple custom non-task refs without default return null",
    refs: [
      ["origin/trunk", "1"],
      ["origin/staging", "2"],
    ],
    defaults: [],
    options: {},
    expectedAutomatic: null,
    expectedChosen: null,
  },
];

/** Shared comparison state classification vectors across detached, same, merged, ahead, diverged, equivalent, error. */
export const COMPARISON_STATE_GOLDEN: readonly ComparisonStateCase[] = [
  {
    name: "failed freshness always yields error and skips tree check",
    input: {
      freshness: "failed",
      branch: "topic",
      target: "origin/main",
      base: "111",
      head: "222",
      oid: "333",
      hasCommittedChanges: true,
      treesEqual: true,
    },
    expectedNeedsTree: false,
    expectedState: "error",
  },
  {
    name: "detached HEAD yields detached even when ahead or diverged",
    input: {
      freshness: "cached",
      branch: null,
      target: "origin/main",
      base: "111",
      head: "222",
      oid: "333",
      hasCommittedChanges: true,
      treesEqual: false,
    },
    expectedNeedsTree: false,
    expectedState: "detached",
  },
  {
    name: "branch matching target remote branch name yields same",
    input: {
      freshness: "cached",
      branch: "release/v3",
      target: "origin/release/v3",
      base: "111",
      head: "222",
      oid: "333",
      hasCommittedChanges: true,
      treesEqual: false,
    },
    expectedNeedsTree: false,
    expectedState: "same",
  },
  {
    name: "base === head yields merged",
    input: {
      freshness: "fetched",
      branch: "topic",
      target: "origin/main",
      base: "222",
      head: "222",
      oid: "333",
      hasCommittedChanges: false,
      treesEqual: false,
    },
    expectedNeedsTree: false,
    expectedState: "merged",
  },
  {
    name: "base === oid yields ahead",
    input: {
      freshness: "cached",
      branch: "topic",
      target: "origin/main",
      base: "333",
      head: "222",
      oid: "333",
      hasCommittedChanges: true,
      treesEqual: false,
    },
    expectedNeedsTree: false,
    expectedState: "ahead",
  },
  {
    name: "diverged with identical trees and committed changes yields equivalent",
    input: {
      freshness: "fetched",
      branch: "topic",
      target: "origin/main",
      base: "111",
      head: "222",
      oid: "333",
      hasCommittedChanges: true,
      treesEqual: true,
    },
    expectedNeedsTree: true,
    expectedState: "equivalent",
  },
  {
    name: "diverged with empty committed diff stays diverged even if treesEqual is true",
    input: {
      freshness: "cached",
      branch: "topic",
      target: "origin/main",
      base: "111",
      head: "222",
      oid: "333",
      hasCommittedChanges: false,
      treesEqual: true,
    },
    expectedNeedsTree: true,
    expectedState: "diverged",
  },
  {
    name: "diverged with differing trees yields diverged",
    input: {
      freshness: "cached",
      branch: "topic",
      target: "origin/main",
      base: "111",
      head: "222",
      oid: "333",
      hasCommittedChanges: true,
      treesEqual: false,
    },
    expectedNeedsTree: true,
    expectedState: "diverged",
  },
];

/** Shared golden vectors for `resolveDefaultRemoteCandidate` in worktree base sync. */
export const WORKTREE_DEFAULT_REMOTE_GOLDEN: readonly WorktreeDefaultRemoteCase[] =
  [
    {
      name: "configured defaultBranch takes priority even when not yet fetched locally",
      remotes: ["origin", "upstream"],
      refs: [["origin/main", "111"]],
      defaults: [["origin/HEAD", "origin/main"]],
      configuredDefaultBranch: "release/v3",
      taskBranchPrefix: "release",
      expected: {
        remote: "origin",
        remoteBranch: "release/v3",
        trackingRef: "refs/remotes/origin/release/v3",
        shortName: "origin/release/v3",
      },
    },
    {
      name: "remote name with slash uses longest-match remote prefix",
      remotes: ["team", "team/upstream"],
      refs: [["team/upstream/main", "111"]],
      defaults: [["team/upstream/HEAD", "team/upstream/main"]],
      expected: {
        remote: "team/upstream",
        remoteBranch: "main",
        trackingRef: "refs/remotes/team/upstream/main",
        shortName: "team/upstream/main",
      },
    },
    {
      name: "legacy task branch in configuredDefaultBranch is ignored in favor of origin/HEAD",
      remotes: ["origin"],
      refs: [
        ["origin/main", "111"],
        ["origin/yuki/task-245", "222"],
      ],
      defaults: [["origin/HEAD", "origin/main"]],
      configuredDefaultBranch: "yuki/task-245",
      expected: {
        remote: "origin",
        remoteBranch: "main",
        trackingRef: "refs/remotes/origin/main",
        shortName: "origin/main",
      },
    },
    {
      name: "bound single-element remote list excludes origin defaults",
      remotes: ["upstream"],
      refs: [
        ["origin/main", "111"],
        ["upstream/develop", "222"],
      ],
      defaults: [
        ["origin/HEAD", "origin/main"],
        ["upstream/HEAD", "upstream/develop"],
      ],
      expected: {
        remote: "upstream",
        remoteBranch: "develop",
        trackingRef: "refs/remotes/upstream/develop",
        shortName: "upstream/develop",
      },
    },
    {
      name: "skips remote HEAD pointing to a task branch",
      remotes: ["origin"],
      refs: [
        ["origin/team/fix-bug", "111"],
        ["origin/master", "222"],
      ],
      defaults: [["origin/HEAD", "origin/team/fix-bug"]],
      taskBranchPrefix: "team",
      expected: {
        remote: "origin",
        remoteBranch: "master",
        trackingRef: "refs/remotes/origin/master",
        shortName: "origin/master",
      },
    },
    {
      name: "empty remotes returns undefined",
      remotes: [],
      refs: [],
      defaults: [],
      configuredDefaultBranch: "main",
      expected: undefined,
    },
  ];

export interface IgnoredFilterCase {
  readonly name: string;
  readonly stdout: string;
  readonly maxRows: number;
  readonly expectedRows: readonly string[];
  readonly expectedTruncated: boolean;
}

/** Shared golden vectors for batch ignored-file filtering (`filterIgnoredFiles`). */
export const IGNORED_FILTER_GOLDEN: readonly IgnoredFilterCase[] = [
  {
    name: "drops regenerable dirs and disposable files while keeping .env, custom hooks, and file lookalikes",
    stdout: [
      "node_modules/",
      "packages/web/dist/",
      ".husky/_/",
      ".husky/pre-commit",
      "app/front/.umi-production/",
      ".umi-production",
      "_/.env",
      ".env",
      ".DS_Store",
      "npm-debug.log",
      "tsconfig.tsbuildinfo",
      "apps/web/.env.local",
      "目录/私有配置.json",
      "",
    ].join("\0"),
    maxRows: 500,
    expectedRows: [
      ".husky/pre-commit",
      ".umi-production",
      "_/.env",
      ".env",
      "apps/web/.env.local",
      "目录/私有配置.json",
    ],
    expectedTruncated: false,
  },
  {
    name: "caps kept rows at maxRows and reports truncated=true when non-regenerable rows remain",
    stdout: [
      "node_modules/",
      ".env",
      ".env.local",
      "secret.key",
      "dist/",
      "",
    ].join("\0"),
    maxRows: 2,
    expectedRows: [".env", ".env.local"],
    expectedTruncated: true,
  },
  {
    name: "does not mark truncated when trailing rows past cap are all regenerable",
    stdout: [".env", ".env.local", "node_modules/", "build.log", ""].join("\0"),
    maxRows: 2,
    expectedRows: [".env", ".env.local"],
    expectedTruncated: false,
  },
];

export interface AtRiskRankCase {
  readonly name: string;
  readonly paths: readonly string[];
  readonly sampleLimit: number;
  readonly expected: readonly string[];
}

/** Shared golden vectors for at-risk sample priority ranking (`rankAtRiskPaths`). */
export const AT_RISK_RANK_GOLDEN: readonly AtRiskRankCase[] = [
  {
    name: "prioritizes .env basenames, then shallowest path, then case-insensitive byName with raw tie-break",
    paths: [
      "a/b/c/secret.txt",
      "z-file",
      "A-file",
      "a-file",
      "apps/web/.env.local",
      ".env.production",
      ".env",
      ".env/",
    ],
    sampleLimit: 5,
    expected: [
      ".env",
      ".env.production",
      "apps/web/.env.local",
      "A-file",
      "a-file",
    ],
  },
  {
    name: "respects sampleLimit=3 and handles Unicode names deterministically",
    paths: [
      "深/层/配置.json",
      "目录/b.key",
      "目录/A.key",
      "sub/.env.staging",
      "local.secret",
    ],
    sampleLimit: 3,
    expected: ["sub/.env.staging", "local.secret", "目录/A.key"],
  },
  {
    name: "handles sampleLimit >= 2^32 without u32 truncation",
    paths: ["b", "a"],
    sampleLimit: 2 ** 32,
    expected: ["a", "b"],
  },
];

export interface IgnoredRetentionCase {
  readonly name: string;
  readonly input: AtRiskFiles | null;
  readonly expected: boolean;
}

/** Shared golden vectors for ignored-file retention decisions. */
export const IGNORED_RETENTION_GOLDEN: readonly IgnoredRetentionCase[] = [
  { name: "null atRisk does not keep", input: null, expected: false },
  {
    name: "zero count and complete does not keep",
    input: { count: 0, samplePaths: [], complete: true },
    expected: false,
  },
  {
    name: "zero count but incomplete keeps conservatively",
    input: { count: 0, samplePaths: [], complete: false },
    expected: true,
  },
  {
    name: "positive count keeps",
    input: { count: 1, samplePaths: [".env"], complete: true },
    expected: true,
  },
];

import { expectPresent } from "../../../../test/expect-present";
import { UpgradeOverlay } from "../../src/app/upgrade-overlay";
import { storedPalette } from "../../src/app/appearance-preferences";
import {
  reviewSourceLabel,
  type BoardTaskDetail,
  type CodeReviewReport,
  type MessageView,
  type WorkspaceDiffView,
  type WorkspacePullRequestDetails,
  type WorkspaceStatusView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { hasWorkspaceDrafts } from "../../src/pages/chat/workspace-state";
import { Button, Screen, Palette, type Layout } from "../../src/ui";
import { Conversation } from "../../src/pages/chat/conversation";
import type { PaletteId } from "../../src/components/palettes";
import { palette } from "../../src/components";
import {
  mount,
  colorScheme,
  UrlScheme,
  signal,
  Storage,
  Text,
  View,
  windowSize,
} from "nsh";
import { TaskDetail } from "../../src/pages/tasks/task-detail";
import { createHost, Host } from "../../src/services/host";

/*
 * One running task on its page, with a worktree a run has made, for the workspace panel beside
 * its chat. The host answers `taskWorkspace.*` as the scenario says (storage `scenario`):
 *
 * "pictures"              changed PNG, legacy binary and a held reply across task switches;
 * "changes" (the default)  three files changed, one of them with a very long line;
 * "clean"                  nothing changed;
 * "failed"                 the workspace cannot be read;
 * "refused"                the workspace reads, but the host will not make the commit;
 * "unmade"                 the task has not started: there is no worktree yet;
 * "plain"                  the task works in `local`, in a folder that is no repository.
 * "big"                    as many lines as the host previews, and as many diff rows as it sends;
 *                          a name with "Read" in it is not writable, one with "Wide" has a line
 *                          far wider than the panel; "bigSlow" answers the big file 300 ms late
 *                          and the plain one at once;
 * "changing"               each file and diff changes on disk between the first and second read,
 *                          with a short delay on the second read so cache-first rendering and
 *                          in-flight typing are exercised.
 *
 * Every call is written to the "Sent:" line.
 */
const start = Date.UTC(2026, 10, 21, 9, 0);

/** A line far longer than the panel is wide. */
export const longLine = `  const policy = "${"allow ".repeat(70)}";`;

const status: WorkspaceStatusView = {
  isGit: true,
  branch: "yuki/task-2",
  path: "/w/task-2",
  changes: [
    {
      path: "README.md",
      from: null,
      change: "modified",
      staged: false,
      plus: 1,
      minus: 1,
    },
    {
      path: "src/login.ts",
      from: null,
      change: "modified",
      staged: false,
      plus: 2,
      minus: 1,
    },
    {
      path: "src/policy.ts",
      from: null,
      change: "modified",
      staged: true,
      plus: 1,
      minus: 0,
    },
    {
      path: "src/new.ts",
      from: null,
      change: "untracked",
      staged: false,
      plus: 3,
      minus: 0,
    },
  ],
  plus: 7,
  minus: 2,
  truncated: false,
};

const loginDiff: WorkspaceDiffView = {
  path: "src/login.ts",
  from: null,
  change: "modified",
  binary: false,
  truncated: false,
  hunks: [
    {
      oldStart: 1,
      oldLines: 2,
      newStart: 1,
      newLines: 3,
      heading: "the handler",
      lines: [
        { kind: "context", text: "export async function handler(req) {" },
        { kind: "del", text: "  return login(req.body.user);" },
        { kind: "add", text: "  const user = await check(req.body.user);" },
        { kind: "add", text: "  return login(user);" },
        { kind: "context", text: "}" },
      ],
    },
  ],
  plus: 2,
  minus: 1,
};

const policyDiff: WorkspaceDiffView = {
  path: "src/policy.ts",
  from: null,
  change: "modified",
  binary: false,
  truncated: false,
  hunks: [
    {
      oldStart: 3,
      oldLines: 1,
      newStart: 3,
      newLines: 2,
      heading: "",
      lines: [
        { kind: "context", text: 'export const name = "policy";' },
        { kind: "add", text: longLine },
      ],
    },
  ],
  plus: 1,
  minus: 0,
};

/**
 * As many lines as the host previews a file at (`apps/host/src/tasks/workspace-files.ts`), and as
 * many rows as it sends of a diff (`workspace-git.ts`): what a reader opens most slowly, and what
 * `task-workspace-perf.test.tsx` measures.
 */
export const bigLineCount = 8000;
export const bigDiffRows = 2500;

const bigLine = (i: number) =>
  `  const row${i} = { at: ${i}, label: "line ${i}" };`;

/** The wide line, far longer than the panel is wide, in the middle of those lines. */
const wideLine = `  const wide = "${"a".repeat(4000)}";`;

function bigFile(path: string, options: { edit: boolean; wide?: boolean }) {
  const lines = Array.from({ length: bigLineCount }, (_, i) => bigLine(i));
  if (options.wide === true) {
    lines[bigLineCount / 2] = wideLine;
  }
  return {
    path,
    kind: "text" as const,
    lines,
    truncated: false,
    ...(options.edit ? { edit: { version: "big-1", finalNewline: true } } : {}),
  };
}

function bigDiff(path: string): WorkspaceDiffView {
  const rows = bigDiffRows / 5;
  const hunks = Array.from({ length: 5 }, (_, hunk) => ({
    oldStart: hunk * 1000 + 1,
    oldLines: rows,
    newStart: hunk * 1000 + 1,
    newLines: rows,
    heading: `hunk ${hunk}`,
    lines: Array.from({ length: rows }, (_, i) => ({
      kind: (i % 10 === 3 ? "del" : i % 10 === 7 ? "add" : "context") as
        | "del"
        | "add"
        | "context",
      text: bigLine(hunk * 1000 + i),
    })),
  }));
  return {
    path,
    from: null,
    change: "modified",
    binary: false,
    truncated: false,
    hunks,
    plus: 250,
    minus: 250,
  };
}

/** Two changes, one of them read as a diff and as words, for the switch from one to the other. */
const bigStatus: WorkspaceStatusView = {
  isGit: true,
  branch: "yuki/task-2",
  path: "/w/task-2",
  changes: [
    {
      path: "src/big.ts",
      from: null,
      change: "modified",
      staged: false,
      plus: 250,
      minus: 250,
    },
    {
      path: "src/small.ts",
      from: null,
      change: "modified",
      staged: false,
      plus: 1,
      minus: 0,
    },
  ],
  plus: 251,
  minus: 250,
  truncated: false,
};

/** The folder of the "plain" scenario, as the host says of it: no repository, so no branch. */
const plainStatus: WorkspaceStatusView = {
  isGit: false,
  branch: null,
  path: "/w/notes",
  changes: [],
  plus: 0,
  minus: 0,
  truncated: false,
};

function taskOf(scenario: string): BoardTaskDetail {
  const path =
    scenario === "unmade"
      ? null
      : scenario === "plain"
        ? "/w/notes"
        : "/w/task-2";
  const place = {
    mode: scenario === "plain" ? ("local" as const) : ("worktree" as const),
    base: null,
    path,
    branch: path === null || scenario === "plain" ? null : "yuki/task-2",
  };
  const singleWorkspace =
    scenario === "no-workspace" ? [] : [{ projectId: "p1", ...place }];
  return {
    ...(scenario === "bug-review" || scenario === "bug-review-child"
      ? {
          bugReview: {
            spec: { enabled: true as const },
            phase: "reviewing" as const,
            agentId: "ada",
            round: 1,
            maxRounds: 2,
            conversationId: "review",
            ...(scenario === "bug-review-child"
              ? { reviewTaskId: "t3", reviewTaskNumber: 3 }
              : {}),
            verdict: null,
            summary: "Checking input",
            warning: null,
            fixedCount: 0,
            findings: [
              {
                id: "1",
                severity: "major" as const,
                file: "input.ts",
                title: "Invalid length",
                evidence: "Empty input crashes",
              },
            ],
          },
        }
      : {}),
    executionConversationId: "execution",
    id: "t2",
    number: 2,
    title: "Build the login API",
    status: "in_progress",
    createdBy: { kind: "agent", agentId: "ada" },
    assigneeAgentId: "ada",
    conversationId: "group",
    runStatus: null,
    comments: 0,
    createdAt: start,
    updatedAt: start,
    description: "Add POST /api/login.",
    artifacts: [],
    projectId: "p1",
    workspace: scenario === "no-workspace" ? undefined : place,
    workspaces:
      scenario === "two" || scenario === "twins" || scenario === "compare"
        ? [
            {
              projectId: "p1",
              directoryId: "web",
              mode: "worktree" as const,
              base: null,
              path: "/w/web",
              branch: "web",
            },
            {
              projectId: "p1",
              directoryId: "api",
              mode: "worktree" as const,
              base: null,
              path: "/w/api",
              branch: "api",
            },
          ]
        : singleWorkspace,
    ...(scenario === "two" || scenario === "twins" || scenario === "compare"
      ? { directoryIds: ["web", "api"] }
      : {}),
    originConversationId: "group",
    runs:
      scenario === "named"
        ? [
            { agentId: null, sessionId: "first", sessionTitle: "Old session" },
            {
              agentId: null,
              sessionId: "second",
              sessionTitle: "Login handler",
            },
            {
              agentId: "reviewer",
              sessionId: "review",
              sessionTitle: "Review notes",
            },
          ]
        : [],
  } as unknown as BoardTaskDetail;
}

function layoutOf(width: number): Layout {
  return width >= 1200 ? "desktop" : width >= 700 ? "tablet" : "phone";
}

function Fixture(props: {
  scenario: string;
  skin: PaletteId;
  capture: boolean;
  reply: string | null;
}) {
  const host = createHost();
  const canRestart = signal("");
  host.address.set({ origin: "http://example.invalid" });
  const scenario = props.scenario || "changes";
  const git = scenario.startsWith("git-") || scenario === "group-git";
  const guided = scenario.startsWith("git-review");
  const taskScenario =
    scenario === "git-switch" || scenario === "git-review-two"
      ? "two"
      : scenario;
  const task = taskOf(taskScenario === "same-names" ? "twins" : taskScenario);
  const linkedReview = scenario.startsWith("git-review-links");
  const links = scenario.startsWith("git-links") || linkedReview;
  if (links) {
    task.pullRequestLinks = [
      "https://github.com/acme/portal/pull/383",
      "https://github.com/acme/service/pull/383",
      "https://gitlab.com/team/tools/-/merge_requests/7",
    ];
    if (
      scenario === "git-links-done" ||
      scenario.startsWith("git-review-links-done")
    ) {
      task.status = "done";
    }
  }
  const switchable =
    scenario === "runtime-handoff" ||
    scenario === "custom-handoff" ||
    scenario === "handoff" ||
    scenario === "cancelled";
  if (scenario === "cancelled") {
    task.status = "cancelled";
  }
  const group = scenario.startsWith("group");
  const subtasks = scenario.includes("subtask");
  const chat = group || scenario === "home" || scenario === "old";
  const modern =
    chat ||
    scenario === "pictures" ||
    scenario === "edit" ||
    scenario === "offline" ||
    scenario === "conflict" ||
    scenario === "changing" ||
    scenario.endsWith("terminal");
  const choices = new Map<string, string>();
  let saved = "";
  let conflict = false;
  let compareFetchCount = 0;
  let releaseCompareFetch: (() => void) | undefined;
  let releaseApiStatus: (() => void) | undefined = undefined;
  let releasePrLookup: (() => void) | undefined;
  const pendingChanges: (() => void)[] = [];
  const holdChange = () =>
    new Promise<void>((done) => {
      pendingChanges.push(done);
    });
  let tracking = false;
  let checkoutRevision = 0;
  let reviewCalls = 0;
  let reviewedUrls: string[] = [];
  let snapshots = 0;
  const prScenario =
    scenario.startsWith("pr-") || scenario === "bug-review-child";
  const checks = scenario.startsWith("pr-checks");
  let reviewReads = 0;
  const switched = () => scenario === "pr-checks-switch" && reviewReads >= 2;
  const readCounts = new Map<string, number>();
  const activeTask = signal("t2");
  let releaseImage: (() => void) | undefined;
  let stepCounter = 0;
  let divergedRefreshed = false;
  const sent = signal<string[]>([]);
  const reviewMessage: MessageView = {
    id: "check",
    conversationId: "review",
    seq: 2,
    kind: "message",
    author: "agent",
    agentId: "ada",
    text: "Inspecting the parser",
    thinking: "",
    status: "done",
    revision: 1,
    rootMessageId: null,
    replyToId: null,
    mentions: [],
    createdAt: start,
    updatedAt: start,
    data: {},
  };
  const reviewSubtaskDetail =
    scenario === "bug-review-child" && task.bugReview !== undefined
      ? {
          ...task,
          id: "t3",
          number: 3,
          title: "Bug Review #2",
          parentId: "t2",
          bugReviewTargetId: "t2",
          bugReview: undefined,
          bugReviewTarget: {
            taskId: "t2",
            number: 2,
            title: task.title,
            review: task.bugReview,
          },
          executionConversationId: "review",
        }
      : { ...task, id: "t3", number: 3 };
  let taskList = [task];
  if (scenario === "pictures") {
    taskList = [task, { ...task, id: "t3", number: 3 }];
  } else if (scenario === "bug-review-child") {
    taskList = [task, reviewSubtaskDetail];
  }
  const messages: MessageView[] =
    props.reply !== null && props.reply !== ""
      ? [
          {
            id: "reply",
            conversationId: "execution",
            seq: 1,
            kind: "message",
            author: "agent",
            agentId: "ada",
            text: props.reply,
            thinking: "",
            status: "done",
            revision: 1,
            rootMessageId: null,
            replyToId: null,
            mentions: [],
            createdAt: start,
            updatedAt: start,
            data: {},
          },
        ]
      : [];
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: [
      ...(guided
        ? [
            "plugins.invokeAction",
            "codeReview.get",
            "codeReview.setFindingStatus",
          ]
        : []),
      ...(scenario === "no-workspace" ? ["conversations.send"] : []),
      ...(scenario === "git-pr" ||
      links ||
      scenario === "no-workspace" ||
      scenario === "git-plain" ||
      scenario === "git-offline"
        ? ["tasks.update"]
        : []),
      ...((links && scenario !== "git-review-links-done-readonly") ||
      scenario === "git-head"
        ? ["tasks.linkPullRequest"]
        : []),
      ...(linkedReview && scenario !== "git-review-links-legacy"
        ? ["codeReview.pullRequests", "codeReview.reviewPullRequests"]
        : []),
      ...(subtasks ? ["tasks.createSubtask", "conversations.send"] : []),
      ...(scenario === "status-only"
        ? ["taskWorkspace.status"]
        : ["taskWorkspace.diff"]),
      ...(chat || scenario === "status-only" ? [] : ["taskWorkspace.commit"]),
      ...(scenario === "bug-review" || scenario === "bug-review-child"
        ? ["tasks.skipBugReview"]
        : []),
      ...(props.reply !== null && props.reply !== "" && scenario !== "old"
        ? ["taskWorkspace.status", "taskWorkspace.file", "taskWorkspace.save"]
        : switchable
          ? [
              "conversations.switchTaskAgent",
              ...(scenario === "custom-handoff" ||
              scenario === "runtime-handoff"
                ? ["agents.resolveRuntime", "conversations.setModelOverride"]
                : []),
            ]
          : modern && scenario !== "old"
            ? ["taskWorkspace.save"]
            : []),
      ...(git
        ? [
            "conversations.send",
            "taskWorkspace.status",
            "taskWorkspace.file",
            "taskWorkspace.save",
            "taskWorkspace.pullRequest",
            "taskWorkspace.pullRequestDetails",
            "taskWorkspace.delivery",
            ...(scenario === "git-read" || scenario === "git-review-read"
              ? []
              : ["taskWorkspace.requestDelivery"]),
          ]
        : []),
      ...(prScenario ? ["taskWorkspace.pullRequest"] : []),
      ...(checks ? ["taskWorkspace.pullRequestDetails"] : []),
      ...(scenario === "pr-checks" ? ["conversations.send"] : []),
      // The terminal action is drawn only where the host declared its ops.
      ...(scenario.endsWith("terminal")
        ? [
            "taskWorkspace.terminalOpen",
            "taskWorkspace.terminalList",
            "taskWorkspace.terminalAttach",
            "taskWorkspace.terminalInput",
            "taskWorkspace.terminalResize",
            "taskWorkspace.terminalClose",
          ]
        : []),
    ],
    targets: {
      ...state.targets,
      ...(guided
        ? {
            plugins: {
              version: 1,
              revisions: {},
              sections: {
                actions: [
                  {
                    id: "yuki.code-review:run",
                    pluginId: "yuki.code-review",
                    label: "Code Review",
                    labelKey: "pluginActionCodeReview",
                    slots: [
                      "task.review_banner",
                      "changes.toolbar",
                      "diff.toolbar",
                    ],
                    compact: true,
                  },
                ],
              },
            },
          }
        : {}),
      projects: {
        version: 1,
        revisions: {},
        sections: {
          list: [
            {
              id: "p1",
              ...(scenario === "same-names"
                ? {
                    directories: ["web", "api"].map((id, position) => ({
                      id,
                      position,
                      name: "app",
                      machineId: "dev",
                      git: true,
                      display: `~/${id}/app`,
                      path: `/projects/${id}/app`,
                      createdAt: start,
                      updatedAt: start,
                    })),
                  }
                : {}),
              name:
                scenario === "long-path"
                  ? "/data/zzy/hahaha/Setsuna"
                  : "Portal",
              machineId: "dev",
              path:
                scenario === "long-path"
                  ? "/data/zzy/hahaha/Setsuna"
                  : "/project",
              kind: scenario === "home" ? "agent_home" : "project",
            },
            { id: "p2", name: "Server", path: "/server", kind: "project" },
          ],
        },
      },
      agents: {
        version: 1,
        revisions: {},
        sections: {
          list: [
            {
              id: "ada",
              name: "Ada",
              machineId: "dev",
              runtime: "claude",
              runtimeOnly: scenario === "runtime-handoff",
            },
            ...(switchable
              ? [
                  {
                    id: "ben",
                    name: "Ben",
                    machineId: "dev",
                    runtime: "codex",
                  },
                  { id: "far", name: "Other machine", machineId: "elsewhere" },
                ]
              : []),
          ],
        },
      },
      tasks: {
        version: 1,
        revisions: {},
        sections: {
          ...(subtasks
            ? { settings: { createTasksDirectly: scenario === "subtask-auto" } }
            : {}),
          list: taskList,
        },
      },
      "tasks.t3": {
        version: 1,
        revisions: {},
        sections: {
          task: reviewSubtaskDetail,
          activity: [],
        },
      },
      "tasks.t2": {
        version: 1,
        revisions: {},
        sections: { task, activity: [] },
      },
      "conversations.review": {
        version: 1,
        revisions: {},
        sections: {
          timeline: {
            messages: [reviewMessage],
            hasMore: true,
            held: [],
          },
        },
      },
      "conversations.execution": {
        version: 1,
        revisions: {},
        sections: {
          ...(scenario === "subtask-auto"
            ? { usage: { requests: 1, total: 5500, cost: null } }
            : {}),
          members: [
            ...(group
              ? [
                  {
                    agentId: "ben",
                    status: "idle",
                    sessionId: null,
                    lastSeq: 0,
                  },
                ]
              : []),
            { agentId: "ada", status: "idle", sessionId: null, lastSeq: 0 },
          ],
          info: {
            id: "execution",
            kind: "group",
            stewardId: "ada",
            projectId: "p1",
            name: group ? "Web team" : "Ada",
            projectIds: group ? ["p1", "p2"] : ["p1"],
          },
          timeline: { messages, hasMore: false, held: [] },
        },
      },
    },
  }));
  host.call = (async (
    target: string,
    action: string,
    args: unknown,
    callOptions?: { timeoutMs?: number },
  ) => {
    const call = args as { path?: string; from?: string; message?: string };
    const scope = args as {
      url?: string;
      urls?: string[];
      snapshotId?: string;
      remove?: boolean;
      linkedUrl?: string;
      action?: string;
      taskId?: string;
      status?: string;
      conversationId?: string;
      beforeSeq?: number;
      projectId?: string;
      directoryId?: string;
      text?: string;
      committed?: string;
      context?: { committed?: string; directoryId?: string };
      branch?: string;
      refreshRemote?: boolean;
      image?: boolean;
    };
    if (
      target === "taskWorkspace" &&
      chat &&
      ((scope.taskId !== undefined && scope.taskId !== "") ||
        scope.conversationId !== "execution" ||
        scope.projectId === undefined ||
        scope.projectId === "")
    ) {
      throw new Error("Wrong workspace");
    }
    sent.set([
      ...sent(),
      `${target}.${action} ${[scope.directoryId, call.path ?? call.message ?? ""].filter((part) => part !== undefined && part !== "").join(" ")}`.trim(),
    ]);
    if (target === "tasks" && action === "update") {
      if (
        scope.taskId !== task.id ||
        (scope.status !== "later" && scope.status !== "done")
      ) {
        throw new Error("Unexpected task change");
      }
      sent.set([...sent(), `status ${scope.taskId} ${scope.status}`]);
      const updated = { ...task, status: scope.status };
      host.state.update((state) => ({
        ...state,
        targets: {
          ...state.targets,
          "tasks.t2": {
            version: 2,
            revisions: {},
            sections: { task: updated, activity: [] },
          },
        },
      }));
      return { task: updated };
    }
    if (target === "tasks" && action === "skipBugReview") {
      return { task };
    }
    if (target === "tasks" && action === "linkPullRequest") {
      const { url, remove } = scope;
      if (
        scope.taskId !== task.id ||
        url === undefined ||
        !url.startsWith("https://")
      ) {
        throw new WireError("server", "Invalid URL", { code: "bad_args" });
      }
      const previous = task.pullRequestLinks ?? [];
      task.pullRequestLinks =
        remove === true
          ? previous.filter((item) => item !== url)
          : [...previous, url];
      host.state.update((state) => ({
        ...state,
        targets: {
          ...state.targets,
          "tasks.t2": {
            version: 2,
            revisions: {},
            sections: { task: { ...task }, activity: [] },
          },
        },
      }));
      if (remove === true) {
        releasePrLookup?.();
      }
      return { url };
    }
    if (subtasks && (action === "send" || action === "createSubtask")) {
      sent.set([...sent(), JSON.stringify(args)]);
      if (
        scenario === "subtask-retry" &&
        sent().filter((s) => s === "tasks.createSubtask").length === 1
      ) {
        // The parent refresh can arrive even when the response to the call is lost.
        host.state.update((state) => ({
          ...state,
          targets: {
            ...state.targets,
            "tasks.t2": {
              version: 2,
              revisions: {},
              sections: {
                task: {
                  ...task,
                  runsWithChildren: true,
                  children: [{ taskId: "t3" }],
                },
                activity: [],
              },
            },
          },
        }));
        throw new Error("Connection lost");
      }
      return action === "createSubtask"
        ? { task: { ...task, number: 3 } }
        : { message: { id: "sent" }, nobody: false };
    }
    if (
      target === "conversations" &&
      action === "history" &&
      scope.conversationId === reviewMessage.conversationId &&
      scope.beforeSeq === reviewMessage.seq
    ) {
      return {
        conversationId: reviewMessage.conversationId,
        messages: [
          {
            ...reviewMessage,
            id: "earlier",
            seq: 1,
            text: "Reading the input contract",
          },
        ],
        hasMore: false,
      };
    }
    if (target === "agents" && action === "resolveRuntime") {
      sent.set([...sent(), JSON.stringify(args)]);
      return { agent: { id: "fresh", runtimeOnly: true } };
    }
    if (target === "conversations" && action === "switchTaskAgent") {
      const pick = args as {
        conversationId: string;
        previousAgentId: string;
        modelOverride?: string;
        agentId: string;
      };
      sent.set([
        ...sent(),
        [
          pick.conversationId,
          pick.previousAgentId,
          pick.agentId,
          pick.modelOverride,
        ]
          .filter(Boolean)
          .join("/"),
      ]);
      return { taskId: task.id };
    }
    if (target === "codeReview" && action === "pullRequests") {
      sent.set([...sent(), JSON.stringify(args)]);
      reviewedUrls = expectPresent(scope.urls);
      snapshots += 1;
      if (scenario === "git-review-links-refresh" && snapshots === 4) {
        return { error: "unlinked", url: reviewedUrls[0] };
      }
      if (
        (scenario === "git-review-links-error" && snapshots === 1) ||
        (scenario === "git-review-links-refresh" && snapshots === 2)
      ) {
        return { error: "unavailable", url: reviewedUrls[0] };
      }
      return {
        id: `snapshot-${snapshots}`,
        sources: reviewedUrls.map((url) => ({
          url,
          baseSha: "bbbbbbb",
          headSha: "abcdef1",
          diffs:
            scenario === "git-review-links-rename"
              ? [
                  {
                    ...loginDiff,
                    from: "src/old.ts",
                    change: "renamed",
                    plus: 0,
                    minus: 0,
                    hunks: [],
                  },
                ]
              : [loginDiff],
          truncated: false,
        })),
      };
    }
    if (target === "codeReview" && action === "reviewPullRequests") {
      sent.set([...sent(), JSON.stringify(args)]);
      if (
        scope.snapshotId !== `snapshot-${snapshots}` ||
        scope.taskId !== task.id
      ) {
        throw new Error("Reviewed the wrong pull requests");
      }
      const guide = reviewedUrls.map((url) => ({
        filePath: `${reviewSourceLabel(url)}/src/login.ts`,
        note: `Check the input in ${reviewSourceLabel(url)}.`,
      }));
      const report: CodeReviewReport = {
        id: "review-links",
        taskId: task.id,
        directoryId: scope.directoryId ?? "p1",
        baseRef: "linked-pr:review",
        headSha: scope.snapshotId,
        reviewerLabel: "Reviewer",
        reviewerModel: null,
        summary: "Verify the login contract.",
        guide,
        complete: true,
        standardsUsed: [],
        findings: guide.map(({ filePath }, i) => ({
          id: `input-${i}`,
          reportId: "review-links",
          filePath,
          side: "new",
          lineStart: 2,
          lineEnd: 2,
          severity: "medium",
          category: "correctness",
          title: "Check the request",
          body: "An empty request has no user field.",
          status: "open",
          createdAt: start,
        })),
        cached: false,
        createdAt: start,
        updatedAt: start,
      };
      return { report };
    }
    if (target === "plugins" && action === "invokeAction") {
      sent.set([...sent(), JSON.stringify(args)]);
      reviewCalls += 1;
      if (
        scenario === "git-review-two" &&
        (callOptions?.timeoutMs ?? 30_000) <= 60_000
      ) {
        throw new Error("Review would time out before the reviewer finishes");
      }
      if (scenario === "git-review-retry" && reviewCalls === 1) {
        throw new Error("Reviewer unavailable");
      }
      const committed = scope.context?.committed !== undefined;
      const data: CodeReviewReport = {
        id: committed ? "review-branch" : "review-login",
        taskId: task.id,
        directoryId: scope.context?.directoryId ?? "p1",
        baseRef: committed ? "origin/main" : "HEAD",
        headSha: committed ? "ccccccc+base:bbbbbbb" : "HEAD+wt:login",
        reviewerLabel: "Reviewer",
        reviewerModel: null,
        summary: committed
          ? "Check the committed policy."
          : "Check login input before creating a session.",
        guide:
          scenario === "git-review-retry"
            ? []
            : [
                {
                  filePath: "src/login.ts",
                  note: "Trace the validated user into login.",
                },
                { filePath: "src/policy.ts", note: "Check the access policy." },
              ],
        complete: scenario !== "git-review-retry",
        standardsUsed: [],
        findings:
          scenario === "git-review-findings" ||
          (scenario === "git-review-mixed" && !committed)
            ? [
                {
                  id: "check-user",
                  reportId: "review-login",
                  filePath: "src/login.ts",
                  side: "new",
                  lineStart: 2,
                  lineEnd: 2,
                  severity: "medium",
                  category: "correctness",
                  title: "Check for a missing user",
                  body: "An empty request has no user field.",
                  status: "open",
                  createdAt: start,
                },
              ]
            : [],
        cached: false,
        createdAt: start,
        updatedAt: start,
      };
      return {
        ok: true,
        kind: "diff_annotations",
        data,
        summary: data.summary,
      };
    }
    if (target !== "taskWorkspace") {
      return undefined;
    }
    if (scenario.endsWith("terminal")) {
      // The terminal ops answer as a host with one fresh shell would: nothing listed, an open
      // gives an id, an attach replays a prompt, input and resize are taken, close ends it.
      if (action === "terminalList") {
        return { terminals: [] };
      }
      if (action === "terminalOpen") {
        return { terminalId: "term-1" };
      }
      if (action === "terminalAttach") {
        return { text: "$ ", end: 2, open: true, code: null };
      }
      if (action === "terminalInput" || action === "terminalResize") {
        return { ok: true };
      }
      if (action === "terminalClose") {
        return { closed: true };
      }
    }
    if (scenario === "pictures") {
      if (action === "status") {
        return {
          ...status,
          changes: [{ ...status.changes[0], path: "picker.png" }],
        };
      }
      if (action === "tree") {
        return { files: ["picker.png", "old.png"], truncated: false };
      }
      if (action === "file" && call.path?.endsWith(".png") === true) {
        const binary = {
          path: call.path,
          kind: "binary",
          lines: [],
          truncated: false,
        };
        if (call.path === "slow.png" && scope.taskId === "t2") {
          await new Promise<void>((resolve) => {
            releaseImage = resolve;
          });
          sent.set([...sent(), "slow answered"]);
        }
        if (
          scope.image !== true ||
          scope.taskId === "t3" ||
          call.path === "old.png"
        ) {
          return binary;
        }
        return {
          ...binary,
          image: {
            mime: "image/png",
            width: 2,
            height: 1,
            data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGP8z8DAwMAAAAYIAQHLR3Z1AAAAAElFTkSuQmCC",
          },
        };
      }
    }
    if (scenario === "changing") {
      if (action === "status") {
        return status;
      }
      if (action === "tree") {
        return {
          files: ["src/login.ts", "src/util.ts", "src/editable.ts"],
          truncated: false,
        };
      }
      if (action === "diff") {
        const key = `diff:${call.path}`;
        const n = (readCounts.get(key) ?? 0) + 1;
        readCounts.set(key, n);
        if (n >= 2) {
          await holdChange();
        }
        return {
          ...loginDiff,
          path: expectPresent(call.path),
          hunks: [
            {
              ...expectPresent(loginDiff.hunks[0]),
              lines: [{ kind: "add", text: `diff version ${n}` }],
            },
          ],
        };
      }
      if (action === "file") {
        const key = `file:${call.path}`;
        const n = (readCounts.get(key) ?? 0) + 1;
        readCounts.set(key, n);
        if (call.path === "src/editable.ts") {
          if (n >= 2) {
            await holdChange();
          }
          return {
            path: call.path,
            kind: "text",
            lines:
              n >= 2
                ? [
                    `editable version ${n}`,
                    ...Array.from(
                      { length: 80 },
                      (_, i) => `disk row ${i + 1}`,
                    ),
                  ]
                : [`editable version ${n}`],
            truncated: false,
            edit: { version: `v${n}`, finalNewline: false },
          };
        }
        if (n >= 2) {
          await holdChange();
        }
        return {
          path: expectPresent(call.path),
          kind: "text",
          lines: [`readonly version ${n}`],
          truncated: false,
        };
      }
    }
    if (scenario.startsWith("big")) {
      // "bigSlow" answers the big file's diff 300 ms late and the plain file at once: two
      // reads of one panel whose answers come back out of order.
      const slow = scenario === "bigSlow" && call.path === "src/big.ts";
      if (slow) {
        await new Promise((resolve) => {
          setTimeout(resolve, 300);
        });
      }
      if (action === "status") {
        return bigStatus;
      }
      if (action === "tree") {
        return {
          files: ["src/big.ts", "src/plain.ts", "src/small.ts"],
          truncated: false,
        };
      }
      if (action === "diff") {
        return call.path === "src/big.ts"
          ? bigDiff(call.path)
          : { ...loginDiff, path: expectPresent(call.path) };
      }
      if (action === "file") {
        // `src/plain.ts` is in no change: it opens as words, as wide as a file preview gets.
        if (call.path === "src/plain.ts") {
          return bigFile(call.path, {
            edit: !scenario.includes("Read"),
            wide: scenario.includes("Wide"),
          });
        }
        return {
          path: expectPresent(call.path),
          kind: "text",
          lines: ["export const small = true;"],
          truncated: false,
          ...(scenario.includes("Read")
            ? {}
            : { edit: { version: "small-1", finalNewline: false } }),
        };
      }
    }
    if (scenario === "compare-diverged" && action === "status") {
      if (scope.refreshRemote === true) {
        divergedRefreshed = true;
      }
      return {
        ...status,
        changes: [],
        plus: 0,
        minus: 0,
        comparison: {
          target: "origin/main",
          custom: false,
          branches: ["origin/main"],
          state: divergedRefreshed ? "merged" : "diverged",
          ahead: divergedRefreshed ? 0 : 1,
          behind: divergedRefreshed ? 0 : 3,
          targetOid: divergedRefreshed ? "99887766" : "5b3f1d09",
          freshness: "fetched",
          committed: {
            snapshot: `compare-diverged-${String(divergedRefreshed)}`,
            changes: divergedRefreshed ? [] : status.changes.slice(0, 1),
            truncated: false,
          },
        },
      };
    }
    if (
      scenario === "compare-refresh" &&
      (action === "status" || action === "tree")
    ) {
      if (action === "tree") {
        return {
          files:
            compareFetchCount > 0
              ? ["src/after.ts", "README.md"]
              : ["src/dirty.ts", "README.md"],
          truncated: false,
        };
      }
      if (scope.refreshRemote === true) {
        if ((callOptions?.timeoutMs ?? 0) < 60_000) {
          throw new Error("Expected fetch timeout >= 60000ms");
        }
        compareFetchCount += 1;
        if (compareFetchCount === 1) {
          await new Promise<void>((done) => {
            releaseCompareFetch = done;
          });
        } else {
          throw new WireError("timeout", "taskWorkspace.status timed out");
        }
      }
      if (compareFetchCount >= 1) {
        return {
          isGit: true,
          branch: "feature/login",
          path: "/w/task-2",
          changes: [
            {
              path: "src/after.ts",
              from: null,
              change: "added",
              staged: false,
              plus: 5,
              minus: 2,
            },
          ],
          plus: 5,
          minus: 2,
          truncated: false,
          comparison: {
            target: "origin/main",
            custom: false,
            branches: ["origin/main", "origin/release"],
            state: "merged",
            targetOid: "9f8e7d6c",
            freshness: "fetched",
            committed: {
              snapshot: "snap-2",
              changes: [],
              truncated: false,
            },
          },
        } satisfies WorkspaceStatusView;
      }
      return {
        isGit: true,
        branch: "feature/login",
        path: "/w/task-2",
        changes: [
          {
            path: "src/dirty.ts",
            from: null,
            change: "modified",
            staged: false,
            plus: 1,
            minus: 0,
          },
        ],
        plus: 1,
        minus: 0,
        truncated: false,
        comparison: {
          target: "origin/main",
          custom: false,
          branches: ["origin/main", "origin/release"],
          state: "ahead",
          targetOid: "5b3f1d09",
          freshness: "cached",
          committed: {
            snapshot: "snap-1",
            changes: [
              expectPresent(status.changes[1]),
              {
                ...expectPresent(status.changes[3]),
                path: "src/auth/session.ts",
                change: "added" as const,
              },
            ],
            truncated: false,
          },
        },
      } satisfies WorkspaceStatusView;
    }
    if (
      scenario === "compare" &&
      (action === "status" || action === "setComparison")
    ) {
      const id = expectPresent(scope.directoryId);
      if (action === "setComparison") {
        choices.set(id, scope.branch ?? "");
      }
      const web = id === "web";
      const target =
        (choices.get(id) ?? "") || (web ? "origin/main" : "origin/release");
      const changes = web ? status.changes.slice(1) : [];
      const committed = web
        ? [
            expectPresent(status.changes[1]),
            {
              ...expectPresent(status.changes[3]),
              path: "src/auth/session.ts",
              change: "added" as const,
            },
          ]
        : [];
      return {
        ...status,
        path: `/w/${id}`,
        branch: "feature/login",
        changes,
        comparison: {
          target,
          custom: (choices.get(id) ?? "") !== "",
          branches: [
            "origin/main",
            "origin/release",
            "origin/dev",
            ...Array.from(
              { length: 20 },
              (_, index) => `origin/feature/${index}`,
            ),
          ],
          state: web ? "ahead" : "merged",
          targetOid: web ? "5b3f1d09" : "c09281fa",
          freshness: scope.refreshRemote === true ? "fetched" : "cached",
          committed: {
            snapshot: `${id}@${target}`,
            changes: committed,
            truncated: false,
          },
        },
      } satisfies WorkspaceStatusView;
    }
    if (git && (action === "delivery" || action === "requestDelivery")) {
      if (scenario === "git-no-target") {
        return { actions: [] };
      }
      if (action === "requestDelivery") {
        sent.set([...sent(), JSON.stringify(args)]);
        tracking = scope.action !== "pause";
        if (!tracking) {
          return { actions: [], phase: "paused" };
        }
      }
      if (scenario === "git-switch" && scope.directoryId === "web") {
        await new Promise<void>((resolve) => {
          releasePrLookup = resolve;
        });
      }
      const pr = {
        number: 383,
        url: "https://github.com/acme/portal/pull/383",
        state: "open",
      };
      if (tracking) {
        if (scenario === "git-poll" && action === "delivery") {
          await new Promise<void>((resolve) => {
            releasePrLookup = resolve;
          });
        }
        return {
          pr,
          token: "tracking",
          phase: scenario === "git-pr" ? "notifying" : "checking",
          actions: ["pause"],
        };
      }
      if (
        scenario === "git-pr" ||
        links ||
        (scenario === "git-switch" && scope.directoryId === "web")
      ) {
        return { pr, token: "review", actions: ["fix", "start"] };
      }
      return {
        token: "scope",
        repo: "github.com/acme/portal",
        base: "main",
        dirty: scenario === "git-dirty",
        actions:
          scenario === "git-push"
            ? ["push"]
            : ["create", "draft", "push", "start"],
      };
    }
    if (action === "pullRequestDetails") {
      if (
        scope.taskId !== task.id ||
        scope.branch !== (switched() ? "other" : status.branch)
      ) {
        throw new Error("Wrong PR target");
      }
      const attempt = ++reviewReads;
      if (switched() && attempt === 2) {
        return { details: null, error: "branch_changed" };
      }
      if (switched() || scenario === "pr-checks-empty") {
        return { details: null };
      }
      if (scenario === "pr-checks-error" || attempt === 2) {
        return { details: null, error: "unavailable" };
      }
      if (scenario === "pr-checks-slow" && attempt === 1) {
        await new Promise<void>((done) => {
          releasePrLookup = done;
        });
      }
      const url = "https://github.com/acme/portal/pull/383";
      const ok = attempt > 1;
      const details: WorkspacePullRequestDetails = {
        number: 383,
        title: ok
          ? "Ready to merge"
          : "feat(artifacts): 支持离线交互页面、增量发布、版本数据与局域网预览",
        url,
        state: "open",
        updatedAt: "2026-12-26T08:49:48Z",
        baseBranch: "main",
        baseSha: "31093ebc".repeat(5),
        behind: ok ? 0 : 2,
        mergeState: ok ? "mergeable" : "conflicting",
        conflictFiles: ok
          ? []
          : ["apps/host/test/project-leader-migration.test.ts"],
        checks: [
          { name: "Static checks", state: "passed" },
          ...[
            "Host & package tests (2/4)",
            "Host & package tests (3/4)",
            "pnpm run check",
          ].map((name, i) => ({
            name,
            state: ok ? ("passed" as const) : ("failed" as const),
            url: `https://github.com/acme/portal/actions/runs/${i + 1}`,
            startedAt: "2026-12-26T08:45:00Z",
            completedAt: "2026-12-26T08:47:13Z",
          })),
          ...[
            "Host & package tests (1/4)",
            "Host & package tests (4/4)",
            "Client tests (1/4)",
            "Client tests (2/4)",
            "Client tests (3/4)",
            "Client tests (4/4)",
          ].map((name) => ({ name, state: "passed" as const })),
        ],
        comments: [
          {
            author: "Ada",
            body: "Check the migration first.",
            url: `${url}#issuecomment-12`,
          },
        ],
      };
      return { details };
    }
    if (action === "pullRequest") {
      if (scope.linkedUrl !== undefined) {
        sent.set([...sent(), scope.linkedUrl]);
        if (scope.linkedUrl.includes("/service/")) {
          return {
            pullRequest: {
              url: scope.linkedUrl,
              state: "merged",
              number: 383,
              title: "API update",
            },
          };
        }
        if (scope.linkedUrl.includes("/library/")) {
          await new Promise<void>((resolve) => {
            releasePrLookup = resolve;
          });
          sent.set([...sent(), "Late PR reply"]);
          return {
            pullRequest: { url: scope.linkedUrl, state: "open", number: 11 },
          };
        }
        throw new WireError("timeout", "PR unavailable");
      }
      if (scenario === "pr-none") {
        return { pullRequest: null };
      }
      if (scenario === "pr-switch" && scope.branch === "feature/other") {
        await new Promise<void>((done) => {
          releasePrLookup = done;
        });
        sent.set([...sent(), "PR lookup failed"]);
        throw new WireError("timeout", "PR lookup failed");
      }
      if (scenario === "pr-slow") {
        await new Promise<void>((done) => {
          releasePrLookup = done;
        });
        return {
          pullRequest: {
            number: 2593,
            url: "https://github.com/acme/portal/pull/2593",
            state: "open" as const,
            title: "Delayed PR",
          },
        };
      }
      if (scenario === "pr-error") {
        throw new Error("gh unavailable");
      }
      if (
        scenario === "git-no-target" ||
        scenario === "group-git" ||
        scenario === "pr-open" ||
        scenario === "pr-switch" ||
        scenario === "bug-review-child"
      ) {
        return {
          pullRequest: {
            number: 2591,
            url: "https://github.com/acme/portal/pull/2591",
            state: "open" as const,
            title: "Restyle workspace sidebar",
          },
        };
      }
      if (scenario === "pr-draft") {
        return {
          pullRequest: {
            number: 2592,
            url: "https://github.com/acme/portal/pull/2592",
            state: "draft" as const,
            title: "Draft sidebar tweaks",
          },
        };
      }
      if (scenario === "pr-merged") {
        return {
          pullRequest: {
            number: 2590,
            url: "https://github.com/acme/portal/pull/2590",
            state: "merged" as const,
            title: "Merged sidebar redesign",
          },
        };
      }
      return { pullRequest: null };
    }
    if (action === "status") {
      if (git && !chat) {
        if (scenario === "git-plain") {
          return plainStatus;
        }
        if (scenario === "git-links-offline" || scenario === "git-offline") {
          throw new WireError("timeout", "Workspace unavailable");
        }
        checkoutRevision += 1;
        if (
          scenario === "git-switch" &&
          scope.directoryId === "api" &&
          stepCounter === 0
        ) {
          if (!readCounts.has("api")) {
            readCounts.set("api", 1);
            throw new Error("No cached API checkout");
          }
          await new Promise<void>((resolve) => {
            releaseApiStatus = resolve;
          });
        }
        const clean =
          (scenario === "git-review-cleared" &&
            checkoutRevision > 1 &&
            stepCounter === 0) ||
          scenario === "git-review-empty" ||
          scenario === "git-review-links-clean" ||
          scenario === "git-review-committed" ||
          scenario === "git-pr" ||
          scenario === "git-dirty" ||
          scenario === "git-push";
        return {
          ...status,
          ...(clean ? { changes: [], plus: 0, minus: 0 } : {}),
          ...(scenario === "git-review-committed" ||
          scenario === "git-review-mixed"
            ? {
                comparison: {
                  target: "origin/main",
                  branches: ["origin/main"],
                  custom: false,
                  state: "ahead" as const,
                  freshness: "fetched" as const,
                  committed: {
                    snapshot: "origin/main:aaaaaaa:bbbbbbb:ccccccc",
                    changes: status.changes.slice(2, 3),
                    truncated: false,
                  },
                },
              }
            : {}),
          ...(scenario === "git-head" || scenario === "git-review-links-head"
            ? { headSha: String(checkoutRevision) }
            : {}),
          ...(scope.directoryId !== undefined
            ? { path: `/w/${scope.directoryId}`, branch: scope.directoryId }
            : {}),
          summary: {
            scope: "branch",
            files: 5,
            plus: 127,
            minus: 76,
            complete: scenario !== "git-read",
          },
        } satisfies WorkspaceStatusView;
      }
      if (switched()) {
        return { ...status, branch: "other" };
      }
      if (scenario === "pr-switch" && stepCounter > 0) {
        return { ...status, branch: "feature/other" };
      }
      // Branches that merged each other's older tips: more than one common ancestor, so nothing
      // is compared. The second is a state a newer host knows and this client does not.
      if (scenario === "crossed" || scenario === "newer-state") {
        const crossed = scenario === "crossed";
        return {
          ...status,
          comparison: {
            target: "origin/topic",
            custom: true,
            branches: ["origin/topic"],
            state: crossed ? "error" : ("newer" as never),
            ...(crossed ? { cause: "crossed" as const } : {}),
            freshness: "cached",
          },
        } satisfies WorkspaceStatusView;
      }
      if (scenario === "squash" || scenario === "missing") {
        const missing = scenario === "missing";
        return {
          ...status,
          changes: missing ? status.changes : [],
          plus: missing ? status.plus : 0,
          minus: missing ? status.minus : 0,
          comparison: {
            target: "origin/topic",
            custom: true,
            branches: missing ? [] : ["origin/topic"],
            state: missing ? "missing" : "equivalent",
            freshness: scope.refreshRemote === true ? "failed" : "cached",
            ...(missing
              ? {}
              : {
                  committed: {
                    snapshot: "squash",
                    changes: [expectPresent(status.changes[1])],
                    truncated: false,
                  },
                }),
          },
        } satisfies WorkspaceStatusView;
      }
      if (
        scenario === "two" ||
        scenario === "twins" ||
        scenario === "same-names"
      ) {
        const second = scope.directoryId === "api";
        const shared = {
          path: "src/login.ts",
          from: null,
          change: "modified" as const,
          staged: false,
          plus: second ? 4 : 1,
          minus: second ? 2 : 1,
        };
        return {
          isGit: true,
          branch: second ? "api" : "web",
          path: second ? "/w/api" : "/w/web",
          changes:
            scenario === "two" && !second
              ? []
              : scenario === "two"
                ? [
                    {
                      path: "rest/routers/abgroup_route.go",
                      from: null,
                      change: "modified" as const,
                      staged: false,
                      plus: 1,
                      minus: 1,
                    },
                  ]
                : [shared],
          plus: second ? 1 : 0,
          minus: second ? 1 : 0,
          truncated: false,
        };
      }
      if (scope.projectId === "p2") {
        return { ...status, path: "/server", branch: "server" };
      }
      if (scenario === "failed") {
        throw new Error("the host is busy");
      }
      if (scenario === "plain") {
        return plainStatus;
      }
      if (scenario === "long-path") {
        return {
          ...status,
          path: "/home/zhangzhongyuan/.yuki-remote/worktrees/task-274",
        };
      }
      return scenario === "clean"
        ? { ...status, changes: [], plus: 0, minus: 0 }
        : status;
    }
    if ((scenario === "long" || scenario === "longEdit") && action === "diff") {
      return {
        ...loginDiff,
        hunks: [
          {
            ...loginDiff.hunks[0],
            lines: Array.from({ length: 180 }, (_, i) => ({
              kind: i === 0 || i === 179 ? "add" : "context",
              text: "diff row " + i,
            })),
          },
        ],
      };
    }
    if ((scenario === "long" || scenario === "longEdit") && action === "file") {
      return {
        path: call.path,
        kind: "text",
        lines: Array.from({ length: 180 }, (_, i) => "file line " + i),
        ...(scenario === "longEdit"
          ? { edit: { version: "v", finalNewline: false } }
          : {}),
        truncated: false,
      };
    }
    if (action === "diff") {
      if (
        guided &&
        call.path !== "src/login.ts" &&
        call.path !== "src/policy.ts"
      ) {
        return { ...loginDiff, path: call.path, hunks: [], plus: 0, minus: 0 };
      }
      if (
        scenario === "git-review-changed" &&
        call.path === "src/login.ts" &&
        stepCounter > 0
      ) {
        return {
          ...loginDiff,
          hunks: loginDiff.hunks.map((hunk) => ({
            ...hunk,
            lines: hunk.lines.map((line) => ({
              ...line,
              text: line.text.replace("await check(", "await validate("),
            })),
          })),
        };
      }
      // Nothing has a change to read where there is no repository.
      if (scenario === "plain") {
        throw new WireError("server", "not_a_repository", {
          code: "not_a_repository",
        });
      }
      if (scope.committed !== undefined && scope.committed !== "") {
        return {
          ...loginDiff,
          path: call.path,
          hunks: [
            {
              ...loginDiff.hunks[0],
              lines: [{ kind: "add", text: scope.committed + " " + call.path }],
            },
          ],
        };
      }
      if (saved) {
        return {
          ...loginDiff,
          hunks: [
            { ...loginDiff.hunks[0], lines: [{ kind: "add", text: saved }] },
          ],
        };
      }
      return call.path === "src/policy.ts" ? policyDiff : loginDiff;
    }
    if (
      scenario === "offline" &&
      (action === "save" || (conflict && action === "file"))
    ) {
      conflict = true;
      throw new Error("No connection");
    }
    if (action === "save") {
      if (scenario === "conflict") {
        conflict = true;
        throw new WireError("server", "file_changed", { code: "file_changed" });
      }
      saved = scope.text ?? "";
      return {
        path: call.path,
        kind: "text",
        lines: [saved],
        truncated: false,
        edit: { version: "v2", finalNewline: false },
      };
    }
    if (modern && action === "file") {
      return {
        path: call.path,
        kind: "text",
        lines: conflict
          ? ["Changed by agent"]
          : scope.projectId === "p2"
            ? ["Server file"]
            : ["export function login() {", "  return true;", "}"],
        truncated: false,
        edit: { version: conflict ? "new" : "v1", finalNewline: false },
      };
    }
    if (action === "file") {
      return {
        path: call.path,
        kind: "text",
        lines: ["// the file, as it is on disk", "export const read = true;"],
        truncated: false,
      };
    }
    if (action === "tree" && scenario === "list") {
      return {
        files: Array.from({ length: 80 }, (_, i) => "src/file-" + i),
        truncated: false,
      };
    }
    if (action === "tree") {
      return {
        // One file of the tree that nothing changed in: `src/util.ts`.
        files:
          scenario === "plain"
            ? ["README.md", "notes/todo.md"]
            : [
                "README.md",
                "src/login.ts",
                "src/policy.ts",
                "src/new.ts",
                "src/util.ts",
                "src/lib/nested.ts",
              ],
        truncated: false,
      };
    }
    if (action === "commit") {
      // The host refuses a commit by a code the client translates.
      if (scenario === "refused") {
        throw new WireError("server", "nothing_to_commit", {
          code: "nothing_to_commit",
        });
      }
      if (scenario === "plain") {
        throw new WireError("server", "not_a_repository", {
          code: "not_a_repository",
        });
      }
      return { commit: "abc1234" };
    }
    return undefined;
  }) as typeof host.call;
  const noop = () => {};
  const layout = () => layoutOf(windowSize().width);
  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <Palette.Provider value={() => palette(colorScheme(), props.skin)}>
          <View style={{ flex: 1 }}>
            <If when={!props.capture}>
              <View style={{ flexDirection: "row", gap: 8, padding: 4 }}>
                <Text style={{ flex: 1 }}>{`Sent: ${sent().join(", ")}`}</Text>
                <Button
                  label="Finish step"
                  onPress={() => {
                    releaseApiStatus?.();
                    stepCounter += 1;
                    host.state.update((s) => {
                      const prev = s.targets["conversations.execution"];
                      const prevTimeline = prev?.sections.timeline as
                        | {
                            messages: MessageView[];
                            hasMore: boolean;
                            held: unknown[];
                          }
                        | undefined;
                      const list = prevTimeline?.messages ?? [];
                      const nextMsg: MessageView = {
                        id: `step-${stepCounter}`,
                        conversationId: "execution",
                        seq: list.length + 1,
                        kind: "message",
                        author: "agent",
                        agentId: "ada",
                        text: `Step ${stepCounter} done`,
                        thinking: "",
                        status: "done",
                        revision: 1,
                        rootMessageId: null,
                        replyToId: null,
                        mentions: [],
                        createdAt: start + stepCounter,
                        updatedAt: start + stepCounter,
                        data: {
                          activity: [
                            {
                              id: `tool-${stepCounter}`,
                              name: "edit_file",
                              status: "completed",
                            },
                          ],
                        },
                      };
                      return {
                        ...s,
                        ...(links
                          ? {
                              ops: s.ops.filter(
                                (op) => op !== "tasks.linkPullRequest",
                              ),
                            }
                          : {}),
                        targets: {
                          ...s.targets,
                          "conversations.execution": {
                            version: (prev?.version ?? 1) + 1,
                            revisions: prev?.revisions ?? {},
                            sections: {
                              ...(prev?.sections ?? {}),
                              timeline: {
                                messages: [...list, nextMsg],
                                hasMore: false,
                                held: [],
                              },
                            },
                          },
                        },
                      };
                    });
                  }}
                />
                <If when={scenario === "changing"}>
                  <Button
                    label="Release change"
                    onPress={() => {
                      for (const release of pendingChanges.splice(0)) {
                        release();
                      }
                    }}
                  />
                </If>
                <If when={scenario === "compare-refresh"}>
                  <Button
                    label="Finish fetch"
                    onPress={() => {
                      releaseCompareFetch?.();
                      releaseCompareFetch = undefined;
                    }}
                  />
                </If>
                <If
                  when={
                    scenario === "git-poll" ||
                    scenario === "git-switch" ||
                    scenario === "pr-slow" ||
                    scenario === "pr-switch" ||
                    scenario === "pr-checks-slow"
                  }
                >
                  <Button
                    label="Finish PR"
                    onPress={() => {
                      releasePrLookup?.();
                      releasePrLookup = undefined;
                    }}
                  />
                </If>
                <If when={scenario === "pictures"}>
                  <Button
                    label="Switch task"
                    onPress={() => {
                      activeTask.set("t3");
                    }}
                  />
                  <Button
                    label="Release image"
                    onPress={() => releaseImage?.()}
                  />
                </If>
                <If when={scenario === "home"}>
                  <Button
                    label="Check restart"
                    onPress={() => {
                      canRestart.set(
                        hasWorkspaceDrafts(host) ? "Blocked" : "Ready",
                      );
                    }}
                  />
                  <Text>{canRestart()}</Text>
                  <If
                    when={UrlScheme.url()?.includes("reviewUpgrade=1") === true}
                  >
                    <Button
                      label="Finish upgrade"
                      onPress={() => {
                        const result = {
                          id: "u1",
                          state: "done" as const,
                          phase: "verifying" as const,
                          from: "a123456",
                          to: "5e6f53f",
                          startedAt: Date.now(),
                          log: [],
                        };
                        host.upgrade.set(result);
                        host.upgradeOutcome.set(result);
                      }}
                    />
                    <UpgradeOverlay layout="desktop" />
                  </If>
                </If>
              </View>
            </If>
            <If
              when={chat}
              else={
                <TaskDetail
                  id={activeTask()}
                  layout={layout()}
                  onClose={noop}
                  onTask={(id) => {
                    if (scenario === "bug-review-child") {
                      activeTask.set(id);
                    }
                  }}
                />
              }
            >
              <Conversation
                contextHeader={
                  scenario === "group-header"
                    ? () => <Text>Custom header</Text>
                    : undefined
                }
                fileOpener={
                  scenario === "group-external"
                    ? () => (file) => {
                        sent.set([`${file.path}#${file.line}`]);
                      }
                    : scenario === "group-disabled"
                      ? () => undefined
                      : undefined
                }
                id="execution"
                layout={layout()}
                onTask={noop}
                onRelatedTask={noop}
                onAccessLost={noop}
                onCloseTask={noop}
              />
            </If>
          </View>
        </Palette.Provider>
      </Screen.Provider>
    </Host.Provider>
  );
}

async function startFixture() {
  const url = new URLSearchParams(UrlScheme.url()?.split("?")[1] ?? "");
  const scenario =
    url.get("scenario") ?? (await Storage.getItem("scenario")) ?? "changes";
  const skin = storedPalette(
    url.get("skin") ?? (await Storage.getItem("skin")),
  );
  const reply = await Storage.getItem("reply");
  mount(() => (
    <Fixture
      scenario={scenario}
      skin={skin}
      capture={url.has("capture")}
      reply={reply}
    />
  ));
}
void startFixture();

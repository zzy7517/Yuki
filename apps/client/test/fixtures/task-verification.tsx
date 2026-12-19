import {
  briefOfEvaluation,
  evaluateTaskVerification,
  type BoardTaskDetail,
  type BoardTaskStatus,
  type ProjectVerificationCheck,
  type ProjectVerificationCheckInput,
  type ProjectView,
  type TaskVerificationBatchView,
  type TaskVerificationRecordView,
  type TaskVerificationSection,
  type VerificationCodeSnapshot,
} from "@eta/client-contracts";
import type { Layout } from "../../src/components";
import { mount, signal, Text, View, windowSize } from "nsh";
import { NotificationHost } from "../../src/components/notifications";
import { ProjectDetail } from "../../src/pages/projects/project-detail";
import { Button } from "../../src/ui";
import { createHost, Host } from "../../src/services/host";

const HEAD_1 = "890df9a5cfc3724a1d1da2d95d3f4f9d2c0b9b87";
const HEAD_2 = "9f11bc20123456789abcdef0123456789abcdef0";

function snapOf(head: string): VerificationCodeSnapshot {
  return {
    isGit: true,
    head,
    branch: "yuki/task-9",
    clean: true,
    dirty: { staged: 0, unstaged: 0, untracked: 0 },
    stagedDigest: "",
    unstagedDigest: "",
    untrackedDigest: "",
    stateDigest: `digest:${head}`,
  };
}

const initialSelfReport: TaskVerificationRecordView = {
  id: "rec-self-1",
  batchId: "batch-self-1",
  taskId: "t9",
  runId: "run-1",
  projectId: "proj-verify",
  directoryId: "dir-1",
  machineId: "m-local",
  workspacePath: "/home/u/.yuki/worktrees/task-9",
  source: "worker_self_report",
  checkId: null,
  checkName: "Executor self-report",
  checkCommand: null,
  projectChecksVersion: 0,
  checkConfigDigest: null,
  actor: { kind: "agent", agentId: "ada" },
  outcome: "self_reported",
  exitCode: null,
  changedDuringRun: false,
  before: snapOf(HEAD_1),
  after: snapOf(HEAD_1),
  summary: "pnpm test passed locally",
  startedAt: 10_000,
  finishedAt: 10_000,
  durationMs: 0,
};

function groupHistory(
  records: readonly TaskVerificationRecordView[],
): TaskVerificationBatchView[] {
  const map = new Map<string, TaskVerificationRecordView[]>();
  for (const r of records) {
    const list = map.get(r.batchId);
    if (list) list.push(r);
    else map.set(r.batchId, [r]);
  }
  return [...map.entries()].map(([batchId, list]) => ({
    batchId,
    taskId: list[0]!.taskId,
    runId: list[0]!.runId,
    source: list[0]!.source,
    actor: list[0]!.actor,
    projectChecksVersion: list[0]!.projectChecksVersion,
    startedAt: list[0]!.startedAt,
    finishedAt: list[0]!.finishedAt,
    durationMs: list[0]!.durationMs,
    records: list,
  }));
}

function layoutOf(width: number): Layout {
  return width >= 1200 ? "desktop" : width >= 700 ? "tablet" : "phone";
}

function Fixture() {
  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });
  const layout = () => layoutOf(windowSize().width);

  const checks = signal<ProjectVerificationCheck[]>([]);
  const checksVersion = signal(0);
  const currentHead = signal(HEAD_1);
  const nextVerifyFails = signal(false);
  const taskStatus = signal<BoardTaskStatus>("in_review");
  const openTaskId = signal("t9");
  const records = signal<TaskVerificationRecordView[]>([initialSelfReport]);
  const calls = signal<string[]>([]);

  const sectionValue = (): TaskVerificationSection => {
    const evaluation = evaluateTaskVerification({
      hasProject: true,
      configuredChecks: checks().map((check) => ({
        check,
        configDigest: `${check.id}:${check.command}`,
      })),
      workspaces: [
        {
          directoryId: "dir-1",
          path: "/home/u/.yuki/worktrees/task-9",
          state: "present",
          snapshot: snapOf(currentHead()),
        },
      ],
      records: records(),
      runCapability: "ready",
    });
    return {
      evaluation,
      configuredChecks: checks(),
      projectChecksVersion: checksVersion(),
      verifying: false,
      history: groupHistory(records()),
    };
  };

  const projectValue = (): ProjectView => ({
    id: "proj-verify",
    machineId: "m-local",
    path: "/home/u/repo",
    display: "~/repo",
    name: "Setsuna Core",
    kind: "project",
    ownerAgentId: null,
    archived: false,
    git: true,
    description: "Core repo",
    tasks: { total: 1, done: taskStatus() === "done" ? 1 : 0 },
    verificationChecks: checks(),
    verificationChecksVersion: checksVersion(),
    directories: [
      {
        id: "dir-1",
        machineId: "m-local",
        path: "/home/u/repo",
        display: "~/repo",
        name: "repo",
        git: true,
        position: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    primaryDirectoryId: "dir-1",
    createdAt: 1,
    updatedAt: 1,
  });

  const taskDetail = (): BoardTaskDetail => {
    const sec = sectionValue();
    return {
      id: "t9",
      number: 9,
      title: "Show independent verification state",
      status: taskStatus(),
      createdBy: { kind: "user", agentId: null },
      assigneeAgentId: "ada",
      conversationId: null,
      projectId: "proj-verify",
      projectIds: ["proj-verify"],
      directoryIds: ["dir-1"],
      workspaceMode: "worktree",
      runStatus: "completed",
      comments: 1,
      createdAt: 1_000,
      updatedAt: 10_000,
      verification: briefOfEvaluation(sec.evaluation),
      executionConversationId: "conv-exec-9",
      description: "Verify worktree checks.",
      artifacts: [],
      workspace: {
        mode: "worktree",
        base: "main",
        path: "/home/u/.yuki/worktrees/task-9",
        branch: "yuki/task-9",
      },
      workspaces: [
        {
          projectId: "proj-verify",
          directoryId: "dir-1",
          mode: "worktree",
          base: "main",
          path: "/home/u/.yuki/worktrees/task-9",
          branch: "yuki/task-9",
        },
      ],
      originConversationId: null,
      runs: [],
    };
  };

  const sync = () => {
    const detail = taskDetail();
    const sec = sectionValue();
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: [
        "projects.update",
        "projects.addDirectory",
        "tasks.update",
        "tasks.archive",
        "tasks.unarchive",
        "tasks.verify",
        "tasks.checkVerification",
      ],
      targets: {
        ...state.targets,
        agents: {
          version: 1,
          revisions: {},
          sections: {
            list: [
              {
                id: "ada",
                name: "Ada",
                runtime: "claude",
                status: "idle",
              },
            ],
          },
        },
        projects: {
          version: 1,
          revisions: {},
          sections: { list: [projectValue()] },
        },
        tasks: {
          version: 1,
          revisions: {},
          sections: { list: [detail], archived: [] },
        },
        "tasks.t9": {
          version: 1,
          revisions: {},
          sections: {
            task: detail,
            activity: [],
            verification: sec,
          },
        },
        "conversations.conv-exec-9": {
          version: 1,
          revisions: {},
          sections: {
            info: {
              id: "conv-exec-9",
              projectId: "proj-verify",
              kind: "group",
              name: "#9 Show independent verification state",
              goal: "",
              decided: "",
              archived: false,
              stewardId: "ada",
              readSeq: 1,
              lastSeq: 1,
              createdAt: 1_000,
              updatedAt: 10_000,
            },
            members: [
              { agentId: "ada", status: "idle", sessionId: null, lastSeq: 1 },
            ],
            timeline: { messages: [], hasMore: false, held: [] },
          },
        },
      },
    }));
  };
  sync();

  let nextCheckSeq = 1;
  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    calls.update((all) => [
      ...all,
      `${target}.${action} ${JSON.stringify(args ?? {})}`,
    ]);
    const data = (args ?? {}) as Record<string, unknown>;
    if (target === "projects" && action === "update") {
      const raw = data.verificationChecks as
        | ProjectVerificationCheckInput[]
        | undefined;
      if (raw) {
        checks.set(
          raw.map((c) => ({
            id: c.id ?? `chk-${String(nextCheckSeq++)}`,
            name: c.name,
            command: c.command,
            enabled: c.enabled !== false,
            timeoutMs: c.timeoutMs ?? 300_000,
          })),
        );
        checksVersion.update((v) => v + 1);
      }
      sync();
      return { project: projectValue() } as T;
    }
    if (target === "tasks" && action === "checkVerification") {
      sync();
      return { verification: sectionValue() } as T;
    }
    if (target === "tasks" && action === "verify") {
      const requested = data.checkIds as string[] | undefined;
      const toRun = requested?.length
        ? checks().filter((c) => requested.includes(c.id))
        : checks().filter((c) => c.enabled);
      const batchId = `batch-${String(records().length + 1)}`;
      const snap = snapOf(currentHead());
      const fail = nextVerifyFails();
      const newRecords: TaskVerificationRecordView[] = toRun.map((c, idx) => ({
        id: `rec-${batchId}-${String(idx)}`,
        batchId,
        taskId: "t9",
        runId: null,
        projectId: "proj-verify",
        directoryId: "dir-1",
        machineId: "m-local",
        workspacePath: "/home/u/.yuki/worktrees/task-9",
        source: "project_check",
        checkId: c.id,
        checkName: c.name,
        checkCommand: c.command,
        projectChecksVersion: checksVersion(),
        checkConfigDigest: `${c.id}:${c.command}`,
        actor: { kind: "user", agentId: null },
        outcome: fail ? "failed" : "passed",
        exitCode: fail ? 1 : 0,
        changedDuringRun: false,
        before: snap,
        after: snap,
        summary: fail ? "FAIL test/auth.test.ts" : "PASS gate [REDACTED]",
        startedAt: 20_000,
        finishedAt: 21_000,
        durationMs: 1_000,
      }));
      records.set([...newRecords, ...records()]);
      sync();
      const sec = sectionValue();
      return {
        task: taskDetail(),
        verification: sec,
        batch: sec.history[0]!,
      } as T;
    }
    if (target === "tasks" && action === "update") {
      if (typeof data.status === "string") {
        taskStatus.set(data.status as BoardTaskStatus);
      }
      sync();
      return { task: taskDetail() } as T;
    }
    return {} as T;
  };

  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: "row", gap: 8, padding: 8 }}>
          <Button
            label="Simulate HEAD change"
            onPress={() => {
              currentHead.set(HEAD_2);
              sync();
            }}
          />
          <Button
            label="Simulate failure mode"
            onPress={() => {
              nextVerifyFails.set(true);
            }}
          />
        </View>
        <ProjectDetail
          layout={layout()}
          project={projectValue()}
          taskId={openTaskId()}
          onBack={() => undefined}
          onOpenTask={openTaskId.set}
          onRelatedTask={openTaskId.set}
          onCloseTask={() => openTaskId.set("")}
          onLeaveTasks={() => openTaskId.set("")}
          onCreateTask={() => undefined}
          onOpenConversation={() => undefined}
          onNewTopic={() => undefined}
        />
        <Text>{`Calls: ${calls().join(" | ")}`}</Text>
      </View>
      <NotificationHost />
    </Host.Provider>
  );
}

mount(() => <Fixture />);

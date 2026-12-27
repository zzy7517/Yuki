/**
 * Scripted host fixture for read-only native subagent central tabs (`center-subagent-tabs.test.tsx`).
 * Exercises live streaming, duplicate-name disambiguation, keep-alive tool folding, non-destructive
 * close/unsubscribe, capability gating, Mistral Vibe summary-only notices, truncation banners,
 * and done/cancelled/archived read-only task layouts on desktop and phone.
 */
import { expectPresent } from "../../../../test/expect-present";
import type {
  BoardTaskDetail,
  BoardTaskStatus,
  NativeChildDetail,
  NativeChildDetailMeta,
  NativeChildStep,
  NativeChildView,
} from "@yuki/client-contracts";
import { initialWireState, type Wire } from "@yuki/client-transport";
import { colorScheme, mount, signal, Text, View, windowSize } from "nsh";
import { palette } from "../../src/components";
import { createFocusAreas, FocusAreas } from "../../src/app/focus-areas";
import { TaskDetail } from "../../src/pages/tasks/task-detail";
import { createHost, Host } from "../../src/services/host";
import { Button, Palette, Screen, type Layout } from "../../src/ui";

const now = Date.UTC(2026, 11, 21, 10, 0);

const layoutOf = (width: number): Layout =>
  width >= 1024 ? "desktop" : width >= 640 ? "tablet" : "phone";

function makeTask(status: BoardTaskStatus, archived: boolean): BoardTaskDetail {
  return {
    id: "t-sub",
    number: 208,
    title: "Inspect subagent tabs",
    status,
    archivedAt: archived ? now : null,
    createdBy: { kind: "agent", agentId: "ada" },
    assigneeAgentId: "ada",
    conversationId: "group",
    executionConversationId: "exec-sub",
    runStatus: null,
    comments: 0,
    createdAt: now,
    updatedAt: now,
    description: "Inspect runtime-native subagents in read-only central tabs.",
    artifacts: [],
    projectId: "p1",
    workspace: archived
      ? null
      : {
          mode: "worktree",
          base: "main",
          path: "/tmp/worktree-208",
          branch: "yuki/task-208",
        },
    workspaces: archived
      ? []
      : [
          {
            projectId: "p1",
            directoryId: "d1",
            mode: "worktree",
            base: "main",
            path: "/tmp/worktree-208",
            branch: "yuki/task-208",
          },
        ],
    directoryIds: ["d1"],
    originConversationId: "group",
    runs: [
      {
        id: "run-208",
        agentId: null,
        sessionId: "sess-208",
        sessionTitle: "Inspect subagent tabs",
      },
    ],
  } as unknown as BoardTaskDetail;
}

function Fixture() {
  const host = createHost();
  host.address.set({ origin: "http://127.0.0.1:4190" });
  const log: string[] = [];
  const sent = signal<string[]>([]);
  const subs = signal<string[]>([]);
  const activeSubs = new Set<string>();
  const taskStatus = signal<BoardTaskStatus>("in_progress");
  const taskArchived = signal(false);
  const detailCapEnabled = signal(true);

  const record = (entry: string) => {
    log.push(entry);
    sent.set([...log]);
  };

  const syncSubs = () => {
    subs.set([...activeSubs].sort());
  };

  const child1: NativeChildView = {
    id: '["native-208","child-1"]',
    name: "Explore",
    status: "running",
    background: true,
    model: "claude-sonnet-4",
    runtime: "claude",
    capability: "live_stream",
    depth: 0,
    rounds: 1,
    stepCount: 2,
    summary: "Scanning auth module",
    output: "Found auth middleware",
    startedAt: now,
    updatedAt: now,
  };

  const child2: NativeChildView = {
    id: '["native-208","child-2"]',
    name: "Explore",
    status: "completed",
    background: false,
    model: "gpt-5-codex",
    runtime: "codex",
    capability: "live_stream",
    depth: 0,
    rounds: 2,
    stepCount: 3,
    truncated: true,
    truncationReasons: ["prefix_evicted"],
    summary: "Verified tests across 2 rounds",
    startedAt: now + 10,
    updatedAt: now + 20,
  };

  const childVibe: NativeChildView = {
    id: '["native-208","child-vibe"]',
    name: "Vibe Scout",
    status: "running",
    background: true,
    runtime: "vibe",
    capability: "summary_only",
    noTerminalEvent: true,
    depth: 0,
    rounds: 1,
    stepCount: 0,
    summary: "Running Vibe background scout",
    startedAt: now + 30,
    updatedAt: now + 30,
  };

  const stepsByKey = new Map<string, NativeChildStep[]>([
    [
      child1.id,
      [
        {
          seq: 1,
          round: 1,
          at: now,
          kind: "text",
          text: "Inspecting authentication handlers.",
        },
        {
          seq: 2,
          round: 1,
          at: now + 1,
          kind: "tool",
          callId: "read-auth",
          name: "Read",
          input: { path: "src/auth.ts" },
          status: "completed",
          output: "export function verifyToken() {}",
          outputTruncated: true,
        },
      ],
    ],
    [
      child2.id,
      [
        {
          seq: 1,
          round: 1,
          at: now + 10,
          kind: "text",
          text: "Round one findings from Codex.",
        },
        {
          seq: 2,
          round: 2,
          at: now + 15,
          kind: "text",
          text: "Round two follow-up checks passed.",
        },
        {
          seq: 3,
          round: 2,
          at: now + 20,
          kind: "tool",
          callId: "shell-test",
          name: "Bash",
          input: { command: "pnpm test" },
          status: "completed",
          output: "All 42 tests passed",
        },
      ],
    ],
    [childVibe.id, []],
  ]);

  const seqByKey = new Map<string, number>([
    [child1.id, 2],
    [child2.id, 3],
    [childVibe.id, 1],
  ]);

  const childrenByKey = new Map<string, NativeChildView>([
    [child1.id, child1],
    [child2.id, child2],
    [childVibe.id, childVibe],
  ]);

  const streamTargetOf = (childKey: string) =>
    `sessions.sess-208.nativeChild.${encodeURIComponent(childKey)}`;

  const targets: Record<string, { sections: Record<string, unknown> }> = {
    machines: {
      sections: {
        list: [
          {
            id: "m1",
            name: "This computer",
            kind: "primary",
            status: "online",
          },
        ],
      },
    },
    agents: {
      sections: {
        list: [
          {
            id: "ada",
            name: "Ada",
            runtime: "claude",
            model: "claude:claude-sonnet-4",
            thinkingLevel: null,
            machineId: "m1",
            plugins: [],
            skippedPlugins: [],
            systemRole: null,
            avatarSeed: null,
            avatarSeeds: [],
            home: "/tmp/ada",
            homeProjectId: "h1",
            status: "idle",
            createdAt: now,
            updatedAt: now,
            instructions: "",
            persona: "",
          },
        ],
      },
    },
    projects: {
      sections: {
        list: [
          {
            id: "p1",
            machineId: "m1",
            path: "/tmp/repo",
            display: "~/repo",
            name: "Setsuna",
            kind: "project",
            ownerAgentId: null,
            archived: false,
            git: true,
            directories: [
              {
                id: "d1",
                machineId: "m1",
                path: "/tmp/repo",
                display: "~/repo",
                name: "Setsuna",
                git: true,
                position: 0,
                createdAt: now,
                updatedAt: now,
              },
            ],
            primaryDirectoryId: "d1",
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    },
    tasks: {
      sections: {
        list: [makeTask("in_progress", false)],
        archived: [],
      },
    },
    "tasks.t-sub": {
      sections: {
        task: makeTask("in_progress", false),
        activity: [],
      },
    },
    "conversations.exec-sub": {
      sections: {
        info: {
          id: "exec-sub",
          projectId: "p1",
          directoryIds: ["d1"],
          kind: "group",
          name: "#208 Inspect subagent tabs",
          goal: "",
          decided: "",
          archived: false,
          stewardId: "ada",
          leaderId: "ada",
          readSeq: 1,
          lastSeq: 1,
          createdAt: now,
          updatedAt: now,
        },
        members: [
          {
            agentId: "ada",
            sessionId: "sess-208",
            lastSeq: 1,
            status: "idle",
          },
        ],
        timeline: {
          messages: [
            {
              id: "msg-main-1",
              conversationId: "exec-sub",
              seq: 1,
              kind: "message",
              author: "agent",
              agentId: "ada",
              text: "Main task conversation message.",
              thinking: "",
              status: "done",
              revision: 1,
              mentions: [],
              rootMessageId: "msg-main-1",
              replyToId: null,
              data: {},
              createdAt: now,
              updatedAt: now,
            },
          ],
          hasMore: false,
          held: [],
        },
      },
    },
    "sessions.sess-208": {
      sections: {
        core: { session: "sess-208", running: true },
        nativeChildren: [child1, child2, childVibe],
        tasks: [],
        nativeGoal: null,
      },
    },
  };

  function syncState() {
    const task = makeTask(taskStatus(), taskArchived());
    targets["tasks.t-sub"] = {
      sections: { task, activity: [] },
    };
    targets.tasks = {
      sections: {
        list: taskArchived() ? [] : [task],
        archived: taskArchived() ? [task] : [],
      },
    };
    targets["sessions.sess-208"] = {
      sections: {
        core: {
          session: "sess-208",
          running: taskStatus() === "in_progress" && !taskArchived(),
        },
        nativeChildren: [...childrenByKey.values()],
        tasks: [],
        nativeGoal: null,
      },
    };
    const ops = [
      "sessions.resync",
      "sessions.stopTask",
      "conversations.send",
      "conversations.stop",
      "tasks.update",
      "tasks.unarchive",
      "taskWorkspace.status",
      "taskWorkspace.sessionCreate",
      ...(detailCapEnabled() ? ["sessions.nativeChildDetail"] : []),
    ];
    host.state.set({
      ...initialWireState(),
      status: "open",
      ops,
      targets: Object.fromEntries(
        Object.entries(targets).map(([k, v]) => [
          k,
          { sections: v.sections, revisions: {}, version: 1 },
        ]),
      ),
    });
  }

  // Mock subscription wire so `follow()` tracks active streamTarget subscriptions & unsubscriptions!
  const fakeWire = {
    subscribe(target: string) {
      activeSubs.add(target);
      syncSubs();
      return () => {
        activeSubs.delete(target);
        syncSubs();
      };
    },
  } as unknown as Wire;
  host.subscriptionWire.set(fakeWire);

  host.call = (async (target: string, action: string, args?: unknown) => {
    const rec = (args ?? {}) as Record<string, unknown>;
    record(
      `${target}.${action} ${String(rec.childKey ?? rec.session ?? "")}`.trim(),
    );
    if (target === "sessions" && action === "resync") {
      return { session: String(rec.session ?? "sess-208") };
    }
    if (target === "sessions" && action === "nativeChildDetail") {
      const childKey = String(rec.childKey ?? "");
      const child = childrenByKey.get(childKey);
      if (!child) {
        throw new Error("Subagent not found");
      }
      const streamTarget = streamTargetOf(childKey);
      const steps = [...(stepsByKey.get(childKey) ?? [])];
      const seq = seqByKey.get(childKey) ?? 1;
      const meta: NativeChildDetailMeta = {
        sessionId: "sess-208",
        childKey,
        child: { ...child },
        seq,
        live: child.status === "running",
        truncated: child.truncated === true,
        truncationReasons: [...(child.truncationReasons ?? [])],
      };
      targets[streamTarget] = {
        sections: { meta, committed: steps, tail: [] },
      };
      syncState();
      const detail: NativeChildDetail = {
        ...meta,
        steps,
        streamTarget,
      };
      return detail;
    }
    if (target === "taskWorkspace" && action === "status") {
      return {
        isGit: true,
        branch: "yuki/task-208",
        path: "/tmp/worktree-208",
        changes: [],
        plus: 0,
        minus: 0,
        truncated: false,
      };
    }
    return {};
  }) as typeof host.call;

  syncState();

  function pushLiveUpdate() {
    const key = child1.id;
    const prev = stepsByKey.get(key) ?? [];
    const nextSeq = (seqByKey.get(key) ?? 2) + 1;
    seqByKey.set(key, nextSeq);
    const nextSteps: NativeChildStep[] = [
      ...prev,
      {
        seq: nextSeq,
        round: 1,
        at: now + 50,
        kind: "text",
        text: "Live streamed update from subagent 1.",
      },
    ];
    stepsByKey.set(key, nextSteps);
    const streamTarget = streamTargetOf(key);
    const updatedChild: NativeChildView = {
      ...expectPresent(childrenByKey.get(key)),
      stepCount: nextSteps.length,
    };
    childrenByKey.set(key, updatedChild);
    targets[streamTarget] = {
      sections: {
        meta: {
          sessionId: "sess-208",
          childKey: key,
          child: updatedChild,
          seq: nextSeq,
          live: true,
          truncated: false,
          truncationReasons: [],
        },
        committed: nextSteps.slice(0, -1),
        tail: nextSteps.slice(-1),
      },
    };
    syncState();
  }

  function pushTextDeltaInPlace() {
    const key = child1.id;
    const prev = stepsByKey.get(key) ?? [];
    const last = prev[prev.length - 1];
    if (!last || last.kind !== "text") {
      return;
    }
    const nextSeq = (seqByKey.get(key) ?? last.seq) + 1;
    seqByKey.set(key, nextSeq);
    const updatedLast: NativeChildStep = {
      ...last,
      seq: nextSeq,
      text: `${last.text} +delta${nextSeq}`,
    };
    const nextSteps = [...prev.slice(0, -1), updatedLast];
    stepsByKey.set(key, nextSteps);
    const streamTarget = streamTargetOf(key);
    const updatedChild: NativeChildView = {
      ...expectPresent(childrenByKey.get(key)),
      stepCount: nextSteps.length,
    };
    childrenByKey.set(key, updatedChild);
    targets[streamTarget] = {
      sections: {
        meta: {
          sessionId: "sess-208",
          childKey: key,
          child: updatedChild,
          seq: nextSeq,
          live: true,
          truncated: false,
          truncationReasons: [],
        },
        committed: nextSteps.slice(0, -1),
        tail: nextSteps.slice(-1),
      },
    };
    syncState();
  }

  function setStatus(next: BoardTaskStatus, archived = false) {
    taskStatus.set(next);
    taskArchived.set(archived);
    syncState();
  }

  function toggleCap() {
    detailCapEnabled.set(!detailCapEnabled());
    syncState();
  }

  function pushAntigravityChildren() {
    const runningChild: NativeChildView = {
      id: '["native-208","call_agy_1"]',
      name: "Pipe Relay Client Auditor",
      status: "running",
      background: true,
      runtime: "antigravity",
      capability: "summary_only",
      noTerminalEvent: true,
      depth: 0,
      rounds: 1,
      stepCount: 0,
      summary: "[research] Audit Pipe/Wire transport invariants",
      startedAt: now + 40,
      updatedAt: now + 40,
    };
    const stoppedChild: NativeChildView = {
      id: '["native-208","call_agy_2"]',
      name: "Tasks LayerFS Auditor",
      status: "stopped",
      background: true,
      model: "flash",
      runtime: "antigravity",
      capability: "summary_only",
      noTerminalEvent: true,
      depth: 0,
      rounds: 1,
      stepCount: 1,
      summary: "[self] Audit LayerFS snapshot invariants",
      startedAt: now + 45,
      updatedAt: now + 55,
    };
    childrenByKey.set(runningChild.id, runningChild);
    childrenByKey.set(stoppedChild.id, stoppedChild);
    stepsByKey.set(runningChild.id, []);
    stepsByKey.set(stoppedChild.id, [
      {
        seq: 2,
        round: 1,
        at: now + 55,
        kind: "status",
        status: "stopped",
      },
    ]);
    seqByKey.set(runningChild.id, 1);
    seqByKey.set(stoppedChild.id, 2);
    syncState();
  }

  const layout = () => layoutOf(windowSize().width);
  const colors = () => palette(colorScheme(), "default");
  const areas = createFocusAreas();

  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <Palette.Provider value={colors}>
          <FocusAreas.Provider value={areas}>
            <View style={{ flex: 1 }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                <Button
                  label="Push live"
                  tone="ghost"
                  onPress={pushLiveUpdate}
                />
                <Button
                  label="Stream delta"
                  tone="ghost"
                  onPress={pushTextDeltaInPlace}
                />
                <Button
                  label="Set done"
                  tone="ghost"
                  onPress={() => {
                    setStatus("done", false);
                  }}
                />
                <Button
                  label="Set cancelled"
                  tone="ghost"
                  onPress={() => {
                    setStatus("cancelled", false);
                  }}
                />
                <Button
                  label="Set archived"
                  tone="ghost"
                  onPress={() => {
                    setStatus("done", true);
                  }}
                />
                <Button
                  label="Set active"
                  tone="ghost"
                  onPress={() => {
                    setStatus("in_progress", false);
                  }}
                />
                <Button
                  label="Set in_review"
                  tone="ghost"
                  onPress={() => {
                    setStatus("in_review", false);
                  }}
                />
                <Button label="Toggle cap" tone="ghost" onPress={toggleCap} />
                <Button
                  label="Push Antigravity"
                  tone="ghost"
                  onPress={pushAntigravityChildren}
                />
                <Text>{`Sent:${sent().join(" | ")}`}</Text>
                <Text>{`Subs:${subs().join(" | ")}`}</Text>
              </View>
              <View style={{ flex: 1, minHeight: 0 }}>
                <TaskDetail
                  id="t-sub"
                  layout={layout()}
                  onClose={() => undefined}
                  onTask={() => undefined}
                />
              </View>
            </View>
          </FocusAreas.Provider>
        </Palette.Provider>
      </Screen.Provider>
    </Host.Provider>
  );
}

mount(() => <Fixture />);

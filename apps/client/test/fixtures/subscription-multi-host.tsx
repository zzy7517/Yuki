import { Button } from "../../src/ui";
import type {
  AgentView,
  BoardTaskView,
  ConversationSummary,
  MachineView,
  ProjectView,
  SubscriptionMachine,
  SubscriptionPool,
} from "@yuki/client-contracts";
import { mount, signal, Text, UrlScheme, View } from "nsh";
import { SubscriptionBar } from "../../src/app/subscription-bar";

import { createHost, Host } from "../../src/services/host";

function makeSubscription(
  machineId: string,
  geminiPercent: number,
  cursorPercent: number,
): SubscriptionMachine {
  const now = Date.now();
  const pool = (
    name: string,
    used: number,
    hours: number,
  ): SubscriptionPool => ({
    id: name || "account",
    name,
    scope: name ? "models" : "account",
    windows: [
      {
        id: String(hours),
        label: name,
        usedRatio: used / 100,
        durationMs: hours * 3_600_000,
        resetsAt: now + hours * 1_800_000,
      },
    ],
  });
  const common = { readAt: now, sampledAt: now, rateLimited: false };
  return {
    machineId,
    magpieDetected: false,
    useMagpie: false,
    readings: [
      {
        ...common,
        source: "antigravity",
        status: "ok",
        pools: [pool("Gemini Models", geminiPercent, 168)],
      },
      {
        ...common,
        source: "cursor",
        status: "ok",
        pools: [pool("Cursor Models", cursorPercent, 720)],
      },
    ],
  };
}

function emptySubscription(machineId: string): SubscriptionMachine {
  return {
    machineId,
    magpieDetected: false,
    useMagpie: false,
    readings: [
      {
        source: "antigravity",
        status: "unavailable",
        reason: "machine_offline",
        pools: [],
        rateLimited: false,
      },
    ],
  };
}

type Scenario =
  | "git-project"
  | "git-task"
  | "git-offline-checkout"
  | "local-project"
  | "free-chat"
  | "global-leader";

function Fixture() {
  const host = createHost();
  const url = UrlScheme.url() ?? "";
  const singleValid = url.includes("single-valid");
  const phone = url.includes("phone");
  const initialScenario: Scenario = url.includes("git-offline-checkout")
    ? "git-offline-checkout"
    : url.includes("git-project")
      ? "git-project"
      : url.includes("git-task")
        ? "git-task"
        : url.includes("free-chat")
          ? "free-chat"
          : "global-leader";
  const scenario = signal<Scenario>(initialScenario);
  const refreshes = signal<string[]>([]);

  let localSub = makeSubscription("local", 42, 17);
  let devSub = makeSubscription("dev", 88, 25);
  let gpuSub = makeSubscription("gpu", 73, 50);
  const offlineSub = emptySubscription("offline-box");

  const machines = [
    { id: "local", kind: "primary", name: "Home", status: "online" },
    { id: "dev", kind: "ssh", name: "DevBox", status: "online" },
    { id: "gpu", kind: "ssh", name: "GpuNode", status: "online" },
    { id: "offline-box", kind: "ssh", name: "OfflineBox", status: "offline" },
  ] as unknown as MachineView[];

  const agents = [
    {
      id: "leader",
      name: "Leader",
      machineId: null,
      runtime: "codex",
      homeProjectId: "home-leader",
    },
    {
      id: "gpu-agent",
      name: "GpuAgent",
      machineId: "gpu",
      runtime: "claude",
      homeProjectId: "home-gpu",
    },
  ] as unknown as AgentView[];

  const projects = [
    {
      id: "proj-git",
      mode: "git",
      machineId: null,
      name: "moderation",
      path: "",
      display: "",
      kind: "project",
      checkouts: [
        {
          repoId: "r1",
          machineId: "dev",
          directory: { id: "d-dev", machineId: "dev", path: "/repo" },
        },
        {
          repoId: "r1",
          machineId: "gpu",
          directory: { id: "d-gpu", machineId: "gpu", path: "/repo" },
        },
      ],
      machineConfigs: [
        { machineId: "dev", lastUsedAt: 1000 },
        { machineId: "gpu", lastUsedAt: 2000 },
      ],
    },
    {
      id: "proj-git-offline",
      mode: "git",
      machineId: null,
      name: "orphan-git",
      path: "",
      display: "",
      kind: "project",
      checkouts: [
        {
          repoId: "r2",
          machineId: "offline-box",
          directory: { id: "d-off", machineId: "offline-box", path: "/repo" },
        },
      ],
    },
    {
      id: "proj-local",
      mode: "local",
      machineId: "dev",
      name: "local-dev",
      path: "/work/local-dev",
      display: "~/work/local-dev",
      kind: "project",
    },
    {
      id: "home-leader",
      mode: "local",
      machineId: "local",
      name: "Leader",
      kind: "agent_home",
    },
  ] as unknown as ProjectView[];

  const tasks = [
    {
      id: "task-git-dev",
      number: 265,
      title: "Fix moderation",
      status: "in_progress",
      createdBy: { kind: "user", agentId: null },
      assigneeAgentId: null,
      projectId: "proj-git",
      machineId: "dev",
      runStatus: "running",
    },
  ] as unknown as BoardTaskView[];

  const conversations = [
    {
      id: "conv-leader",
      projectId: "home-leader",
      kind: "group",
      name: "Global Leader",
      type: "free",
      stewardId: "leader",
      leaderId: "leader",
      participants: [
        { agentId: "leader", sessionId: null, lastSeq: 1, status: "idle" },
      ],
    },
    {
      id: "conv-free-gpu",
      projectId: "home-leader",
      kind: "group",
      name: "GPU chat",
      type: "free",
      stewardId: "gpu-agent",
      leaderId: "gpu-agent",
      directAgentId: "gpu-agent",
      participants: [
        { agentId: "gpu-agent", sessionId: null, lastSeq: 1, status: "idle" },
      ],
    },
    {
      id: "conv-git",
      projectId: "proj-git",
      kind: "group",
      name: "moderation chat",
      type: "project",
      stewardId: "leader",
      leaderId: "leader",
      participants: [
        { agentId: "leader", sessionId: null, lastSeq: 1, status: "idle" },
      ],
    },
  ] as unknown as ConversationSummary[];

  const publish = () => {
    host.state.update((state) => ({
      ...state,
      status: "open",
      targets: {
        machines: { version: 1, revisions: {}, sections: { list: machines } },
        agents: { version: 1, revisions: {}, sections: { list: agents } },
        projects: { version: 1, revisions: {}, sections: { list: projects } },
        tasks: { version: 1, revisions: {}, sections: { list: tasks } },
        conversations: {
          version: 1,
          revisions: {},
          sections: { list: conversations },
        },
        subscription: {
          version: 1,
          revisions: {},
          sections: {
            list: singleValid
              ? [
                  localSub,
                  emptySubscription("dev"),
                  emptySubscription("gpu"),
                  offlineSub,
                ]
              : [localSub, devSub, gpuSub, offlineSub],
          },
        },
      },
    }));
  };

  publish();

  host.call = (async (
    _target: string,
    _action: string,
    args: { machineId: string; source?: string; force?: boolean },
  ) => {
    refreshes.update((list) => [
      ...list,
      `${args.machineId}:${args.source ?? "all"}:${args.force === true ? "force" : "bg"}`,
    ]);
    if (
      args.force === true &&
      args.machineId === "gpu" &&
      args.source === "antigravity"
    ) {
      gpuSub = makeSubscription("gpu", 79, 50);
      publish();
      return gpuSub;
    }
    if (args.machineId === "dev") {
      return devSub;
    }
    if (args.machineId === "gpu") {
      return gpuSub;
    }
    if (args.machineId === "offline-box") {
      return offlineSub;
    }
    return localSub;
  }) as typeof host.call;

  const props = () => {
    switch (scenario()) {
      case "git-project":
        return {
          taskId: undefined,
          conversationId: "conv-git",
          projectId: "proj-git",
        };
      case "git-task":
        return {
          taskId: "task-git-dev",
          conversationId: undefined,
          projectId: "proj-git",
        };
      case "git-offline-checkout":
        return {
          taskId: undefined,
          conversationId: undefined,
          projectId: "proj-git-offline",
        };
      case "local-project":
        return {
          taskId: undefined,
          conversationId: undefined,
          projectId: "proj-local",
        };
      case "free-chat":
        return {
          taskId: undefined,
          conversationId: "conv-free-gpu",
          projectId: "home-leader",
        };
      case "global-leader":
        return {
          taskId: undefined,
          conversationId: "conv-leader",
          projectId: "home-leader",
        };
    }
  };

  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1, justifyContent: "space-between" }}>
        <View
          style={{
            padding: 16,
            gap: 8,
            flexDirection: "row",
            flexWrap: "wrap",
          }}
        >
          <Button label="Elsewhere" onPress={() => {}} />
          <Button
            label="Git project"
            onPress={() => {
              scenario.set("git-project");
            }}
          />
          <Button
            label="Git task"
            onPress={() => {
              scenario.set("git-task");
            }}
          />
          <Button
            label="Git offline checkout"
            onPress={() => {
              scenario.set("git-offline-checkout");
            }}
          />
          <Button
            label="Local project"
            onPress={() => {
              scenario.set("local-project");
            }}
          />
          <Button
            label="Free chat"
            onPress={() => {
              scenario.set("free-chat");
            }}
          />
          <Button
            label="Global leader"
            onPress={() => {
              scenario.set("global-leader");
            }}
          />
          <Text>{`refreshes:${refreshes().join(",")}`}</Text>
        </View>
        <SubscriptionBar
          phone={phone}
          hidden={false}
          taskId={props().taskId}
          conversationId={props().conversationId}
          projectId={props().projectId}
        />
      </View>
    </Host.Provider>
  );
}

mount(Fixture);

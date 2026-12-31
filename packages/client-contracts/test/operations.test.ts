/*
 * The catalog (`src/operations.ts`) against the host's own sources: every action the host
 * registers with `op(wire, target, action, …)` has to be one the catalog names, and every name
 * the catalog has has to be one the host registers. The two are read here as text, because the
 * host does its registration at runtime and a client cannot import it.
 */
import type { AgentArgs } from "../src/agent-requests";
import type {
  NewTaskInput,
  OperationArgs,
  OperationResults,
  TaskArgs,
} from "../src/operations";
import type { TaskDraftEdits, TaskResults } from "../src/task-requests";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  OPERATION_ACTIONS,
  type AgentRuntimeConfigView,
  type AgentRuntimeInfo,
  type AgentRuntimeSource,
  type AgentRuntimeTransport,
} from "../src/index";
import { hostRegistrationSources } from "./host-registration-sources";

/** `op(wire, "<target>", "<action>"`, with whatever the wire is called there. */
const registration =
  /(?<![.\w])op\(\s*[\w.#]+\s*,\s*"([^"]+)"\s*,\s*"([^"]+)"/gu;

/** Everything the host registers, as `target.action`. */
function registered(): string[] {
  return hostRegistrationSources().flatMap(({ text }) =>
    [...text.matchAll(registration)].map(
      ([, target, action]) => `${target}.${action}`,
    ),
  );
}

/** Everything the catalog declares, as `target.action`. */
const declared = Object.entries(OPERATION_ACTIONS).flatMap(
  ([target, actions]) => actions.map((action) => `${target}.${action}`),
);

describe("the operation catalog", () => {
  const host = registered();

  it("reads the host's registrations", () => {
    expect(
      host.length,
      "no `op(wire, target, action)` was found in the host registration sources",
    ).toBeGreaterThan(0);
  });

  it("has every action the host registers", () => {
    expect(
      host.filter((one) => !declared.includes(one)),
      "registered but not in the catalog",
    ).toEqual([]);
  });

  it("registers every action it has", () => {
    expect(
      declared.filter((one) => !host.includes(one)),
      "in the catalog but not registered",
    ).toEqual([]);
  });

  it("names each action once", () => {
    expect(new Set(declared).size, "an action is declared twice").toBe(
      declared.length,
    );
    expect(new Set(host).size, "an action is registered twice").toBe(
      host.length,
    );
  });
});

it("addresses either workspace for saving, keeping project commits task-only", () => {
  type Args = import("../src/index").TaskWorkspaceArgs;
  const save: Args["save"] = {
    conversationId: "c",
    projectId: "p",
    path: "file",
    version: "v",
    text: "",
  };
  const legacy: Args["status"] = { taskId: "task" };
  expect(OPERATION_ACTIONS.taskWorkspace).toContain("save");
  expect(OPERATION_ACTIONS.taskWorkspace).toContain("pullRequest");
  expect(OPERATION_ACTIONS.taskWorkspace).toContain("pullRequestDetails");
  expect(OPERATION_ACTIONS.taskWorkspace).toContain("setComparison");
  expect(OPERATION_ACTIONS.taskWorkspace).toContain("delivery");
  expect(OPERATION_ACTIONS.taskWorkspace).toContain("requestDelivery");
  for (const removed of [
    "syncBranch",
    "createPullRequest",
    "queuePullRequest",
    "previewPullRequest",
    "pullRequestProgress",
    "push",
  ]) {
    expect(OPERATION_ACTIONS.taskWorkspace).not.toContain(removed);
  }
  const choose: Args["setComparison"] = {
    conversationId: "c",
    directoryId: "d",
    branch: "origin/dev",
  };
  const review: Args["diff"] = {
    taskId: "t",
    directoryId: "d",
    path: "a",
    committed: "snapshot",
  };
  expect(choose.directoryId).toBe(review.directoryId);
  expect(save.text).toBe("");
  expect(legacy.taskId).toBe("task");
  // @ts-expect-error A conversation cannot commit a whole checkout.
  const commit: Args["commit"] = { conversationId: "c", message: "all" };
  // @ts-expect-error A scope cannot name both kinds of owner.
  const both: Args["status"] = { taskId: "t", conversationId: "c" };
  expect(commit).not.toHaveProperty("taskId");
  expect(both).toHaveProperty("conversationId");
});

it("keeps task temporary session ops bound to taskId without client paths", () => {
  type Args = import("../src/index").TaskWorkspaceArgs;
  expect(OPERATION_ACTIONS.taskWorkspace).toContain("sessionCreate");
  expect(OPERATION_ACTIONS.taskWorkspace).toContain("sessionDiscard");
  expect(OPERATION_ACTIONS.taskWorkspace).toContain("sessionList");
  expect(OPERATION_ACTIONS.taskWorkspace).toContain("sessionHistory");
  const create: Args["sessionCreate"] = {
    taskId: "t1",
    directoryId: "d1",
    agentId: "a1",
  };
  const list: Args["sessionList"] = { taskId: "t1" };
  // @ts-expect-error Clients never supply a filesystem cwd to temporary sessions.
  const badCwd: Args["sessionCreate"] = { taskId: "t1", cwd: "/tmp/arbitrary" };
  expect(create.taskId).toBe("t1");
  expect(list.taskId).toBe("t1");
  expect(badCwd).toHaveProperty("cwd");
});

it("keeps fixed chats distinct from agent bindings and requires explicit pairing confirmation", () => {
  type Channels = import("../src/operations").ChannelArgs;
  type Agents = AgentArgs;
  const clear: Agents["setDefault"] = { agentId: null };
  const direct: Channels["add"] = {
    agentId: "agent",
    platform: "telegram",
    name: "Desk",
    allowedSenders: [],
    token: "mock",
  };
  const legacy: Channels["add"] = {
    platform: "slack",
    name: "Desk",
    conversationId: "chat",
    allowedSenders: ["U1"],
    token: "mock",
    appKey: "mock",
  };
  const confirm: Channels["confirmPair"] = {
    channelId: "c",
    senderId: "U1",
    code: "code",
  };
  expect(OPERATION_ACTIONS.channels).toEqual(
    expect.arrayContaining(["pair", "confirmPair"]),
  );
  // @ts-expect-error A new agent binding cannot also be a legacy fixed chat.
  const both: Channels["add"] = { ...direct, conversationId: "chat" };
  expect(both.agentId).toBe("agent");
  expect(clear.agentId).toBeNull();
  expect(direct.conversationId).toBeUndefined();
  expect(legacy.agentId).toBeUndefined();
  expect(confirm.senderId).toBe("U1");
});

it("matches InboxResults keys to the declared inbox actions", () => {
  type InboxAction = (typeof OPERATION_ACTIONS.inbox)[number];
  type InboxResultKey = keyof import("../src/inbox").InboxResults;
  const checkToResult: Record<InboxAction, true> = {
    review: true,
    answer: true,
    markRead: true,
    archive: true,
    unarchive: true,
    snooze: true,
    wake: true,
    markAllRead: true,
    archiveRead: true,
    archiveCompleted: true,
    archiveAll: true,
  } satisfies Record<InboxResultKey, true>;
  expect(Object.keys(checkToResult).sort()).toEqual(
    [...OPERATION_ACTIONS.inbox].sort(),
  );
});

it("exposes sessions.nativeChildDetail with session + childKey ownership scope", () => {
  type SessionOps = import("../src/operations").SessionArgs;
  expect(OPERATION_ACTIONS.sessions).toContain("nativeChildDetail");
  const args: SessionOps["nativeChildDetail"] = {
    session: "sess-1",
    childKey: '["root","child-1"]',
    taskId: "task-1",
    afterSeq: 0,
  };
  expect(args.session).toBe("sess-1");
  expect(args.childKey).toBe('["root","child-1"]');
});

it("declares projects.delete for single and batch archived project soft-delete", () => {
  type ProjectOps = import("../src/operations").OperationArgs["projects"];
  type ProjectRes = import("../src/operations").OperationResults["projects"];
  expect(OPERATION_ACTIONS.projects).toContain("delete");
  const single: ProjectOps["delete"] = { projectId: "p-1" };
  const batch: ProjectOps["delete"] = { projectIds: ["p-1", "p-2"] };
  const result: ProjectRes["delete"] = { deleted: ["p-1", "p-2"] };
  expect(single.projectId).toBe("p-1");
  expect(batch.projectIds).toEqual(["p-1", "p-2"]);
  expect(result.deleted).toEqual(["p-1", "p-2"]);
});

it("declares unified free-chat draft and workspaceTask contracts", () => {
  type ConvOps = import("../src/operations").OperationArgs["conversations"];
  type ConvRes = import("../src/operations").OperationResults["conversations"];
  type SessionRes = import("../src/operations").OperationResults["sessions"];
  type Summary = import("../src/product").ConversationSummary;
  expect(OPERATION_ACTIONS.conversations).toContain("discardDraft");
  const createDraft: ConvOps["create"] = {
    agentIds: ["a1"],
    draft: true,
    workspaceTask: { taskId: "t1", directoryId: "d1" },
  };
  const openDraft: ConvOps["openProjectChat"] = {
    projectId: "p1",
    agentId: "a1",
    draft: true,
  };
  const discard: ConvOps["discardDraft"] = { conversationId: "c1" };
  const discardRes: ConvRes["discardDraft"] = { discarded: true };
  const forkDraft: Pick<SessionRes["fork"], "draft"> = { draft: true };
  const workspaceTask: Summary["workspaceTask"] = {
    taskId: "t1",
    directoryId: "d1",
    number: 12,
    title: "Fix bug",
    archived: false,
  };
  expect(createDraft.draft).toBe(true);
  expect(openDraft.draft).toBe(true);
  expect(discard.conversationId).toBe("c1");
  expect(discardRes.discarded).toBe(true);
  expect(forkDraft.draft).toBe(true);
  expect(workspaceTask.number).toBe(12);
});

it("keeps a single MCP transport vocabulary and omits dead plugins/llm contract modules", () => {
  const contractsSrc = fileURLToPath(new URL("../src", import.meta.url));
  expect(existsSync(join(contractsSrc, "plugins.ts"))).toBe(false);
  expect(existsSync(join(contractsSrc, "plugin-fields.ts"))).toBe(false);
  expect(existsSync(join(contractsSrc, "llm.ts"))).toBe(false);
  const pkg = JSON.parse(
    readFileSync(
      fileURLToPath(new URL("../package.json", import.meta.url)),
      "utf8",
    ),
  ) as { exports: Record<string, string> };
  expect(pkg.exports).not.toHaveProperty("./plugin-fields");

  type Transport = import("../src/index").McpTransport;
  const transports: Record<Transport, true> = {
    stdio: true,
    http: true,
    sse: true,
  };
  expect(Object.keys(transports).sort()).toEqual(["http", "sse", "stdio"]);
});

it("declares tasks.enableSwarm and tasks.stop while keeping executionMode off NewTaskInput and TaskDraftEdits", () => {
  expect(OPERATION_ACTIONS.tasks).toContain("enableSwarm");
  expect(OPERATION_ACTIONS.tasks).toContain("stop");

  const enableArgs: TaskArgs["enableSwarm"] = { taskId: "task-1" };
  const stopArgs: TaskArgs["stop"] = { taskId: "task-1" };
  const stopWorkersCheck: TaskResults["stop"]["stoppedWorkers"] = ["api"];
  const badCreate: NewTaskInput = {
    title: "Direct swarm",
    assignee: "agent-1",
    // @ts-expect-error Clients cannot create Swarm tasks directly via tasks.create.
    executionMode: "swarm",
  };
  const badDraftEdit: TaskDraftEdits = {
    title: "Edited draft",
    // @ts-expect-error Draft edits preserve Leader's executionMode and cannot override it.
    executionMode: "swarm",
  };
  expect(enableArgs.taskId).toBe("task-1");
  expect(stopArgs.taskId).toBe("task-1");
  expect(stopWorkersCheck).toEqual(["api"]);
  expect(badCreate.title).toBe("Direct swarm");
  expect(badDraftEdit.title).toBe("Edited draft");
});

it("declares agents.configureRuntime and enriched AgentRuntimeInfo connection metadata", () => {
  expect(OPERATION_ACTIONS.agents).toContain("configureRuntime");

  const overrideArgs: OperationArgs["agents"]["configureRuntime"] = {
    machineId: "primary",
    runtime: "claude",
    explicitCliPath: "/opt/bin/claude",
    reuseLocalCli: true,
    autoInstall: false,
  };
  const customAcpArgs: OperationArgs["agents"]["configureRuntime"] = {
    runtime: "acp.deepseek",
    label: "DeepSeek ACP",
    customAcpCommand: "/usr/local/bin/deepseek-acp",
    customAcpArgs: ["--acp", "--stdio"],
    testOnly: true,
  };
  const removeArgs: OperationArgs["agents"]["configureRuntime"] = {
    machineId: null,
    runtime: "acp.deepseek",
    remove: true,
  };
  const transport: AgentRuntimeTransport = "bundled-lody-adapter";
  const source: AgentRuntimeSource = "detected_local";
  const config: AgentRuntimeConfigView = {
    explicitCliPath: null,
    detectedLocalPath: "/usr/local/bin/claude",
    reuseLocalCli: false,
    autoInstall: false,
  };
  const info: AgentRuntimeInfo = {
    id: "claude",
    label: "Claude Code",
    status: "error",
    errorCode: "local_cli_unapproved",
    transport,
    source,
    config,
    models: [],
  };
  const result: OperationResults["agents"]["configureRuntime"] = {
    runtime: info,
    removed: false,
  };

  expect(overrideArgs.reuseLocalCli).toBe(true);
  expect(customAcpArgs.testOnly).toBe(true);
  expect(removeArgs.remove).toBe(true);
  expect(result.runtime.errorCode).toBe("local_cli_unapproved");
});

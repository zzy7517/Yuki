import type {
  AgentRequestView,
  AgentView,
  ChatAbilities,
  ConversationSummary,
  MessageView,
  ProjectView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-contracts/wire";
import { mentionLabel } from "@yuki/client-contracts/composer-target";
import { expect, test } from "nsh/test";
import { leaderMessages } from "../src/i18n/messages/leader";
import {
  addressableAgents,
  chatProjectId,
  chatType,
  isFreeChat,
  isPendingMainChat,
  isProjectChat,
  leaderOf,
  mainChatOf,
  pendingMainChat,
  pendingProjectId,
} from "../src/services/conversation-kind";
import {
  busyAgents,
  leaderRefusal,
  leaderRefusalText,
} from "../src/services/leader-refusal";
import { problemHasDetail, problemText } from "../src/services/problem-text";
import {
  agentRequestEvent,
  projectRequests,
} from "../src/pages/chat/agent-request";
import { conversationCapabilities } from "../src/pages/chat/conversation-policy";
import { taskFreeChats, taskGroups } from "../src/pages/tasks/task-place";

// The Leader version of the host, in what the client concludes from what it says: a chat's
// `type`, `isMain` and `leaderId`, a project's `leaderAgentId` and `mainConversationId`, what
// `ConversationInfo.abilities` lets a page do, and the refusals that name agents, projects and
// chats by id. A page goes by none of the old signs (how many took part, the steward, the wire
// kind) where the host says these; an older host's rows are read as before.

const refused = (code: string, params: Record<string, string> = {}) =>
  new WireError("server", `the host's own words for ${code}`, { code, params });

const project = (
  id: string,
  extra: Partial<ProjectView> = {},
): ProjectView => ({
  id,
  machineId: "m-local",
  path: `/workspace/${id}`,
  display: `~/workspace/${id}`,
  name: id,
  kind: "project",
  ownerAgentId: null,
  archived: false,
  createdAt: 0,
  updatedAt: 0,
  ...extra,
});
const projects = new Map(
  [
    project("site", { leaderAgentId: "ada", mainConversationId: "main" }),
    project("api", { leaderAgentId: "ada", mainConversationId: null }),
    project("home-ada", {
      kind: "agent_home",
      ownerAgentId: "ada",
      path: "/home/u/.yuki/agents/ada",
    }),
  ].map((one) => [one.id, one]),
);

const chat = (
  id: string,
  extra: Partial<ConversationSummary> = {},
): ConversationSummary => ({
  id,
  projectId: "site",
  kind: "group",
  name: id,
  archived: false,
  stewardId: "ada",
  participants: [],
  lastSeq: 0,
  readSeq: 0,
  unread: 0,
  preview: "",
  lastMessageAt: null,
  createdAt: 0,
  updatedAt: 0,
  ...extra,
});

test("a chat is a free chat or a project's as its row says; an older host's by where it sits", () => {
  const main = chat("main", { type: "project" });
  const free = chat("free", { type: "free", projectId: "home-ada" });
  expect(isFreeChat(main, projects)).toBe(false);
  expect(isFreeChat(free, projects)).toBe(true);
  expect(chatType(main, projects)).toBe("project");
  expect(chatType(free, projects)).toBe("free");
  expect(isProjectChat(main, projects)).toBe(true);
  expect(isProjectChat(free, projects)).toBe(false);
  expect(chatProjectId(main, projects)).toBe("site");
  expect(chatProjectId(free, projects)).toBeUndefined();
  // What the host says wins over where the chat sits.
  expect(chatType(chat("odd", { type: "free" }), projects)).toBe("free");
  // legacy: no `type`; an agent's own directory is a free chat, anywhere else a project's.
  const legacyMain = chat("legacy-main");
  const legacyFree = chat("legacy-free", { projectId: "home-ada" });
  expect(isFreeChat(legacyMain, projects)).toBe(false);
  expect(isFreeChat(legacyFree, projects)).toBe(true);
  expect(chatProjectId(legacyFree, projects)).toBeUndefined();
  expect(chatProjectId(legacyMain, projects)).toBe("site");
});

test("who a message that names nobody goes to is the Leader; the steward says it on an older host", () => {
  expect(leaderOf({ leaderId: "ben", stewardId: "ada" })).toBe("ben");
  expect(leaderOf({ leaderId: null, stewardId: "ada" })).toBeNull();
  // legacy: `leaderId` absent.
  expect(leaderOf({ stewardId: "ada" })).toBe("ada");
  expect(leaderOf({ stewardId: null })).toBeNull();
});

test("a project's main chat is the one it names, else the one marked as it, else none", () => {
  const main = chat("main", { type: "project", isMain: true });
  const topic = chat("topic", { type: "project" });
  const other = chat("other", {
    type: "project",
    isMain: true,
    projectId: "api",
  });
  expect(mainChatOf(projects.get("site")!, [topic, main])).toBe(main);
  // Named, it is found even if the row's mark is missing.
  expect(mainChatOf(projects.get("site")!, [chat("main")])).toBeDefined();
  // Not named (null until the first message): the row marked `isMain` in that project.
  expect(mainChatOf(projects.get("api")!, [main, other])).toBe(other);
  expect(
    mainChatOf(project("new", { mainConversationId: null }), [main]),
  ).toBeUndefined();
  expect(mainChatOf(project("old"), [main])).toBeUndefined();
});

const agent = (
  id: string,
  name: string,
  extra: Partial<AgentView> = {},
): AgentView => ({
  id,
  name,
  instructions: "",
  persona: "",
  runtime: "codex",
  model: "fake:model",
  thinkingLevel: null,
  machineId: "m-local",
  plugins: [],
  skippedPlugins: [],
  systemRole: null,
  avatarSeed: null,
  avatarSeeds: [],
  home: `/home/${id}`,
  homeProjectId: `home-${id}`,
  status: "idle",
  createdAt: 0,
  updatedAt: 0,
  ...extra,
});

test("every agent that runs on the project's machine can be named there, and nobody else", () => {
  const ada = agent("ada", "Ada");
  const zed = agent("zed", "Zed");
  const captain = agent("captain", "Captain", { systemRole: "captain" });
  const far = agent("lab", "LabClaude", { machineId: "m-lab" });
  const anywhere = agent("anywhere", "Zoe", { machineId: null });
  // On this computer: those that say so, those that say nothing, and not Captain.
  expect(
    addressableAgents(
      [zed, far, captain, ada, anywhere],
      "m-local",
      "m-local",
    ).map((one) => one.id),
  ).toEqual(["ada", "zed", "anywhere"]);
  // On the other machine: its own alone.
  expect(
    addressableAgents([zed, far, captain], "m-lab", "m-local").map(
      (one) => one.id,
    ),
  ).toEqual(["lab"]);
  // By name, the id deciding between two of one name.
  expect(
    addressableAgents(
      [agent("b", "Sam"), agent("a", "Sam")],
      "m-local",
      "m-local",
    ).map((one) => one.id),
  ).toEqual(["a", "b"]);
});

test("two agents of one name are told apart by the start of their id, in `@` and in the chip", () => {
  const sam1 = { id: "3f9a1c2e-8b7d-4e6f-9a0b-1c2d3e4f5a6b", name: "Sam" };
  const sam2 = { id: "c0ffee12-8b7d-4e6f-9a0b-1c2d3e4f5a6b", name: "Sam" };
  const one = { id: "0b1c2d3e-8b7d-4e6f-9a0b-1c2d3e4f5a6b", name: "Ada" };
  const all = [sam1, sam2, one];
  // The first six of the id, and only where the name alone would be two agents.
  expect(mentionLabel(sam1, all)).toBe("Sam·3f9a1c");
  expect(mentionLabel(sam2, all)).toBe("Sam·c0ffee");
  expect(mentionLabel(one, all)).toBe("Ada");
  expect(mentionLabel(sam1, [sam1, one])).toBe("Sam");
});

/* ------------------------------------------------------------- what a page may do */

const projectChat: ChatAbilities = {
  edit: false,
  reset: "project",
  retry: true,
  slash: true,
  switchAgent: false,
  address: true,
};
const freeChat: ChatAbilities = {
  edit: true,
  reset: "chat",
  retry: true,
  slash: true,
  switchAgent: true,
  address: false,
};
const ordinary = {
  kind: "group",
  archived: false,
  connected: true,
  retry: true,
  reset: true,
};

test("a project's chat does what the host says it may, whatever how many took part", () => {
  // Three took part, which once read as "a group chat": the Leader's chat is not one to steer.
  const many = conversationCapabilities({
    ...ordinary,
    members: 3,
    abilities: projectChat,
  });
  expect(many.group).toBe(true);
  expect(many.chooseAgent).toBe(false);
  expect(many.rewrite).toBe(false);
  expect(many.edit).toBe(false);
  expect(many.resetScope).toBe("project");
  expect(many.reset).toBe(true);
  expect(many.commands).toBe(true);
  expect(many.retry).toBe("turn");
  // One took part, which once read as "a chat with one agent": the same chat.
  const one = conversationCapabilities({
    ...ordinary,
    members: 1,
    abilities: projectChat,
  });
  expect(one).toEqual(many);
});

test("a free chat can be edited and rerun, cleared alone, and given another agent", () => {
  const free = conversationCapabilities({
    ...ordinary,
    members: 1,
    abilities: freeChat,
  });
  expect(free.group).toBe(false);
  expect(free.chooseAgent).toBe(true);
  expect(free.rewrite).toBe(true);
  expect(free.edit).toBe(true);
  expect(free.resetScope).toBe("chat");
  expect(free.reset).toBe(true);
  expect(free.retry).toBe("turn");
});

test("what the host leaves out is left out: no retry, no edits, no commands in an archived chat", () => {
  const none = conversationCapabilities({
    ...ordinary,
    members: 2,
    abilities: { ...projectChat, retry: false },
  });
  expect(none.retry).toBe("none");
  // Retry by its id is gone; an editable chat still reruns from an edit.
  expect(
    conversationCapabilities({
      ...ordinary,
      members: 1,
      abilities: { ...freeChat, retry: false },
    }).retry,
  ).toBe("rewind");
  const archived = conversationCapabilities({
    ...ordinary,
    members: 1,
    archived: true,
    abilities: freeChat,
  });
  expect(archived.commands).toBe(false);
  expect(archived.edit).toBe(false);
  expect(archived.writable).toBe(false);
  expect(
    conversationCapabilities({
      ...ordinary,
      reset: false,
      members: 1,
      abilities: freeChat,
    }).reset,
  ).toBe(false);
  expect(
    conversationCapabilities({
      ...ordinary,
      members: 1,
      abilities: { ...projectChat, reset: "none" },
    }).reset,
  ).toBe(false);
});

test("an execution chat keeps its own rules, and an older host its old ones", () => {
  // A task's execution chat keeps its own rules: the abilities are said of an ordinary chat.
  const execution = conversationCapabilities({
    ...ordinary,
    members: 1,
    access: { kind: "task", writable: true },
    abilities: projectChat,
  });
  expect(execution.group).toBe(false);
  expect(execution.chooseAgent).toBe(false);
  expect(execution.rewrite).toBe(false);
  expect(execution.resetScope).toBe("none");
  expect(execution.reset).toBe(false);
  // A failed turn of a task's chat still runs again by its id, though no edit may.
  expect(execution.retry).toBe("turn");
  expect(
    conversationCapabilities({
      ...ordinary,
      members: 2,
      access: { kind: "task", writable: true },
      abilities: { ...freeChat, retry: true },
    }).retry,
  ).toBe("none");
  const snapshot = conversationCapabilities({
    ...ordinary,
    members: 2,
    access: { kind: "snapshot", target: "tasks.t" },
    abilities: projectChat,
  });
  expect(snapshot.panel).toBe(false);
  expect(snapshot.history).toBe(false);
  expect(snapshot.compose).toBe(false);
  // legacy: no abilities. A chat of one is one agent's; of several, a group's.
  const legacyOne = conversationCapabilities({ ...ordinary, members: 1 });
  expect(legacyOne.chooseAgent).toBe(true);
  expect(legacyOne.rewrite).toBe(true);
  expect(legacyOne.resetScope).toBe("chat");
  expect(legacyOne.commands).toBe(true);
  const legacyMany = conversationCapabilities({ ...ordinary, members: 2 });
  expect(legacyMany.group).toBe(true);
  expect(legacyMany.chooseAgent).toBe(false);
  expect(legacyMany.rewrite).toBe(true);
  expect(legacyMany.resetScope).toBe("chat");
});

test("host abilities decide addressing and agent switching; direct only guards the pre-info fallback", () => {
  // Host abilities win over `direct` once `info` arrives.
  const historical = conversationCapabilities({
    ...ordinary,
    members: 2,
    direct: true,
    readOnly: true,
    abilities: projectChat,
  });
  expect(historical.group).toBe(true);
  expect(historical.chooseAgent).toBe(false);
  expect(historical.compose).toBe(false);
  expect(historical.writable).toBe(false);
  expect(historical.rewrite).toBe(false);
  expect(historical.reset).toBe(false);
  expect(historical.commands).toBe(false);
  expect(historical.retry).toBe("none");

  const directWithAbilities = conversationCapabilities({
    ...ordinary,
    members: 1,
    direct: true,
    abilities: { ...projectChat, address: false, switchAgent: false },
  });
  expect(directWithAbilities.group).toBe(false);
  expect(directWithAbilities.chooseAgent).toBe(false);

  const freeWithDirectFlag = conversationCapabilities({
    ...ordinary,
    members: 1,
    direct: true,
    abilities: freeChat,
  });
  expect(freeWithDirectFlag.chooseAgent).toBe(true);

  // Before `info` arrives (`abilities` absent), `direct` avoids flashing group/switch controls.
  const preInfoDirect = conversationCapabilities({
    ...ordinary,
    members: 1,
    direct: true,
  });
  expect(preInfoDirect.group).toBe(false);
  expect(preInfoDirect.chooseAgent).toBe(false);
  expect(preInfoDirect.rewrite).toBe(false);
  expect(preInfoDirect.reset).toBe(false);
  expect(preInfoDirect.commands).toBe(false);
});

/* -------------------------------------------------------------------- new tasks */

test("a task can be filed in every chat of a project on this host; an older host wants two in it", () => {
  const place = (id: string, extra: Record<string, unknown>) => ({
    id,
    kind: "group",
    archived: false,
    projectId: "site",
    participants: [],
    ...extra,
  });
  const main = place("main", { type: "project" });
  const topic = place("topic", { type: "project" });
  const free = place("free", { type: "free", projectId: "home-ada" });
  const legacyOne = place("legacy-one", {
    projectId: "home-ada",
    participants: [{}],
  });
  const legacyMany = place("legacy-many", { participants: [{}, {}] });
  const gone = place("gone", { type: "project", archived: true });
  const captains = place("captains", { type: "project", kind: "captain" });
  expect(
    taskGroups([main, topic, free, legacyOne, legacyMany, gone, captains]).map(
      (one) => one.id,
    ),
  ).toEqual(["main", "topic", "legacy-many"]);
  // Only the project chosen.
  const other = place("other", { type: "project", projectId: "api" });
  expect(taskGroups([main, other], "api").map((one) => one.id)).toEqual([
    "other",
  ]);
  // Free chats: as the host says, else (legacy) by the one member in an agent's own directory.
  const isFree = (id: string) => id === "home-ada";
  expect(
    taskFreeChats([main, free, legacyOne, gone], isFree).map((one) => one.id),
  ).toEqual(["free", "legacy-one"]);
});

/* ----------------------------------------------------------------- collaboration */

const request = (
  id: string,
  extra: Partial<AgentRequestView> = {},
): AgentRequestView => ({
  id,
  kind: "consult",
  status: "answered",
  text: "What does the header do?",
  result: "It folds.",
  detail: null,
  from: {
    agentId: "ada",
    projectId: "site",
    conversationId: "main",
  },
  to: {
    agentId: "ben",
    projectId: "site",
    conversationId: "topic",
  },
  task: null,
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});
const row = (
  event: unknown,
  kind: MessageView["kind"] = "system",
): MessageView => ({
  id: "s1",
  conversationId: "main",
  seq: 3,
  kind,
  author: kind === "system" ? "system" : "agent",
  agentId: kind === "system" ? null : "ada",
  text: "",
  thinking: "",
  status: "done",
  revision: 1,
  rootMessageId: null,
  replyToId: null,
  mentions: [],
  createdAt: 0,
  updatedAt: 0,
  data: { event },
});

test("only a system row that records a request, or its answer, is drawn as one", () => {
  expect(agentRequestEvent(row("agent_request"))).toBe("agent_request");
  expect(agentRequestEvent(row("agent_request_result"))).toBe(
    "agent_request_result",
  );
  expect(agentRequestEvent(row("steward"))).toBeUndefined();
  expect(agentRequestEvent(row("agent_request", "message"))).toBeUndefined();
  expect(agentRequestEvent(row(undefined))).toBeUndefined();
});

test("a project's page lists the requests it asked or was asked, the newest first", () => {
  const asked = request("asked", { updatedAt: 3 });
  const answered = request("answered", {
    updatedAt: 9,
    from: {
      agentId: "ben",
      projectId: "api",
      conversationId: null,
    },
    to: {
      agentId: "ada",
      projectId: "site",
      conversationId: "main",
    },
  });
  const elsewhere = request("elsewhere", {
    updatedAt: 20,
    from: {
      agentId: "ben",
      projectId: "api",
      conversationId: null,
    },
    to: {
      agentId: "zed",
      projectId: "lab",
      conversationId: null,
    },
  });
  const ofTask = request("of-task", {
    updatedAt: 15,
    from: {
      agentId: "ada",
      projectId: null,
      conversationId: null,
    },
    to: {
      agentId: "ada",
      projectId: "site",
      conversationId: null,
    },
  });
  expect(
    projectRequests([asked, elsewhere, answered, ofTask], "site").map(
      (one) => one.id,
    ),
  ).toEqual(["of-task", "answered", "asked"]);
  expect(projectRequests([asked], "api")).toEqual([]);
});

/* ------------------------------------------------------- the main chat's address */

test("an old entry address still names the project whose main chat it stood for", () => {
  expect(pendingMainChat("site")).toBe("project:site");
  expect(isPendingMainChat("project:site")).toBe(true);
  expect(isPendingMainChat("conv_123")).toBe(false);
  expect(pendingProjectId("project:site")).toBe("site");
  // Only that prefix means it: no page opens on it any more, but the drafts it kept and the
  // addresses that still say it are read through it.
  expect(isPendingMainChat("projects:site")).toBe(false);
  expect(pendingProjectId("project:site")).not.toBe("projects:site");
});

/* ------------------------------------------------------------------ the refusals */

test("each refusal of the Leader version is known by its code, with the ids it names", () => {
  expect(
    leaderRefusal(refused("leader_required", { projectId: "site" })),
  ).toEqual({
    code: "leader_required",
    projectId: "site",
  });
  const busy = refused("agent_busy", {
    agentId: "ada",
    conversationId: "topic",
    busy: "ada,ben",
  });
  expect(leaderRefusal(busy)).toEqual({
    code: "agent_busy",
    agentIds: ["ada", "ben"],
    conversationId: "topic",
  });
  // The busy list is what counts; one agent named alone is one busy agent.
  expect(busyAgents(refused("agent_busy", { agentId: "ben" }))).toEqual([
    "ben",
  ]);
  expect(
    busyAgents(refused("agent_busy", { agentId: "ben", busy: "ada" })),
  ).toEqual(["ada"]);
  expect(busyAgents(refused("leader_required"))).toEqual([]);
  expect(leaderRefusal(refused("unknown_mention", { agentId: "zed" }))).toEqual(
    {
      code: "unknown_mention",
      agentId: "zed",
    },
  );
  expect(
    leaderRefusal(refused("project_has_no_directory", { projectId: "site" })),
  ).toEqual({ code: "project_has_no_directory", projectId: "site" });
  expect(leaderRefusal(refused("leader_is_project_wide"))).toEqual({
    code: "leader_is_project_wide",
  });
  expect(
    leaderRefusal(refused("global_leader_chat", { conversationId: "free" })),
  ).toEqual({
    code: "global_leader_chat",
    conversationId: "free",
  });
  expect(
    leaderRefusal(refused("agent_is_leader", { projects: "site,api" })),
  ).toEqual({
    code: "agent_is_leader",
    projects: ["site", "api"],
  });
  expect(leaderRefusal(refused("shared_context"))).toEqual({
    code: "shared_context",
  });
  expect(
    leaderRefusal(
      refused("shared_context_confirm", { conversations: "main,topic" }),
    ),
  ).toEqual({
    code: "shared_context_confirm",
    conversations: ["main", "topic"],
  });
  // The first Leader, which the host would not seat unasked: the one it passed over, when
  // there was one; nothing named where there was none.
  expect(
    leaderRefusal(refused("global_leader_required", { agentId: "vibe" })),
  ).toEqual({ code: "global_leader_required", agentId: "vibe" });
  const unnamed = leaderRefusal(refused("global_leader_required"));
  expect(unnamed?.code).toBe("global_leader_required");
  expect(
    unnamed && "agentId" in unnamed ? unnamed.agentId : undefined,
  ).toBeUndefined();
  // Anything else is no refusal of these.
  expect(
    leaderRefusal(refused("machine_offline", { machineId: "m-lab" })),
  ).toBeUndefined();
  expect(leaderRefusal(new Error("machine not connected"))).toBeUndefined();
  expect(leaderRefusal(undefined)).toBeUndefined();
});

test("each is said in the person's words, with the names the lists have", () => {
  const names = {
    agent: (id: string) =>
      id === "ada"
        ? { name: "Ada", machineId: "m-local" }
        : id === "ben"
          ? { name: "Ben", machineId: "m-local" }
          : undefined,
    project: (id: string) => projects.get(id)?.name,
  };
  expect(
    leaderRefusalText(refused("leader_required", { projectId: "site" }), names),
  ).toBe("This project has no configured agent yet");
  expect(
    leaderRefusalText(
      refused("agent_busy", {
        agentId: "ada",
        conversationId: "topic",
        busy: "ada,ben",
      }),
      names,
    ),
  ).toBe("Ada, Ben are working in another topic");
  // An agent the lists do not have is named by its id.
  expect(
    leaderRefusalText(
      refused("agent_busy", { agentId: "x-1", busy: "x-1" }),
      names,
    ),
  ).toBe("x-1 is working in another topic");
  expect(
    leaderRefusalText(refused("unknown_mention", { agentId: "zed" })),
  ).toBe("An agent the message names could not be found. Pick again.");
  expect(leaderRefusalText(refused("project_has_no_directory"), names)).toBe(
    "This project has no folder yet",
  );
  expect(leaderRefusalText(refused("leader_is_project_wide"), names)).toBe(
    "A project's chat is the agent it is with. Open that agent's own chat instead.",
  );
  expect(leaderRefusalText(refused("global_leader_chat"), names)).toBe(
    "Change the Leader in Settings first.",
  );
  // Asked of a chat before its facts arrived, or of a project's chat: not the host's sentence.
  expect(leaderRefusalText(refused("not_a_free_chat"), names)).toBe(
    "Choose a free chat with one agent for the Leader.",
  );
  expect(
    leaderRefusalText(
      refused("agent_is_leader", { projects: "site,nowhere" }),
      names,
    ),
  ).toBe(
    "This agent is still the runtime of site, nowhere. Choose another one for them first.",
  );
  expect(leaderRefusalText(refused("agent_is_leader"), names)).toBe(
    "This agent is still the runtime of its projects. Choose another one for them first.",
  );
  expect(leaderRefusalText(refused("shared_context"), names)).toBe(
    "Topics of a project share this agent's context, so a message cannot be edited and run again from there. Send a new message saying what to change.",
  );
  expect(leaderRefusalText(refused("global_leader_required"), names)).toBe(
    "Choose a Leader",
  );
  // Specific agent_in_use reasons give actionable messages, while older hosts fall back cleanly.
  expect(
    leaderRefusalText(refused("agent_in_use", { reason: "busy" }), names),
  ).toBe(
    "This agent is currently working on a chat or task. Wait for it to finish or stop its work first.",
  );
  expect(
    leaderRefusalText(
      refused("agent_in_use", {
        reason: "settings",
        settings: "default,memory",
      }),
      names,
    ),
  ).toBe(
    "This agent is still selected in settings (default agent, memory). Choose another agent there first.",
  );
  expect(
    leaderRefusalText(
      refused("agent_in_use", { reason: "channel", channels: "Ops Bot" }),
      names,
    ),
  ).toBe(
    "This agent is still assigned to Ops Bot. Reassign or remove the channel first.",
  );
  expect(
    leaderRefusalText(refused("agent_in_use", { reason: "system" }), names),
  ).toBe("Built-in system agents cannot be deleted.");
  expect(leaderRefusalText(refused("agent_in_use"), names)).toBe(
    "This agent is still in use. Its settings and history are unchanged.",
  );
  // Any other failure is not this page's to word.
  expect(leaderRefusalText(refused("machine_offline"), names)).toBeUndefined();
  expect(leaderRefusalText(new Error("boom"), names)).toBeUndefined();
});

test("a failure is read by its refusal before the host's raw words, and keeps them as its detail", () => {
  const busy = refused("agent_busy", {
    agentId: "ada",
    busy: "ada",
    conversationId: "topic",
  });
  expect(problemText(busy)).toBe("ada is working in another topic");
  expect(
    problemText(busy, {
      agent: (id) =>
        id === "ada" ? { name: "Ada", machineId: "m-local" } : undefined,
    }),
  ).toBe("Ada is working in another topic");
  expect(problemHasDetail(busy)).toBe(true);
  expect(problemText(refused("leader_is_project_wide"))).toBe(
    "A project's chat is the agent it is with. Open that agent's own chat instead.",
  );
  // Another machine's refusals keep their own words, before these.
  expect(
    problemText(refused("machine_offline", { machineId: "m-lab" }), {
      machine: (id) => (id === "m-lab" ? "lab" : undefined),
    }),
  ).toBe("lab isn't connected. Try again once it is.");
});

/* ------------------------------------------------------------------------ words */

test("the Leader is the Leader in both languages, and every new line is said in both", () => {
  const keys = Object.keys(leaderMessages) as (keyof typeof leaderMessages)[];
  expect(keys.length).toBeGreaterThan(60);
  for (const [key, pair] of Object.entries(leaderMessages)) {
    const [en, zh] = pair;
    expect(en?.trim()).not.toBe("");
    expect(zh?.trim()).not.toBe("");
    // Never the old words for the new idea.
    expect(en).not.toMatch(/Captain|steward\b|group owner/i);
    expect(zh).not.toMatch(/主理人|群主|船长/);
  }
  // The word itself is kept, not translated into one of them.
  expect(leaderMessages.leader).toEqual(["Leader", "Leader"]);
  expect(leaderMessages.globalLeaderSet[1]).toBe("设为 Leader 会话");
});

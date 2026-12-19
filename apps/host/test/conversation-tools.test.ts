/*
 * The tools a chat session is opened with (`tasks/conversation-tools.ts`), called the way a model
 * calls them: the decisions that are these tools' own are here, with the board, the agents and the
 * conversation as this file says they are, and no host around them. What the host does with a call
 * (`draft_task` making a task, a run starting, the card in the timeline) is `task-runs.test.ts`,
 * which reaches the same tools over MCP from a scripted model.
 */
import type {
  BoardTaskDetail,
  BoardTaskView,
  TaskDraftData,
} from "@eta/client-contracts";
import type { HostTool } from "@botiverse/oar";
import { describe, expect, it } from "vitest";
import type { AgentRecord } from "../src/agents";
import type { ConversationRecord } from "../src/conversations/store";
import type { ProjectRecord } from "../src/projects";
import {
  DISPATCH_INSTRUCTIONS,
  conversationTools,
  type ConversationToolDeps,
} from "../src/tasks/conversation-tools";

/* ---------------------------------------------------------------- what a call says */

/** One call, and whether the tool refused it. */
async function call(
  tools: readonly HostTool[],
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; refused: boolean }> {
  const tool = tools.find((one) => one.name === name);
  if (tool === undefined) {
    throw new Error(`no tool is ${name}`);
  }
  const result = await tool.handler(args, {
    signal: new AbortController().signal,
  });
  if (typeof result === "string") {
    return { text: result, refused: false };
  }
  return {
    text: result.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n"),
    refused: result.isError === true,
  };
}

/* ---------------------------------------------------------------- a host's pieces */

const HERE = { id: "here", name: "This computer" };
const FAR = { id: "far", name: "gpu-box" };

function agentOf(
  id: string,
  name: string,
  machineId: string | null,
  runtime = "claude",
): AgentRecord {
  return {
    id,
    name,
    instructions: "",
    persona: "",
    runtime,
    model: null,
    thinkingLevel: null,
    machineId,
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    createdAt: 0,
    updatedAt: 0,
  };
}

/** A task on the board, with what a list line and the duplicate check read. */
function taskOf(
  fields: Partial<BoardTaskView> & { number: number; title: string },
): BoardTaskView {
  return {
    id: `task-${fields.number}`,
    status: "todo",
    createdBy: { kind: "agent", agentId: "ada" },
    assigneeAgentId: "ada",
    conversationId: "chat",
    projectId: "notes",
    workspaceMode: "worktree",
    runStatus: null,
    runStartedAt: null,
    queueReason: null,
    dependsOn: [],
    waitingOn: [],
    parentId: null,
    subtasks: null,
    comments: 0,
    createdAt: 0,
    updatedAt: 0,
    archivedAt: null,
    archivedBy: null,
    ...fields,
  } as BoardTaskView;
}

const detailOf = (view: BoardTaskView, description: string) =>
  ({
    ...view,
    description,
    artifacts: [],
    projectId: view.projectId ?? "notes",
    workspace: {
      mode: "worktree",
      base: null,
      path: null,
      branch: `yuki/task-${view.number}`,
    },
    workspaces: [
      {
        projectId: "notes",
        directoryId: "notes",
        mode: "worktree",
        base: null,
        path: null,
        branch: `yuki/task-${view.number}`,
      },
    ],
    originConversationId: "chat",
    runs: [],
  }) as unknown as BoardTaskDetail;

const conversation: ConversationRecord = {
  id: "chat",
  projectId: "notes",
  directoryIds: ["notes"],
  kind: "group",
  name: "Group",
  nameSource: "agent",
  nameGeneratedAt: 0,
  goal: "",
  decided: "",
  stewardId: null,
  main: false,
  ownContext: false,
  archived: false,
  readSeq: 0,
  lastSeq: 0,
  createdAt: 0,
  updatedAt: 0,
};

const directoryOf = (id: string, machineId: string, path: string) => ({
  id,
  machineId,
  path,
  git: true,
  position: 0,
  createdAt: 0,
  updatedAt: 0,
});

const project = {
  id: "notes",
  name: "Notes",
  machineId: HERE.id,
  directories: [directoryOf("notes", HERE.id, "/home/lab/notes")],
  primary: directoryOf("notes", HERE.id, "/home/lab/notes"),
  kind: "project",
  archived: false,
} as unknown as ProjectRecord;

/** What the tools are given: three agents, one of them on another machine. */
function depsOf(options: {
  tasks?: readonly BoardTaskView[];
  /** The agents, by id: their name, machine and runtime. */
  people?: readonly AgentRecord[];
  /** The projects on the host; defaults to `[project]`. */
  projects?: readonly ProjectRecord[];
  /** The conversation the tools run in; defaults to `conversation`. */
  conversation?: ConversationRecord;
  /** Whether a machine is online; absent treats all online. */
  machineOnline?: (machineId: string) => boolean;
  /** Whether a proposal becomes a task at once, as the setting would say. */
  direct?: boolean;
  /** The agent a task cannot be given to, and why, as the board says it. */
  refuse?: { agentId: string; message: string } | undefined;
}): ConversationToolDeps & {
  written: {
    data: TaskDraftData;
    turnMessageId?: string | undefined;
    agentId: string;
  }[];
  comments: {
    taskId: string;
    body: string;
    actor: unknown;
    options: unknown;
  }[];
  fitsCalls: {
    conversationId: string;
    agentId: string;
    parentId?: string | undefined;
    projectId?: string | undefined;
  }[];
} {
  const tasks = [...(options.tasks ?? [])];
  const allProjects = [...(options.projects ?? [project])];
  const currentConversation = options.conversation ?? conversation;
  const people = [
    ...(options.people ?? [
      agentOf("ada", "Ada", null, "codex"),
      agentOf("lin", "Lin", HERE.id),
      agentOf("bo", "Bo", FAR.id),
    ]),
  ];
  const written: {
    data: TaskDraftData;
    turnMessageId?: string | undefined;
    agentId: string;
  }[] = [];
  const comments: {
    taskId: string;
    body: string;
    actor: unknown;
    options: unknown;
  }[] = [];
  const fitsCalls: {
    conversationId: string;
    agentId: string;
    parentId?: string | undefined;
    projectId?: string | undefined;
  }[] = [];
  const look = (idOrNumber: string) => {
    const wanted = idOrNumber.trim().replace(/^#/, "");
    return tasks.find(
      (task) => task.id === idOrNumber || String(task.number) === wanted,
    );
  };
  return {
    written,
    comments,
    fitsCalls,
    board: {
      find: (idOrNumber) => {
        const found = look(idOrNumber);
        return found === undefined
          ? undefined
          : ({ ...found, workspaces: [] } as never);
      },
      detail: (id) => {
        const found = look(id);
        return found === undefined
          ? undefined
          : detailOf(found, "The description.");
      },
      activity: () => [],
      list: () => tasks,
      postMessage: (async (
        taskId: string,
        body: string,
        actor: unknown,
        opts: unknown,
      ): Promise<void> => {
        comments.push({ taskId, body, actor, options: opts });
      }) as never,
      make: (() => [] as BoardTaskDetail[]) as never,
      whereTheyWork: (input) => {
        if (input.projectId !== undefined) {
          return {
            projectId: input.projectId,
            directoryIds: [input.projectId],
          };
        }
        return {
          projectId: currentConversation.projectId,
          directoryIds: [...currentConversation.directoryIds],
        };
      },
    },
    agents: {
      get: (id) => people.find((one) => one.id === id),
      list: () => people,
      statuses: () => new Map([["bo", "working" as const]]),
    },
    projects: {
      get: (id) => allProjects.find((one) => one.id === id),
      list: () => allProjects,
    },
    conversations: {
      get: (id) =>
        id === currentConversation.id ? currentConversation : undefined,
    },
    primary: HERE,
    machineName: (id) =>
      id === HERE.id ? HERE.name : id === FAR.id ? FAR.name : "another machine",
    ...(options.machineOnline === undefined
      ? {}
      : { machineOnline: options.machineOnline }),
    agentOf: (id) => people.find((one) => one.id === id),
    proposals: {
      direct: options.direct === true,
      write: (proposal) => {
        written.push(proposal);
        return {
          message: { id: "row-1" } as never,
          task:
            options.direct === true
              ? detailOf(
                  taskOf({ number: 9, title: "Wave", status: "todo" }),
                  "",
                )
              : undefined,
        };
      },
    },
    assigneeFits: (conversationId, agentId, parentId, projectId) => {
      fitsCalls.push({ conversationId, agentId, parentId, projectId });
      if (conversationId !== currentConversation.id) {
        throw new Error(`no such conversation: ${conversationId}`);
      }
      if (options.refuse !== undefined && options.refuse.agentId === agentId) {
        throw new Error(options.refuse.message);
      }
    },
    turnOf: () => "row-0",
  };
}

const who = { agentId: "ada", conversationId: "chat" };

/* ---------------------------------------------------------------- the tests */

describe("the tools of a chat session", () => {
  it("are the ones a bot dispatches work with, and none of the executor's", () => {
    const tools = conversationTools(depsOf({}), who);
    expect(tools.map((tool) => tool.name)).toEqual([
      "list_projects",
      "list_agents",
      "list_tasks",
      "get_task",
      "draft_task",
      "comment_task",
      "list_inbox",
      "inbox_unread",
      "mark_inbox_read",
      "archive_inbox",
    ]);
    // The executor's tools speak for a run of a task; a chat has none.
    for (const name of [
      "finish_task",
      "ask_user",
      "update_task",
      "create_subtask",
    ]) {
      expect(tools.some((tool) => tool.name === name)).toBe(false);
    }
  });

  it("list the agents with where they run, and whether they can work here", async () => {
    const tools = conversationTools(depsOf({}), who);
    const said = await call(tools, "list_agents");
    expect(said.refused).toBe(false);
    expect(said.text).toBe(
      [
        "Agents of this host:",
        "- Ada (ada), codex on This computer, idle: can take work in this chat",
        "- Lin (lin), claude on This computer, idle: can take work in this chat",
        "- Bo (bo), claude on gpu-box, working on something: cannot take it here, gpu-box is where it runs, and this chat works in Notes on This computer",
      ].join("\n"),
    );
  });

  it("list the chat's tasks, and read one in full", async () => {
    const tasks = [
      taskOf({
        number: 1,
        title: "Labels",
        status: "in_progress",
        runStatus: "running",
      }),
      taskOf({ number: 2, title: "Done one", status: "done" }),
      taskOf({ number: 3, title: "Elsewhere", conversationId: "other" }),
    ];
    const tools = conversationTools(depsOf({ tasks }), who);
    const listed = await call(tools, "list_tasks");
    expect(listed.text).toBe(
      ["1 task:", "#1 [in_progress] Labels — Ada, run running"].join("\n"),
    );
    // Finished work is left out unless asked for, and so is another chat's.
    const all = await call(tools, "list_tasks", { include_closed: true });
    expect(all.text).toContain("#2 [done] Done one");
    expect(all.text).not.toContain("Elsewhere");
    const searched = await call(tools, "list_tasks", { search: "zebra" });
    expect(searched.text).toBe("There is no task like that on the board.");
    const mine = await call(tools, "list_tasks", { assignee: "Ada" });
    expect(mine.text).toContain("#1");

    const read = await call(tools, "get_task", { task: "#1" });
    expect(read.refused).toBe(false);
    expect(read.text).toContain("#1 [in_progress] Labels");
    expect(read.text).toContain("The description.");
    const missing = await call(tools, "get_task", { task: "#99" });
    expect(missing).toEqual({
      text: "no such task: #99",
      refused: true,
    });
  });

  it("draft a task for another agent, and hand it to the turn that asked", async () => {
    const deps = depsOf({});
    const tools = conversationTools(deps, who);
    const said = await call(tools, "draft_task", {
      title: "Wave",
      goal: "Say hello.",
      acceptance: "It says hello.",
      assignee: "Lin",
    });
    expect(said.refused).toBe(false);
    expect(said.text).toContain(
      'Drafted "Wave" for the user to confirm, for Lin.',
    );
    expect(said.text).toContain("Nothing has started");
    expect(deps.written).toHaveLength(1);
    expect(deps.written[0]!.agentId).toBe("ada");
    expect(deps.written[0]!.turnMessageId).toBe("row-0");
    expect(deps.written[0]!.data).toMatchObject({
      title: "Wave",
      assignee: "lin",
      workspace: "worktree",
      status: "todo",
    });
    expect(deps.written[0]!.data.description).toContain("**Done when**");
    // The board made no task: a draft waits for the user.
    expect(said.text).not.toContain("Created");
  });

  it("say a task was created when the settings make it one at once", async () => {
    const tools = conversationTools(depsOf({ direct: true }), who);
    const said = await call(tools, "draft_task", {
      title: "Wave",
      goal: "Say hello.",
      acceptance: "It says hello.",
    });
    expect(said.text).toContain(
      'Created #9 "Wave" and assigned it to Ada [todo].',
    );
    expect(said.text).toContain("It starts now.");
    expect(said.text).not.toContain("Drafted");
  });

  it("refuse an agent that cannot run where the chat works, and a name nobody has", async () => {
    const refused = depsOf({
      refuse: {
        agentId: "bo",
        message: "Bo runs on gpu-box, and the project is on this machine",
      },
    });
    const tools = conversationTools(refused, who);
    const far = await call(tools, "draft_task", {
      title: "Wave",
      goal: "Say hello.",
      acceptance: "It says hello.",
      assignee: "Bo",
    });
    expect(far).toEqual({
      text: "Bo runs on gpu-box, and the project is on this machine",
      refused: true,
    });
    expect(refused.written).toHaveLength(0);
    const nobody = await call(tools, "draft_task", {
      title: "Wave",
      goal: "Say hello.",
      acceptance: "It says hello.",
      assignee: "Nobody At All",
    });
    expect(nobody.refused).toBe(true);
    expect(nobody.text).toContain('no agent is "Nobody At All"');
    expect(nobody.text).toContain("Ada (ada)");
  });

  it("refuse a second task for the same work, unless it was meant", async () => {
    const tasks = [taskOf({ number: 4, title: "  Wave ", status: "todo" })];
    const deps = depsOf({ tasks });
    const tools = conversationTools(deps, who);
    const refused = await call(tools, "draft_task", {
      title: "wave",
      goal: "Say hello.",
      acceptance: "It says hello.",
    });
    expect(refused.refused).toBe(true);
    expect(refused.text).toContain("#4 is already open with this title [todo]");
    expect(deps.written).toHaveLength(0);
    const meant = await call(tools, "draft_task", {
      title: "Wave",
      goal: "Say hello again, as another task.",
      acceptance: "It says hello twice.",
      allow_duplicate: true,
    });
    expect(meant.refused).toBe(false);
    expect(deps.written).toHaveLength(1);
  });

  it("comment on any task of the project, with how it reaches the agent", async () => {
    const tasks = [
      taskOf({ number: 5, title: "Labels", conversationId: null }),
    ];
    const deps = depsOf({ tasks });
    const tools = conversationTools(deps, who);
    const said = await call(tools, "comment_task", {
      task: "#5",
      body: "Please also rename the tabs.",
    });
    expect(said.refused).toBe(false);
    expect(said.text).toContain("Commented on #5 in your name.");
    expect(deps.comments[0]).toMatchObject({
      taskId: "task-5",
      body: "Please also rename the tabs.",
      actor: { kind: "agent", agentId: "ada" },
      options: { delivery: "steer" },
    });
    const queued = await call(tools, "comment_task", {
      task: "5",
      body: "Later, after this turn.",
      delivery: "queue",
    });
    expect(queued.text).toContain("(queue)");
    expect(deps.comments[1]!.options).toMatchObject({ delivery: "queue" });
    for (const [args, why] of [
      [{ task: "#5", body: "   " }, "a comment needs some text"],
      [{ body: "Hello." }, "no such task: "],
      [
        { task: "#5", body: "Hello.", delivery: "shout" },
        "delivery is steer, queue, restart, record, not shout",
      ],
    ] as const) {
      const refused = await call(tools, "comment_task", args);
      expect(refused.refused).toBe(true);
      expect(refused.text).toContain(why);
    }
  });

  it("tags comment_task with taskRole: leader when called by the project Leader or global Leader, even with same agent id as executor", async () => {
    const tasks = [
      taskOf({
        number: 105,
        title: "Slow queries",
        assigneeAgentId: "ada",
        projectId: "notes",
        conversationId: null,
      }),
    ];
    // 1. Project Leader commenting on a task whose executor is the same agent ("ada").
    const projectLeaderDeps = depsOf({
      tasks,
      projects: [{ ...project, leaderAgentId: "ada" } as ProjectRecord],
    });
    const projectLeaderTools = conversationTools(projectLeaderDeps, {
      agentId: "ada",
      conversationId: "chat",
    });
    const r1 = await call(projectLeaderTools, "comment_task", {
      task: "#105",
      body: "Expand scope to worktree.",
    });
    expect(r1.refused).toBe(false);
    expect(projectLeaderDeps.comments[0]?.options).toMatchObject({
      delivery: "steer",
      data: { taskRole: "leader" },
    });

    // 2. Global Leader in its door chat commenting on a task in another project (same agent id).
    const homeProject = {
      ...project,
      id: "home-ada",
      name: "Ada",
      kind: "agent_home",
      ownerAgentId: "ada",
      leaderAgentId: null,
    } as unknown as ProjectRecord;
    const doorConversation: ConversationRecord = {
      ...conversation,
      id: "door",
      projectId: "home-ada",
    };
    const globalLeaderDeps = {
      ...depsOf({
        tasks,
        projects: [
          { ...project, leaderAgentId: "other" } as ProjectRecord,
          homeProject,
        ],
        conversation: doorConversation,
      }),
      globalLeader: () => ({ conversationId: "door", agentId: "ada" }),
    };
    const globalLeaderTools = conversationTools(globalLeaderDeps, {
      agentId: "ada",
      conversationId: "door",
    });
    const r2 = await call(globalLeaderTools, "comment_task", {
      task: "#105",
      body: "Global Leader direction.",
    });
    expect(r2.refused).toBe(false);
    expect(globalLeaderDeps.comments[0]?.options).toMatchObject({
      delivery: "steer",
      data: { taskRole: "leader" },
    });

    // 3. Non-Leader agent does not receive taskRole: leader.
    const nonLeaderDeps = depsOf({
      tasks,
      projects: [{ ...project, leaderAgentId: "other" } as ProjectRecord],
    });
    const nonLeaderTools = conversationTools(nonLeaderDeps, {
      agentId: "ada",
      conversationId: "chat",
    });
    const r3 = await call(nonLeaderTools, "comment_task", {
      task: "#105",
      body: "Regular peer note.",
    });
    expect(r3.refused).toBe(false);
    expect(
      (nonLeaderDeps.comments[0]?.options as { data?: unknown } | undefined)
        ?.data,
    ).toBeUndefined();
  });

  it("say nothing may be proposed in a conversation that is archived", async () => {
    const deps = depsOf({});
    const archived: ConversationRecord = { ...conversation, archived: true };
    const tools = conversationTools(
      { ...deps, conversations: { get: () => archived } },
      who,
    );
    for (const name of ["list_agents", "draft_task", "comment_task"]) {
      const said = await call(tools, name, {
        title: "Wave",
        goal: "Say hello.",
        acceptance: "It says hello.",
        task: "#1",
        body: "Hello.",
      });
      expect(said).toEqual({
        text: "this conversation is archived, so nothing new goes on it",
        refused: true,
      });
    }
  });

  it("send a proposal to the conversation it was asked in, and no other", async () => {
    const deps = depsOf({});
    const tools = conversationTools(deps, who);
    await call(tools, "draft_task", {
      title: "Wave",
      goal: "Say hello.",
      acceptance: "It says hello.",
    });
    expect(deps.written[0]!.data.status).toBe("todo");
    // A proposal for a backlog task says so, and the board is told which.
    await call(tools, "draft_task", {
      title: "Later",
      goal: "Say hello another time.",
      acceptance: "It says hello, later.",
      status: "backlog",
      workspace: "local",
    });
    expect(deps.written[1]!.data).toMatchObject({
      status: "backlog",
      workspace: "local",
    });
    const bad = await call(tools, "draft_task", {
      title: "Odd",
      goal: "Say hello.",
      acceptance: "It says hello.",
      workspace: "cloud",
    });
    expect(bad.refused).toBe(true);
    expect(bad.text).toBe("workspace is worktree or local, not cloud");
  });

  it("includes closed tasks when status asks for done or cancelled, and refuses unknown statuses", async () => {
    const done = taskOf({ number: 8, title: "Shipped", status: "done" });
    const cancelled = taskOf({
      number: 9,
      title: "Dropped",
      status: "cancelled",
    });
    const open = taskOf({ number: 10, title: "Active", status: "todo" });
    const tools = conversationTools(
      depsOf({ tasks: [open, cancelled, done] }),
      who,
    );

    const listedDone = await call(tools, "list_tasks", { status: "done" });
    expect(listedDone.refused).toBe(false);
    expect(listedDone.text).toContain("#8 [done] Shipped");
    expect(listedDone.text).not.toContain("#10");

    const listedCancelled = await call(tools, "list_tasks", {
      status: "cancelled",
    });
    expect(listedCancelled.refused).toBe(false);
    expect(listedCancelled.text).toContain("#9 [cancelled] Dropped");

    const invalid = await call(tools, "list_tasks", { status: "open" });
    expect(invalid.refused).toBe(true);
    expect(invalid.text).toContain("status is backlog");
  });

  it("checks parent project fit, names the parent subtask, and deduplicates depends_on", async () => {
    const parent = taskOf({ number: 4, title: "Epic" });
    const dep = taskOf({ number: 5, title: "Prereq" });
    const fitsCalls: {
      conversationId: string;
      agentId: string;
      parentId?: string;
    }[] = [];
    const deps = depsOf({ tasks: [parent, dep] });
    const tools = conversationTools(
      {
        ...deps,
        assigneeFits(conversationId, agentId, parentId) {
          fitsCalls.push(
            parentId === undefined
              ? { conversationId, agentId }
              : { conversationId, agentId, parentId },
          );
          if (parentId === parent.id && agentId === "lin") {
            throw new Error("Lin runs on gpu-box, not the parent's machine");
          }
        },
      },
      who,
    );

    const refused = await call(tools, "draft_task", {
      title: "Sub",
      goal: "Do part one.",
      acceptance: "Part one passes.",
      assignee: "Lin",
      parent: "#4",
    });
    expect(refused.refused).toBe(true);
    expect(refused.text).toContain("parent's machine");
    expect(fitsCalls[0]).toEqual({
      conversationId: "chat",
      agentId: "lin",
      parentId: parent.id,
    });

    const ok = await call(tools, "draft_task", {
      title: "Sub",
      goal: "Do part one.",
      acceptance: "Part one passes.",
      assignee: "Bo",
      parent: "#4",
      depends_on: ["#5", "task-5", "#5"],
    });
    expect(ok.refused).toBe(false);
    expect(ok.text).toContain("It is a subtask of #4.");
    expect(deps.written[0]!.data.dependsOn).toEqual([
      { taskId: dep.id, requireDone: false },
    ]);
  });

  it("marks agents on an offline machine as ineligible in list_agents", async () => {
    const deps = depsOf({});
    const tools = conversationTools(
      {
        ...deps,
        machineOnline: (id) => id !== HERE.id,
      },
      who,
    );
    const listed = await call(tools, "list_agents");
    expect(listed.refused).toBe(false);
    expect(listed.text).toContain(
      "cannot take it here, This computer is offline",
    );
  });

  it("lists active code projects in list_projects, excluding agent_home and archived", async () => {
    const home = {
      id: "home-ada",
      name: "Ada",
      machineId: HERE.id,
      directories: [
        directoryOf("home-ada", HERE.id, "/home/lab/.yuki/agents/ada"),
      ],
      primary: directoryOf("home-ada", HERE.id, "/home/lab/.yuki/agents/ada"),
      kind: "agent_home",
      ownerAgentId: "ada",
      archived: false,
    } as unknown as ProjectRecord;
    const gpuRepo = {
      id: "p-gpu",
      name: "Trainer",
      machineId: FAR.id,
      directories: [directoryOf("p-gpu", FAR.id, "/srv/trainer")],
      primary: directoryOf("p-gpu", FAR.id, "/srv/trainer"),
      kind: "project",
      archived: false,
    } as unknown as ProjectRecord;
    const oldRepo = {
      id: "p-old",
      name: "Legacy",
      machineId: HERE.id,
      directories: [directoryOf("p-old", HERE.id, "/home/lab/legacy")],
      primary: directoryOf("p-old", HERE.id, "/home/lab/legacy"),
      kind: "project",
      archived: true,
    } as unknown as ProjectRecord;
    const tools = conversationTools(
      depsOf({
        projects: [home, project, gpuRepo, oldRepo],
        machineOnline: (id) => id !== FAR.id,
      }),
      who,
    );
    const listed = await call(tools, "list_projects");
    expect(listed.refused).toBe(false);
    expect(listed.text).toContain(
      "- Notes (notes), /home/lab/notes, on This computer (online)",
    );
    expect(listed.text).toContain(
      "- Trainer (p-gpu), /srv/trainer, on gpu-box (offline)",
    );
    expect(listed.text).not.toContain("home-ada");
    expect(listed.text).not.toContain("Legacy");
  });

  it("handles general (agent_home) chats: truthful list_agents, requires project on draft_task, and dispatches by name or id", async () => {
    const home = {
      id: "home-ada",
      name: "Ada",
      machineId: HERE.id,
      directories: [],
      kind: "agent_home",
      ownerAgentId: "ada",
      archived: false,
    } as unknown as ProjectRecord;
    const webA = {
      id: "p-web-1",
      name: "Web",
      machineId: HERE.id,
      directories: [],
      kind: "project",
      archived: false,
    } as unknown as ProjectRecord;
    const webB = {
      id: "p-web-2",
      name: "web",
      machineId: FAR.id,
      directories: [],
      kind: "project",
      archived: false,
    } as unknown as ProjectRecord;
    const generalConversation: ConversationRecord = {
      ...conversation,
      projectId: home.id,
      directoryIds: [home.id],
    };
    const deps = depsOf({
      conversation: generalConversation,
      projects: [home, project, webA, webB],
      machineOnline: () => true,
    });
    const tools = conversationTools(deps, who);

    // list_agents in an agent_home chat does not misjudge agents on another machine against agent_home.
    const listedAgents = await call(tools, "list_agents");
    expect(listedAgents.refused).toBe(false);
    expect(listedAgents.text).toContain(
      "- Bo (bo), claude on gpu-box, working on something: online, can take work in projects on gpu-box",
    );
    expect(listedAgents.text).not.toContain("cannot take it here");

    // draft_task without project is refused in an agent_home chat and points to list_projects.
    const noProject = await call(tools, "draft_task", {
      title: "Fix bug",
      goal: "Fix it.",
      acceptance: "Tests pass.",
    });
    expect(noProject.refused).toBe(true);
    expect(noProject.text).toContain("list_projects");
    expect(deps.written).toHaveLength(0);

    // Passing agent_home id directly is also refused.
    const homeTarget = await call(tools, "draft_task", {
      title: "Fix bug",
      goal: "Fix it.",
      acceptance: "Tests pass.",
      project: home.id,
    });
    expect(homeTarget.refused).toBe(true);
    expect(homeTarget.text).toContain("agent home directory");

    // Ambiguous project name lists candidates with ids.
    const ambiguous = await call(tools, "draft_task", {
      title: "Fix bug",
      goal: "Fix it.",
      acceptance: "Tests pass.",
      project: "Web",
    });
    expect(ambiguous.refused).toBe(true);
    expect(ambiguous.text).toContain("ambiguous");
    expect(ambiguous.text).toContain("p-web-1");
    expect(ambiguous.text).toContain("p-web-2");

    // Case-insensitive unique name succeeds and records projectId in TaskDraftData.
    const byName = await call(tools, "draft_task", {
      title: "Update notes",
      goal: "Add section.",
      acceptance: "Section exists.",
      project: "notes",
      assignee: "Lin",
    });
    expect(byName.refused).toBe(false);
    expect(deps.written).toHaveLength(1);
    expect(deps.written[0]!.data.projectId).toBe("notes");
    expect(deps.fitsCalls.at(-1)).toEqual({
      conversationId: "chat",
      agentId: "lin",
      parentId: undefined,
      projectId: "notes",
    });

    // Exact id disambiguates and passes projectId to assigneeFits.
    const byId = await call(tools, "draft_task", {
      title: "Remote fix",
      goal: "Fix remote.",
      acceptance: "Remote passes.",
      project: "p-web-2",
      assignee: "Bo",
    });
    expect(byId.refused).toBe(false);
    expect(deps.written[1]!.data.projectId).toBe("p-web-2");
    expect(deps.fitsCalls.at(-1)).toEqual({
      conversationId: "chat",
      agentId: "bo",
      parentId: undefined,
      projectId: "p-web-2",
    });
  });

  it("guides Leaders to delegate execution to Workers with clear scope and acceptance", () => {
    expect(DISPATCH_INSTRUCTIONS).toContain(
      "delegate the execution to a Worker with draft_task even if asked to do it yourself",
    );
    expect(DISPATCH_INSTRUCTIONS).toContain("clear scope boundaries");
    const tools = conversationTools(depsOf({}), who);
    const draft = tools.find((one) => one.name === "draft_task")!;
    expect(draft.description).toContain("for a Worker to execute");
    expect(draft.description).toContain(
      "code changes, bug fixes, tests, deep investigation",
    );
  });
});

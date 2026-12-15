/*
 * The tools a chat session is opened with: what a bot talking in a conversation can ask of the
 * board, and how it hands work to another agent.
 *
 * Ported in spirit from eta's `conversationTools` (`apps/eta/src/tasks/tools.ts`, 0xfe-project/eta,
 * MIT; see VENDORED.md), which this host did not have: a task was made from the page, or from a
 * draft an executor proposed. Yuki's own is what the chatting bot needs to dispatch work the way
 * the user asks for it (Multica's chat flow): look first (`list_agents`, `list_tasks`, `get_task`),
 * then propose (`draft_task`), then follow up (`comment_task`).
 *
 * What is here and what is not:
 * - The executor's tools stay the executor's (`tools.ts`): `finish_task`, `ask_user`, `update_task`
 *   and `create_subtask` speak for a run of a task, and a chat session works on none. `get_task`
 *   is shared, so a model reads a task the same way wherever it asks.
 * - Nothing is created on the bot's own initiative: the descriptions say so, and the tools are the
 *   only way to make a task from a chat. By default a proposal is a draft the user confirms, edits
 *   or discards (`drafts.ts`); with `tasks.createTasksDirectly` on it is the task at once
 *   (`proposals.ts`), and either way the setting is read at the call, not when the session opened.
 * - Who a task may be given to is not limited to the chat's members (the single-bot chat of PR #33
 *   has one): any agent of this host that can run on the machine of every project the chat works
 *   in. `list_agents` says which those are, and why not for the others.
 * - The same project and parent with a title that reads the same is one piece of work: a second
 *   task is refused unless `allow_duplicate` says it was meant (`proposals.ts`).
 *
 * The words the model reads are where the discipline is, as in eta: a model that is told only when
 * the user asked, and what a draft means, does not announce a task that nobody confirmed.
 *
 * Guidance across the tools goes in the MCP server's `instructions` (`serveMcpTools`), which the
 * runtime shows the model once per session. A conversation's briefing (`conversations/briefing.ts`)
 * is untouched: it is the message a woken agent reads, said on every wake, and a paragraph of tool
 * guidance there would drown the message it is about.
 */
import type {
  BoardTaskView,
  TaskDraftData,
  TaskWorkspaceMode,
} from "@eta/client-contracts";
import {
  askedDelivery,
  COMMENT_DELIVERIES,
  INBOX_ITEM_KINDS,
  TASK_STATUSES,
} from "@eta/client-contracts";
import { serveMcpTools } from "@botiverse/oar/mcp";
import type {
  HostTool,
  HostToolResult,
  ServedMcpTools,
} from "@botiverse/oar/mcp";
import type { Agents } from "../agents";
import type { Conversations } from "../conversations/store";
import type { ProjectRecord } from "../projects";
import type { TaskBoard } from "./board";
import type { InboxKind, TaskInbox } from "./inbox";
import { archivedNote } from "./archived";
import { resolveAssignee } from "./assignee";
import type { TaskProposals } from "./proposals";
import {
  projectsOf,
  proposalSaid,
  proposedDescription,
  requireNoDuplicate,
} from "./proposals";
import { executorOf } from "./store";
import { readingTool, TOOLS_SERVER } from "./tools";

/** What the chat's tools need: the board, the host's agents, and the conversation they speak in. */
export interface ConversationToolDeps {
  board: Pick<
    TaskBoard,
    | "find"
    | "detail"
    | "activity"
    | "list"
    | "postMessage"
    | "make"
    | "whereTheyWork"
  >;
  agents: Pick<Agents, "get" | "list" | "statuses">;
  projects: {
    get(id: string): ProjectRecord | undefined;
    list(): ProjectRecord[];
  };
  conversations: Pick<Conversations, "get">;
  /** This machine, where an agent that names none runs. */
  primary: { id: string; name: string };
  /** What a machine is called in a sentence. */
  machineName: (machineId: string | null | undefined) => string;
  /** Whether a machine is connected now; absent treats every machine as online. */
  machineOnline?: ((machineId: string) => boolean) | undefined;
  agentOf: (agentId: string) => { name: string } | undefined;
  /** The drafts and the tasks a proposal makes (`proposals.ts`), with the setting it reads. */
  proposals: Pick<TaskProposals, "write" | "direct">;
  /** The person's inbox. Absent in a test that does not build one; the tools then say so. */
  inbox?: TaskInbox;
  /** Whether an agent runs where this work would go (the parent's projects, an explicit target project, or this chat's): throws the board's own refusal when it does not. */
  assigneeFits: (
    conversationId: string,
    agentId: string,
    parentId?: string,
    projectId?: string,
  ) => void;
  /** The reply row the agent is writing now, which a proposal's row hangs on. */
  turnOf?:
    | ((agentId: string, conversationId: string) => string | undefined)
    | undefined;
}

/** The guidance the server gives with its tools, once per session. */
const INSTRUCTIONS = [
  "These tools are the task board of this host. Use them only when the user asks you " +
    "to create a task, hand work to an agent, or follow one up: while you are talking, reading " +
    "code or explaining, call none of them and no task appears.",
  "Look before you dispatch: list_projects says which code projects exist, their paths, and which " +
    "machine each is on (required before draft_task when this chat is not bound to a project, or " +
    "when dispatching to another project); list_agents says which agents exist, where they run and " +
    "whether they can work in the target project, so you never guess a name; list_tasks and " +
    "get_task say what is already open, so the same work is not dispatched twice. draft_task " +
    "proposes the task, and its answer says whether it waits for the user as a draft or was " +
    "created at once; comment_task answers on a task someone else is running.",
  "Tell the user what the tool's answer says: a draft waits for them to confirm, and a task that " +
    "was created has a number, an assignee and a status. Never say that work has started when only " +
    "a draft was written.",
  "The inbox (list_inbox, inbox_unread, mark_inbox_read, archive_inbox) is the person's. Read or " +
    "change it only when they ask, and tell them what you changed. Listing it does not mark " +
    "anything read. There is no way to delete a row.",
].join("\n\n");

/** A failure the model can act on, from anything the board refused. */
const failure = (error: unknown): HostToolResult => ({
  content: [
    {
      type: "text",
      text: error instanceof Error ? error.message : String(error),
    },
  ],
  isError: true,
});

/** One of the fields a model sends, as a string when it sent one. */
function stringOf(
  input: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = input[key];
  return typeof value === "string" ? value : undefined;
}

/** A list of strings a model sent; absent is none, and anything else is refused. */
function stringsOf(
  input: Readonly<Record<string, unknown>>,
  key: string,
): string[] {
  const value = input[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((one) => typeof one === "string"))
    throw new Error(`${key} is a list of task numbers or ids`);
  return (value as string[])
    .map((one) => one.trim())
    .filter((one) => one !== "");
}

/** A tool's input: an object of the given properties, the required ones required. */
const schema = (
  properties: Record<string, unknown>,
  required: readonly string[] = [],
  closed = false,
) => ({
  type: "object",
  properties,
  ...(required.length === 0 ? {} : { required }),
  ...(closed ? { additionalProperties: false } : {}),
});

/**
 * The tools of one chat session: `agentId` is the agent the session is, `conversationId` the
 * conversation it speaks in. A call says neither, so each session has a server of its own.
 */
export function conversationTools(
  deps: ConversationToolDeps,
  who: { agentId: string; conversationId: string },
): HostTool[] {
  const { board, agents, conversations } = deps;
  const conversation = () => {
    const found = conversations.get(who.conversationId);
    if (found === undefined)
      throw new Error("this conversation is gone, so there is nothing to ask");
    if (found.archived)
      throw new Error(
        "this conversation is archived, so nothing new goes on it",
      );
    return found;
  };
  const nameOf = (agentId: string): string =>
    deps.agentOf(agentId)?.name ?? "a deleted agent";
  const projectIds = (): string[] => [...conversation().projectIds];
  const projectOf = (id: string) => deps.projects.get(id);
  const boundProjects = (): ProjectRecord[] =>
    projectIds()
      .map((id) => projectOf(id))
      .filter((one): one is ProjectRecord => one !== undefined);
  /** A general chat lives in its agent's own `agent_home` rather than in a code project. */
  const isGeneralChat = (): boolean => {
    const bound = boundProjects();
    return bound.length > 0 && bound.every((one) => one.kind === "agent_home");
  };
  /** All active code projects on this host (non-`agent_home`, non-archived). */
  const codeProjects = (): ProjectRecord[] =>
    deps.projects
      .list()
      .filter((one) => one.kind !== "agent_home" && !one.archived);
  /** Where an agent runs: the machine it is pinned to, or this one. */
  const machineOf = (agent: { machineId: string | null }): string =>
    agent.machineId ?? deps.primary.id;
  const isMachineOnline = (machineId: string): boolean =>
    deps.machineOnline === undefined || deps.machineOnline(machineId);

  /**
   * Resolve a project named by id or case-insensitive name. Refuses `agent_home`, archived
   * projects, missing projects, and ambiguous names (listing every candidate with its id).
   */
  const resolveProject = (asked: string): ProjectRecord => {
    const wanted = asked.trim();
    const byId =
      deps.projects.get(wanted) ??
      deps.projects.list().find((one) => one.id === wanted);
    if (byId !== undefined) {
      if (byId.kind === "agent_home")
        throw new Error(
          "cannot create a task in an agent home directory; call list_projects and pass a code project",
        );
      if (byId.archived)
        throw new Error(
          `project "${byId.name}" (${byId.id}) is archived; call list_projects to choose an active project`,
        );
      return byId;
    }
    const lower = wanted.toLowerCase();
    const matches = codeProjects().filter(
      (one) => one.name.toLowerCase() === lower,
    );
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) {
      const candidates = matches
        .map((one) => `${one.name} (${one.id}, ${one.path})`)
        .join("; ");
      throw new Error(
        `project "${wanted}" is ambiguous; pass the project id instead: ${candidates}`,
      );
    }
    throw new Error(
      `no project is ${wanted}; call list_projects to see available projects`,
    );
  };

  /**
   * Why an agent cannot take work here, or undefined when it can: it has to run on the machine of
   * every project this chat works in, and that machine has to be online, which is what the board
   * asks when it makes the task.
   */
  const whyNotEligible = (agent: {
    machineId: string | null;
  }): string | undefined => {
    const machine = machineOf(agent);
    if (!isGeneralChat()) {
      for (const id of projectIds()) {
        const project = projectOf(id);
        if (project === undefined) continue;
        if (project.machineId !== machine)
          return `${deps.machineName(machine)} is where it runs, and this chat works in ${project.name} on ${deps.machineName(project.machineId)}`;
      }
    }
    if (!isMachineOnline(machine))
      return `${deps.machineName(machine)} is offline`;
    return undefined;
  };

  const listProjects: HostTool = {
    name: "list_projects",
    description:
      "The active code projects on this host: their id, name, path, machine, and whether that " +
      "machine is online. Read it before passing `project` to draft_task (required when this chat " +
      "is not bound to a project).",
    inputSchema: schema({}, [], true),
    handler() {
      try {
        conversation();
        const all = codeProjects();
        if (all.length === 0) return "This host has no projects.";
        const lines = all.map(
          (one) =>
            `- ${one.name} (${one.id}), ${one.path}, on ${deps.machineName(one.machineId)} (${isMachineOnline(one.machineId) ? "online" : "offline"})`,
        );
        return `Projects of this host:\n${lines.join("\n")}`;
      } catch (error) {
        return failure(error);
      }
    },
  };

  const listAgents: HostTool = {
    name: "list_agents",
    description:
      "The agents of this host: their id, their name, the runtime they run on, the machine, and " +
      "whether they can take work in this chat's project (or, in a general chat, which machine's " +
      "projects they can work on). Read it before naming an assignee, and read it again when the " +
      "user says they made another agent: names and machines change.",
    inputSchema: schema({}, [], true),
    handler() {
      try {
        conversation();
        const general = isGeneralChat();
        const statuses = agents.statuses();
        const lines = agents.list().map((agent) => {
          const why = whyNotEligible(agent);
          const machine = machineOf(agent);
          const status = statuses.get(agent.id) ?? "idle";
          const busy =
            status === "working"
              ? "working on something"
              : status === "waiting_for_input"
                ? "waiting for the user"
                : "idle";
          const availability =
            why !== undefined
              ? `cannot take it here, ${why}`
              : general
                ? `online, can take work in projects on ${deps.machineName(machine)} (assignee must be on the same machine as the target project)`
                : "can take work in this chat";
          return (
            `- ${agent.name} (${agent.id}), ${agent.runtime} on ${deps.machineName(machine)}, ` +
            `${busy}: ${availability}`
          );
        });
        return lines.length === 0
          ? "This host has no agents."
          : `Agents of this host:\n${lines.join("\n")}`;
      } catch (error) {
        return failure(error);
      }
    },
  };

  /** One task, as a list line: what a model reads without opening it. */
  const line = (task: BoardTaskView): string => {
    const executor = executorOf(task);
    const parent =
      task.parentId == null ? undefined : board.find(task.parentId);
    return (
      `#${task.number} [${task.status}] ${task.title} — ` +
      `${executor === null ? "no executor" : nameOf(executor)}, ` +
      `${task.runStatus === null ? "never run" : `run ${task.runStatus}`}` +
      `${task.archivedAt == null ? "" : ", archived"}` +
      `${parent === undefined ? "" : `, subtask of #${parent.number}`}` +
      `${task.subtasks == null ? "" : `, subtasks ${task.subtasks.done}/${task.subtasks.total} done`}`
    );
  };

  const listTasks: HostTool = {
    name: "list_tasks",
    description:
      "The tasks on the board, newest first, with their number, status, executor and how their " +
      "run stands. Read it before dispatching work, so the same piece of work is not asked for " +
      "twice, and when the user asks what is going on. Finished work is left out unless " +
      "include_closed says otherwise.",
    inputSchema: schema({
      scope: {
        type: "string",
        enum: ["conversation", "project", "all"],
        description:
          "conversation (this chat's own tasks, the default), project (everything the chat's project is working on), or all",
      },
      status: {
        type: "string",
        description:
          "Only tasks that read this: backlog, todo, in_progress, in_review, done, blocked or cancelled",
      },
      assignee: {
        type: "string",
        description: "Only the tasks an agent does, by name or id",
      },
      search: {
        type: "string",
        description: "Only tasks whose title says this",
      },
      include_closed: {
        type: "boolean",
        description:
          "Include the done and cancelled tasks, which are left out by default",
      },
      limit: {
        type: "integer",
        description: "How many to list at most, 1 to 100 (20 by default)",
      },
    }),
    handler(input) {
      try {
        const current = conversation();
        const scope = stringOf(input, "scope") ?? "conversation";
        if (scope !== "conversation" && scope !== "project" && scope !== "all")
          throw new Error(
            `scope is conversation, project or all, not ${JSON.stringify(scope)}`,
          );
        const asked = stringOf(input, "assignee")?.trim() ?? "";
        const assignee =
          asked === "" ? undefined : resolveAssignee(asked, agents);
        if (asked !== "" && assignee === undefined)
          throw new Error(`no agent is ${asked}`);
        const search = (stringOf(input, "search") ?? "").trim().toLowerCase();
        const status = stringOf(input, "status")?.trim();
        if (
          status !== undefined &&
          status !== "" &&
          !(TASK_STATUSES as readonly string[]).includes(status)
        )
          throw new Error(
            `status is ${TASK_STATUSES.join(", ")}, not ${JSON.stringify(status)}`,
          );
        const wantedStatus =
          status === undefined || status === "" ? undefined : status;
        // Explicitly asking for done or cancelled includes closed tasks without needing a second flag.
        const includeClosed =
          input.include_closed === true ||
          wantedStatus === "done" ||
          wantedStatus === "cancelled";
        const limit = input.limit;
        if (
          limit !== undefined &&
          (typeof limit !== "number" ||
            !Number.isInteger(limit) ||
            limit < 1 ||
            limit > 100)
        )
          throw new Error("limit is a whole number from 1 to 100");
        const mine = new Set(current.projectIds);
        const tasks = board
          .list({ archived: includeClosed ? "include" : undefined })
          .filter((task) => {
            if (scope === "conversation" && task.conversationId !== current.id)
              return false;
            if (
              scope === "project" &&
              !projectsOf(task).some((id) => mine.has(id))
            )
              return false;
            if (!includeClosed && task.status === "done") return false;
            if (!includeClosed && task.status === "cancelled") return false;
            if (wantedStatus !== undefined && task.status !== wantedStatus)
              return false;
            if (assignee !== undefined && executorOf(task) !== assignee)
              return false;
            if (search !== "" && !task.title.toLowerCase().includes(search))
              return false;
            return true;
          })
          .slice(0, typeof limit === "number" ? limit : 20);
        if (tasks.length === 0) {
          if (scope === "project" && isGeneralChat())
            return 'This chat is not bound to a project; use scope "conversation" or "all".';
          return "There is no task like that on the board.";
        }
        return `${tasks.length} task${tasks.length === 1 ? "" : "s"}:\n${tasks.map(line).join("\n")}`;
      } catch (error) {
        return failure(error);
      }
    },
  };

  /** Whether a task was put away, and what brings it back (`archived.ts`). */
  const archivedNotice = archivedNote(board, nameOf);

  /** The task a name or number stands for, or a refusal naming it. */
  const taskOf = (asked: string) => {
    const task = board.find(asked.trim());
    if (task === undefined) throw new Error(`no such task: ${asked}`);
    return task;
  };

  const draftTask: HostTool = {
    name: "draft_task",
    description:
      "Propose work for a project: a task on the board, for an agent to do. Call it only " +
      "when the user has asked for the work to be done or handed to an agent, never on your " +
      "own to move a discussion along, and never for what you can look up here. Without " +
      "assignee the work is yours. In a general chat (not bound to a project), pass `project` " +
      "from list_projects. Its answer says whether it is a draft the user confirms or, " +
      `when they have turned drafts off in the settings, the task itself. Write the goal and the ` +
      "acceptance for a reader who knows nothing else.",
    inputSchema: schema(
      {
        title: {
          type: "string",
          description: "A short title for this piece of work",
        },
        goal: { type: "string", description: "What it should achieve" },
        decided: {
          type: "string",
          description:
            "What you have already established, so the executor need not rediscover it",
        },
        acceptance: {
          type: "string",
          description: "How it will be judged done",
        },
        project: {
          type: "string",
          description:
            "The target project, by id or name, as list_projects names them. Required when this " +
            "chat is not bound to a project; optional in a project chat to dispatch work to another project",
        },
        assignee: {
          type: "string",
          description:
            "The agent to do it, by name or id, as list_agents names them; absent is you. It has " +
            "to run on the machine of the target project: list_agents says which do",
        },
        workspace: {
          type: "string",
          enum: ["worktree", "local"],
          description:
            "worktree (its own checkout of the project, the default) or local (the project's directory itself)",
        },
        status: {
          type: "string",
          enum: ["todo", "backlog"],
          description:
            "todo (starts as soon as it is on the board, the default) or backlog (put on the board and started when the user moves it)",
        },
        base: {
          type: "string",
          description:
            "The branch, commit or `#N` of another task the worktree starts at; absent is the project checkout's HEAD",
        },
        parent: {
          type: "string",
          description:
            "The task this one is a subtask of, by #number or id; absent is none. The parent then takes its status from its subtasks",
        },
        depends_on: {
          type: "array",
          items: { type: "string" },
          description:
            "The tasks this one waits for, by #number or id: it starts once they are in review or done",
        },
        allow_duplicate: {
          type: "boolean",
          description:
            "Only when this really is another task of the same name: without it a task already open with this title, in this project and under this parent, is refused and named",
        },
      },
      ["title", "goal", "acceptance"],
      true,
    ),
    handler(input) {
      try {
        conversation();
        const title = stringOf(input, "title")?.trim() ?? "";
        if (title === "") throw new Error("a task needs a title");
        const description = proposedDescription(input);
        const asked = stringOf(input, "assignee")?.trim() ?? "";
        const resolved =
          asked === "" ? undefined : resolveAssignee(asked, agents);
        if (asked !== "" && resolved === undefined)
          throw new Error(`no agent is ${asked}`);
        const assignee = resolved ?? who.agentId;
        const askedParent = stringOf(input, "parent")?.trim() ?? "";
        const parent = askedParent === "" ? undefined : taskOf(askedParent);
        const askedProject = stringOf(input, "project")?.trim() ?? "";
        let targetProject: ProjectRecord | undefined;
        if (askedProject !== "") {
          targetProject = resolveProject(askedProject);
          if (parent !== undefined) {
            const parentProjects =
              parent.workspaces.length > 0
                ? parent.workspaces.map((one) => one.projectId)
                : parent.projectId === null
                  ? []
                  : [parent.projectId];
            if (
              parentProjects.length > 0 &&
              !parentProjects.includes(targetProject.id)
            )
              throw new Error(
                `#${parent.number} works in another project; omit project for a subtask or pick a parent in ${targetProject.name}`,
              );
          }
        } else if (parent === undefined && isGeneralChat()) {
          if (codeProjects().length > 0)
            throw new Error(
              "this chat is not bound to a project; call list_projects to see available projects and pass one in `project`",
            );
          throw new Error(
            "this chat is not bound to a project and this host has no code projects yet; add a project before creating a task",
          );
        }
        // What the board would refuse is said now, before a card or a draft is written: a subtask
        // works in its parent's projects, an explicit target project uses that one, and else this
        // chat's projects.
        deps.assigneeFits(
          who.conversationId,
          assignee,
          parent?.id,
          parent === undefined ? targetProject?.id : undefined,
        );
        const workspace = stringOf(input, "workspace") ?? "worktree";
        if (workspace !== "worktree" && workspace !== "local")
          throw new Error(`workspace is worktree or local, not ${workspace}`);
        const status = stringOf(input, "status") ?? "todo";
        if (status !== "todo" && status !== "backlog")
          throw new Error(`status is todo or backlog, not ${status}`);
        const base = stringOf(input, "base")?.trim();
        const seenDeps = new Set<string>();
        const dependsOn: { taskId: string; requireDone: boolean }[] = [];
        for (const askedDep of stringsOf(input, "depends_on")) {
          const task = taskOf(askedDep);
          if (parent !== undefined && task.id === parent.id)
            throw new Error(
              `#${task.number} cannot be both the parent and something this task waits for`,
            );
          if (seenDeps.has(task.id)) continue;
          seenDeps.add(task.id);
          dependsOn.push({ taskId: task.id, requireDone: false });
        }
        requireNoDuplicate({
          board,
          title,
          parentId: parent?.id ?? null,
          conversationId: who.conversationId,
          ...(parent === undefined && targetProject !== undefined
            ? { projectId: targetProject.id }
            : {}),
          allowDuplicate: input.allow_duplicate === true,
        });
        const data: TaskDraftData = {
          title,
          description,
          workspace: workspace as TaskWorkspaceMode,
          status,
          assignee,
          ...(parent === undefined && targetProject !== undefined
            ? { projectId: targetProject.id }
            : {}),
          ...(base === undefined || base === "" ? {} : { base }),
          ...(parent === undefined ? {} : { parentId: parent.id }),
          ...(dependsOn.length === 0 ? {} : { dependsOn }),
        };
        const written = deps.proposals.write({
          conversationId: who.conversationId,
          agentId: who.agentId,
          data,
          ...(deps.turnOf === undefined
            ? {}
            : {
                turnMessageId: deps.turnOf(who.agentId, who.conversationId),
              }),
        });
        return proposalSaid({
          written,
          title,
          executor: nameOf(assignee),
          ...(parent === undefined ? {} : { subtaskOf: parent }),
          sayDraftWaits: true,
        });
      } catch (error) {
        return failure(error);
      }
    },
  };

  const commentTask: HostTool = {
    name: "comment_task",
    description:
      "Say something on a task's timeline: an answer to what the user asked about it, a " +
      "direction for the agent doing it, or a note to keep. A comment on a task whose agent is " +
      "working reaches it in the turn that is going (a steer), unless delivery says otherwise. " +
      "Any task of the project, not only the ones this chat made.",
    inputSchema: schema(
      {
        task: {
          type: "string",
          description: "The task's number (12 or #12) or id",
        },
        body: { type: "string", description: "What to say" },
        delivery: {
          type: "string",
          enum: [...COMMENT_DELIVERIES],
          description:
            "steer (the running agent reads it now, the default), queue (it waits for the turn to end), restart (stop the turn and start again on this) or record (keep it and wake nobody)",
        },
      },
      ["task", "body"],
      true,
    ),
    async handler(input) {
      try {
        conversation();
        const task = taskOf(stringOf(input, "task") ?? "");
        const body = stringOf(input, "body") ?? "";
        if (body.trim() === "") throw new Error("a comment needs some text");
        const asked = askedDelivery(stringOf(input, "delivery"));
        const archived = archivedNotice.before(task.id);
        await board.postMessage(
          task.id,
          body,
          { kind: "agent", agentId: who.agentId },
          { delivery: asked },
        );
        return `Commented on #${task.number} in your name${asked === "steer" ? "" : ` (${asked})`}.${archived?.after() ?? ""}`;
      } catch (error) {
        return failure(error);
      }
    },
  };

  const inboxOf = (): TaskInbox => {
    if (deps.inbox === undefined) throw new Error("This host has no inbox.");
    return deps.inbox;
  };

  const listInbox: HostTool = {
    name: "list_inbox",
    description:
      "The person's inbox: one row per task, newest first. Read it only when they ask. " +
      "Listing does not mark anything read. view is open (the default), unread, archived or " +
      "snoozed. kind, when given, is one of question, draft, review, blocked, failed, comment, created.",
    inputSchema: schema({
      view: {
        type: "string",
        enum: ["open", "unread", "archived", "snoozed"],
        description: "Which rows. open is the default.",
      },
      kind: {
        type: "string",
        enum: [...INBOX_ITEM_KINDS],
        description: "Only rows of this kind.",
      },
    }),
    handler(input) {
      try {
        const view = stringOf(input, "view") ?? "open";
        if (
          view !== "open" &&
          view !== "unread" &&
          view !== "archived" &&
          view !== "snoozed"
        )
          throw new Error("view is open, unread, archived or snoozed");
        const kind = stringOf(input, "kind");
        if (
          kind !== undefined &&
          !(INBOX_ITEM_KINDS as readonly string[]).includes(kind)
        )
          throw new Error(`kind is ${INBOX_ITEM_KINDS.join(", ")}`);
        const rows = inboxOf().list(view, kind as InboxKind | undefined);
        if (rows.length === 0) return "The inbox has nothing like that.";
        return rows
          .map((row) => {
            const name =
              row.number == null ? row.title : `#${row.number} ${row.title}`;
            const flags = [
              row.unread ? "unread" : "read",
              row.archived ? "archived" : "",
              row.snoozeUntil ? "snoozed" : "",
              row.woke === "due"
                ? `snooze ended, ${row.held} update(s) while away`
                : "",
            ].filter((flag) => flag !== "");
            return `- ${name} [${row.kind}, ${flags.join(", ")}] ${row.detail}`;
          })
          .join("\n");
      } catch (error) {
        return failure(error);
      }
    },
  };

  const inboxUnread: HostTool = {
    name: "inbox_unread",
    description:
      "How many inbox rows are unread. Snoozed rows are not counted. Read it only when the person asks.",
    inputSchema: schema({}, [], true),
    handler() {
      try {
        const count = inboxOf().unreadCount();
        return count === 0
          ? "The inbox has nothing unread."
          : `The inbox has ${count} unread.`;
      } catch (error) {
        return failure(error);
      }
    },
  };

  const markInboxRead: HostTool = {
    name: "mark_inbox_read",
    description:
      "Mark inbox rows read, or unread again when unread is true. Only when the person asks, " +
      "and tell them what changed. A snoozed row is left snoozed. There is no delete.",
    inputSchema: schema({
      tasks: {
        type: "array",
        items: { type: "string" },
        description: "Task ids or numbers. A draft is draft:<message id>.",
      },
      unread: {
        type: "boolean",
        description:
          "True marks them unread again. False, the default, marks them read.",
      },
    }),
    handler(input) {
      try {
        const inbox = inboxOf();
        const ids = stringsOf(input, "tasks").map((asked) => {
          if (asked.startsWith("draft:")) return asked;
          return taskOf(asked).id;
        });
        if (ids.length === 0) throw new Error("name the tasks to mark");
        const changed = inbox.markRead(ids, input.unread === true);
        if (changed.length === 0) return "Nothing in the inbox changed.";
        const word = input.unread === true ? "unread" : "read";
        return `Marked ${changed.length} inbox row${changed.length === 1 ? "" : "s"} ${word}.`;
      } catch (error) {
        return failure(error);
      }
    },
  };

  const archiveInbox: HostTool = {
    name: "archive_inbox",
    description:
      "Archive inbox rows, or bring archived ones back when unarchive is true. Only when the " +
      "person asks, and tell them. Archiving ends a snooze. There is no delete.",
    inputSchema: schema({
      tasks: {
        type: "array",
        items: { type: "string" },
        description: "Task ids or numbers. A draft is draft:<message id>.",
      },
      unarchive: {
        type: "boolean",
        description:
          "True brings archived rows back. False, the default, archives them.",
      },
    }),
    handler(input) {
      try {
        const inbox = inboxOf();
        const ids = stringsOf(input, "tasks").map((asked) => {
          if (asked.startsWith("draft:")) return asked;
          return taskOf(asked).id;
        });
        if (ids.length === 0) throw new Error("name the tasks to archive");
        const changed =
          input.unarchive === true ? inbox.unarchive(ids) : inbox.archive(ids);
        if (changed.length === 0) return "Nothing in the inbox changed.";
        const word =
          input.unarchive === true ? "back in the inbox" : "archived";
        return `${changed.length} inbox row${changed.length === 1 ? " is" : "s are"} ${word}.`;
      } catch (error) {
        return failure(error);
      }
    },
  };

  return [
    listProjects,
    listAgents,
    listTasks,
    readingTool(deps),
    draftTask,
    commentTask,
    listInbox,
    inboxUnread,
    markInboxRead,
    archiveInbox,
  ];
}

/** The tools of one chat session, served over MCP: the server its runtime session opens with. */
export function serveConversationTools(
  deps: ConversationToolDeps,
  who: { agentId: string; conversationId: string },
): Promise<ServedMcpTools> {
  return serveMcpTools({
    name: TOOLS_SERVER,
    tools: conversationTools(deps, who),
    instructions: INSTRUCTIONS,
  });
}

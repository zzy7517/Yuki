/*
 * The tools a chat session is opened with: what a bot talking in a conversation can ask of the
 * board, and how it hands work to another agent.
 *
 * A chatting bot dispatches work the way the user asks for it (Multica's chat flow): look first
 * (`list_agents`, `list_tasks`, `get_task`),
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
 * - The global Leader sees every project's work (`ADR-0004`, `docs/project-leader.md`):
 *   `list_tasks` reads `scope: "leading"` (by the role of the turn, never the model's word,
 *   `standing.ts`) and `view: "open"` (by where the work stands, paged by `cursor`); that scope is
 *   the global Leader's door only, and all task scopes stay within the projects of that role.
 *   `list_agents` and `list_projects` say which project each is the default runtime of and where
 *   each is working. The tools for asking another agent are `../collab/`.
 *
 * The words the model reads are where the discipline is: a model that is told only when
 * the user asked, and what a draft means, does not announce a task that nobody confirmed.
 *
 * Guidance across the tools goes in the MCP server's `instructions` (`serveMcpTools`), which the
 * runtime shows the model once per session. A conversation's briefing (`conversations/briefing.ts`)
 * is untouched: it is the message a woken agent reads, said on every wake, and a paragraph of tool
 * guidance there would drown the message it is about.
 */
import {
  workerProperties,
  withSkills,
  type WorkerRuntime,
} from "./worker-runtime";
import type {
  BoardTaskView,
  TaskDraftData,
  TaskWorkspaceMode,
} from "@yuki/client-contracts";
import {
  askedDelivery,
  COMMENT_DELIVERIES,
  INBOX_ITEM_KINDS,
  isExecutingRunStatus,
  TASK_STATUSES,
} from "@yuki/client-contracts";
import type { HostTool, HostToolResult } from "@botiverse/oar/mcp";
import type { Agents } from "../agents";
import type { ConversationRecord, Conversations } from "../conversations/store";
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
import {
  ago,
  leaderRole,
  projectsLedBy,
  standingOf,
  STANDINGS,
  STANDING_SAID,
  STANDING_SHORT,
  type Standing,
} from "./standing";
import type { MachineOf } from "../machine-work";
import { inspectRepository } from "./inspect-repository";
import {
  locateTaskSessionTool,
  type SessionLocationDeps,
} from "./locate-session";
import { readingTool } from "./tools";

/** What the chat's tools need: the board, the host's agents, and the conversation they speak in. */
export interface ConversationToolDeps {
  workerRuntime?: WorkerRuntime;
  runtimeOnly?: (id: string) => boolean;
  runtimeIds?: (machineId: string) => string[];
  machineOf?: MachineOf;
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
  /**
   * What the person's inbox says waits on them, by task (`Tasks.waitingOnUser`), for the lines of
   * a task list. Absent says nothing of it.
   */
  waitingOnUser?:
    | ((
        taskIds: readonly string[],
      ) => Map<string, { kind: string; detail: string }[]>)
    | undefined;
  /** The free chat that is the global Leader's door, and the agent it is with; none was chosen. */
  globalLeader?:
    | (() => { conversationId: string; agentId: string } | null)
    | undefined;
  /** Every agent at work in a chat of some project (`Engine.occupancies`): who is free to be asked. */
  occupied?:
    | (() => readonly {
        projectId: string;
        agentId: string;
        conversationId: string;
      }[])
    | undefined;
  /** Whether an agent runs where this work would go (the parent's projects, an explicit target project, or this chat's): throws the board's own refusal when it does not. */
  assigneeFits: (
    conversationId: string,
    agentId: string,
    parentId?: string,
    projectId?: string,
  ) => void;
  /** On-demand native session location lookup for global Leader turns. */
  sessionLocator?:
    | Pick<
        SessionLocationDeps,
        "machineHome" | "sessionOf" | "probeNativeFile" | "tempSessionCount"
      >
    | undefined;
  /** The reply row the agent is writing now, which a proposal's row hangs on. */
  turnOf?:
    | ((agentId: string, conversationId: string) => string | undefined)
    | undefined;
  /**
   * The tools for asking another agent and answering one (`collab/`): given for the session's
   * agent and the chat or project its turn speaks for. Absent where none may ask.
   */
  collab?:
    | ((who: {
        agentId: string;
        conversation: () => ConversationRecord | undefined;
        project: () => ProjectRecord | undefined;
        request: () => string | null;
      }) => HostTool[])
    | undefined;
}

/** The guidance the server gives with its tools, once per session. */
export const DISPATCH_INSTRUCTIONS = [
  "These tools are the task board of this host. While you are only discussing, explaining, or " +
    "answering a question, call none of them and no task appears. When you act as a Leader and " +
    "the user asks for code changes, bug fixes, tests, or deep investigation, delegate the " +
    "execution to a Worker with draft_task even if asked to do it yourself. Use inspect_repository for read-only checks.",
  "Write each task for a Worker who has none of this chat: state the goal, known facts and " +
    "entry files in `decided`, concrete verifiable `acceptance` criteria, and clear scope " +
    "boundaries (what to change and what not to touch). Keep tightly coupled changes in one " +
    "task; split only when boundaries are clean, using `depends_on` for order.",
  "Default to the project executor. For a custom agent pass assignee and optionally a task-only model. For a fresh configuration pass runtime, model and thinkingLevel without assignee. " +
    "Ask which code project to use if unclear, even if only one exists. If the machines differ, " +
    "ask the user to choose a compatible project or executor. Never substitute either silently. " +
    "For external DMs, only report work requested here. Confirm drafts in Yuki.",
  "Look before you dispatch: list_projects says which code projects exist, their paths, and which " +
    "machine each is on (required before draft_task when this chat is not bound to a project, or " +
    "when dispatching to another project); list_agents says which agents exist, where they run and " +
    "whether they can work in the target project, so you never guess a name; list_tasks and " +
    "get_task say what is already open, so the same work is not dispatched twice. Always check " +
    "current tool output rather than relying on earlier chat memory, and refer to tasks by plain " +
    "title as well as number when replying to the user. draft_task proposes the task, and its " +
    "answer says whether it waits for the user as a draft or was created at once; comment_task " +
    "follows up on an open task instead of creating a duplicate.",
  "Tell the user what the tool's answer says: a draft waits for them to confirm, and a task that " +
    "was created has a number, an assignee and a status. Never say that work has started when only " +
    "a draft was written.",
  "The inbox (list_inbox, inbox_unread, mark_inbox_read, archive_inbox) is the person's. Read or " +
    "change it only when they ask, and tell them what you changed. Listing it does not mark " +
    "anything read. There is no way to delete a row.",
  "As the global Leader (your header says so) you see every open task of every project, whichever " +
    "chat or agent it came from, and the line at the top of each of your turns counts them and " +
    "says what the person's inbox holds. Task information is layered (progressive disclosure): " +
    "answer simple count or overview questions directly from the turn header without opening task " +
    "details. Asked what is going on or what needs the person, call " +
    'list_tasks with view "open" and scope "leading" and read every page (pass the cursor ' +
    "each page ends with) before you answer. Answer what waits on the person first (the lines that " +
    "say so), then sum up the rest. An open task is not one that needs the person. For one task's " +
    'compact summary and run index, call get_task with detail "summary" (or detail "full" for the ' +
    "full description and timeline). Only call locate_task_session when asked where a specific " +
    "task or run's native agent session is stored, passing the explicit task (and run when " +
    "multiple runs exist). Never guess file paths from a nativeId, never treat unloaded data as " +
    "non-existent (distinguish unloaded, not_found, forbidden, and unavailable), and note that " +
    "locating a session does not load or grant access to its transcript content. Reading tasks " +
    "wakes nobody and changes nothing: it does not let you take over, approve or answer for " +
    "another's task.",
  "To ask another agent without the person carrying the words, use request_agent: only the " +
    "global Leader asks, from its own chat, naming the project the agent works in (`project`); " +
    "nothing is asked from a project's chat, so answer with what you have and say what you could " +
    "not check. list_agents says who works where and who is working now.",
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
  who: {
    agentId: string;
    /**
     * The conversation the tools act for: the chat's own id, or — for a session that is an
     * instance of an agent's context in a project, used from each of the project's chats — a
     * reader of the chat of the turn under way. A tool call then acts for the chat that is
     * speaking, never for the one the session happened to be opened for.
     */
    conversationId: string | (() => string | null);
    /**
     * The project a turn speaks for when it speaks as no chat of it: an agent answering another's
     * request in a project that has no chat (`Engine.speakFor`). What a chat is for elsewhere is
     * the project's then, and what needs a chat says it has none.
     */
    projectId?: string | undefined;
    /** The request of another agent the turn under way answers, when it answers one (`collab/`). */
    request?: (() => string | null) | undefined;
  },
): HostTool[] {
  const { board, agents, conversations } = deps;
  /** The chat the tools act for, or undefined for a turn that speaks as none. */
  const maybeConversation = (): ConversationRecord | undefined => {
    const id =
      typeof who.conversationId === "function"
        ? who.conversationId()
        : who.conversationId;
    if (id === null) return undefined;
    return conversations.get(id);
  };
  const conversation = () => {
    const id =
      typeof who.conversationId === "function"
        ? who.conversationId()
        : who.conversationId;
    if (id === null)
      throw new Error(
        who.projectId === undefined
          ? "no turn of this session is under way, so there is no chat for this to act in"
          : "this project has no chat yet, so there is nowhere for this to go: it needs a chat of the project",
      );
    const found = conversations.get(id);
    if (found === undefined)
      throw new Error("this conversation is gone, so there is nothing to ask");
    if (found.archived)
      throw new Error(
        "this conversation is archived, so nothing new goes on it",
      );
    return found;
  };
  /**
   * What a tool that only reads acts for: the chat, or — for a turn that speaks as none — the
   * project it speaks for. A session with neither has nothing to act in.
   */
  const place = (): {
    conversation: ConversationRecord | undefined;
    project: ProjectRecord | undefined;
  } => {
    const found = maybeConversation();
    if (found !== undefined) {
      // As it always was for a chat's tools: an archived chat is read nothing.
      if (found.archived)
        throw new Error(
          "this conversation is archived, so nothing new goes on it",
        );
      return {
        conversation: found,
        project: deps.projects.get(found.projectId),
      };
    }
    const project =
      who.projectId === undefined
        ? undefined
        : deps.projects.get(who.projectId);
    if (project === undefined)
      throw new Error(
        "no turn of this session is under way, so there is nothing for this to act in",
      );
    return { conversation: undefined, project };
  };
  const nameOf = (agentId: string): string =>
    deps.agentOf(agentId)?.name ?? "a deleted agent";
  /** The project this chat belongs to — or the one a turn that speaks as no chat speaks for. */
  const boundProject = (): ProjectRecord | undefined => {
    const found = maybeConversation();
    return found !== undefined
      ? deps.projects.get(found.projectId)
      : who.projectId === undefined
        ? undefined
        : deps.projects.get(who.projectId);
  };
  /** A general chat lives in its agent's own `agent_home` rather than in a code project. */
  const isGeneralChat = (): boolean => {
    const project = boundProject();
    return project !== undefined && project.kind === "agent_home";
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
        .map((one) => `${one.name} (${one.id}, ${one.primary?.path ?? ""})`)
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
    // A general chat lives in its agent's own directory, which is no machine's project: work
    // proposed from it is a code project's, and the board asks of that one.
    const project = boundProject();
    if (
      project !== undefined &&
      project.kind !== "agent_home" &&
      project.machineId !== machine
    )
      return `${deps.machineName(machine)} is where it runs, and this chat works in ${project.name} on ${deps.machineName(project.machineId)}`;
    if (!isMachineOnline(machine))
      return `${deps.machineName(machine)} is offline`;
    return undefined;
  };

  const ledProjects = () => {
    const at = place();
    return projectsLedBy(
      {
        agentId: who.agentId,
        project: at.project,
        conversationId: at.conversation?.id ?? null,
      },
      deps.globalLeader?.() ?? null,
      deps.projects.list(),
    );
  };
  const authorize = (projectId: string | null) => {
    const led = ledProjects();
    if (led && !led.some((one) => one.id === projectId))
      throw new Error(
        "Outside the projects you manage in this turn (only the global Leader manages any)",
      );
  };
  const inspectionProject = (asked?: string) => {
    const led = ledProjects();
    if (!led) throw new Error("Repository inspection requires a Leader turn");
    const project = asked ? resolveProject(asked) : boundProject();
    if (project?.kind !== "project")
      throw new Error("Specify the project to inspect");
    authorize(project.id);
    return project;
  };

  const listProjects: HostTool = {
    name: "list_projects",
    description:
      "The active code projects on this host: their id, name, path, machine, whether that " +
      "machine is online, and who leads each (the agent a request for that project goes to). " +
      "Read it before passing `project` to draft_task (required when this chat is not bound to a " +
      "project) or to request_agent.",
    inputSchema: schema({}, [], true),
    handler() {
      try {
        place();
        const all = codeProjects();
        if (all.length === 0) return "This host has no projects.";
        const led = ledProjects();
        const runtimes = (project: ProjectRecord) => {
          if (
            !deps.runtimeIds ||
            !isMachineOnline(project.machineId) ||
            !led?.some((one) => one.id === project.id)
          )
            return "";
          try {
            return (
              " Worker runtimes: " +
              deps.runtimeIds(project.machineId).join(", ")
            );
          } catch {
            return " Runtime list unavailable.";
          }
        };
        const lines = all.map(
          (one) =>
            `- ${one.name} (${one.id}), ${one.primary?.path ?? "no directory"}, on ${deps.machineName(one.machineId)} (${isMachineOnline(one.machineId) ? "online" : "offline"}), ${
              one.leaderAgentId === null
                ? "no default runtime yet"
                : `default runtime ${nameOf(one.leaderAgentId)} (${one.leaderAgentId})`
            }${led?.some((item) => item.id === one.id) ? "; directories: " + one.directories.map((dir) => dir.id + " " + dir.path).join(", ") : ""}${runtimes(one)}`,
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
      "The agents of this host: their id, their name, the runtime they run on, the machine, " +
      "whether they can take work in this chat's project (or, in a general chat, which machine's " +
      "projects they can work on), which project each is the default runtime of (the global " +
      "Leader coordinates across projects), and where each is working now (an agent " +
      "working in one chat of a project takes nothing else in that project until free). Read it " +
      "before naming an assignee or asking another agent (request_agent), and read it again when " +
      "the user says they made another agent: names, roles and machines change.",
    inputSchema: schema({}, [], true),
    handler() {
      try {
        place();
        const general = isGeneralChat();
        const statuses = agents.statuses();
        const projects = deps.projects.list();
        const door = deps.globalLeader?.() ?? null;
        const atWork = new Map<string, string[]>();
        for (const one of deps.occupied?.() ?? []) {
          const chat =
            deps.conversations.get(one.conversationId)?.name ?? "another chat";
          const project =
            projects.find((it) => it.id === one.projectId)?.name ?? "";
          const listed = atWork.get(one.agentId) ?? [];
          listed.push(
            `working in the chat "${chat}"${project === "" ? "" : ` of "${project}"`} now`,
          );
          atWork.set(one.agentId, listed);
        }
        const lines = agents
          .list()
          .filter(
            (agent) =>
              !deps.runtimeOnly?.(agent.id) ||
              agent.id === door?.agentId ||
              atWork.has(agent.id) ||
              projects.some(
                (project) =>
                  project.kind === "project" &&
                  project.leaderAgentId === agent.id,
              ),
          )
          .map((agent) => {
            const why = whyNotEligible(agent);
            const machine = machineOf(agent);
            const status = statuses.get(agent.id) ?? "idle";
            const configures = projects
              .filter(
                (one) =>
                  one.kind === "project" && one.leaderAgentId === agent.id,
              )
              .map((one) => `"${one.name}"`);
            const role = [
              ...(configures.length === 0
                ? []
                : [`default runtime of ${configures.join(", ")}`]),
              ...(door !== null && door.agentId === agent.id
                ? ["global Leader, in the free chat that is its door"]
                : []),
            ].join(" and ");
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
              `- ${agent.name} (${agent.id}), ${agent.runtime} on ${deps.machineName(machine)}` +
              `${role === "" ? "" : `, ${role}`}, ${busy}${
                (atWork.get(agent.id) ?? []).length === 0
                  ? ""
                  : ` (${(atWork.get(agent.id) ?? []).join("; ")})`
              }: ${availability}`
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

  /** Why a task's work waits, from what the host knows of its run and its dependencies. */
  const waitingSaid = (task: BoardTaskView): string => {
    const on = (task.waitingOn ?? [])
      .map((one) => `#${one.number} (${one.status})`)
      .join(", ");
    if (task.queueReason === "task_busy")
      return "waits for its own earlier run to end";
    if (task.queueReason === "machine_offline")
      return "waits for its machine to come online";
    if (on !== "") return `waits for ${on}`;
    if (task.status === "blocked") return "blocked";
    return "";
  };

  /**
   * A task as the open list says it (`view: "open"`): its status, its run, what it waits for,
   * where it was said and whether the person is waited on, each said apart (`standing.ts`).
   */
  const openLine = (
    task: BoardTaskView,
    theirs: ReadonlyMap<string, { kind: string; detail: string }[]>,
  ): string => {
    const executor = executorOf(task);
    const now = Date.now();
    const parent =
      task.parentId == null ? undefined : board.find(task.parentId);
    const chat =
      task.conversationId === null
        ? undefined
        : conversations.get(task.conversationId);
    const run =
      task.subtasks != null && !task.runsWithChildren
        ? "does not run itself: its status is its subtasks'"
        : task.runStatus === null
          ? "never run"
          : isExecutingRunStatus(task.runStatus)
            ? `run ${task.runStatus} since ${ago(task.runStartedAt, now)}`
            : task.runStatus === "queued"
              ? "run queued"
              : `last run ${task.runStatus}`;
    const theirsSaid = (theirs.get(task.id) ?? []).map((one) =>
      one.kind === "question"
        ? "a question of its executor's waits for the person's answer"
        : one.kind === "review"
          ? "acceptance is the person's to give"
          : one.kind === "blocked"
            ? `the person is told it is blocked${one.detail === "" ? "" : `: ${one.detail}`}`
            : `the person is told its run failed${one.detail === "" ? "" : `: ${one.detail}`}`,
    );
    return `- ${[
      `#${task.number} [${task.status}] ${task.title}`,
      executor === null
        ? "no executor"
        : executor === who.agentId
          ? "you"
          : nameOf(executor),
      run,
      waitingSaid(task),
      task.subtasks == null
        ? ""
        : `subtasks ${task.subtasks.done}/${task.subtasks.total} done`,
      parent === undefined ? "" : `subtask of #${parent.number}`,
      chat === undefined ? "" : `said in the chat "${chat.name}"`,
      `changed ${ago(task.updatedAt, now)}`,
      ...theirsSaid,
    ]
      .filter((part) => part !== "")
      .join(" — ")}`;
  };

  const listTasks: HostTool = {
    name: "list_tasks",
    description:
      "The tasks on the board with their number, status, executor and how their run stands. " +
      "Read it before dispatching work, so the same piece of work is not asked for twice, and " +
      "when the user asks what is going on or what needs them. Finished work is left out unless " +
      'include_closed says otherwise. view "open" lists work that is not finished by where it ' +
      "stands (running, queued, waiting, last run failed, awaiting acceptance, not started), each " +
      "line saying status, run, what it waits for and whether the person is waited on; it is " +
      "read newest first and pages by cursor, so a project with many tasks is read whole. scope: " +
      "conversation (this chat's tasks, the default in a chat), project (every task of the " +
      "chat's project, whichever chat or agent it came from), leading (every project, for the " +
      "global Leader in the chat that is its door; refused for anyone else), or all. For strictly " +
      "in_progress, pass status.",
    inputSchema: schema({
      scope: {
        type: "string",
        enum: ["conversation", "project", "leading", "all"],
        description:
          "conversation (this chat's own tasks, the default), project (everything the chat's project holds, from every chat), leading (every project, for the global Leader in its door), or all",
      },
      view: {
        type: "string",
        enum: ["open"],
        description:
          "open: the work that is not finished, grouped by where it stands, with what each waits for. Left out: the plain list",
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
      cursor: {
        type: "string",
        description:
          "To read on: the number the last page ended with (as its last line says). Pages are newest first",
      },
      limit: {
        type: "integer",
        description: "How many to list at most, 1 to 100 (20 by default)",
      },
    }),
    handler(input) {
      try {
        // A turn that speaks as no chat (`Engine.speakFor`) has a project and no chat of its own.
        const at = place();
        const chatless = at.conversation === undefined;
        const scope =
          stringOf(input, "scope") ?? (chatless ? "project" : "conversation");
        if (
          scope !== "conversation" &&
          scope !== "project" &&
          scope !== "leading" &&
          scope !== "all"
        )
          throw new Error(
            `scope is conversation, project, leading or all, not ${JSON.stringify(scope)}`,
          );
        if (scope === "conversation" && chatless)
          throw new Error(
            "this turn speaks as no chat, so there are no chat's tasks here: use scope project",
          );
        const view = stringOf(input, "view");
        if (view !== undefined && view !== "open")
          throw new Error(
            `view is "open", or left out for the plain list, not ${JSON.stringify(view)}`,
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
        if (view === "open" && includeClosed)
          throw new Error(
            'view "open" lists work that is not finished: leave include_closed out, and do not ask for done or cancelled',
          );
        const limit = input.limit;
        if (
          limit !== undefined &&
          (typeof limit !== "number" ||
            !Number.isInteger(limit) ||
            limit < 1 ||
            limit > 100)
        )
          throw new Error("limit is a whole number from 1 to 100");
        const cursor = stringOf(input, "cursor")?.trim();
        const after =
          cursor === undefined || cursor === ""
            ? undefined
            : Number(cursor.replace(/^#/, ""));
        if (after !== undefined && (!Number.isInteger(after) || after < 1))
          throw new Error(
            "cursor is the number a page of this list ended with",
          );

        // Whose list this is. A Leader sees whole projects, by the role it has in this turn and
        // no other (`projectsLedBy`): the host says, never the model.
        const led = ledProjects();
        if (scope === "leading" && led === undefined)
          throw new Error(
            at.project?.kind === "project"
              ? `a project has no Leader of its own, and you are not the global Leader in this turn: scope conversation, project or all is what you have`
              : "you are not the global Leader in this chat. Scope conversation or all is what you have",
          );
        const mine = at.conversation?.projectId ?? at.project?.id;
        const waiting = deps.waitingOnUser;
        // Without the usage briefs: no line here says them, and a Leader pages through them all.
        const all = board.list({
          ...(view === "open"
            ? {}
            : { archived: includeClosed ? "include" : undefined }),
          usage: false,
        });
        const matching = all.filter((task) => {
          if (led && !led.some((one) => one.id === task.projectId))
            return false;
          if (
            scope === "conversation" &&
            task.conversationId !== at.conversation?.id
          )
            return false;
          if (
            scope === "project" &&
            !projectsOf(task).some((id) => id === mine)
          )
            return false;
          if (
            scope === "leading" &&
            !led!.some((one) => one.id === task.projectId)
          )
            return false;
          if (view === "open") {
            // Not finished, and not put away: neither is work under way.
            if (task.archivedAt != null || standingOf(task) === undefined)
              return false;
          } else {
            if (!includeClosed && task.status === "done") return false;
            if (!includeClosed && task.status === "cancelled") return false;
          }
          if (wantedStatus !== undefined && task.status !== wantedStatus)
            return false;
          if (assignee !== undefined && executorOf(task) !== assignee)
            return false;
          if (search !== "" && !task.title.toLowerCase().includes(search))
            return false;
          return true;
        });
        // A page is read newest first by number, which never moves; the first page of a paged
        // read is too, so a cursor never skips or repeats a task.
        const paged = view === "open" || after !== undefined;
        const sorted = paged
          ? [...matching].sort((a, b) => b.number - a.number)
          : matching;
        const rest =
          after === undefined
            ? sorted
            : sorted.filter((task) => task.number < after);
        const tasks = rest.slice(0, typeof limit === "number" ? limit : 20);
        if (tasks.length === 0) {
          if (scope === "project" && isGeneralChat())
            return 'This chat is not bound to a project; use scope "conversation" or "all".';
          if (after !== undefined)
            return "Nothing comes after that cursor: the list is read to its end.";
          return "There is no task like that on the board.";
        }
        const more = rest.length - tasks.length;
        const last = tasks[tasks.length - 1]!.number;
        if (view !== "open") {
          const plain = `${tasks.length} task${tasks.length === 1 ? "" : "s"}:\n${tasks.map(line).join("\n")}`;
          if (more === 0) return plain;
          return paged
            ? `${plain}\n(${more} more not shown: call again with cursor "${last}" to read on.)`
            : `${plain}\n(${more} more match and are not listed: call again with view "open" to read them page by page.)`;
        }

        // `view: "open"`: counts of everything that matches, then this page by where it stands.
        const counted = new Map<Standing, number>();
        for (const task of matching) {
          const standing = standingOf(task)!;
          counted.set(standing, (counted.get(standing) ?? 0) + 1);
        }
        const said = STANDINGS.filter((one) => counted.has(one)).map(
          (one) => `${STANDING_SHORT[one]} ${counted.get(one)}`,
        );
        const whose =
          scope === "conversation"
            ? "this chat"
            : scope === "all"
              ? "the board"
              : scope === "project"
                ? `the project "${at.project?.name ?? ""}"`
                : led!.length === 1
                  ? `the project "${led![0]!.name}"`
                  : `the ${led!.length} projects you manage`;
        const of = (name: string): string =>
          `${name}${
            scope === "conversation" || scope === "all"
              ? ""
              : ", from every chat of it and whoever made them"
          }`;
        const theirs =
          waiting === undefined
            ? new Map()
            : waiting(tasks.map((one) => one.id));
        const page = (shown: BoardTaskView[]): string =>
          STANDINGS.map((standing) => {
            const here = shown.filter((one) => standingOf(one) === standing);
            return here.length === 0
              ? ""
              : `${STANDING_SAID[standing]} (${here.length}):\n${here.map((one) => openLine(one, theirs)).join("\n")}`;
          })
            .filter((part) => part !== "")
            .join("\n\n");
        const head = `Open tasks of ${of(whose)}: ${matching.length}${
          said.length === 0 ? "" : ` (${said.join(", ")})`
        }. Showing ${tasks.length}, newest first.`;
        const body =
          scope === "leading" && led!.length > 1
            ? led!
                .map((project) => {
                  const here = tasks.filter(
                    (one) => one.projectId === project.id,
                  );
                  return here.length === 0
                    ? ""
                    : `Project "${project.name}":\n${page(here)}`;
                })
                .filter((part) => part !== "")
                .join("\n\n")
            : page(tasks);
        const canLocate =
          leaderRole(
            {
              agentId: who.agentId,
              project: boundProject(),
              conversationId: maybeConversation()?.id ?? null,
            },
            deps.globalLeader?.() ?? null,
          ) === "global" && deps.sessionLocator !== undefined;
        const pageState =
          more === 0 ? "page: end" : `page: partial (${more} more)`;
        const layerNote =
          `[layer: task_index | scope: ${scope} | ${pageState} | ` +
          `unloaded: task descriptions, full timelines, per-run indexes${canLocate ? ", native session locations" : ""}. ` +
          `Next: call get_task(task="#<num>", detail="summary") for one task's run index` +
          `${canLocate ? ' or locate_task_session(task="#<num>") for native session location metadata' : ""}.]`;
        return `${head}\n\n${body}${
          more === 0
            ? ""
            : `\n\n(${more} more not shown: call again with cursor "${last}" to read on.)`
        }\n\n${layerNote}`;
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
    authorize(task.projectId);
    return task;
  };

  const draftTask: HostTool = {
    name: "draft_task",
    description:
      "Propose work for a project: a task on the board, for a Worker to execute in its own " +
      "session and worktree. Call it when the user asks for code changes, bug fixes, tests, " +
      "deep investigation, or work to be handed to an agent, never on your own just to move a " +
      "casual discussion along, and never for quick lookups you can answer yourself. Without " +
      "assignee a fresh Worker uses the project configuration or the specified runtime/model/skills. In a general chat (not " +
      "bound to a project), pass `project` from list_projects. Its answer says whether it is a " +
      "draft the user confirms or, when they have turned drafts off in the settings, the task " +
      "itself. Write the goal, known facts/boundaries, and acceptance for a reader who knows " +
      "nothing else.",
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
        ...workerProperties,
        assignee: {
          type: "string",
          description:
            "The agent to do it, by name or id, as list_agents names them. Leader defaults to the project executor. It has " +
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
    async handler(input) {
      try {
        conversation();
        const title = stringOf(input, "title")?.trim() ?? "";
        if (title === "") throw new Error("a task needs a title");
        const description = withSkills(proposedDescription(input), input);
        const asked = stringOf(input, "assignee")?.trim() ?? "";
        const resolved =
          asked === "" ? undefined : resolveAssignee(asked, agents);
        if (asked !== "" && resolved === undefined)
          throw new Error(`no agent is ${asked}`);

        const askedParent = stringOf(input, "parent")?.trim() ?? "";
        const parent = askedParent === "" ? undefined : taskOf(askedParent);
        const askedProject = stringOf(input, "project")?.trim() ?? "";
        let targetProject: ProjectRecord | undefined;
        if (askedProject !== "") {
          targetProject = resolveProject(askedProject);
          authorize(targetProject.id);
          if (parent !== undefined) {
            const parentProjects = projectsOf(parent);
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
              "this chat is not bound to a project; call list_projects and ask the user which code project to pass in `project`. Never guess.",
            );
          throw new Error(
            "this chat is not bound to a project and this host has no code projects yet; add a project before creating a task",
          );
        }
        // What the board would refuse is said now, before a card or a draft is written: a subtask
        // works in its parent's projects, an explicit target project uses that one, and else this
        // chat's projects.
        const projectId =
          targetProject?.id ??
          (parent ? projectsOf(parent)[0] : boundProject()?.id) ??
          null;
        const source = conversation().id;
        const selected = await deps.workerRuntime?.(
          input,
          projectId,
          who.agentId,
          leaderAtOpen,
        );
        if (role() !== leaderAtOpen || conversation().id !== source)
          throw new Error("Leader changed. Retry in a new turn.");
        if (projectId) authorize(projectId);
        const assignee = selected?.id ?? resolved ?? who.agentId;
        const modelOverride = selected?.modelOverride;
        deps.assigneeFits(
          conversation().id,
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
        if (base?.startsWith("#") && ledProjects()) taskOf(base);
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
          conversationId: conversation().id,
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
          ...(modelOverride ? { modelOverride } : {}),
          ...(parent === undefined && targetProject !== undefined
            ? { projectId: targetProject.id }
            : {}),
          ...(base === undefined || base === "" ? {} : { base }),
          ...(parent === undefined ? {} : { parentId: parent.id }),
          ...(dependsOn.length === 0 ? {} : { dependsOn }),
        };
        const written = deps.proposals.write({
          conversationId: conversation().id,
          agentId: who.agentId,
          data,
          allowDuplicate: input.allow_duplicate === true,
          ...(deps.turnOf === undefined
            ? {}
            : {
                turnMessageId: deps.turnOf(who.agentId, conversation().id),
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
        const isLeader = ledProjects() !== undefined;
        await board.postMessage(
          task.id,
          body,
          { kind: "agent", agentId: who.agentId },
          {
            delivery: asked,
            ...(isLeader ? { data: { taskRole: "leader" } } : {}),
          },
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

  const visibleInbox = () => {
    const led = ledProjects();
    return (row: { taskId: string | null; conversationId: string | null }) => {
      if (!led) return true;
      const projectId = row.taskId
        ? board.find(row.taskId)?.projectId
        : row.conversationId
          ? conversations.get(row.conversationId)?.projectId
          : null;
      return led.some((one) => one.id === projectId);
    };
  };
  const inboxId = (asked: string) => {
    if (!asked.startsWith("draft:")) return taskOf(asked).id;
    if (!ledProjects()) return asked;
    if (
      !inboxOf()
        .list("all")
        .filter(visibleInbox())
        .some((row) => row.id === asked)
    )
      throw new Error("No such draft in this scope");
    return asked;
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
        const rows = inboxOf()
          .list(view, kind as InboxKind | undefined)
          .filter(visibleInbox());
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
        const count = ledProjects()
          ? inboxOf().list("unread").filter(visibleInbox()).length
          : inboxOf().unreadCount();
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
        const ids = stringsOf(input, "tasks").map(inboxId);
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
        const ids = stringsOf(input, "tasks").map(inboxId);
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

  const here = {
    agentId: who.agentId,
    conversation: maybeConversation,
    project: boundProject,
    request: () => who.request?.() ?? null,
  };
  const role = () =>
    leaderRole(
      {
        agentId: who.agentId,
        project: boundProject(),
        conversationId: maybeConversation()?.id ?? null,
      },
      deps.globalLeader?.() ?? null,
    );
  const leaderAtOpen = role();
  const canLocate =
    leaderAtOpen === "global" && deps.sessionLocator !== undefined;
  const tools: HostTool[] = [
    listProjects,
    listAgents,
    listTasks,
    readingTool(
      {
        board: deps.board,
        agentOf: deps.agentOf,
        machineName: deps.machineName,
        machineOnline: isMachineOnline,
      },
      undefined,
      authorize,
      { canLocateSession: canLocate },
    ),
    ...(canLocate
      ? [
          locateTaskSessionTool(
            {
              board: {
                find: deps.board.find.bind(deps.board),
                detail: deps.board.detail.bind(deps.board),
                isPlan: (id: string) => {
                  const detail = deps.board.detail(id);
                  return (
                    detail !== undefined &&
                    (detail.children?.length ?? 0) > 0 &&
                    detail.runsWithChildren !== true
                  );
                },
              },
              projects: deps.projects,
              agentOf: deps.agentOf,
              primary: deps.primary,
              machineName: deps.machineName,
              machineOnline: isMachineOnline,
              ...deps.sessionLocator!,
            },
            authorize,
          ),
        ]
      : []),
    ...(deps.machineOf && leaderAtOpen
      ? [inspectRepository(deps.machineOf, board, inspectionProject)]
      : []),
    draftTask,
    commentTask,
    listInbox,
    inboxUnread,
    markInboxRead,
    archiveInbox,
    ...(deps.collab === undefined ? [] : deps.collab(here)),
  ];
  // An in-flight call cannot borrow the new role before Sessions reopens.
  return tools.map((tool) => ({
    ...tool,
    handler(input, context) {
      try {
        if (role() !== leaderAtOpen)
          throw new Error("Leader changed. Retry in a new turn.");
        return tool.handler(input, context);
      } catch (error) {
        return failure(error);
      }
    },
  }));
}

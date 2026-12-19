/*
 * The tools an agent has for asking another agent (`ADR-0004`, `docs/project-leader.md`):
 * `request_agent` to ask, and — in a turn that answers one — `answer_request`.
 *
 * What a model says is never taken as fact. The host names the asking side itself (the agent, the
 * project, the chat and the reply the turn is writing), decides who may be asked where, refuses
 * what is not allowed before anything is written, and keeps the request as a row before any turn
 * is started (`AgentRequests`). A request is never a message in a chat: the asking turn goes on
 * at once, and the answer comes back as a turn of its own.
 *
 * Who may ask whom:
 * - In a project, anyone the project's chats can name may ask the project's Leader, and the Leader
 *   may ask any agent that can work in the project. One worker does not ask another: that is what
 *   the Leader is for.
 * - Across projects, project Leaders ask other Leaders. The global Leader can also ask
 *   Workers directly from the chat that is its door.
 * - A turn that speaks as no chat of its project — one answering a request where the project has
 *   no main chat — asks nobody: an answer to it would have nowhere to come back to.
 * - Nothing goes to an agent that is working: a request for one that is busy elsewhere fails at
 *   once, with why, and is not queued behind a turn the one asking cannot see. A turn answering a
 *   request holds the agent as any turn does, until it has ended.
 */
import type { HostTool, HostToolResult } from "@botiverse/oar/mcp";
import type { Agents } from "../agents";
import type { ConversationRecord } from "../conversations/store";
import type { ProjectRecord } from "../projects";
import { leaderRole } from "../tasks/standing";
import { Refusal } from "../wire";
import {
  type AgentRequest,
  type AgentRequests,
  DEEPEST,
  MOST_PER_TURN,
} from "./requests";

/** What the tools need of the host. */
export interface CollaborationDeps {
  agents: Pick<Agents, "get" | "list">;
  projects: {
    get(id: string): ProjectRecord | undefined;
    list(): ProjectRecord[];
  };
  board: {
    find(
      ref: string,
    ): { id: string; number: number; projectId: string | null } | undefined;
  };
  requests: AgentRequests;
  /** The reply row of the turn of an agent in a chat, while it is writing it. */
  turnOf?:
    | ((agentId: string, conversationId: string) => string | undefined)
    | undefined;
  /**
   * Where an agent is working: in any chat of a project, or in one chat. A turn answering a request
   * (`answering`) speaks as the project's main chat, or as no chat (`conversationId` null).
   */
  busy: {
    anywhere(
      projectId: string,
      agentId: string,
    ):
      | { conversationId: string | null; name: string; answering: boolean }
      | undefined;
    in(conversationId: string, agentId: string): boolean;
  };
  /** Whether an agent runs on the machine of a project. */
  runsIn(agentId: string, projectId: string): boolean;
  /** The free chat that is the global Leader's door, and the agent it is with; none was chosen. */
  globalLeader(): { conversationId: string; agentId: string } | null;
  /** Starts the turn that answers. */
  ask(request: AgentRequest): void;
  /** Takes a request back, and stops the turn answering it when one is under way. */
  cancel(request: AgentRequest): void;
}

/** A refusal said as a tool's answer: the model reads why, and what to do instead. */
const said = (text: string): HostToolResult => ({
  content: [{ type: "text", text }],
  isError: true,
});

const answered = (text: string): HostToolResult => ({
  content: [{ type: "text", text }],
});

const failure = (error: unknown): HostToolResult =>
  said(error instanceof Error ? error.message : String(error));

const schema = (
  properties: Record<string, unknown>,
  required: string[],
): {
  type: string;
  properties: Record<string, unknown>;
  required: string[];
  additionalProperties: boolean;
} => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const stringOf = (
  input: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined => {
  const value = input[key];
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
};

/** The most of a request kept whole. */
const MOST_TEXT = 8_000;
const clip = (text: string, max = 240): string =>
  text.length <= max ? text : `${text.slice(0, max)}…`;

export function collaborationTools(
  deps: CollaborationDeps,
  who: {
    agentId: string;
    /** The chat the turn speaks in; undefined for a turn that speaks as none. */
    conversation: () => ConversationRecord | undefined;
    /** The project the turn speaks for: the chat's, or the one a turn that speaks as none is in. */
    project: () => ProjectRecord | undefined;
    /** The request of another agent this turn answers, when it answers one. */
    request: () => string | null;
  },
): HostTool[] {
  const nameOf = (agentId: string): string =>
    deps.agents.get(agentId)?.name ?? "a deleted agent";

  /** The agent a model named: by id, or by a name only one agent goes by. */
  const agentNamed = (asked: string) => {
    const byId = deps.agents.get(asked);
    if (byId !== undefined) {
      return byId;
    }
    const lower = asked.toLowerCase();
    const matches = deps.agents
      .list()
      .filter((one) => one.name.toLowerCase() === lower);
    if (matches.length === 1) {
      return matches[0]!;
    }
    if (matches.length > 1) {
      throw new Refusal(
        "ambiguous_agent",
        `"${asked}" is the name of ${matches.length} agents: name one by id (${matches
          .map((one) => `${one.name} ${one.id}`)
          .join(", ")})`,
        { asked },
      );
    }
    throw new Refusal(
      "unknown_agent",
      `no agent is named ${asked}: list_agents says who there is`,
      {
        id: asked,
      },
    );
  };

  /** A project by id, or by a name only one code project goes by. */
  const projectNamed = (asked: string): ProjectRecord => {
    const byId = deps.projects.get(asked);
    if (byId !== undefined && byId.kind === "project") {
      return byId;
    }
    const lower = asked.toLowerCase();
    const matches = deps.projects
      .list()
      .filter(
        (one) => one.kind === "project" && one.name.toLowerCase() === lower,
      );
    if (matches.length === 1) {
      return matches[0]!;
    }
    if (matches.length > 1) {
      throw new Refusal(
        "ambiguous_project",
        `"${asked}" is the name of ${matches.length} projects: name one by id (${matches
          .map((one) => `${one.name} ${one.id}`)
          .join(", ")})`,
        { asked },
      );
    }
    throw new Refusal(
      "unknown_project",
      `no project is named ${asked}: list_projects says which there are`,
      {
        id: asked,
      },
    );
  };

  const requestAgent: HostTool = {
    name: "request_agent",
    description:
      "Ask another agent something and get the answer back here, without the user carrying it. " +
      "Use it when the user asks you to check with, consult or hand something to another agent, " +
      "and when an answer you owe needs what only they know. In this project, ask the project's " +
      "Leader; if you are the Leader you may ask any agent that works here. Across projects only " +
      "Leaders ask Leaders. From the global Leader door you may also ask Workers directly. Pass `project`. Nothing waits on it: your turn goes on, and the " +
      "answer arrives as a message from the host in this chat. The one you ask is not woken if " +
      "they are working on something else — the answer says so, and you can ask again later.",
    inputSchema: schema(
      {
        agent: {
          type: "string",
          description:
            "Who to ask: their name or id, as list_agents names them",
        },
        kind: {
          type: "string",
          enum: ["consult", "delegate"],
          description:
            "consult: a question, and the work stays yours. delegate: work you are handing over, which becomes theirs once they take it on",
        },
        text: {
          type: "string",
          description:
            "What you ask, for a reader who knows nothing of this chat: the question or the work, what you established, and what an answer needs to contain",
        },
        project: {
          type: "string",
          description:
            "The other agent's project, by id or name (list_projects). Required from the global door or to ask another project's Leader; omitted to ask in this project",
        },
      },
      ["agent", "kind", "text"],
    ),
    handler(input) {
      try {
        const me = who.agentId;
        const chat = who.conversation();
        const mine = who.project();
        const target = agentNamed(stringOf(input, "agent") ?? "");
        const kind = stringOf(input, "kind");
        const text = stringOf(input, "text");
        if (kind !== "consult" && kind !== "delegate") {
          return said("kind is consult or delegate");
        }
        if (text === undefined || text.length > MOST_TEXT) {
          return said(
            `text is what you ask, in at most ${MOST_TEXT} characters`,
          );
        }
        if (target.id === me) {
          return said("that is you: there is nobody else to ask there");
        }
        // A turn that answers a request in a project with no main chat speaks as no chat: an
        // answer to what it asked would have no chat to come back to (`AgentCollaboration
        // .#deliver`), and nothing it asked would be counted against its turn. It asks nobody.
        if (chat === undefined) {
          return said(
            "you are answering as no chat of this project, so an answer to you would have nowhere to go: answer with what you have, and say what you could not check",
          );
        }

        // How deep in a chain of answers this stands, and how much this turn has asked already.
        const answering = who.request();
        const depth =
          answering === null ? 0 : deps.requests.require(answering).depth + 1;
        if (depth > DEEPEST) {
          return said(
            "this answer would ask a third agent in a chain of answers, and a chain is cut at the third: answer with what you have, and say what you could not check",
          );
        }
        // What the turn's asks are counted by: the reply it writes, or — for a turn that answers
        // a request, which writes no reply in any chat — the request it answers. It is a turn like
        // any other, and asks no more than any other.
        const replyId =
          deps.turnOf === undefined ? undefined : deps.turnOf(me, chat.id);
        const turn = replyId ?? answering;
        if (turn !== null && deps.requests.askedBy(turn) >= MOST_PER_TURN) {
          return said(
            `this turn has already asked other agents ${MOST_PER_TURN} times: finish with what you have, or ask again in your next reply`,
          );
        }

        // Who may be asked where.
        let to: ProjectRecord;
        let where: string;
        const namedProject = stringOf(input, "project");
        if (namedProject !== undefined) {
          to = projectNamed(namedProject);
          const role = leaderRole(
            { agentId: me, project: mine, conversationId: chat.id },
            deps.globalLeader(),
          );
          if (!role || mine?.archived) {
            return said(
              mine?.kind === "project"
                ? `only a project's Leader asks another project's Leader, and you are not one here. Ask this project's Leader${
                    mine.leaderAgentId !== null
                      ? ` (${nameOf(mine.leaderAgentId)})`
                      : ""
                  } to ask "${to.name}", or the user`
                : "this is not a project's chat, and you are not the global Leader in it: there is nobody you may ask from here. Ask the user to ask from a project's chat",
            );
          }
          if (to.id === mine?.id) {
            return said("that is this project: omit `project` to ask in it");
          }
          if (to.archived) {
            return said(`"${to.name}" is put away: nobody works in it`);
          }
          if (role !== "global" && to.leaderAgentId !== target.id) {
            return said(
              to.leaderAgentId === null
                ? `"${to.name}" has no Leader yet, so there is nobody there to ask: the user chooses one in the project's settings`
                : `${target.name} is not the Leader of "${to.name}": its Leader is ${nameOf(to.leaderAgentId)}, and across projects only a Leader is asked`,
            );
          }
          where = "another project's";
        } else if (mine?.kind === "project") {
          to = mine;
          if (to.archived) {
            return said(`"${to.name}" is put away: nobody works in it`);
          }
          if (to.leaderAgentId === null) {
            return said(
              "this project has no Leader yet, so nobody answers for it. The user chooses one in the project's settings",
            );
          }
          if (to.leaderAgentId !== target.id && to.leaderAgentId !== me) {
            return said(
              `${target.name} is not the Leader of this project and you are not its Leader: one worker does not ask another. Ask the Leader, ${nameOf(
                to.leaderAgentId,
              )}`,
            );
          }
          where = "this project's";
        } else {
          return said(
            "this is not a project's chat: name the project whose Leader or Worker to ask (`project`, as list_projects names them)",
          );
        }
        if (!deps.runsIn(target.id, to.id)) {
          return said(
            `${target.name} does not run on the machine of "${to.name}", so cannot answer for it there`,
          );
        }

        // Busy: nothing is queued behind a turn the one asking cannot see. Asked before anything
        // is kept, so the request is not taken for one already waiting.
        const busy = deps.busy.anywhere(to.id, target.id);
        if (busy !== undefined || deps.requests.answering(to.id, target.id)) {
          // A turn answering a request of another agent is in no chat a reply of it shows in.
          const detail =
            busy === undefined || busy.answering
              ? `${target.name} is answering another request`
              : `${target.name} is working in "${busy.name}"`;
          deps.requests.refuse(
            {
              kind,
              text,
              depth,
              from: {
                agentId: me,
                projectId: mine?.kind === "project" ? mine.id : null,
                conversationId: chat.id,
                replyId: turn,
              },
              to: { agentId: target.id, projectId: to.id },
            },
            `${detail}; nothing was queued`,
          );
          return said(
            `${detail}, and takes nothing else until free there. Nothing was queued or sent: ask again when they are free.`,
          );
        }
        const request = deps.requests.insert({
          kind,
          text,
          depth,
          from: {
            agentId: me,
            projectId: mine?.kind === "project" ? mine.id : null,
            conversationId: chat.id,
            replyId: turn,
          },
          to: { agentId: target.id, projectId: to.id },
        });
        deps.ask(request);
        const role =
          to.leaderAgentId === target.id
            ? `Leader of "${to.name}"`
            : `working in "${to.name}"`;
        return answered(
          `${kind === "consult" ? "Asked" : "Put it to"} ${target.name} (${role}, ${where}): ${clip(text)}\nNothing waits on it. ${target.name}'s answer will arrive here as a message from the host: go on, and tell the user it is asked.\n(request ${request.id}: cancel_request takes it back while it is unanswered)`,
        );
      } catch (error) {
        return failure(error);
      }
    },
  };

  const answerRequest: HostTool = {
    name: "answer_request",
    description:
      "Answer the request from another agent that the host woke this turn for. Call it once: " +
      "what you say is sent back to the agent that asked, in the chat they asked from, and the " +
      "request is finished. For a delegation, say whether you take the work on. If you take it " +
      "on and a task is to be made for it, make the task first (draft_task, as this project's " +
      "settings allow) and pass its number in `task`.",
    inputSchema: schema(
      {
        answer: {
          type: "string",
          description:
            "Your answer, for a reader who has none of this project's context: what they asked, and what they need to do with it",
        },
        task: {
          type: "string",
          description:
            "The task made for a delegation (its number or id), when one was",
        },
      },
      ["answer"],
    ),
    handler(input) {
      try {
        const id = who.request();
        if (id === null) {
          return said(
            "no request from another agent is waiting for your answer in this turn: this is only for a turn the host woke for one",
          );
        }
        const open = deps.requests.open(id);
        if (open === undefined) {
          return said(
            "that request is finished already: nothing more is sent for it",
          );
        }
        if (
          open.toAgentId !== who.agentId ||
          open.toProjectId !== who.project()?.id
        ) {
          return said("that request was not put to you");
        }
        const answer = stringOf(input, "answer");
        if (answer === undefined || answer.length > MOST_TEXT) {
          return said(
            `answer is what you answer, in at most ${MOST_TEXT} characters`,
          );
        }
        let task: { id: string; number: number } | undefined;
        const named = stringOf(input, "task");
        if (named !== undefined) {
          const found = deps.board.find(named.replace(/^#/, ""));
          if (found === undefined) {
            return said(`no task is ${named}`);
          }
          // It stands in the answer as the task made for the request, where the one who asked
          // reads it: so it is a task of the project answered for, and no other.
          if (found.projectId !== open.toProjectId) {
            return said(
              `task #${found.number} is not a task of the project you answer for, so it is not made for this request: name a task made here, or omit \'task\'`,
            );
          }
          task = found;
        }
        if (!deps.requests.answer(id, answer, task)) {
          return said(
            "that request is finished already: nothing more is sent for it",
          );
        }
        return answered(
          `Sent to ${nameOf(open.fromAgentId)}${task === undefined ? "" : `, with task #${task.number}`}.${
            open.kind === "delegate" ? " The work is yours from here." : ""
          }`,
        );
      } catch (error) {
        return failure(error);
      }
    },
  };

  const cancelRequest: HostTool = {
    name: "cancel_request",
    description:
      "Take back a request you made that is not answered yet: when the user no longer needs it, " +
      "or it was put wrong. The one asked is not woken for it again.",
    inputSchema: schema(
      {
        request: {
          type: "string",
          description: "The request's id, as request_agent's answer ended with",
        },
      },
      ["request"],
    ),
    handler(input) {
      try {
        const id = stringOf(input, "request");
        if (id === undefined) {
          return said("name the request's id");
        }
        const open = deps.requests.open(id);
        if (open === undefined) {
          return said(
            "that request is finished already: there is nothing to take back",
          );
        }
        if (
          open.fromAgentId !== who.agentId ||
          open.fromConversationId !== who.conversation()?.id
        ) {
          return said("that request is not yours to take back");
        }
        deps.cancel(open);
        return answered(
          `Taken back. ${nameOf(open.toAgentId)} will not answer it.`,
        );
      } catch (error) {
        return failure(error);
      }
    },
  };

  return [requestAgent, answerRequest, cancelRequest];
}

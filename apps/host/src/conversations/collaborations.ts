import type { ReplyRuntime } from "./reply-runtime";
import { type ProjectRecord, effectiveDirectoriesOf } from "../projects";
import type { RunOutcome, SessionRecord } from "../sessions";
import type { AgentSnapshot } from "../agents";
import { contextHandoff } from "./handoff";

/**
 * The most rows of a chat carried over as background to an instance new to it: the newest
 * user messages and final replies, so what was settled lately survives and the rest is asked for.
 */
const CARRY_ROWS = 24;

/** A collaboration request being answered on behalf of a project. */
export interface HeldElsewhere {
  /** The chat it is held in; null for a turn that speaks as no chat of the project. */
  conversationId: string | null;
  /** That chat's name. */
  name: string;
  /** A turn answering a request of another agent (`collab/`), which no reply row shows. */
  answering: boolean;
}

/** Collaboration requests are serialized per project and agent. */
const contextKey = (projectId: string, agentId: string): string =>
  `context\u0000${projectId}\u0000${agentId}`;
export class Collaborations {
  readonly #runtime: ReplyRuntime;

  constructor(runtime: ReplyRuntime) {
    this.#runtime = runtime;
  }

  /* ---------------------------------------------------------------- send */

  /**
   * Whether an agent is currently answering another collaboration request for a project (`#answering`).
   * Independent project chats do not block collaboration requests or each other.
   */
  busyAnywhere(projectId: string, agentId: string): HeldElsewhere | undefined {
    const answering = this.#runtime.state.answering.get(
      contextKey(projectId, agentId),
    );
    if (answering === undefined) {
      return undefined;
    }
    return {
      conversationId: answering.conversationId,
      name:
        answering.conversationId === null
          ? "no chat"
          : (this.#runtime.state.deps.conversations.get(
              answering.conversationId,
            )?.name ?? "another chat"),
      answering: true,
    };
  }

  /** Stop the turn that speaks for an agent outside any chat (`speakFor`), while one is under way for what it answers. */
  stopSpoken(privateId: string): void {
    const sessionId = this.#runtime.state.speaking.get(privateId);
    if (sessionId !== undefined) {
      void this.#runtime.state.deps.sessions.stop(sessionId);
    }
  }

  /**
   * Answer a collaboration request without writing to a chat timeline. Requests run in order
   * per project and agent. When speaking for a chat, the turn also takes that chat's lane
   * and its tools act for that chat. Independent chats can keep accepting messages.
   */
  async speakFor(
    agentId: string,
    where: { project: ProjectRecord } | { conversation: string },
    prompt: string,
    turn: { id: string; go: () => boolean },
  ): Promise<RunOutcome | undefined> {
    const agent = this.#runtime.state.deps.agents.require(agentId);
    const chat =
      "conversation" in where
        ? this.#runtime.state.deps.conversations.require(where.conversation)
        : undefined;
    const projectId = "project" in where ? where.project.id : chat?.projectId;
    if (projectId === undefined) {
      return undefined;
    }
    const answer = async (): Promise<
      (RunOutcome & { failureText?: string }) | undefined
    > => {
      const outcome = await this.#runtime.state.inContext(
        projectId,
        agentId,
        async (): Promise<RunOutcome | undefined> => {
          const project = this.#runtime.state.deps.projects.get(projectId);
          if (!project) {
            return undefined;
          }
          if (!chat) {
            this.#runtime.state.deps.projects.requireEffectivePrimary(project);
          }
          const directories = chat
            ? this.#runtime.context.directoriesOf(chat, project)
            : effectiveDirectoriesOf(project);
          if (directories.length === 0) {
            return undefined;
          }
          const location = await this.#runtime.context.location(
            project,
            directories,
            !chat ||
              (chat.directAgentId !== undefined && chat.directAgentId !== ""),
            agent,
          );
          if (!turn.go()) {
            return undefined;
          }
          const gotten = this.#runtime.state.deps.sessions.forTurn(
            agent,
            projectId,
            {
              cwd: location.cwd,
              marks: () => this.#marksIn(project, agent),
            },
          );
          if (gotten.reason !== "current") {
            this.#letGoOthers(gotten);
          }
          const carried = this.#carryOver(
            project,
            agent,
            chat?.id ?? "",
            gotten.record,
            gotten.carried,
          );
          this.#runtime.state.speaking.set(turn.id, gotten.record.id);
          try {
            return await this.#runtime.turns.turn(
              {
                session: gotten.record,
                agent: this.#runtime.context.snapshot(agent, chat, project),
                name: `${agent.name} · ${chat?.name ?? project.name}`,
              },
              {
                prompt: `${carried ?? ""}${location.note}${this.#runtime.context.leaderNote(agent, chat?.id ?? null, project)}${prompt}`,
                images: [],
                go: turn.go,
                options: {
                  ...(chat ? { chat: chat.id } : {}),
                  request: turn.id,
                  additionalDirectories: location.additionalDirectories,
                },
              },
              { privateId: turn.id },
            );
          } finally {
            this.#runtime.state.speaking.delete(turn.id);
          }
        },
      );
      return outcome;
    };
    const work =
      chat === undefined
        ? answer
        : async (): Promise<RunOutcome | undefined> => {
            const outcome = await this.#runtime.state.inSequence(
              chat.id,
              agentId,
              answer,
            );
            return outcome;
          };
    const result = await this.#answerIn(
      projectId,
      agentId,
      turn.id,
      chat?.id ?? null,
      work,
    );
    return result;
  }

  async #answerIn<T>(
    projectId: string,
    agentId: string,
    request: string,
    conversationId: string | null,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = contextKey(projectId, agentId);
    const mine = { request, projectId, agentId, conversationId };
    this.#runtime.state.answering.set(key, mine);
    if (conversationId !== null) {
      this.#runtime.state.deps.changed([conversationId]);
    }
    try {
      return await work();
    } finally {
      if (this.#runtime.state.answering.get(key) === mine) {
        this.#runtime.state.answering.delete(key);
      }
      if (conversationId !== null) {
        this.#runtime.state.deps.changed([conversationId]);
      }
    }
  }

  /**
   * Any process open for another instance of the context is let go: one instance of what an
   * agent knows works at a time, and none has a turn under way (the agent was free in every
   * chat of the project when this one was accepted).
   */
  #letGoOthers(gotten: { record: SessionRecord }): void {
    if (gotten.record.projectId === null) {
      return;
    }
    for (const open of this.#runtime.state.deps.sessions.openOf(
      gotten.record.projectId,
      gotten.record.agentId,
    )) {
      if (open !== gotten.record.id) {
        void this.#runtime.state.deps.sessions.letGo(open);
      }
    }
  }

  /**
   * The agent's marks in a project's ordinary chats for an instance of its context: how far the
   * context got in each, and where the agent's context starts in it (after the last clearing).
   */
  #marksIn(
    project: ProjectRecord,
    agent: AgentSnapshot,
  ): {
    conversationId: string;
    sessionId: string | null;
    lastSeq: number;
    from: number;
  }[] {
    return this.#runtime.state.deps.conversations
      .participantsOfProject(project.id, agent.id)
      .map((mark) => ({
        conversationId: mark.conversationId,
        sessionId: mark.sessionId,
        lastSeq: mark.lastSeq,
        from:
          this.#runtime.state.deps.timeline.clearedFor(
            mark.conversationId,
            agent.id,
          )?.seq ?? 0,
      }));
  }

  /**
   * What an agent learned in the other chats of a project that this instance of its context was
   * not shown: a bounded background of each, from where the instance had got in that chat to as
   * far as the context had got there when it last worked in it. Told once; the instance is marked
   * told from there, and hears only what came after. The chat of the turn is left out: a fresh
   * instance is told its timeline by the transfer, and another one by the briefing. Undefined
   * when there was nothing to carry.
   */
  #carryOver(
    project: ProjectRecord,
    agent: AgentSnapshot,
    conversationId: string,
    session: SessionRecord,
    carried: ReadonlyMap<string, { from: number; upTo: number }> | undefined,
  ): string | undefined {
    if (carried === undefined || carried.size === 0) {
      return undefined;
    }
    const topics = [];
    for (const [id, { from, upTo }] of carried) {
      if (id === conversationId) {
        continue;
      }
      const chat = this.#runtime.state.deps.conversations.get(id);
      if (chat === undefined || chat.archived) {
        continue;
      }
      topics.push({
        name: chat.name,
        // From where this instance had got in that chat, and never from before a clearing of the
        // agent's context there: what a clearing dropped is not carried back.
        rows: this.#runtime.state.deps.timeline.upTo(
          id,
          upTo,
          CARRY_ROWS,
          from,
        ),
      });
      this.#runtime.state.deps.sessions.markTold(session.id, id, upTo);
    }
    if (topics.length === 0) {
      return undefined;
    }
    return contextHandoff({ project: project.name, me: agent.name, topics });
  }
}

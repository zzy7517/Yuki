import type { ConversationState } from "./conversation-state";
import type { TurnContext } from "./turn-context";
import type { ConversationHistory } from "./conversation-history";
import { describeConversation, directRecipient } from "./scope";
import { hasPendingRequestFrom } from "../collab/requests";
import { Refusal } from "@yuki/host-core/wire";
import { effectiveDirectoriesOf, type ProjectRecord } from "../projects";
import { Unavailable } from "../sessions";
import type { ConversationRecord } from "./store";

export class ConversationMembers {
  readonly #state: ConversationState;
  readonly #context: TurnContext;
  readonly #history: ConversationHistory;

  constructor(
    state: ConversationState,
    context: TurnContext,
    history: ConversationHistory,
  ) {
    this.#state = state;
    this.#context = context;
    this.#history = history;
  }

  /**
   * Take a member out of a conversation: what it has in flight there is stopped first. A
   * project's chat has no members to take out: whoever was addressed is a record, and stops
   * nothing.
   */
  async part(conversationId: string, agentId: string): Promise<boolean> {
    const conversation = this.#state.deps.conversations.require(conversationId);
    if (
      describeConversation(
        conversation,
        this.#state.deps.projects.get(conversation.projectId),
      ).scope === "project"
    ) {
      return false;
    }
    await this.#history.halt(conversationId, agentId);
    return this.#state.deps.conversations.remove(conversationId, agentId);
  }

  requireIdleProjectChat(id: string): void {
    if (
      this.#state.deps.timeline.active(id).length > 0 ||
      hasPendingRequestFrom(this.#state.deps.store, id) ||
      [...this.#state.answering.values()].some(
        (one) => one.conversationId === id,
      )
    ) {
      throw new Refusal(
        "leader_busy",
        "Wait for the reply to finish before switching.",
      );
    }
  }

  /** Launching can take seconds. Recheck the recipient and this chat's pending
   * work before committing so concurrent sends and switches cannot lose a turn. */
  async switchProjectAgent(
    id: string,
    previous: string,
    next: string,
  ): Promise<void> {
    const chat = this.#state.deps.conversations.require(id);
    const project = this.#state.deps.projects.require(chat.projectId);
    const agent = this.#state.deps.agents.require(next);
    if (agent.systemRole) {
      throw new Refusal("unknown_agent", "Choose a project agent.");
    }
    const check = (): void => {
      const current = this.#state.deps.conversations.require(id);
      const here = this.#state.deps.projects.require(current.projectId);
      if (
        current.directAgentId === undefined ||
        current.directAgentId === "" ||
        describeConversation(current, here).scope !== "project" ||
        current.archived ||
        here.archived
      ) {
        throw new Refusal(
          "not_addressable_here",
          "Choose an active project chat.",
        );
      }
      if (
        directRecipient(current) !== previous ||
        (this.#state.deps.agents.nameOf(previous) ?? "") === "" ||
        current.lastSeq !== chat.lastSeq ||
        here.updatedAt !== project.updatedAt ||
        this.#state.deps.agents.require(next).updatedAt !== agent.updatedAt
      ) {
        throw new Refusal(
          "leader_changed",
          "The chat changed. Select the agent again.",
        );
      }
      this.#state.access.recipients.addressableIn(here, next);
      this.requireIdleProjectChat(id);
    };
    check();
    if (previous === next) {
      return;
    }
    this.#state.deps.projects.requireEffectivePrimary(project);
    const location = await this.#context.location(
      project,
      effectiveDirectoriesOf(project),
      true,
      agent,
    );
    try {
      await this.#state.deps.sessions.prepareHandoff(
        this.#context.snapshot(agent, {
          ...chat,
          ownContext: true,
          stewardId: next,
        }),
        id,
        `${agent.name} · ${chat.name}`,
        location.cwd,
        location.additionalDirectories,
        (sessionId) => {
          check();
          this.#state.deps.store.transaction(() => {
            this.#state.deps.conversations.switchProjectAgent(id, next);
            this.#state.deps.conversations.attachSession(id, next, sessionId);
            this.#state.deps.timeline.system(
              id,
              `${this.#state.deps.agents.nameOf(previous) ?? previous} → ${agent.name}`,
              {
                event: "agent_switched",
                previousAgentId: previous,
                agentId: next,
              },
            );
          });
        },
      );
    } catch (error) {
      if (error instanceof Unavailable) {
        throw new Refusal("unavailable", error.message);
      }
      throw error;
    }
  }

  /**
   * Name the steward. A chat of several picks one of its members, or none at all: only the seat
   * changes hands, and the members go on as they are. A bot's seat is one agent, so naming
   * someone else stops what the agent in it is saying and puts the new one in that seat; its seat
   * is never cleared, since nobody else would answer.
   */
  async appoint(
    conversationId: string,
    agentId: string | null,
    mode: "interrupt" | "idleOnly" = "interrupt",
    changed?: () => void,
  ): Promise<ConversationRecord> {
    const conversation = this.#state.deps.conversations.require(conversationId);
    const project = this.#state.deps.projects.require(conversation.projectId);
    const policy = describeConversation(conversation, project);
    // Legacy setSteward cannot check which recipient the caller saw.
    if (policy.scope === "project") {
      throw new Refusal(
        "leader_is_project_wide",
        "Every chat of this project has the agent it was made with. The project's default is set in its settings.",
      );
    }
    // A seat of one, handed to an agent who is not in it: the bot changes agent, and the session
    // the one leaving held there goes with it.
    const replacing =
      agentId !== null &&
      (policy.workspace.kind === "task_workspace" ||
        this.#state.deps.conversations.directChat(conversationId)) &&
      this.#state.deps.conversations.participant(conversationId, agentId) ===
        undefined;
    let nextProject: ProjectRecord | undefined = undefined;
    if (replacing) {
      const next = agentId;
      if (this.#state.deps.agents.get(next) === undefined) {
        throw new Refusal("unknown_agent", `no agent is ${next}`, {
          id: next,
        });
      }
      // Unbound (`agent_home`) free chats migrate to the incoming agent's own `agent_home`.
      // Task-workspace free chats stay bound to their task's project and workspace directory.
      if (policy.migratesAgentHome && next !== project.ownerAgentId) {
        nextProject = this.#state.deps.agents.ensureHome(next);
      }
      if (mode === "idleOnly") {
        // No await between checking the binding, checking the lane and replacing the participant.
        if (
          this.#state.clearing.has(conversationId) ||
          this.#state.deps.timeline.active(conversationId).length > 0 ||
          this.#state.chatTurns.has(conversationId)
        ) {
          throw new Refusal(
            "leader_busy",
            "Wait for the Leader to finish replying before switching.",
          );
        }
      } else {
        for (const member of this.#state.deps.conversations.participants(
          conversationId,
        )) {
          await this.#history.halt(conversationId, member.agentId);
        }
        while (this.#state.clearing.has(conversationId)) {
          await this.#state.clearing.get(conversationId);
        }
      }
    }
    if (replacing) {
      await this.#history.whileClearing(conversationId, async () => {
        this.#state.deps.store.transaction(() => {
          this.#state.deps.conversations.setSteward(conversationId, agentId, {
            agentOf: (id) => this.#state.deps.agents.get(id),
            project,
            ...(nextProject === undefined ? {} : { nextProject }),
          });
          changed?.();
        });
        // The agent who left still holds a session. Drop it. The next wake is given every
        // message (`messageHandoff`): that session has none of them.
        await this.#state.deps.sessions.clearConversation(conversationId);
      });
    } else {
      this.#state.deps.store.transaction(() => {
        this.#state.deps.conversations.setSteward(conversationId, agentId, {
          agentOf: (id) => this.#state.deps.agents.get(id),
          project,
          ...(nextProject === undefined ? {} : { nextProject }),
        });
        changed?.();
      });
    }
    return this.#state.deps.conversations.require(conversationId);
  }
}

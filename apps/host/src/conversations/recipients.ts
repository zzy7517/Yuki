import { mentionedMembers } from "@yuki/client-contracts/composer-target";
import { routeMessage } from "@yuki/client-contracts/routing";
import { agentOtherMachine, type ProjectRecord } from "../projects";
import { offline } from "../ssh/runtimes";
import { Refusal } from "@yuki/host-core/wire";
import type { EngineDeps } from "./dependencies";
import type { ConversationSchedule } from "./execution";
import { describeConversation, directRecipient } from "./scope";
import type { ConversationRecord, Conversations, MessageRecord } from "./store";

/** Resolve every recipient before a send reserves input or a rewind stops any turn. */
export class ConversationRecipients {
  constructor(
    private readonly deps: Pick<
      EngineDeps,
      "agents" | "projects" | "globalLeader" | "machines" | "swarmLocation"
    >,
    private readonly conversations: Pick<Conversations, "participants">,
  ) {}

  route(
    conversation: ConversationRecord,
    scheduler: ConversationSchedule | undefined,
    draft: boolean,
    input: {
      expectedAgentId?: string | undefined;
      mentions?: readonly string[] | undefined;
    },
  ): { targets: string[]; named: string[] } {
    const project = this.deps.projects.get(conversation.projectId);
    const policy = describeConversation(conversation, project);
    const inProject =
      conversation.swarmId === undefined &&
      scheduler === undefined &&
      project !== undefined &&
      policy.scope === "project";
    const recipient = conversation.stewardId ?? conversation.directAgentId;
    const members =
      draft && recipient !== undefined && recipient !== ""
        ? [recipient]
        : this.conversations
            .participants(conversation.id)
            .map((one) => one.agentId);
    if (
      input.expectedAgentId !== undefined &&
      ((inProject &&
        conversation.directAgentId !== undefined &&
        conversation.directAgentId !== "" &&
        input.expectedAgentId !== directRecipient(conversation)) ||
        (scheduler && input.expectedAgentId !== conversation.stewardId))
    ) {
      throw new Refusal(
        "leader_changed",
        "The recipient changed. Check the agent and send again.",
      );
    }
    return inProject
      ? this.#routeInProject(conversation, project, input.mentions)
      : this.#routeFree(conversation, scheduler, members, input.mentions);
  }

  rewind(
    conversation: ConversationRecord,
    message: MessageRecord,
    text: string,
  ): { targets: string[]; named: string[] } {
    const members = this.conversations
      .participants(conversation.id)
      .map((one) => one.agentId);
    // The old row's mentions named the previous wording. A new wording names who it names.
    const mentions =
      text === message.text
        ? message.mentions
        : mentionedMembers(
            text,
            members.map((id) => ({
              id,
              name: this.deps.agents.get(id)?.name ?? id,
            })),
          );
    const project = this.deps.projects.get(conversation.projectId);
    const inProject =
      conversation.swarmId === undefined &&
      project !== undefined &&
      describeConversation(conversation, project).scope === "project";
    const routing = inProject
      ? this.#routeInProject(conversation, project, mentions)
      : routeMessage(conversation.kind, {
          members,
          mentions,
          steward: conversation.stewardId,
        });
    if (!inProject) {
      for (const id of routing.targets) this.deps.agents.require(id);
    }
    return routing;
  }

  /**
   * A conversation in a project on an SSH host wakes agents there: while the host is not linked,
   * nothing can be asked of it, and the message is not written (`machine_offline`). Asked before
   * anything is written or changed on the conversation, its two ways of waking agents being a
   * message and a rewind.
   */
  wakeThere(conversation: ConversationRecord): void {
    if (
      conversation.swarmId !== undefined &&
      !this.deps.swarmLocation?.(conversation.id)
    ) {
      throw new Refusal(
        "swarm_inactive",
        "This worker no longer has an active workspace.",
      );
    }
    const machines = this.deps.machines;
    if (machines === undefined) {
      return;
    }
    const project = this.deps.projects.get(conversation.projectId);
    if (project === undefined) {
      return;
    }
    const recipient =
      conversation.directAgentId !== undefined &&
      conversation.directAgentId !== "" &&
      conversation.main
        ? directRecipient(conversation)
        : null;
    const target =
      recipient !== null && recipient !== ""
        ? this.deps.agents.get(recipient)
        : undefined;
    const machineId = target
      ? (target.machineId ?? machines.primaryId)
      : (project.machineId ?? machines.primaryId);
    if (machineId !== machines.primaryId && !machines.online(machineId)) {
      throw offline(machineId);
    }
  }

  /** The agents a project's chats may name: those that run on the project's machine, as `addressableIn` allows. */
  whoWorksIn(project: ProjectRecord): { id: string; name: string }[] {
    const machines = this.deps.machines;
    return this.deps.agents
      .list()
      .filter((one) => {
        if (machines === undefined) {
          return true;
        }
        const m = one.machineId ?? machines.primaryId;
        if (project.mode === "git") {
          return project.checkouts.some((c) => c.machineId === m);
        }
        return m === project.machineId;
      })
      .map((one) => ({ id: one.id, name: one.name }));
  }

  /**
   * Whether an agent can be written to in a project's chat: it is there (`unknown_mention`) and
   * it runs on the project's machine (`agent_other_machine`), which, on an SSH host, is linked
   * (`machine_offline`) — a machine that is away is for a moment, a binding that is wrong is
   * for someone to fix. Nothing here adds anyone to the chat.
   */
  addressableIn(project: ProjectRecord, agentId: string): void {
    const agent = this.deps.agents.get(agentId);
    if (agent === undefined) {
      throw new Refusal("unknown_mention", `no agent is ${agentId}`, {
        agentId,
      });
    }
    const machines = this.deps.machines;
    if (machines === undefined) {
      return;
    }
    const machineId = agent.machineId ?? machines.primaryId;
    if (project.mode === "git") {
      if (machineId !== machines.primaryId && !machines.online(machineId)) {
        throw offline(machineId);
      }
      return;
    }
    if (machineId !== project.machineId) {
      throw agentOtherMachine(agent, project.machineId);
    }
    if (
      project.machineId !== machines.primaryId &&
      !machines.online(project.machineId)
    ) {
      throw offline(project.machineId);
    }
  }

  /**
   * A direct chat has exactly one recipient. Historical topics address agents by id.
   * Any invalid recipient refuses the message.
   */
  #routeInProject(
    conversation: ConversationRecord,
    project: ProjectRecord,
    mentions: readonly string[] | undefined,
  ): { targets: string[]; named: string[] } {
    const named = [...new Set(mentions ?? [])].filter((id) => id !== "");
    if (conversation.directAgentId !== undefined) {
      const target = directRecipient(conversation);
      if (
        target === null ||
        target === "" ||
        this.deps.agents.get(target) === undefined
      ) {
        throw new Refusal(
          "unknown_agent",
          "This chat’s agent is gone.",
          ...(target !== null && target !== "" ? [{ id: target }] : []),
        );
      }
      const other = named.find((id) => id !== target);
      if (other !== undefined && other !== "") {
        throw new Refusal(
          "not_addressable_here",
          "This conversation has one recipient.",
          { agentId: other },
        );
      }
      // Historical main chats of the Leader version could target the home Leader across machines;
      // no other direct recipient can cross a machine boundary.
      if (
        !conversation.main ||
        this.deps.globalLeader?.()?.agentId !== target
      ) {
        this.addressableIn(project, target);
      }
      return { targets: [target], named };
    }
    if (named.length > 0) {
      for (const id of named) {
        this.addressableIn(project, id);
      }
      return { targets: named, named };
    }
    if (
      conversation.ownContext &&
      conversation.stewardId !== null &&
      this.deps.agents.get(conversation.stewardId) !== undefined
    ) {
      this.addressableIn(project, conversation.stewardId);
      return { targets: [conversation.stewardId], named: [] };
    }
    throw new Refusal(
      "leader_required",
      `${project.name} has no bound agent in this topic: name one with @ to write here.`,
      { projectId: project.id },
    );
  }

  /**
   * Who a message in a free chat wakes, or in an execution chat: as it was. A free chat is with
   * one agent, and naming anyone else there is refused rather than ignored.
   */
  #routeFree(
    conversation: ConversationRecord,
    scheduler: ConversationSchedule | undefined,
    members: readonly string[],
    mentions: readonly string[] | undefined,
  ): { targets: string[]; named: string[] } {
    const asked = [...new Set(mentions ?? [])].filter((id) => id !== "");
    const routing = routeMessage(conversation.kind, {
      members,
      mentions: scheduler?.mentions(asked) ?? asked,
      steward: conversation.stewardId,
    });
    if (scheduler === undefined) {
      for (const id of asked) {
        if (!members.includes(id))
          throw new Refusal(
            "not_addressable_here",
            `${id} cannot be written to in this chat`,
            { agentId: id },
          );
      }
      for (const id of routing.targets) {
        if (this.deps.agents.get(id) === undefined)
          throw new Refusal("unknown_agent", "This chat’s agent is gone.", {
            id,
          });
      }
    }
    return routing;
  }
}

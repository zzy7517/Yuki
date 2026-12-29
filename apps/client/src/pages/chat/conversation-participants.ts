import type { AddressableAgent } from "./composer-recipients";
import { hasProjectChats } from "../../services/project-chats";
import type { GlobalLeaderView } from "@yuki/client-contracts";
import { computed, signal, type Signal } from "nsh";
import type { ComposerBlock } from "./composer";
import type { TaskRoleContext } from "./task-role";
import type { AgentPicker } from "./members";
import { projectRecipients } from "../../services/conversation-kind";
import type { ConversationSession } from "./conversation-session";

export interface ConversationParticipants {
  invite: Signal<boolean>;
  removing: Signal<string | undefined>;
  member: Signal<{ id: string; session: string } | undefined>;
  memberSteps: Signal<string>;
  model: Signal<string>;
  composerBlock: () => ComposerBlock | undefined;
  agentPicker: () => AgentPicker | undefined;
  taskContext: () => TaskRoleContext | undefined;
  addressable: () => AddressableAgent[] | undefined;
}

/** Keep the picker, participant dialogs and task role in sync with host capabilities. */
export function createConversationParticipants(
  session: ConversationSession,
): ConversationParticipants {
  const {
    host,
    props,
    project,
    door,
    directAgent,
    state: { capabilities, archived, info, summary, members, messages },
  } = session;
  const invite = signal(false);
  const removing = signal<string | undefined>();
  const member = signal<{ id: string; session: string }>();
  const memberSteps = signal("");
  const model = signal("");
  function composerBlock(): ComposerBlock | undefined {
    if (archived()) {
      return {
        reason: "archived",
        resolve: () => {
          void host.action(async () => {
            await host.optimistic(props.id, { archived: false }, async () => {
              await host.call("conversations", "update", {
                conversationId: props.id,
                archived: false,
              });
            });
          });
        },
      };
    }
    // Older hosts require a member before a chat can receive a message.
    if (
      (info() ?? summary()) !== undefined &&
      members().length === 0 &&
      !hasProjectChats(host)
    ) {
      return {
        reason: "empty",
        resolve: () => {
          invite.set(true);
        },
      };
    }
    return undefined;
  }
  const agentPicker = computed((): AgentPicker | undefined => {
    if (props.access?.kind === "swarmWorker") {
      return undefined;
    }
    if (props.access?.kind === "task") {
      const taskProject = project();
      return {
        kind: "task",
        project: taskProject,
        allowSwitch:
          taskProject?.kind === "project" &&
          host.can("conversations.switchTaskAgent") &&
          props.taskSession?.executionMode?.() !== "swarm",
      };
    }
    if (props.access?.kind === "temp") {
      // Prompt shortcuts still need the pinned machine when switching is unavailable.
      return {
        kind: "temp",
        machineId:
          (props.access.machineId ?? "") ||
          (project()?.machineId ?? "") ||
          host.primaryId(),
        allowSwitch: capabilities().chooseAgent,
      };
    }
    if (!capabilities().chooseAgent) {
      return undefined;
    }
    if ((directAgent() ?? "") !== "") {
      return host.can("conversations.switchProjectAgent")
        ? { kind: "project" }
        : undefined;
    }
    if (door()) {
      return host.can("conversations.switchGlobalLeader")
        ? { kind: "leader" }
        : undefined;
    }
    return hasProjectChats(host) || messages().length === 0
      ? { kind: "chat" }
      : undefined;
  });
  const taskContext = computed((): TaskRoleContext | undefined => {
    if (
      !props.access ||
      props.access.kind === "temp" ||
      props.access.kind === "swarmWorker"
    ) {
      return undefined;
    }
    const globalLeader = host.section<GlobalLeaderView | null>(
      "conversations",
      "globalLeader",
    );
    const leaderIds = [globalLeader?.agentId].filter(
      (id): id is string => typeof id === "string" && id.length > 0,
    );
    return {
      isTask: true,
      executorId:
        members().at(0)?.agentId ??
        info()?.stewardId ??
        summary()?.stewardId ??
        null,
      leaderIds: [...new Set(leaderIds)],
    };
  });
  /** Every agent that can be named here (a project's chat on this host): those on the project's
   * machine, each with the other topic of the project it works in just now, if it does. */
  const addressable = computed((): AddressableAgent[] | undefined => {
    const one = project();
    if (!one || !hasProjectChats(host) || !capabilities().group) {
      return undefined;
    }
    return projectRecipients(host, one, props.id);
  });
  return {
    invite,
    removing,
    member,
    memberSteps,
    model,
    composerBlock,
    agentPicker,
    taskContext,
    addressable,
  };
}

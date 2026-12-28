import {
  type TaskMessageRole,
  taskRoleLabel,
  resolveTaskMessageRole,
  senderWithRole,
  type TaskRoleContext,
} from "../task-role";
import { computed, type JSX, View } from "nsh";
import type { AvatarActivity } from "../../../components/bloub";
import { AgentFace } from "../../../components/agent-face";
import { avatar, row, Label, weight, colors } from "../../../ui";
import { uiText } from "../../../i18n";
import { leaderDisplay } from "../../../services/leader";
import { faceColor } from "../../../components/face-color";
import type { LeaderProfile, MessageView } from "@yuki/client-contracts";
import { useHost } from "../../../services/host";

export function SenderIdentity(props: {
  agentId: string;
  activity?: AvatarActivity;
  name: () => string;
  seed?: () => string | undefined;
  role?: () => TaskMessageRole | undefined;
  color?: () => string | undefined;
}): JSX.Element {
  const roleText = (): string | undefined => taskRoleLabel(props.role?.());
  const color = (): string | undefined => {
    const value = props.color?.();
    return value === "" ? undefined : value;
  };
  return (
    <>
      <AgentFace
        id={props.agentId}
        seed={props.seed?.()}
        activity={props.activity}
        size={avatar.sm}
      />
      <View style={{ ...row, flexShrink: 1, minWidth: 0 }}>
        <Label
          variant="small"
          weight={weight.medium}
          lines={1}
          style={{
            flexShrink: 1,
            minWidth: 0,
            color: color(),
          }}
        >
          {props.name()}
        </Label>
        <If when={roleText()}>
          {(label) => (
            <View testID="sender-role" style={{ flexShrink: 0 }}>
              <Label variant="caption" tone="muted" lines={1}>
                {`${uiText("stepSeparator")}${label()}`}
              </Label>
            </View>
          )}
        </If>
      </View>
    </>
  );
}

export interface MessageSender {
  name: () => string;
  seed: () => string;
  role: () => TaskMessageRole | undefined;
  color: () => string;
  accessibleName: () => string;
}

/** Replies, progress and steered messages share role resolution and the same visible and spoken identity. */
export function createMessageSender(
  read: () => MessageView,
  contextOf: () => TaskRoleContext | undefined,
  mode: "reply" | "progress" | "steered" = "reply",
): MessageSender {
  const host = useHost();
  const c = colors();
  const role = computed(() =>
    resolveTaskMessageRole(read(), contextOf(), {
      progress: mode === "progress",
      steered: mode === "steered",
    }),
  );
  const identity = computed((): LeaderProfile => {
    const message = read();
    const custom = message.data.senderName;
    if (typeof custom === "string" && custom.trim() !== "") {
      return { name: custom.trim(), avatarSeed: "" };
    }
    const door = host.section("conversations", "globalLeader");
    const global = door?.conversationId === message.conversationId;
    const runtimeLeader =
      mode === "reply" &&
      !contextOf() &&
      host.agent(message.agentId)?.runtimeOnly === true &&
      (global || host.conversation(message.conversationId)?.isMain === true);
    const name = runtimeLeader
      ? uiText("leader")
      : (host.agentDisplay(message.agentId)?.name ??
        (mode !== "progress" && message.author === "captain"
          ? "Captain"
          : uiText("agent")));
    // An explicit executor role wins even when the agent is also the global Leader.
    const leader =
      role() === "leader" ||
      (role() === undefined && global && door.agentId === message.agentId);
    return message.author === "agent" && leader
      ? leaderDisplay(host, name)
      : { name, avatarSeed: "" };
  });
  const color = (): string =>
    faceColor(
      host.agentDisplay(read().agentId)?.avatarSeed ??
        read().agentId ??
        "agent",
      c().canvas,
    );
  return {
    name: () => identity().name,
    seed: () => identity().avatarSeed,
    role,
    color,
    accessibleName: () => senderWithRole(identity().name, role()),
  };
}

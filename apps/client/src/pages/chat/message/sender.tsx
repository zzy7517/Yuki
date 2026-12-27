import {
  type TaskMessageRole,
  taskRoleLabel,
  resolveTaskMessageRole,
  senderWithRole,
  type TaskRoleContext,
} from "../task-role";
import { type JSX, View } from "nsh";
import { AgentFace } from "../../../components/agent-face";
import { avatar, row, Label, weight, colors } from "../../../ui";
import { uiText } from "../../../i18n";
import type { MessageState } from "./state";
import { faceColor } from "../../../components/face-color";
import type { MessageView } from "@yuki/client-contracts";
import { useHost } from "../../../services/host";

export function SenderIdentity(props: {
  agentId: string;
  name: () => string;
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
      <AgentFace id={props.agentId} size={avatar.sm} />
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
  replyName: () => string;
  replyRole: () => TaskMessageRole | undefined;
  accessibleReplyName: () => string;
  nameColor: () => string;
}
export function createMessageSender(state: MessageState): MessageSender {
  const { props, item, host, c } = state;

  const replyName = (): string => {
    const customSender = item().data.senderName;
    if (typeof customSender === "string" && customSender.trim()) {
      return customSender.trim();
    }
    const config = host.agent(item().agentId);
    if (config?.runtimeOnly === true && !props.taskContext) {
      const chat = host.conversation(item().conversationId);
      if (
        chat?.isMain === true ||
        host.section<{ conversationId: string } | null>(
          "conversations",
          "globalLeader",
        )?.conversationId === item().conversationId
      ) {
        return uiText("leader");
      }
    }
    return (
      host.agentDisplay(item().agentId)?.name ??
      (item().author === "captain" ? "Captain" : uiText("agent"))
    );
  };
  const replyRole = (): TaskMessageRole | undefined =>
    resolveTaskMessageRole(item(), props.taskContext);
  const accessibleReplyName = (): string =>
    senderWithRole(replyName(), replyRole());
  /** The member's name in the hue of its face (components/face-color.ts). */
  const nameColor = (): string =>
    faceColor(
      host.agentDisplay(item().agentId)?.avatarSeed ??
        item().agentId ??
        "agent",
      c().canvas,
    );
  return { replyName, replyRole, accessibleReplyName, nameColor };
}

export function createInsertSender(
  read: () => MessageView,
  contextOf: () => TaskRoleContext | undefined,
  mode: "progress" | "steered",
): {
  senderName: () => string;
  senderRole: () => TaskMessageRole | undefined;
  senderColor: () => string;
  accessibleSender: () => string;
} {
  const host = useHost();
  const c = colors();
  const senderName = (): string => {
    const name = host.agentDisplay(read().agentId)?.name;
    if (name !== undefined) {
      return name;
    }
    return mode === "steered" && read().author === "captain"
      ? "Captain"
      : uiText("agent");
  };
  const senderRole = (): TaskMessageRole | undefined =>
    resolveTaskMessageRole(read(), contextOf(), {
      progress: mode === "progress",
      steered: mode === "steered",
    });
  const senderColor = (): string =>
    faceColor(
      host.agentDisplay(read().agentId)?.avatarSeed ??
        read().agentId ??
        "agent",
      c().canvas,
    );
  const accessibleSender = (): string =>
    senderWithRole(senderName(), senderRole());
  return { senderName, senderRole, senderColor, accessibleSender };
}

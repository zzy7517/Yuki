import {
  colors,
  focusRing,
  Label,
  row,
  hint,
  hoverFade,
  avatar,
  control,
  radius,
  space,
} from "../../ui";
import { hasProjectChats } from "../../services/project-chats";
import { type JSX, signal, View } from "nsh";
import { AgentFace } from "../../components/agent-face";
import { canHover } from "../../ui/pointer";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { StewardMenu } from "./members";
import type { ConversationViewProps } from "./conversation-controller";

const phoneLeaderMaxWidth = "40%";

/**
 * The agent a message that names nobody goes to, at the head of a project's historical topic:
 * the project's configured agent. Not a menu: it is changed in the project's settings, which a
 * press opens where the page has the way there.
 */
function LeaderSeat(props: {
  phone: boolean;
  id: string | null;
  onChange?: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const hovered = signal(false);
  const name = (): string =>
    props.id !== null && props.id !== ""
      ? (host.agentDisplay(props.id)?.name ?? uiText("taskDeletedAgent"))
      : uiText("projectAgent");
  return (
    <View
      role={props.onChange ? "button" : undefined}
      accessibilityLabel={`${uiText("projectAgent")}: ${name()}`}
      accessibilityState={{ disabled: !props.onChange }}
      tooltip={hint(
        uiText(props.onChange ? "projectAgentInSettings" : "projectAgent"),
        c,
      )}
      onMouseEnter={() => {
        hovered.set(Boolean(props.onChange) && canHover);
      }}
      onMouseLeave={() => {
        hovered.set(false);
      }}
      hoverStyle={
        props.onChange && canHover
          ? { borderColor: c().border, backgroundColor: c().selectedSoft }
          : undefined
      }
      focusVisibleStyle={props.onChange ? focusRing(c()) : undefined}
      onPress={props.onChange}
      style={{
        ...row,
        height: props.phone ? control.touch : control.sm,
        gap: space[4],
        paddingHorizontal: space[8],
        borderWidth: 1,
        borderRadius: radius.md,
        borderColor: hovered() ? c().border : "transparent",
        backgroundColor: hovered() ? c().selectedSoft : "transparent",
        maxWidth: props.phone ? phoneLeaderMaxWidth : undefined,
        flexShrink: props.phone ? 0 : 1,
        minWidth: 0,
        cursor: props.onChange ? "pointer" : "default",
        ...hoverFade(),
      }}
    >
      <If when={props.id}>
        {(id) => <AgentFace id={id()} size={avatar.sm} />}
      </If>
      <Label
        variant="small"
        tone={hovered() ? "ink" : "muted"}
        lines={1}
        style={{ flexShrink: 1 }}
      >
        {name()}
      </Label>
      <If when={Boolean(props.id) && !props.phone}>
        <Label variant="caption" tone="muted" lines={1}>
          {uiText("projectAgent")}
        </Label>
      </If>
    </View>
  );
}

export function ConversationMemberControls(
  view: ConversationViewProps,
): JSX.Element {
  const {
    host,
    props,
    group,
    projectChat,
    phone,
    manageProject,
    state: { members, leaderId, historical, capabilities },
  } = view.chat.session;
  return (
    <>
      {/* Older hosts keep the steward in the header. */}
      <If when={!hasProjectChats(host) && group()}>
        <StewardMenu
          appearance="seat"
          picker={{ kind: "chat" }}
          conversationId={props.id}
          members={members()}
          current={leaderId()}
        />
      </If>
      <If
        when={
          !historical() &&
          group() &&
          projectChat() &&
          !capabilities().chooseAgent
        }
      >
        <LeaderSeat
          phone={phone()}
          id={leaderId()}
          onChange={manageProject()}
        />
      </If>
      {/* The faces of a chat of several (an older host's groups): this host's version names
    the recipient in the seat, and who took part is in the panel. */}
      <If when={!hasProjectChats(host) && !phone() && members().length > 1}>
        <View style={{ ...row, gap: space[8], marginLeft: space[4] }}>
          <Each of={members()} key={(entry) => entry.agentId}>
            {(entry) => <AgentFace id={entry().agentId} size={avatar.sm} />}
          </Each>
        </View>
      </If>
    </>
  );
}

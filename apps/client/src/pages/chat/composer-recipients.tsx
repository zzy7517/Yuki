import { corner, Skin } from "../../components/window-style";
import type { ConversationResults } from "@eta/client-contracts";
import { Scroll, signal, View } from "nsh";
import { Button, colors, Icon, Label, row } from "../../components";
import { AgentFace } from "../../components/agent-face";
import { hint } from "../../components/controls";
import { shownWhile } from "../../components/pending";
import { Spinner } from "../../components/spinner";
import { StatusDot } from "../../components/status-dot";
import { avatar, control, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { openChat } from "../../services/chat-opener";
import { useHost } from "../../services/host";
import type { AddressableAgent } from "./composer";

function StopMemberReply(props: {
  conversationId: string;
  messageId: string;
  name: string;
}) {
  const skin = Skin();
  const host = useHost();
  const c = colors();
  const pending = signal(false);
  const waiting = shownWhile(pending);
  // This component is keyed by the reply. A late press belongs to that same row.
  const target = {
    conversationId: props.conversationId,
    messageId: props.messageId,
  };
  async function stop(): Promise<void> {
    if (pending()) {
      return;
    }
    pending.set(true);
    const result = await host.action(() =>
      host.call<ConversationResults["stop"]>("conversations", "stop", target),
    );
    if (result === undefined) {
      pending.set(false);
    }
  }
  return (
    <View
      role="button"
      accessibilityLabel={uiText("stopMember", { name: props.name })}
      accessibilityState={{ disabled: pending(), busy: pending() }}
      onPress={() => void stop()}
      hoverStyle={{ backgroundColor: c().selected }}
      style={{
        ...row,
        justifyContent: "center",
        width: control.sm,
        height: control.sm,
        borderWidth: 1,
        borderColor: c().strong,
        borderRadius: corner(skin(), "sm"),
        backgroundColor: c().canvas,
        cursor: "pointer",
      }}
    >
      <If when={waiting()} else={<Icon name="stop" size={icon.sm} />}>
        <Spinner size={icon.sm} />
      </If>
    </View>
  );
}

export function ComposerRecipients(props: {
  phone: boolean;
  tablet: boolean;
  /** Who `@` can name in this chat, the Leader among them. */
  agents: AddressableAgent[];
  /** The Leader: the recipient while nobody else is named. */
  leader?: string | null;
  occupied?:
    | { name: string; chat: string; topic?: string | undefined }
    | undefined;
  unavailable?: boolean;
  /** "Everyone" (every agent of the chat) is a choice; it is not where anyone can be named. */
  everyone?: boolean;
  mentions: string[] | null;
  recipients: string[];
  /** The agents whose reply is running in this chat, with the reply to stop. */
  running: { id: string; activeReplyId?: string | undefined }[];
  names: string;
  /** Busy recipients a new message would join (steer), by name. */
  waitsFor: string;
  onChangeMentions: (mentions: string[] | null) => void;
  onToggleRecipient: (agentId: string) => void;
  conversationId: string;
}) {
  const skin = Skin();
  const c = colors();
  const expanded = signal(false);
  const collapsed = (): boolean =>
    props.tablet && props.agents.length > 3 && !expanded();
  // With no scrollbar, a right-edge fade says the row goes on: it shows
  // while chips are hidden past the right edge.
  const viewport = signal(0);
  const content = signal(0);
  const offset = signal(0);
  const more = (): boolean => content() - offset() - viewport() > 1;
  const everyone = (): boolean =>
    props.everyone === true && props.mentions?.length === props.agents.length;
  const waiting = (): boolean | undefined =>
    !!props.waitsFor || !!props.occupied || props.unavailable;
  const defaultRecipient = (): boolean =>
    props.recipients.length === 1 && props.recipients[0] === props.leader;
  const status = (): string => {
    if (props.unavailable) {
      return uiText("chooseWhoShouldReply");
    }
    if (props.occupied) {
      const { name, chat } = props.occupied;
      return chat
        ? uiText("recipientBusyLine", { name, chat })
        : uiText("agentBusyOneTitle", { names: name });
    }
    if (props.waitsFor) {
      return uiText("waitsUntilFinishes", { names: props.waitsFor });
    }
    if (!props.names) {
      return uiText("chooseWhoShouldReply");
    }
    if (!props.everyone) {
      return uiText("sendingTo", { names: props.names });
    }
    return uiText(
      props.recipients.length > 1 ? "recipientsReply" : "recipientReplies",
      { names: props.names },
    );
  };
  const chipHeight = (): 28 | 44 => (props.phone ? control.touch : control.md);
  const runningIn = (
    id: string,
  ): { id: string; activeReplyId?: string | undefined } | undefined =>
    props.running.find((entry) => entry.id === id);
  return (
    <View
      style={{
        flexDirection: props.phone ? "column-reverse" : "row",
        alignItems: props.phone ? "stretch" : "center",
        justifyContent: "space-between",
        gap: space[4],
      }}
    >
      <View
        style={{
          minWidth: 0,
          flex: props.phone ? undefined : 1,
          height: chipHeight(),
        }}
      >
        <Scroll
          horizontal
          scrollbar={false}
          style={{ flex: 1 }}
          scrollEventThrottle={16}
          onLayout={(event) => viewport.set(event.bounds.size.width)}
          onScroll={(event) => offset.set(event.offset.x)}
        >
          <View
            style={{ ...row, gap: space[4] }}
            onLayout={(event) => content.set(event.bounds.size.width)}
          >
            <If when={props.everyone}>
              <View
                role="button"
                accessibilityLabel={uiText("everyone")}
                accessibilityState={{ selected: everyone() }}
                onPress={() =>
                  props.onChangeMentions(
                    everyone() ? null : props.agents.map((agent) => agent.id),
                  )
                }
                hoverStyle={{ backgroundColor: c().selected }}
                style={{
                  ...row,
                  height: chipHeight(),
                  gap: space[4],
                  paddingLeft: space[8],
                  paddingRight: space[12],
                  flexShrink: 0,
                  borderWidth: 1,
                  borderColor: c().border,
                  // A chip here is a control's box (DESIGN §7), its tick box a checkbox's.
                  borderRadius: corner(skin(), "md"),
                  cursor: "pointer",
                }}
              >
                <View
                  style={{
                    ...row,
                    justifyContent: "center",
                    width: icon.md,
                    height: icon.md,
                    borderWidth: 1,
                    borderColor: c().strong,
                    borderRadius: corner(skin(), "sm"),
                    backgroundColor: c().canvas,
                  }}
                >
                  <If when={everyone()}>
                    <Icon name="check" size={icon.sm} />
                  </If>
                </View>
                <Label variant="small" tone="mutedInk">
                  {uiText("everyone")}
                </Label>
              </View>
            </If>
            <Each
              of={collapsed() ? props.agents.slice(0, 3) : props.agents}
              key={(agent) => agent.id}
            >
              {(agent) => {
                const id = (): string => agent().id;
                const selected = (): boolean => props.recipients.includes(id());
                const running = (): boolean => !!runningIn(id());
                const name = (): string => agent().name || uiText("agent");
                // Keep the name visible. The tooltip and the picker give the full location.
                const busyIn = (): string | undefined => agent().busyIn;
                // The chip keeps only its border; the button fills it, padding inside, so its
                // hover reaches the border, and the chip's corner cuts it. A running reply's
                // stop button sits beside the button, past its right padding (the old gap),
                // with its own hover.
                return (
                  <View
                    style={{
                      ...row,
                      height: chipHeight(),
                      paddingRight: running() ? space[4] : 0,
                      flexShrink: 0,
                      borderWidth: 1,
                      borderColor: selected() ? c().ink : c().border,
                      borderRadius: corner(skin(), "md"),
                      overflow: "hidden",
                      backgroundColor: selected()
                        ? c().selected
                        : "transparent",
                    }}
                  >
                    <View
                      role="button"
                      accessibilityLabel={
                        busyIn()
                          ? `${name()} ${uiText("busyElsewhere", { chat: busyIn() })}`
                          : name()
                      }
                      tooltip={
                        busyIn()
                          ? hint(uiText("busyElsewhere", { chat: busyIn() }), c)
                          : undefined
                      }
                      accessibilityState={{ selected: selected() }}
                      onPress={() => props.onToggleRecipient(id())}
                      hoverStyle={{ backgroundColor: c().selected }}
                      style={{
                        ...row,
                        gap: space[4],
                        alignSelf: "stretch",
                        paddingLeft: space[8],
                        paddingRight: running()
                          ? space[8]
                          : props.phone
                            ? space[8]
                            : space[12],
                        cursor: "pointer",
                      }}
                    >
                      <AgentFace id={id()} size={avatar.sm} />
                      <Label
                        variant="small"
                        lines={1}
                        tone={
                          selected() ? "ink" : busyIn() ? "muted" : "mutedInk"
                        }
                        weight={selected() ? weight.strong : weight.regular}
                      >
                        {running()
                          ? uiText("memberWriting", { name: name() })
                          : name()}
                      </Label>
                      <If when={busyIn()}>
                        <Label variant="caption" tone="blue">
                          {uiText("recipientBusy")}
                        </Label>
                      </If>
                      <If when={running()}>
                        <StatusDot running color={c().blue} />
                      </If>
                      <If when={!props.phone && id() === props.leader}>
                        <Label variant="caption" tone="muted">
                          {uiText("leader")}
                        </Label>
                      </If>
                    </View>
                    <If when={runningIn(id())?.activeReplyId}>
                      {(replyId) => (
                        <StopMemberReply
                          conversationId={props.conversationId}
                          messageId={replyId()}
                          name={name()}
                        />
                      )}
                    </If>
                  </View>
                );
              }}
            </Each>
            <If when={collapsed()}>
              <Button
                label={`+${props.agents.length - 3}`}
                size={control.md}
                onPress={() => expanded.set(true)}
              />
            </If>
          </View>
        </Scroll>
        <If when={more()}>
          <View
            style={{
              position: "absolute",
              top: 0,
              right: 0,
              bottom: 0,
              width: space[32],
              pointerEvents: "none",
              backgroundImage: `linear-gradient(90deg, ${c().canvas}00 0%, ${c().canvas} 100%)`,
            }}
          />
        </If>
      </View>
      <If when={waiting() || props.everyone || !defaultRecipient()}>
        <View style={{ ...row, gap: space[4], flexShrink: 1, minWidth: 0 }}>
          <If when={waiting() || props.everyone}>
            <StatusDot color={waiting() ? c().blue : c().green} />
          </If>
          <Label
            style={{ flexShrink: 1, minWidth: 0 }}
            lines={2}
            variant="small"
            tone={waiting() ? "blue" : "mutedInk"}
          >
            {status()}
          </Label>
          <If when={props.occupied?.topic}>
            {(id) => (
              <Button
                size={props.phone ? control.touch : control.sm}
                tone="ghost"
                label={uiText("openTopic")}
                onPress={() => openChat(id())}
              />
            )}
          </If>
        </View>
      </If>
    </View>
  );
}

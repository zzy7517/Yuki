import {
  Button,
  colors,
  Icon,
  Label,
  row,
  StatusDot,
  control,
  icon,
  opacity,
  radius,
  space,
} from "../../ui";
import type { MessageView } from "@yuki/client-contracts";
import type { Delivery, Outgoing } from "./outbox";
import { effect, keymap, signal, View, type JSX } from "nsh";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { DeliveryLine } from "./composer-delivery";
import {
  createHeldQueueController,
  type HeldQueueController,
  type HeldBusyKind,
} from "./composer-outbox-controller";
import { isQueuedMessageEditing } from "./queued-message-edit";

/** More names than this read as a list nobody reads: say "them" instead. */
const MAX_NAMES = 3;

/** How wide the tooltip naming who a held message waits for runs before it wraps. */
const tooltipWidth = 520;
/** Cap the status prefix so the message preview keeps room on phones and narrow panes. */
const queueHeadMaxWidth = { phone: "36%", desktop: "45%" } as const;

/** The agents a held message waits for (`data.woke`), as one phrase. */
function waitingNames(
  message: MessageView,
  nameOf: (agentId: string) => string,
): string {
  const ids = Array.isArray(message.data.woke)
    ? (message.data.woke as string[])
    : [];
  if (ids.length === 0 || ids.length > MAX_NAMES) {
    return uiText("queueThem");
  }
  return ids.map(nameOf).join(uiText("queueSeparator"));
}

/**
 * Compact single-row queue strip above the composer for messages held until the current turn
 * finishes (`queue` mode / all lanes busy), clearly distinguished from immediate `steer` sends.
 *
 * - Clicking pull-back (or pressing `Esc` / `↑` in an empty composer) recalls the latest held
 *   message back into the editor for editing.
 * - With a row focused, `E` pulls back and `Delete` drops.
 */
export function HeldMessages(props: {
  messages: MessageView[];
  conversationId: string;
  /** Put the message's text back above whatever is being typed. */
  onPullBack: (text: string) => void;
  phone: boolean;
  /**
   * The reader's messages on their way that will wait here: every agent they go to was answering
   * as they were sent. After the held ones, until the host's rows take their place.
   */
  sending: Delivery[];
  onRetry: (id: string) => void;
  onEdit: (message: Outgoing) => void;
  onDiscard: (id: string) => void;
  /**
   * One of the queue's buttons has done its work and put nothing in the box: the message was
   * dropped, a lane had taken it already, or the host refused. The keyboard goes back to the
   * box, where a press on the button took it from, so ⏎ goes on sending.
   */
  onSettled: () => void;
  /** Shared queue recall controller when driven alongside empty-composer `Esc`/`↑` pull-back. */
  controller?: HeldQueueController;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const fallbackQueue = createHeldQueueController({
    host,
    conversationId: () => props.conversationId,
    held: () => props.messages,
    onPullBack: (text) => {
      props.onPullBack(text);
    },
    onSettled: () => {
      props.onSettled();
    },
  });
  const queue = (): HeldQueueController => props.controller ?? fallbackQueue;
  const nameOf = (agentId: string): string =>
    host.agent(agentId)?.name ?? agentId;
  const rowHeight = (): 32 | 44 => (props.phone ? control.touch : control.lg);
  const actionSize = (): 24 | 32 => (props.phone ? control.lg : control.sm);

  return (
    <If
      when={props.messages.length || props.sending.length || queue().notice()}
    >
      <View
        role="list"
        testID="composer-held-queue"
        accessibilityLabel={uiText("queueLane")}
        style={{ gap: space[4] }}
      >
        <If when={queue().notice()}>
          <View role="alert" style={{ ...row, gap: space[4] }}>
            <StatusDot color={c().warning} />
            <Label variant="small" tone="warningInk" style={{ flex: 1 }}>
              {queue().notice()}
            </Label>
          </View>
        </If>
        <Each of={props.messages} key={(message) => message.id}>
          {(message, index) => {
            const id = message().id;
            const focused = signal(false);
            const mine = (): HeldBusyKind | undefined => queue().busyKind(id);
            const editing = (): boolean =>
              isQueuedMessageEditing(message(), queue().editingId());
            const inPlace = (): boolean => queue().supportsInPlaceEdit();
            const names = (): string => waitingNames(message(), nameOf);
            effect(() => {
              if (!focused()) {
                return;
              }
              return keymap.bind(
                {
                  e: () => {
                    if (editing()) {
                      queue().focusEditor();
                    } else if (inPlace()) {
                      void queue().startEdit(message());
                    } else {
                      void queue().take(message(), "pull");
                    }
                  },
                  delete: () => {
                    if (!editing()) {
                      void queue().take(message(), "drop");
                    }
                  },
                },
                { when: "always" },
              );
            });
            const detail = (): string =>
              index() === 0
                ? uiText("queueWaitsFor", { names: names() })
                : uiText("queueAfterPrevious");
            const head = (): string => {
              if (editing()) {
                return uiText("queueEditing");
              }
              const kind = mine();
              const doing =
                kind === "pull"
                  ? ` · ${uiText("queuePulling")}`
                  : kind === "drop"
                    ? ` · ${uiText("queueDropping")}`
                    : "";
              return props.phone
                ? `${uiText("queueQueued")}${doing}`
                : `${uiText("queueQueued")} · ${detail()}${doing}`;
            };
            return (
              <View
                testID={editing() ? "queued-row-editing" : undefined}
                focusable
                onFocus={() => {
                  focused.set(true);
                }}
                onBlur={() => {
                  focused.set(false);
                }}
                onPress={
                  editing()
                    ? (): void => {
                        queue().focusEditor();
                      }
                    : undefined
                }
                accessibilityLabel={uiText("queueLabel", {
                  text: message().text,
                })}
                accessibilityState={{ busy: !!mine() }}
                hoverStyle={{ borderColor: c().strong }}
                focusVisibleStyle={{ borderColor: c().blue }}
                style={{
                  ...row,
                  minHeight: rowHeight(),
                  gap: space[8],
                  paddingLeft: space[12],
                  paddingRight: space[4],
                  paddingVertical: space[4],
                  borderWidth: 1,
                  borderRadius: radius.md,
                  borderColor: editing() ? c().strong : c().border,
                  backgroundColor: c().surface,
                  opacity: editing() ? opacity.muted : 1,
                  cursor: editing() ? "pointer" : "default",
                }}
              >
                <Icon
                  name={editing() ? "pencil" : "routines"}
                  size={icon.sm}
                  tone="muted"
                />
                <Label
                  variant="caption"
                  tone={editing() ? "mutedInk" : "muted"}
                  lines={1}
                  style={{
                    flexShrink: 1,
                    maxWidth: props.phone
                      ? queueHeadMaxWidth.phone
                      : queueHeadMaxWidth.desktop,
                  }}
                >
                  {head()}
                </Label>
                <View
                  tooltip={
                    <View
                      style={{
                        maxWidth: tooltipWidth,
                        paddingHorizontal: space[12],
                        paddingVertical: space[8],
                        borderRadius: radius.md,
                        backgroundColor: c().ink,
                      }}
                    >
                      <Label variant="small" tone="canvas">
                        {`${detail()} — ${message().text}`}
                      </Label>
                    </View>
                  }
                  style={{ flex: 1, minWidth: 0 }}
                >
                  <Label variant="small" lines={1}>
                    {message().text}
                  </Label>
                </View>
                <If when={props.messages.length > 1 && !mine() && !editing()}>
                  <Label
                    variant="caption"
                    tone="muted"
                    style={{ flexShrink: 0 }}
                  >
                    {`${index() + 1} / ${props.messages.length}`}
                  </Label>
                </If>
                <If when={!editing()}>
                  <View style={{ ...row, gap: space[2], flexShrink: 0 }}>
                    <Button
                      label={uiText(inPlace() ? "queueEdit" : "queuePullBack")}
                      accessibilityLabel={uiText(
                        inPlace() ? "queueEditLabel" : "queuePullBackLabel",
                        {
                          text: message().text,
                        },
                      )}
                      tooltip={uiText(
                        inPlace() ? "queueEdit" : "queuePullBackShortcut",
                      )}
                      icon={inPlace() ? "pencil" : "return"}
                      iconOnly
                      iconSize={icon.sm}
                      tone="ghost"
                      labelTone="muted"
                      hoverTone="ink"
                      size={actionSize()}
                      disabled={!!mine()}
                      onPress={() => {
                        if (mine()) {
                          return;
                        }
                        if (inPlace()) {
                          void queue().startEdit(message());
                        } else {
                          void queue().take(message(), "pull");
                        }
                      }}
                    />
                    <Button
                      label={uiText("queueDrop")}
                      accessibilityLabel={uiText("queueDropLabel", {
                        text: message().text,
                      })}
                      tooltip={uiText("queueDrop")}
                      icon="close"
                      iconOnly
                      iconSize={icon.sm}
                      tone="ghost"
                      labelTone="muted"
                      hoverTone="ink"
                      size={actionSize()}
                      disabled={!!mine()}
                      onPress={() => {
                        if (!mine()) {
                          void queue().take(message(), "drop");
                        }
                      }}
                    />
                  </View>
                </If>
              </View>
            );
          }}
        </Each>
        <Each of={props.sending} key={(entry) => entry.message.id}>
          {(entry) => {
            const names = (): string => {
              const ids = entry().waitsFor;
              return ids.length > MAX_NAMES
                ? uiText("queueThem")
                : ids.map(nameOf).join(uiText("queueSeparator"));
            };
            // Taken by the host: queued as any other, until its row comes.
            const head = (): string =>
              props.phone
                ? uiText(entry().landed ? "queueQueued" : "sendingQueued")
                : entry().landed
                  ? `${uiText("queueQueued")} · ${uiText("queueWaitsFor", { names: names() })}`
                  : `${uiText("sendingQueued")} · ${uiText("sendingWillQueue", { names: names() })}`;
            return (
              <View
                accessibilityLabel={uiText(
                  (entry().failure ?? "") !== ""
                    ? "sendFailedLabel"
                    : entry().landed
                      ? "queueLabel"
                      : "sendingQueuedLabel",
                  { text: entry().message.text },
                )}
                style={{
                  borderWidth: 1,
                  borderRadius: radius.md,
                  borderColor:
                    (entry().failure ?? "") !== "" ? c().red : c().border,
                  backgroundColor: c().surface,
                }}
              >
                <View
                  style={{
                    ...row,
                    minHeight: rowHeight(),
                    gap: space[8],
                    paddingHorizontal: space[12],
                    paddingVertical: space[4],
                  }}
                >
                  <Icon name="routines" size={icon.sm} tone="muted" />
                  <Label
                    variant="caption"
                    tone="muted"
                    lines={1}
                    style={{
                      flexShrink: 1,
                      maxWidth: props.phone
                        ? queueHeadMaxWidth.phone
                        : queueHeadMaxWidth.desktop,
                    }}
                  >
                    {head()}
                  </Label>
                  <View
                    style={{
                      flex: 1,
                      minWidth: 0,
                      opacity:
                        (entry().failure ?? "") !== "" || entry().landed
                          ? 1
                          : opacity.muted,
                    }}
                  >
                    <Label variant="small" lines={1}>
                      {[
                        entry().message.text,
                        ...entry().message.attachments.map((file) => file.name),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </Label>
                  </View>
                </View>
                <If when={entry().failure}>
                  <View
                    style={{
                      paddingHorizontal: space[12],
                      paddingBottom: props.phone ? space[2] : space[8],
                    }}
                  >
                    <DeliveryLine
                      failure={entry().failure}
                      phone={props.phone}
                      align="start"
                      onRetry={() => {
                        props.onRetry(entry().message.id);
                      }}
                      onEdit={() => {
                        props.onEdit(entry().message);
                      }}
                      onDiscard={() => {
                        props.onDiscard(entry().message.id);
                      }}
                    />
                  </View>
                </If>
              </View>
            );
          }}
        </Each>
      </View>
    </If>
  );
}

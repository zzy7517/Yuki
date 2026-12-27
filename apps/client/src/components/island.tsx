import {
  Button,
  Popover,
  screenInsets,
  StatusDot,
  Caption,
  Icon,
  Label,
  colors,
  focusRing,
  row,
  textFaces,
  border,
  icon,
  layer,
  radius,
  shadow,
  space,
  weight,
} from "../ui";
import type {
  ConversationSummary,
  InboxItemView,
} from "@yuki/client-contracts";
import {
  type Accessor,
  computed,
  effect,
  signal,
  View,
  windowSize,
  type JSX,
} from "nsh";

import { uiText } from "../i18n";
import {
  islandGroupKey,
  islandKindKey,
  islandPhraseKey,
  islandRowOpens,
  islandView,
  type IslandGroup,
  type IslandRow,
  type IslandView,
} from "../services/island";

import { NotificationPreferences } from "../services/notification-preferences";

// The island (docs/DESIGN.md §17): one line for unread tasks and unread group chats, and — pressed
// — the few newest of those, each a press away from where it lives. One unread thing is named;
// more than one is counted. It hangs under the top bar in every layout: a phone's bottom is the
// composer's, and a line that covered the field a reply is typed in would be in the way. It is
// this device's, as the icon badge is: Settings › Notifications › the line at the top sends it away.
//
// The rule it speaks from is `islandView`, which is a pure function of the host's own lists; this
// file only draws it. The popup's rise is `ui/popover.tsx`'s.

/** The open card's width: wide enough for a task's title beside its number. */
const islandWidth = 320;
/** Float below the header, centered across the whole workspace. */
const islandTop = space[48];

/** One row of the open card: the thing's title, its number, and the word for what it is. */
function IslandRowLine(props: {
  row: Accessor<IslandRow>;
  onPress: () => void;
}): JSX.Element {
  const c = colors();
  // A question from a bare session has no page of its own: the card says it without offering it.
  const opens = (): boolean => islandRowOpens(props.row());
  return (
    <View
      role={opens() ? "button" : undefined}
      accessibilityLabel={opens() ? props.row().title : undefined}
      onPress={opens() ? props.onPress : undefined}
      hoverStyle={opens() ? { backgroundColor: c().selected } : undefined}
      focusVisibleStyle={opens() ? focusRing(c()) : undefined}
      style={{
        ...row,
        gap: space[8],
        paddingVertical: space[8],
        paddingHorizontal: space[8],
        marginHorizontal: space[4],
        borderRadius: radius.sm,
        cursor: opens() ? "pointer" : undefined,
      }}
    >
      <Label variant="small" lines={1} style={{ flex: 1, minWidth: 0 }}>
        {props.row().title}
      </Label>
      <If when={props.row().number}>
        <Label variant="small" tone="muted" mono>
          {props.row().number}
        </Label>
      </If>
      <Caption text={uiText(islandKindKey(props.row().kind))} />
    </View>
  );
}

function IslandGroupLines(props: {
  group: Accessor<IslandGroup>;
  onRow: (row: IslandRow) => void;
}): JSX.Element {
  const more = (): number => props.group().count - props.group().rows.length;
  return (
    <View style={{ paddingVertical: space[4] }}>
      <View
        style={{
          paddingHorizontal: space[12],
          paddingVertical: space[4],
        }}
      >
        <Caption text={uiText(islandGroupKey(props.group().phase))} />
      </View>
      <Each of={props.group().rows} key={(line) => line.id}>
        {(line) => (
          <IslandRowLine
            row={line}
            onPress={() => {
              props.onRow(line());
            }}
          />
        )}
      </Each>
      <If when={more() > 0}>
        <View
          style={{ paddingHorizontal: space[12], paddingVertical: space[4] }}
        >
          <Label variant="caption" tone="faint">
            {uiText("islandMoreRows", { count: more() })}
          </Label>
        </View>
      </If>
    </View>
  );
}

/** The card under the capsule: the groups, then the page each kind of thing lives on. */
function IslandCard(props: {
  view: IslandView;
  onRow: (row: IslandRow) => void;
  onOpenInbox: () => void;
}): JSX.Element {
  const c = colors();
  const tasks = (): boolean =>
    props.view.groups.some((group) => group.phase === "tasks");
  return (
    <View testID="island-card" desktop={{ windowDrag: false }}>
      <Each of={props.view.groups} key={(group) => group.phase}>
        {(group) => <IslandGroupLines group={group} onRow={props.onRow} />}
      </Each>
      <If when={tasks()}>
        <View
          style={{
            ...row,
            gap: space[8],
            marginTop: space[4],
            paddingHorizontal: space[8],
            paddingVertical: space[4],
            borderTopWidth: border.hair,
            borderColor: c().border,
          }}
        >
          <Button
            label={uiText("islandOpenInbox")}
            tone="ghost"
            labelTone="muted"
            onPress={props.onOpenInbox}
          />
        </View>
      </If>
    </View>
  );
}

/**
 * The line and its card. It draws nothing when nothing is unread. `conversations` and `inbox`
 * are the host's own accessors, so a chat read or a task marked read moves the line.
 */
export function Island(props: {
  phone: boolean;
  inline?: boolean;
  compact?: boolean;
  conversations: () => readonly ConversationSummary[];
  inbox: () => readonly InboxItemView[];
  onOpenConversation: (id: string) => void;
  onOpenTask: (id: string) => void;
  onOpenInbox: () => void;
}): JSX.Element {
  const c = colors();
  const insets = screenInsets();
  const type = textFaces();
  // `small` is 13/18. The float is that line, the air around it, and the hair
  // border, so the pill does not cut the glyphs.
  const floatHeight = (): number =>
    type("small").line + space[8] + border.hair * 2;
  const notes = NotificationPreferences();
  const open = signal(false);
  const view = computed(() =>
    islandView({
      conversations: props.conversations(),
      inbox: props.inbox(),
      now: Date.now(),
    }),
  );
  // Close the card when all unread items clear so it never reopens on the next unread event.
  effect(() => {
    if (!view()) {
      open.set(false);
    }
  });
  // One unread thing is named, the way a notch names the session you have not
  // opened. More than one is counted.
  const alone = (): string =>
    view()?.total === 1 ? (view()?.lead.rows[0]?.title ?? "") : "";
  const phrases = (): string[] => {
    const name = alone();
    if (name) {
      return [name];
    }
    return (view()?.groups ?? []).map((group) =>
      uiText(islandPhraseKey(group.phase), { count: group.count }),
    );
  };
  const lead = (): string => phrases()[0] ?? "";
  const rest = (): string => phrases().slice(1).join(" · ");
  const openRow = (line: IslandRow): void => {
    open.set(false);
    if (line.taskId !== null && line.taskId !== "") {
      props.onOpenTask(line.taskId);
      return;
    }
    if (line.conversationId === null || line.conversationId === "") {
      return;
    }
    props.onOpenConversation(line.conversationId);
  };
  const width = (): number =>
    props.phone ? windowSize().width - space[24] : islandWidth;
  const maximumWidth = (): number | "100%" | undefined => {
    if (props.phone) {
      return width();
    }
    return props.inline === true ? "100%" : undefined;
  };
  return (
    <If when={notes.island()}>
      <View
        testID="island"
        desktop={{ windowDrag: false }}
        style={
          props.inline === true
            ? {
                alignItems: "center",
                flexShrink: 0,
                paddingVertical:
                  view() && props.compact !== true ? space[4] : 0,
                backgroundColor:
                  props.compact === true ? undefined : c().canvas,
              }
            : {
                position: "absolute",
                top: insets().top + islandTop,
                left: 0,
                right: 0,
                alignItems: "center",
                zIndex: layer.island,
                pointerEvents: "box-none",
              }
        }
      >
        <If when={view()}>
          {(said) => (
            <Popover
              open={open() && Boolean(said())}
              placement="bottom"
              align="center"
              offset={space[4]}
              onOpenChange={(next) => {
                open.set(next);
              }}
              popupStyle={{ width: width() }}
              trigger={
                <View
                  testID="island-capsule"
                  role="button"
                  accessibilityLabel={uiText("islandSummary", {
                    what: phrases().join(" · "),
                  })}
                  accessibilityState={{ expanded: open() }}
                  hoverStyle={{ borderColor: c().strong }}
                  focusVisibleStyle={focusRing(c())}
                  style={{
                    ...row,
                    gap: space[8],
                    maxWidth: maximumWidth(),
                    height: floatHeight(),
                    paddingVertical: space[4],
                    paddingHorizontal:
                      props.compact === true ? space[8] : space[12],
                    overflow: "visible",
                    borderWidth: border.hair,
                    borderColor: c().border,
                    borderRadius: radius.pill,
                    backgroundColor: c().canvas,
                    boxShadow:
                      props.compact === true ? undefined : shadow().float,
                    cursor: "pointer",
                  }}
                >
                  <If
                    when={props.compact}
                    else={
                      <>
                        <StatusDot testID="island-mark" color={c().brand} />
                        <Label
                          variant="small"
                          weight={weight.medium}
                          lines={1}
                          style={{ flexShrink: 1, minWidth: 0 }}
                        >
                          {lead()}
                        </Label>
                        <If when={rest()}>
                          <Label
                            variant="small"
                            tone="muted"
                            lines={1}
                            style={{ flexShrink: 1 }}
                          >
                            {rest()}
                          </Label>
                        </If>
                      </>
                    }
                  >
                    <Each of={said().groups} key={(group) => group.phase}>
                      {(group) => (
                        <View style={{ ...row, gap: space[4] }}>
                          <Icon
                            name={group().phase === "tasks" ? "tasks" : "chat"}
                            size={icon.sm}
                            tone="mutedInk"
                          />
                          <Label variant="small" weight={weight.medium}>
                            {group().count}
                          </Label>
                        </View>
                      )}
                    </Each>
                  </If>
                </View>
              }
            >
              <IslandCard
                view={said()}
                onRow={openRow}
                onOpenInbox={() => {
                  open.set(false);
                  props.onOpenInbox();
                }}
              />
            </Popover>
          )}
        </If>
      </View>
    </If>
  );
}

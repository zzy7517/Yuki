import type {
  BoardTaskView,
  InboxItemView,
  InteractionView,
} from "@eta/client-contracts";
import type { Accessor } from "nsh";
import { effect, signal, untracked, View, windowSize } from "nsh";
import { uiText } from "../i18n";
import {
  islandDoneDwell,
  islandFinished,
  islandGroupKey,
  islandKindKey,
  islandPhraseKey,
  islandRowOpens,
  islandView,
  type IslandDone,
  type IslandGroup,
  type IslandRow,
  type IslandView,
} from "../services/island";
import { Button } from "../ui/button";
import { Popover } from "../ui/popover";
import { rowFocus } from "../services/inbox-trail";
import { NotificationPreferences } from "../services/notification-preferences";
import { screenInsets } from "./safe-area";
import { StatusDot } from "./status-dot";
import { Caption, Label } from "./text";
import { colors, focusRing, row, textFaces } from "./theme";
import { buttonFace, classic, corner, Skin, titleInk } from "./window-style";
import {
  border,
  control,
  layer,
  radius,
  shadow,
  sizes,
  space,
  weight,
} from "./tokens";

// The island (docs/DESIGN.md §17): one line saying what waits for the person, what is running and
// what just finished, and — pressed — the few newest of those, each a press away from where it
// lives. It hangs under the top bar in every layout: a phone's bottom is the composer's, and a line
// that covered the field a reply is typed in would be in the way. It is this device's, as the icon
// badge is: Settings › Notifications › the line at the top sends it away.
//
// The rule it speaks from is `islandView`, which is a pure function of the host's own lists; this
// file only draws it. Nothing here animates on its own: the popup's rise is `ui/popover.tsx`'s,
// and the running mark breathes on the engine (`components/status-dot.tsx`).

/** The open card's width: wide enough for a task's title beside its number. */
const islandWidth = 320;
/**
 * Where the line stands, under the window's own caption, with air beneath it.
 * The parent has to be the workspace (the whole window). The caption's trailing
 * slot is only the space beside the title, so a float mounted there sits on the
 * right and is cut off by the bar.
 */
const islandTop = space[48];

/** One row of the open card: the thing's title, its number, and the word for what it is. */
function IslandRowLine(props: {
  row: Accessor<IslandRow>;
  onPress: () => void;
}) {
  const c = colors();
  // A question from a bare session has no page of its own: the card says it without offering it.
  const opens = () => islandRowOpens(props.row());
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
        paddingHorizontal: space[12],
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
}) {
  const more = () => props.group().count - props.group().rows.length;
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
          <IslandRowLine row={line} onPress={() => props.onRow(line())} />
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
  onOpenTasks: () => void;
}) {
  const c = colors();
  const waits = () =>
    props.view.groups.some((group) => group.phase !== "running");
  const runs = () =>
    props.view.groups.some((group) => group.phase === "running");
  return (
    <View testID="island-card">
      <Each of={props.view.groups} key={(group) => group.phase}>
        {(group) => <IslandGroupLines group={group} onRow={props.onRow} />}
      </Each>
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
        <If when={waits()}>
          <Button
            label={uiText("islandOpenInbox")}
            tone="ghost"
            labelTone="muted"
            onPress={props.onOpenInbox}
          />
        </If>
        <If when={runs()}>
          <Button
            label={uiText("islandOpenTasks")}
            tone="ghost"
            labelTone="muted"
            onPress={props.onOpenTasks}
          />
        </If>
      </View>
    </View>
  );
}

/**
 * The line and its card. It draws nothing when nothing waits and nothing runs, and it is not on a
 * phone. `questions`, `inbox` and `tasks` are the host's own accessors, so a new question, a row
 * archived or a run finishing moves the line where it stands.
 */
export function Island(props: {
  phone: boolean;
  questions: () => readonly InteractionView[];
  inbox: () => readonly InboxItemView[];
  tasks: () => readonly BoardTaskView[];
  /** The task the page under the line has open: it is not said to have stopped over its own page. */
  watching?: () => string;
  /** The host is answering. A line that was away takes the board as it now is, silently. */
  connected?: () => boolean;
  onOpenConversation: (id: string) => void;
  onOpenTask: (id: string) => void;
  onOpenInbox: () => void;
  onOpenTasks: () => void;
}) {
  const c = colors();
  const insets = screenInsets();
  const skin = Skin();
  const type = textFaces();
  const inCaption = () => !props.phone && classic(skin());
  // `small` is 13/18. The float is that line, the air around it, and the hair
  // border, so the pill does not cut the glyphs. A fixed control height would
  // be the caption's own and would clip them.
  const floatHeight = () => type("small").line + space[8] + border.hair * 2;
  const notes = NotificationPreferences();
  const open = signal(false);
  /** The runs that stopped a moment ago; each leaves the line after `islandDoneDwell`. */
  const finished = signal<IslandDone[]>([]);
  let wasRunning: readonly BoardTaskView[] = [];
  let wasLive = true;
  effect(() => {
    const tasks = props.tasks();
    const live = props.connected?.() ?? true;
    untracked(() => {
      // A line that was away comes back to a board where several runs stopped at once: those are
      // not news, they are what the person missed. It takes the board as it now is, silently.
      const just =
        live && wasLive
          ? islandFinished({
              was: wasRunning,
              tasks,
              watching: props.watching?.() ?? null,
              at: Date.now(),
            })
          : [];
      wasRunning = tasks;
      wasLive = live;
      if (!just.length) return;
      finished.update((all) => [...just, ...all]);
      setTimeout(() => {
        const at = Date.now();
        finished.update((all) =>
          all.filter((one) => one.at > at - islandDoneDwell),
        );
      }, islandDoneDwell + 50);
    });
  });
  const view = () =>
    islandView({
      questions: props.questions(),
      inbox: props.inbox(),
      tasks: props.tasks(),
      done: finished(),
      now: Date.now(),
    });
  const phrases = () =>
    (view()?.groups ?? []).map((group) =>
      uiText(islandPhraseKey(group.phase), { count: group.count }),
    );
  const lead = () => phrases()[0] ?? "";
  const rest = () => phrases().slice(1).join(" · ");
  /** The mark's colour: the colour of the state the line speaks for (DESIGN §9). */
  const mark = () => {
    const phase = view()?.lead.phase;
    if (phase === "needs-you") return c().red;
    if (phase === "review") return c().warning;
    return phase === "running" ? c().blue : c().green;
  };
  const openRow = (line: IslandRow) => {
    open.set(false);
    if (line.taskId) {
      props.onOpenTask(line.taskId);
      return;
    }
    if (!line.conversationId) return;
    // A question lands on the reply it was asked in, as the inbox's own rows do.
    if (line.messageId) rowFocus.set(line.messageId);
    props.onOpenConversation(line.conversationId);
  };
  const width = () =>
    props.phone ? windowSize().width - space[24] : islandWidth;
  return (
    <If when={notes.island()}>
      <View
        testID="island"
        desktop={{ windowDrag: false }}
        style={
          inCaption()
            ? { flexShrink: 0 }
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
              onOpenChange={(next) => open.set(next)}
              popupStyle={{ width: width() }}
              trigger={
                <View
                  testID="island-capsule"
                  role="button"
                  accessibilityLabel={uiText("islandSummary", {
                    what: phrases().join(" · "),
                  })}
                  accessibilityState={{ expanded: open() }}
                  hoverStyle={
                    inCaption()
                      ? buttonFace(skin(), c(), false, open(), true)
                      : { borderColor: c().strong }
                  }
                  focusVisibleStyle={focusRing(
                    inCaption() ? { ...c(), ring: titleInk } : c(),
                  )}
                  style={{
                    ...row,
                    gap: space[8],
                    maxWidth: inCaption() ? islandWidth : undefined,
                    // Classic stays a 24px control inside the bar, still taller
                    // than the 18px line. The float sizes to the line.
                    height: inCaption() ? control.sm : floatHeight(),
                    paddingVertical: inCaption() ? undefined : space[4],
                    paddingHorizontal: inCaption() ? space[8] : space[12],
                    overflow: "visible",
                    borderWidth: border.hair,
                    borderColor: c().border,
                    borderRadius: inCaption()
                      ? corner(skin(), "md")
                      : radius.pill,
                    backgroundColor: c().canvas,
                    boxShadow: inCaption() ? undefined : shadow().float,
                    ...(inCaption()
                      ? buttonFace(skin(), c(), false, open())
                      : {}),
                    cursor: "pointer",
                  }}
                >
                  <StatusDot
                    testID="island-mark"
                    color={mark()}
                    running={said().lead.phase === "running"}
                    failed={said().failed}
                  />
                  <Label variant="small" weight={weight.medium} lines={1}>
                    {lead()}
                  </Label>
                  <If
                    when={
                      rest() &&
                      (!inCaption() || windowSize().width >= sizes.wideListAt)
                    }
                  >
                    <Label
                      variant="small"
                      tone="muted"
                      lines={1}
                      style={{ flexShrink: 1 }}
                    >
                      {rest()}
                    </Label>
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
                onOpenTasks={() => {
                  open.set(false);
                  props.onOpenTasks();
                }}
              />
            </Popover>
          )}
        </If>
      </View>
    </If>
  );
}

import { type JSX, effect, signal, View, safeArea } from "nsh";
import { touchSlop } from "../ui/pointer";
import { uiText } from "../i18n";
import {
  colors,
  Icon,
  sizes,
  border,
  control,
  icon,
  space,
  hint,
  Popover,
  UnreadPill,
  focusRing,
  hoverFade,
  screenInsets,
  dotSize,
  StatusDot,
  radius,
} from "../ui";
import { createDismissable } from "../ui/behaviors";
import { Sheet } from "nsh/base";
import { useChatActions, ChatDialogs } from "./chat-actions";
import type { FreeChatsProps } from "./chat-list-props";
import { useFreeChatList } from "./free-chat-list";
import { FreeChatPicker } from "./free-chat-picker";

/** How much of the screen a phone's free-chat sheet may take. */
const sheetMaxHeight = "80%";
/** Grabber width atop the phone sheet, matching `ui/dialog.tsx` and `ui/menu-frame.tsx`. */
const grabberWidth = space[40] - space[4];

const triggerLabel = (): string => uiText("chatFreeFolder");

export function FreeChatsControl(props: FreeChatsProps): JSX.Element {
  const c = colors();
  const list = useFreeChatList(props);
  const { catalog } = list;
  const { phone } = catalog;
  const { active, statusNote, unread, runningCount, query } = list;
  const actions = useChatActions(props);
  const { menu, renaming, resetting, archiving } = actions;
  const open = signal(false);
  function show(next: boolean): void {
    if (!next) {
      menu.set(undefined);
      query.set("");
    }
    open.set(next);
  }

  // A disabled stack entry still blocks Escape in the editor underneath it.
  effect(() => {
    if (!open()) {
      return;
    }
    createDismissable({
      onDismiss: () => {
        show(false);
      },
      enabled: () => !menu() && !renaming() && !resetting() && !archiving(),
    });
  });
  const buttonSize = (): 28 | 44 => (phone() ? control.touch : control.md);
  const highlighted = (): boolean => active() || open();
  const slop = (): number | undefined => touchSlop(buttonSize());
  const trigger = (): JSX.Element => (
    <View
      testID="free-chats-trigger"
      role="button"
      accessibilityLabel={triggerLabel()}
      accessibilityHint={statusNote()}
      accessibilityState={{
        selected: active(),
        expanded: open(),
      }}
      hitSlop={slop()}
      tooltip={
        !phone() && !open()
          ? hint([triggerLabel(), statusNote()].filter(Boolean).join(" · "), c)
          : undefined
      }
      onPress={() => {
        show(!open());
      }}
      hoverStyle={{
        backgroundColor: highlighted() ? c().selected : c().selectedSoft,
      }}
      focusVisibleStyle={focusRing(c())}
      style={{
        width: buttonSize(),
        height: buttonSize(),
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        borderRadius: radius.md,
        backgroundColor: highlighted() ? c().selected : "transparent",
        cursor: "pointer",
        ...hoverFade(),
        ...props.style,
      }}
    >
      <View
        style={{
          width: icon.md,
          height: icon.md,
          position: "relative",
        }}
      >
        <Icon
          name="chat"
          size={icon.md}
          tone={highlighted() ? "ink" : "muted"}
          testID="free-chats-icon"
        />
        <If
          when={unread() > 0}
          else={
            <If when={runningCount() > 0}>
              <View
                testID="free-chats-running"
                style={{
                  position: "absolute",
                  top: -space[4],
                  right: -space[4],
                  width: dotSize,
                  height: dotSize,
                  borderRadius: radius.pill,
                  backgroundColor: c().canvas,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <StatusDot color={c().activityBlue} running />
              </View>
            </If>
          }
        >
          <UnreadPill
            testID="free-chats-unread"
            count={unread()}
            roll
            style={{
              position: "absolute",
              right: -space[4],
              top: -space[2],
              borderWidth: border.hair,
              borderColor: c().border,
            }}
          />
        </If>
      </View>
    </View>
  );

  const body = (): JSX.Element => (
    <FreeChatPicker control={props} list={list} actions={actions} show={show} />
  );
  const surfaceInsets = screenInsets();
  const bottomInset = (): number =>
    Math.max(safeArea().bottom, surfaceInsets().bottom);

  return (
    <>
      <If
        when={phone()}
        else={
          <Popover
            open={open()}
            placement={props.collapsed === true ? "right" : "bottom"}
            align={props.collapsed === true ? "start" : (props.align ?? "end")}
            offset={space[4]}
            margin={space[8]}
            elevation="popover"
            onOpenChange={show}
            popupStyle={{
              width: sizes.sidebar,
              overflow: "hidden",
              borderColor: c().strong,
            }}
            trigger={trigger()}
          >
            <View testID="free-chats-popover">{body()}</View>
          </Popover>
        }
      >
        <View style={{ minWidth: 0, alignSelf: "center" }}>{trigger()}</View>
        <Sheet
          side="bottom"
          open={open()}
          onOpenChange={(event) => {
            show(event.open);
          }}
          popupStyle={{
            width: "100%",
            borderTopWidth: border.hair,
            borderColor: c().strong,
            backgroundColor: c().canvas,
            maxHeight: sheetMaxHeight,
            paddingBottom: space[8] + bottomInset(),
          }}
          backdropStyle={{ backgroundColor: c().sheetScrim }}
        >
          <View testID="free-chats-sheet" style={{ flexShrink: 1 }}>
            <View
              style={{
                alignItems: "center",
                paddingTop: space[8],
                paddingBottom: space[4],
              }}
            >
              <View
                style={{
                  width: grabberWidth,
                  height: space[4],
                  borderRadius: radius.pill,
                  backgroundColor: c().strong,
                }}
              />
            </View>
            {body()}
          </View>
        </Sheet>
      </If>
      <ChatDialogs actions={actions} catalog={catalog} />
    </>
  );
}

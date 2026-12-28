import { type JSX, type Point, type ViewRef, effect, View } from "nsh";
import { AgentFace } from "../components/agent-face";
import { touchScreen } from "../ui/pointer";
import { RuntimeMark } from "../components/runtime-mark";
import { uiText } from "../i18n";
import { GlobalLeaderRow } from "./global-leader-row";
import { RunningChats } from "./project-folder";
import {
  hint,
  RowChevron,
  UnreadPill,
  Button,
  colors,
  focusRing,
  Icon,
  Label,
  row,
  hoverFade,
  avatar,
  border,
  control,
  icon,
  opacity,
  radius,
  space,
} from "../ui";
import { type GroupRowProps, presentGroup } from "./group-presentation";

const groupRowHeight = { phone: 64, regular: space[32] } as const;
/** A phone's group row: its members' faces, overlapped. */
const facesWidth = 36;

function GroupRestore(props: {
  options: GroupRowProps["restore"];
  phone: boolean;
}): JSX.Element {
  return (
    <If when={props.options}>
      {(restore) => (
        <Button
          label={restore().label}
          tone="ghost"
          size={props.phone ? control.touch : control.sm}
          labelTone="muted"
          hoverTone="ink"
          onPress={restore().onPress}
        />
      )}
    </If>
  );
}

function phoneContent(
  props: GroupRowProps,
  model: ReturnType<typeof presentGroup>,
): JSX.Element {
  const { people, titleWeight, archived, preview, unread, showTime, time } =
    model;
  return (
    <>
      <View
        style={{
          ...row,
          width: facesWidth,
          paddingLeft: space[2],
          flexShrink: 0,
        }}
      >
        <If
          when={
            props.project?.folder === true ||
            (props.project !== undefined && people().length === 0)
          }
          else={
            <Each of={people()}>
              {(person, index) => (
                <View style={{ marginLeft: index() ? -space[4] : 0 }}>
                  <AgentFace
                    id={person().agentId}
                    size={avatar.sm}
                    activity={
                      person().status === "working" ? "think" : undefined
                    }
                  />
                </View>
              )}
            </Each>
          }
        >
          <Icon
            name={props.project?.folder ? "folder" : "chat"}
            size={icon.lg}
            tone="mutedInk"
          />
        </If>
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
        <Label
          lines={1}
          weight={titleWeight()}
          tone={archived() ? "muted" : "ink"}
        >
          {props.group.name}
        </Label>
        <If when={props.subtitle}>
          {(sub) => (
            <View style={{ ...row, gap: space[8] }}>
              <Label
                variant="caption"
                tone="muted"
                lines={1}
                style={{ flex: 1, minWidth: 0 }}
              >
                {sub().text}
              </Label>
              <If when={sub().badge}>
                {(badge) => (
                  <Label variant="caption" tone="muted">
                    {badge()}
                  </Label>
                )}
              </If>
            </View>
          )}
        </If>
        <If when={!props.subtitle && (preview() || props.note)}>
          <View style={{ ...row, gap: space[4] }}>
            <If when={preview()}>
              <Label
                variant="caption"
                tone="muted"
                lines={1}
                style={{ flex: 1 }}
              >
                {preview()}
              </Label>
            </If>
            <If when={props.leaderMark}>
              {(runtime) => (
                <RuntimeMark
                  runtime={runtime()}
                  size={avatar.sm}
                  testID="global-leader-runtime-mark"
                />
              )}
            </If>
            <If
              when={
                props.leaderMark !== undefined && props.leaderMark !== ""
                  ? props.leaderText
                  : props.note
              }
            >
              <Label variant="caption" tone="muted" lines={1}>
                {props.leaderMark !== undefined && props.leaderMark !== ""
                  ? props.leaderText
                  : props.note}
              </Label>
            </If>
          </View>
        </If>
      </View>
      <If
        when={archived()}
        else={
          <>
            <If when={unread()}>
              {(mark) => (
                <UnreadPill
                  testID={`unread-${props.group.id}`}
                  count={props.group.unread}
                  roll
                  label={mark()}
                />
              )}
            </If>
            <If
              when={showTime() && (!props.project || props.group.lastMessageAt)}
            >
              <Label
                variant="caption"
                tone="muted"
                lines={1}
                style={{ textAlign: "right", flexShrink: 0 }}
              >
                {time()}
              </Label>
            </If>
            <RowChevron />
          </>
        }
      >
        <GroupRestore options={props.restore} phone />
      </If>
    </>
  );
}

function desktopContent(
  props: GroupRowProps,
  model: ReturnType<typeof presentGroup>,
): JSX.Element {
  const c = colors();
  const { people, titleWeight, titleTone, archived, showTime, time, unread } =
    model;
  return (
    <>
      <View style={{ ...row, gap: space[4] }}>
        <View style={row}>
          <Each of={people()}>
            {(person) => (
              <AgentFace
                id={person().agentId}
                size={avatar.sm}
                activity={person().status === "working" ? "think" : undefined}
              />
            )}
          </Each>
        </View>
        <Label
          variant="small"
          lines={1}
          weight={titleWeight()}
          tone={titleTone()}
          style={{ flex: 1, minWidth: 0 }}
        >
          {props.group.name}
        </Label>
        <If when={props.leaderMark}>
          {(runtime) => (
            <RuntimeMark
              runtime={runtime()}
              size={avatar.sm}
              testID="global-leader-runtime-mark"
            />
          )}
        </If>
        <If
          when={
            props.leaderMark !== undefined && props.leaderMark !== ""
              ? props.leaderText
              : props.note
          }
        >
          <Label variant="caption" tone="muted" lines={1}>
            {props.leaderMark !== undefined && props.leaderMark !== ""
              ? props.leaderText
              : props.note}
          </Label>
        </If>
        <If when={props.linkedProjects}>
          <View
            accessibilityLabel={uiText("chatLinkedProjects", {
              names: props.linkedProjects,
            })}
            tooltip={hint(
              uiText("chatLinkedProjects", { names: props.linkedProjects }),
              c,
            )}
          >
            <Icon name="link" size={icon.sm} tone="muted" />
          </View>
        </If>
        <If
          when={archived()}
          else={
            <If
              when={props.running}
              else={
                <If when={showTime()}>
                  <Label variant="caption" tone="muted">
                    {time()}
                  </Label>
                </If>
              }
            >
              <RunningChats />
            </If>
          }
        >
          <GroupRestore options={props.restore} phone={false} />
        </If>
        <If when={unread()}>
          {(mark) => (
            <UnreadPill
              testID={`unread-${props.group.id}`}
              count={props.group.unread}
              roll
              label={mark()}
            />
          )}
        </If>
      </View>
      <If when={props.subtitle}>
        {(sub) => (
          <View
            style={{
              ...row,
              gap: space[8],
              paddingLeft: people().length > 0 ? avatar.sm + space[4] : 0,
            }}
          >
            <Label
              variant="caption"
              tone="muted"
              lines={1}
              style={{ flex: 1, minWidth: 0 }}
            >
              {sub().text}
            </Label>
            <If when={sub().badge}>
              {(badge) => (
                <Label variant="caption" tone="muted" style={{ flexShrink: 0 }}>
                  {badge()}
                </Label>
              )}
            </If>
          </View>
        )}
      </If>
    </>
  );
}

export function GroupRow(props: GroupRowProps): JSX.Element {
  // Reveal on navigation, never on a stream update.
  let node: ViewRef | null = null;
  let revealed = false;
  async function revealMeasured(target: ViewRef): Promise<void> {
    const box = await target.measure();
    if (box && node === target && props.selected) {
      target.reveal({ vertical: "nearest", animated: false });
    }
  }
  function reveal(): void {
    if (!node || !props.selected || props.layout === "phone") {
      revealed = false;
      return;
    }
    if (!revealed) {
      void revealMeasured(node);
    }
    revealed = true;
  }
  effect(reveal);
  const menu = {
    onContextMenu: (event: { position: Point }): void =>
      props.onMenu?.(event.position),
    onLongPress: touchScreen
      ? (event: { position: Point }): void => props.onMenu?.(event.position)
      : undefined,
  };
  const c = colors();
  const model = presentGroup(props);
  const { phone, current, archived, label, description, cursor } = model;
  const detailed = (): JSX.Element => (
    <View
      testID={props.testID}
      role={archived() ? undefined : "button"}
      accessibilityLabel={label()}
      accessibilityHint={description()}
      accessibilityState={archived() ? undefined : { selected: props.selected }}
      onPress={
        archived()
          ? undefined
          : (): void => {
              props.onPress();
            }
      }
      onPressDown={props.drag?.gesture.onPressDown}
      onPanStart={
        props.drag?.enabled() === true
          ? props.drag.gesture.onPanStart
          : undefined
      }
      onPanEnd={
        props.drag?.enabled() === true ? props.drag.gesture.onPanEnd : undefined
      }
      {...menu}
      hoverStyle={
        archived()
          ? undefined
          : {
              backgroundColor:
                current() || phone() ? c().selected : c().selectedSoft,
            }
      }
      focusVisibleStyle={archived() ? undefined : focusRing(c())}
      style={{
        flexShrink: 0,
        cursor: cursor(),
        opacity: props.drag?.active() === true ? opacity.muted : undefined,
        ...hoverFade(),
        minHeight: phone() ? groupRowHeight.phone : groupRowHeight.regular,
        justifyContent: phone() ? undefined : "center",
        paddingVertical: phone() ? 0 : space[4],
        gap: phone() ? space[12] : space[2],
        borderBottomWidth: phone() ? border.hair : 0,
        borderColor: c().border,
        backgroundColor: current() ? c().selected : "transparent",
        ...(phone()
          ? {
              ...row,
              paddingLeft: space[16],
              paddingRight: space[12],
            }
          : {
              marginHorizontal: space[8],
              marginVertical: space[1],
              borderRadius: radius.md,
              paddingRight: space[8],
              paddingLeft:
                props.branch === true ? space[24] + space[4] : space[8],
            }),
      }}
    >
      <If when={phone()} else={desktopContent(props, model)}>
        {phoneContent(props, model)}
      </If>
    </View>
  );
  return (
    <View
      ref={(view) => {
        node = view;
        props.drag?.register(view);
        reveal();
      }}
      style={{ flexShrink: 0 }}
    >
      <If when={props.leaderWidth} else={detailed()}>
        {(width) => (
          <GlobalLeaderRow
            width={width()}
            collapsed={props.collapsed}
            group={props.group}
            agent={props.note}
            agentMark={props.leaderMark}
            agentText={props.leaderText}
            selected={props.selected}
            running={props.running}
            onPress={props.onPress}
            onMenu={props.onMenu}
          />
        )}
      </If>
      <If when={props.branch === true && !phone() && props.collapsed !== true}>
        <View
          accessibilityElementsHidden
          style={{
            position: "absolute",
            pointerEvents: "none",
            top: 0,
            bottom: 0,
            left: space[16] + space[2],
            borderLeftWidth: border.hair,
            borderColor: c().border,
          }}
        />
      </If>
      {props.children}
    </View>
  );
}

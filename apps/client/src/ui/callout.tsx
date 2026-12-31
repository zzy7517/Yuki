import { Alert } from "shadcn-nsh/alert";
import { type JSX, type ViewStyle, View } from "nsh";
import type { IconName } from "./icons";
import { colors, row } from "./theme";

import { noticeStyles, type NoticeStyle, type NoticeTone } from "./notice";
import { border, icon, radius, space, weight } from "./tokens";
import { Selectable } from "./selectable";
import { Icon, Label } from "./text";

export function Callout(props: {
  tone?: NoticeTone;
  title: string;
  description?: string;
  icon?: IconName;
  /** Announce immediately via `role="alert"` (default true for danger/warning). */
  alert?: boolean;
  /** Compact inline layout without fill/border (e.g. a form error block). */
  inline?: boolean;
  actions?: JSX.Element;
  style?: ViewStyle;
}): JSX.Element {
  const c = colors();
  const tone = (): NoticeTone => props.tone ?? "neutral";
  const palette = (): NoticeStyle => noticeStyles[tone()];
  const glyph = () => props.icon ?? palette().defaultIcon;
  const isAlert = (): boolean =>
    props.alert ?? (tone() === "danger" || tone() === "warning");
  const content = (): JSX.Element => (
    <>
      <Label
        variant={props.inline === true ? "body" : "small"}
        weight={weight.medium}
        tone={palette().text}
      >
        {props.title}
      </Label>
      <If when={props.description}>
        <Label variant="small" tone="muted">
          {props.description}
        </Label>
      </If>
    </>
  );
  const stack = { flex: 1, minWidth: 0, gap: space[2] };
  const style = (): ViewStyle => ({
    display: "flex",
    ...row,
    alignItems: "flex-start",
    gap: space[12],
    paddingHorizontal: space[16],
    paddingVertical: props.inline === true ? space[16] : space[12],
    backgroundColor: props.inline === true ? "transparent" : c().canvas,
    borderWidth: props.inline === true ? 0 : border.hair,
    borderColor: c().border,
    borderRadius: radius.lg,
    ...props.style,
  });
  const body = (): JSX.Element => (
    <>
      <If when={glyph()}>
        {(name) => <Icon name={name()} size={icon.md} tone={palette().icon} />}
      </If>
      <If when={isAlert()} else={<View style={stack}>{content()}</View>}>
        <Selectable style={stack}>{content()}</Selectable>
      </If>
      {props.actions}
    </>
  );
  return (
    <If when={isAlert()} else={<View style={style()}>{body()}</View>}>
      <Alert
        selectable={false}
        variant={tone() === "danger" ? "destructive" : "default"}
        accessibilityLiveRegion="polite"
        style={style()}
      >
        {body()}
      </Alert>
    </If>
  );
}

/**
 * A compact single-line warning callout with the design's 12px Warning mark before it:
 * solid in list rows, or outline where the design draws one.
 */
export function WarningLine(props: {
  text: string;
  outline?: boolean;
}): JSX.Element {
  return (
    <View
      style={{
        ...row,
        alignSelf: "stretch",
        gap: space[4],
        alignItems: "flex-start",
      }}
    >
      <View style={{ height: space[16], justifyContent: "center" }}>
        <Icon
          name={props.outline === true ? "warning" : "warningFill"}
          size={icon.sm}
          tone="warning"
        />
      </View>
      <Selectable style={{ flex: 1, minWidth: 0 }}>
        <Label variant="small" tone="warningInk">
          {props.text}
        </Label>
      </Selectable>
    </View>
  );
}

import { type JSX, View } from "nsh";

import { touchScreen } from "./pointer";
import { StatusDot } from "./status-dot";
import { colors, focusRing, row } from "./theme";
import { border, control, radius, space, weight } from "./tokens";
import { Label } from "./text";

/** Each event has one primary action. Optional secondary actions are siblings, so
 * retrying an event doesn't also open its detail. */
export function TimelineItem(props: {
  title: string;
  status: string;
  tone: "neutral" | "success" | "failed" | "running";
  time: string;
  duration?: string;
  detail?: string;
  last: boolean;
  onOpen: () => void;
  openLabel?: string;
  children?: JSX.Element;
}): JSX.Element {
  const c = colors();
  const meta = (): string =>
    [
      props.status === props.title ? undefined : props.status,
      props.time,
      props.duration,
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <View style={{ ...row, alignItems: "stretch", gap: space[8] }}>
      <View
        accessibilityElementsHidden
        style={{ alignItems: "center", paddingTop: space[12], gap: space[4] }}
      >
        <StatusDot
          color={
            props.tone === "failed"
              ? c().red
              : props.tone === "success"
                ? c().green
                : props.tone === "running"
                  ? c().blue
                  : c().muted
          }
          failed={props.tone === "failed"}
          running={props.tone === "running"}
        />
        <If when={!props.last}>
          <View
            style={{ width: border.hair, flex: 1, backgroundColor: c().border }}
          />
        </If>
      </View>
      <View style={{ flex: 1, minWidth: 0, paddingBottom: space[8] }}>
        <View
          role="button"
          accessibilityLabel={props.openLabel ?? props.title}
          accessibilityDescription={[
            props.openLabel !== undefined && props.openLabel !== ""
              ? props.title
              : undefined,
            meta(),
            props.detail,
          ]
            .filter(Boolean)
            .join(" · ")}
          onPress={props.onOpen}
          focusVisibleStyle={focusRing(c(), "inset")}
          hoverStyle={{ backgroundColor: c().surface }}
          style={{
            gap: space[4],
            padding: space[8],
            borderRadius: radius.md,
            minHeight: touchScreen ? control.touch : control.lg,
            cursor: "pointer",
          }}
        >
          <Label variant="caption" tone="muted">
            {meta()}
          </Label>
          <Label variant="small" weight={weight.medium} lines={2}>
            {props.title}
          </Label>
          <If when={props.detail}>
            <Label variant="small" tone="muted" lines={2}>
              {props.detail}
            </Label>
          </If>
        </View>
        {props.children}
      </View>
    </View>
  );
}

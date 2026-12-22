import { View } from "nsh";
import { row } from "../components/theme";
import { icon, space, weight } from "../components/tokens";
import { Caption, Icon, Label } from "./text";
import { HintBox } from "./hint-box";

/** The comparison stays with its time reference, even in a two-column phone grid. */
export function KpiCard(props: {
  label: string;
  value: string;
  sub: string;
  delta?: string;
  /** Optional directional glyph aligned with Tone UI v1.3 chromeless 1.5px KPI delta arrows. */
  deltaDirection?: "up" | "down" | "flat";
  deltaTone?: "mutedInk" | "green" | "red" | "warningInk";
  hint?: string[];
}) {
  const deltaGlyph = (): "arrowUp" | "down" | undefined =>
    props.deltaDirection === "up"
      ? "arrowUp"
      : props.deltaDirection === "down"
        ? "down"
        : undefined;
  return (
    <View
      tooltip={props.hint ? <HintBox lines={props.hint} /> : undefined}
      style={{
        flex: 1,
        minWidth: 0,
        gap: space[4],
      }}
    >
      <Caption tone="muted" text={props.label} />
      <View
        style={{
          ...row,
          gap: space[8],
          flexWrap: "wrap",
          justifyContent: "space-between",
        }}
      >
        <Label variant="title" weight={weight.strong} style={{ flexShrink: 1 }}>
          {props.value}
        </Label>
        <If when={props.delta}>
          {(delta) => (
            <View style={{ ...row, gap: space[2], flexShrink: 1 }}>
              <If when={deltaGlyph()}>
                {(glyph) => (
                  <Icon
                    name={glyph()}
                    size={icon.sm}
                    tone={props.deltaTone ?? "mutedInk"}
                  />
                )}
              </If>
              <Label
                variant="caption"
                tone={props.deltaTone ?? "mutedInk"}
                style={{ flexShrink: 1 }}
              >
                {delta()}
              </Label>
            </View>
          )}
        </If>
      </View>
      <Label variant="caption" tone="muted">
        {props.sub}
      </Label>
    </View>
  );
}

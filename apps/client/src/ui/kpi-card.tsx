import { View } from "nsh";
import { row } from "../components/theme";
import { space, weight } from "../components/tokens";
import { Caption, Label } from "./text";
import { HintBox } from "./hint-box";

/** The comparison stays with its time reference, even in a two-column phone grid. */
export function KpiCard(props: {
  label: string;
  value: string;
  sub: string;
  delta?: string;
  hint?: string[];
}) {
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
            <Label variant="caption" tone="mutedInk" style={{ flexShrink: 1 }}>
              {delta()}
            </Label>
          )}
        </If>
      </View>
      <Label variant="caption" tone="muted">
        {props.sub}
      </Label>
    </View>
  );
}

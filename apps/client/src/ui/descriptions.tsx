import { View } from "nsh";
import { row, Screen } from "../components/theme";
import { space } from "../components/tokens";
import { Selectable } from "./selectable";
import { Label } from "./text";

export interface DescriptionItem {
  label: string;
  value: string;
}

const labelWidth = 84;

/** Short facts line up in a column. A phone leaves the whole line for paths and names. */
export function Descriptions(props: {
  items: DescriptionItem[];
  layout?: "horizontal" | "vertical";
}) {
  const screen = Screen();
  const stacked = () =>
    props.layout ? props.layout === "vertical" : screen() === "phone";
  return (
    <If when={props.items.length > 0}>
      <View style={{ gap: stacked() ? space[12] : space[8] }}>
        <Each of={props.items} key="index">
          {(item) => (
            <View
              style={
                stacked()
                  ? { gap: space[4] }
                  : { ...row, alignItems: "flex-start", gap: space[8] }
              }
            >
              <If when={!!item().label || !stacked()}>
                <Label
                  variant="caption"
                  tone="muted"
                  style={
                    stacked() ? undefined : { width: labelWidth, flexShrink: 0 }
                  }
                >
                  {item().label}
                </Label>
              </If>
              <Selectable
                style={stacked() ? undefined : { flex: 1, minWidth: 0 }}
              >
                <Label variant="small">{item().value}</Label>
              </Selectable>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

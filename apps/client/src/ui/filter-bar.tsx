import { type ViewStyle, View, type JSX } from "nsh";

import { row } from "./theme";
import { control, space } from "./tokens";
import { uiText } from "../i18n";
import { Button } from "./button";
import { Chip } from "./chip";

export interface ActiveFilter {
  id: string;
  label: string;
  remove: () => void;
}

/** Search, date ranges and saved view choices stay with the page when facets are cleared. */
export function FilterBar(props: {
  items: ActiveFilter[];
  clear: () => void;
  clearLabel?: string;
  style?: ViewStyle;
}): JSX.Element {
  return (
    <If when={props.items.length}>
      <View style={{ ...row, gap: space[8], flexWrap: "wrap", ...props.style }}>
        <Each of={props.items} key={(item) => item.id}>
          {(item) => (
            <Chip
              label={item().label}
              selected
              style={{ maxWidth: "100%" }}
              onRemove={() => {
                item().remove();
              }}
            />
          )}
        </Each>
        <If when={props.items.length > 1}>
          <Button
            label={props.clearLabel ?? uiText("clearFilters")}
            tone="ghost"
            size={control.md}
            onPress={props.clear}
          />
        </If>
      </View>
    </If>
  );
}

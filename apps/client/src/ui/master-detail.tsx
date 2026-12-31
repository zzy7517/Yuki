import { computed, View, type JSX } from "nsh";
import { row } from "./theme";
import { control, space, weight } from "./tokens";
import { uiText } from "../i18n";
import { Button } from "./button";
import { Label } from "./text";

/** Navigation follows the visible order. A removed item never selects its neighbour by accident. */
export function MasterDetailNav(props: {
  ids: string[];
  selectedId: string;
  onSelect: (id: string) => void;
}): JSX.Element {
  const position = computed(() => props.ids.indexOf(props.selectedId));
  function move(by: -1 | 1): void {
    const index = position();
    if (index < 0) {
      return;
    }
    const id = props.ids[index + by];
    if (id) {
      props.onSelect(id);
    }
  }
  return (
    <If when={props.ids.length > 1 && position() >= 0}>
      <View style={{ ...row, gap: space[4] }}>
        <Button
          tone="ghost"
          icon="arrowLeft"
          iconOnly
          label={uiText("detailPrevious")}
          tooltip={uiText("detailPrevious")}
          size={control.md}
          disabled={position() === 0}
          onPress={() => {
            move(-1);
          }}
        />
        <Label
          variant="caption"
          weight={weight.medium}
          tone="muted"
        >{`${position() + 1} / ${props.ids.length}`}</Label>
        <Button
          tone="ghost"
          icon="arrowRight"
          iconOnly
          label={uiText("detailNext")}
          tooltip={uiText("detailNext")}
          size={control.md}
          disabled={position() === props.ids.length - 1}
          onPress={() => {
            move(1);
          }}
        />
      </View>
    </If>
  );
}

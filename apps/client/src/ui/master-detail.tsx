import { Pagination } from "shadcn-nsh/pagination";
import { computed, type JSX } from "nsh";
import { row } from "./theme";
import { control, space, weight } from "./tokens";
import { uiText } from "../i18n";
import { Label, Icon } from "./text";

/** Navigation follows the visible order. A removed item never selects its neighbour by accident. */
export function MasterDetailNav(props: {
  ids: string[];
  selectedId: string;
  onSelect: (id: string) => void;
}): JSX.Element {
  const position = computed(() => props.ids.indexOf(props.selectedId));
  return (
    <If when={props.ids.length > 1 && position() >= 0}>
      <Pagination
        compact
        size="sm"
        page={position() + 1}
        totalPages={props.ids.length}
        previousAccessibilityLabel={uiText("detailPrevious")}
        nextAccessibilityLabel={uiText("detailNext")}
        style={{ ...row, gap: space[4] }}
        itemStyle={{
          height: control.md,
          minWidth: control.md,
          paddingHorizontal: 0,
        }}
        renderItem={(item) => (
          <Icon name={item.kind === "previous" ? "arrowLeft" : "arrowRight"} />
        )}
        onPageChange={(page) => {
          const id = props.ids.at(page - 1);
          if (position() >= 0 && page > 0 && id !== undefined) {
            props.onSelect(id);
          }
        }}
      >
        <Label
          variant="caption"
          weight={weight.medium}
          tone="muted"
        >{`${position() + 1} / ${props.ids.length}`}</Label>
      </Pagination>
    </If>
  );
}

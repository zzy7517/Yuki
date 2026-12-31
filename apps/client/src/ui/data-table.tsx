import { computed, signal, type Accessor, type Signal, type JSX } from "nsh";
import { Toolbar } from "shadcn-nsh/toolbar";
import { row } from "./theme";
import { control, space, weight } from "./tokens";
import { uiText } from "../i18n";
import { Button } from "./button";
import { Label } from "./text";

export { DataTable } from "shadcn-nsh/data-table";

type Order = "source" | "asc" | "desc";

/** Filtering and ordering stay upstream of grouping, selection and the mobile row renderer. */
export function createDataTable<T>(options: {
  source: () => readonly T[];
  query: () => string;
  fields: (item: T) => readonly string[];
  compare: (a: T, b: T) => number;
  sortByDefault?: boolean;
}): { rows: Accessor<T[]>; order: Signal<Order>; cycleOrder: () => void } {
  const order = signal<Order>("source");
  const rows = computed(() => {
    const words = options
      .query()
      .trim()
      .toLowerCase()
      .split(/\s+/u)
      .filter(Boolean);
    const found = options.source().filter((item) => {
      if (words.length === 0) {
        return true;
      }
      const fields = options.fields(item).map((value) => value.toLowerCase());
      return words.every((word) =>
        fields.some((field) => field.includes(word)),
      );
    });
    const direction = order();
    if (direction !== "source" || options.sortByDefault === true) {
      found.sort(
        (a, b) => (direction === "desc" ? -1 : 1) * options.compare(a, b),
      );
    }
    return found;
  });
  return {
    rows,
    order,
    cycleOrder: () => {
      order.set(
        order() === "source" ? "asc" : order() === "asc" ? "desc" : "source",
      );
    },
  };
}

export function DataTableToolbar(props: {
  count: number;
  total: number;
  query?: string;
  clear?: () => void;
  order?: Order;
  onSort?: () => void;
}): JSX.Element {
  const label = (): string =>
    uiText(
      props.order === "asc"
        ? "tableAscending"
        : props.order === "desc"
          ? "tableDescending"
          : "tableDefault",
    );
  return (
    <Toolbar
      style={{
        ...row,
        borderWidth: 0,
        backgroundColor: "transparent",
        gap: space[8],
        paddingHorizontal: space[16],
        paddingVertical: space[4],
        flexWrap: "wrap",
      }}
    >
      <Label
        variant="small"
        weight={weight.medium}
        tone="muted"
        style={{ flex: 1 }}
      >
        {uiText("tableMatches", { shown: props.count, total: props.total })}
      </Label>
      <If when={props.clear && props.query?.trim()}>
        <Button
          label={uiText("clearSearch")}
          tone="ghost"
          size={control.md}
          onPress={() => props.clear?.()}
        />
      </If>
      <If when={props.onSort !== undefined}>
        <Button
          label={label()}
          icon="sort"
          tone="ghost"
          size={control.md}
          onPress={() => props.onSort?.()}
        />
      </If>
    </Toolbar>
  );
}

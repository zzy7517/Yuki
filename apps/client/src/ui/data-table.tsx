import { computed, signal, View } from "nsh";
import { row } from "../components/theme";
import { control, space } from "../components/tokens";
import { uiText } from "../i18n";
import { Button } from "./button";
import { Label } from "./text";

type Order = "source" | "asc" | "desc";

/** Filtering and ordering stay upstream of grouping, selection and the mobile row renderer. */
export function createDataTable<T>(options: {
  source: () => readonly T[];
  query: () => string;
  fields: (item: T) => readonly string[];
  compare: (a: T, b: T) => number;
  sortByDefault?: boolean;
}) {
  const order = signal<Order>("source");
  const rows = computed(() => {
    const words = options
      .query()
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const found = options.source().filter((item) => {
      if (!words.length) {
        return true;
      }
      const fields = options.fields(item).map((value) => value.toLowerCase());
      return words.every((word) =>
        fields.some((field) => field.includes(word)),
      );
    });
    const direction = order();
    if (direction !== "source" || options.sortByDefault) {
      found.sort(
        (a, b) => (direction === "desc" ? -1 : 1) * options.compare(a, b),
      );
    }
    return found;
  });
  return {
    rows,
    order,
    cycleOrder: (): void =>
      order.set(
        order() === "source" ? "asc" : order() === "asc" ? "desc" : "source",
      ),
  };
}

export function DataTableToolbar(props: {
  count: number;
  total: number;
  query?: string;
  clear?: () => void;
  order?: Order;
  onSort?: () => void;
}) {
  const label = (): string =>
    uiText(
      props.order === "asc"
        ? "tableAscending"
        : props.order === "desc"
          ? "tableDescending"
          : "tableDefault",
    );
  return (
    <View
      style={{
        ...row,
        gap: space[8],
        paddingHorizontal: space[16],
        paddingVertical: space[4],
        flexWrap: "wrap",
      }}
    >
      <Label variant="caption" tone="muted" style={{ flex: 1 }}>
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
    </View>
  );
}

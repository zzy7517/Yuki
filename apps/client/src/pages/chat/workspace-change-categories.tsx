import { type JSX, Scroll } from "nsh";
import { EmptyState } from "../../components/empty-state";
import { touchScreen } from "../../components/pointer";
import { control, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { Segmented } from "../../ui/tabs";
import {
  changeCategories,
  type ChangeCategory,
  type ChangeGroups,
} from "./workspace-tree";

const labels = {
  all: "workspaceChangesAll",
  code: "workspaceChangesCode",
  docs: "workspaceChangesDocs",
  tests: "workspaceChangesTests",
} as const;

export const categoryIcons = {
  code: "file",
  docs: "book",
  tests: "flask",
} as const;

export function categoryLabel(category: ChangeCategory): string {
  return uiText(labels[category]);
}

type Option = { value: ChangeCategory; label: string };

/** Keep the selected category available even when a search or refresh emptied it. */
export function categoryOptions(
  groups: readonly ChangeGroups<unknown>[],
  selected: ChangeCategory,
  truncated: boolean,
): Option[] {
  const options: Option[] = [];
  let total = 0;
  for (const value of changeCategories) {
    const count = groups.reduce((sum, group) => sum + group[value].length, 0);
    total += count;
    if (count || selected === value)
      options.push({ value, label: `${categoryLabel(value)} ${count}` });
  }
  if (selected === "all" && options.length < 2) return [];
  return [
    {
      value: "all",
      label: `${categoryLabel("all")} ${total}${truncated ? "+" : ""}`,
    },
    ...options,
  ];
}

export function ChangeCategories(props: {
  options: readonly Option[];
  value: ChangeCategory;
  onChange: (value: ChangeCategory) => void;
}): JSX.Element {
  const height = touchScreen ? control.touch : control.md;
  return (
    <Scroll
      horizontal
      scrollbar={false}
      style={{ height, flexShrink: 1, minWidth: 0 }}
    >
      <Segmented
        options={props.options}
        value={props.value}
        onChange={props.onChange}
        labelVariant="caption"
        height={height}
        paddingHorizontal={space[8]}
        subtle
        boldActive
      />
    </Scroll>
  );
}

export function NoMatchingChanges(props: {
  size: "page" | "row";
  truncated: boolean;
  clear: () => void;
}): JSX.Element {
  return (
    <EmptyState
      size={props.size}
      status="empty"
      loading={null}
      error={null}
      announce
      empty={{
        title: uiText("workspaceNoChangesMatch"),
        ...(props.truncated
          ? { description: uiText("workspaceMoreChanges") }
          : {}),
        actions: [{ label: uiText("clearFilters"), onPress: props.clear }],
      }}
    />
  );
}

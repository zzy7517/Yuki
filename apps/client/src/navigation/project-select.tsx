import { computed, View } from "nsh";
import { uiText } from "../i18n";
import { useHost } from "../services/host";
import { LayoutSelect } from "../ui";
import { Icon, Label, row, sizes } from "../components";
import { control, icon, space } from "../components/tokens";
import { projectLabels } from "./task-tree";

/** A project id always refers to the project itself, never a task worktree. */
export function ProjectSelect(props: {
  value: string;
  onChange: (value: string) => void;
}) {
  const host = useHost();
  const items = computed(() => {
    const projects = host
      .projects()
      .filter((p) => p.kind === "project" && !p.archived)
      .sort(
        (a, b) =>
          (b.lastActivityAt ?? b.updatedAt) - (a.lastActivityAt ?? a.updatedAt),
      );
    const names = projectLabels(projects);
    return [
      {
        value: "",
        title: uiText("chatWithoutProject"),
      },
      ...projects.map((p) => ({
        value: p.id,
        title: names.get(p.id) ?? p.name,
      })),
    ];
  });
  return (
    <LayoutSelect
      accessibilityLabel={uiText("chatWorkLocation")}
      trigger={
        <View
          style={{
            ...row,
            gap: space[4],
            height: control.md,
            cursor: "pointer",
          }}
        >
          <Label lines={1} variant="small" tone="ink" style={{ flexShrink: 1 }}>
            {items().find((one) => one.value === props.value)?.title ??
              uiText("chatUnknownFolder")}
          </Label>
          <Icon name="down" tone="muted" size={icon.sm} />
        </View>
      }
      searchable
      menuWidth={sizes.sidebar}
      items={items()}
      value={props.value}
      onChange={({ value }) => props.onChange(value ?? "")}
    />
  );
}

import type { BoardTaskView } from "@eta/client-contracts";
import { signal, View } from "nsh";
import { chosenEdge, colors, focusRing, Label, row } from "../components";
import { hoverFade } from "../components/motion";
import { control, icon, radius, space, weight } from "../components/tokens";
import { classic, Skin } from "../components/window-style";
import { DisclosureMark } from "../ui/disclosure";
import { uiText, useText } from "../i18n";
import { relativeTime, useHost } from "../services/host";
import { NavIcon } from "./explorer";
import { recentSidebarTasks } from "./recent-tasks";
import { TaskGlyph } from "../pages/tasks/status";

/**
 * Folded by hand. A task arriving or moving must not open the section again:
 * the list is read fresh on every change, and this flag is not.
 */
export const tasksSectionFolded = signal(false);

/** One preview row. The header above it is the nav row's own height. */
const rowHeight = space[32];

/**
 * Tasks in the expanded desktop sidebar. The title opens the full list, as the
 * nav row did. The mark beside it folds the two most recent tasks; the inbox's
 * title folds because it is not a way to its page, and this one is.
 */
export function TasksSection(props: {
  height?: number;
  selected: boolean;
  taskId: string;
  onOpenList: () => void;
  onOpenTask: (id: string) => void;
}) {
  const text = useText();
  const host = useHost();
  const c = colors();
  const skin = Skin();
  const tree = () => classic(skin());
  const headerHeight = () =>
    tree() ? control.md : (props.height ?? space[32]);
  const folded = () => tasksSectionFolded();
  const tasks = () => recentSidebarTasks(host.tasks());
  const shown = () => !folded() && tasks().length > 0;

  return (
    <View
      testID="sidebar-tasks-section"
      style={{ flexShrink: 0, minHeight: headerHeight() }}
    >
      <View
        style={{
          ...row,
          flexDirection: tree() ? "row-reverse" : "row",
          flexShrink: 0,
          height: headerHeight(),
          gap: space[4],
          backgroundColor: props.selected ? c().selected : "transparent",
          ...(tree()
            ? {
                paddingRight: space[8],
                ...chosenEdge(c(), props.selected, space[8]),
              }
            : {
                marginHorizontal: space[8],
                paddingLeft: space[8],
                paddingRight: 0,
                borderRadius: radius.md,
              }),
        }}
      >
        <View
          role="button"
          accessibilityLabel={text("tasks")}
          accessibilityState={{ selected: props.selected }}
          onPress={() => props.onOpenList()}
          hoverStyle={{
            backgroundColor: props.selected
              ? c().selected
              : tree()
                ? c().selected
                : c().selectedSoft,
          }}
          focusVisibleStyle={focusRing(c(), "inset")}
          style={{
            ...row,
            flex: 1,
            height: headerHeight(),
            gap: tree() ? space[4] : space[8],
            borderRadius: tree() ? 0 : radius.md,
            cursor: "pointer",
            ...hoverFade(),
          }}
        >
          <NavIcon
            name="tasks"
            size={icon.sm}
            tone={props.selected ? "ink" : "muted"}
            testID="sidebar-nav-icon-tasks"
          />
          <Label
            variant="small"
            tone={props.selected ? "ink" : "mutedInk"}
            weight={props.selected ? weight.medium : weight.regular}
            style={{ flex: 1 }}
          >
            {text("tasks")}
          </Label>
        </View>
        <View
          testID="sidebar-tasks-fold"
          role="button"
          accessibilityLabel={uiText(
            folded() ? "sidebarTasksExpand" : "sidebarTasksFold",
          )}
          accessibilityState={{ expanded: !folded() }}
          focusVisibleStyle={focusRing(c())}
          onPress={() => tasksSectionFolded.set(!folded())}
          style={{
            width: icon.lg,
            height: icon.lg,
            alignItems: "center",
            justifyContent: "center",
            cursor: "pointer",
          }}
        >
          <DisclosureMark open={!folded()} />
        </View>
      </View>
      <If when={shown()}>
        <Each of={tasks()} key={(task) => task.id}>
          {(task) => (
            <TaskPreview
              task={task()}
              selected={props.taskId !== "" && props.taskId === task().id}
              onPress={() => props.onOpenTask(task().id)}
            />
          )}
        </Each>
      </If>
    </View>
  );
}

function TaskPreview(props: {
  task: BoardTaskView;
  selected: boolean;
  onPress: () => void;
}) {
  const c = colors();
  const skin = Skin();
  const tree = () => classic(skin());
  const title = () => `#${props.task.number} ${props.task.title}`;
  // Not the inbox row's name (`#480 Title`): that row and this one can name
  // the same task, and a test or a reader has to tell them apart.
  const name = () =>
    `${uiText("task", { number: props.task.number })} ${props.task.title}`;
  return (
    <View
      testID={`sidebar-recent-task-${props.task.id}`}
      role="button"
      accessibilityLabel={name()}
      accessibilityState={{ selected: props.selected }}
      onPress={() => props.onPress()}
      hoverStyle={{
        backgroundColor: props.selected
          ? c().selected
          : tree()
            ? c().selected
            : c().selectedSoft,
      }}
      focusVisibleStyle={focusRing(c(), "inset")}
      style={{
        ...row,
        height: rowHeight,
        gap: space[8],
        backgroundColor: props.selected ? c().selected : "transparent",
        ...(tree()
          ? {
              paddingRight: space[8],
              ...chosenEdge(c(), props.selected, space[32]),
            }
          : {
              marginHorizontal: space[8],
              marginVertical: space[1],
              paddingHorizontal: space[8],
              borderRadius: radius.md,
            }),
        cursor: "pointer",
        ...hoverFade(),
      }}
    >
      <View style={{ width: icon.sm, alignItems: "center", flexShrink: 0 }}>
        <TaskGlyph status={props.task.status} size={icon.sm} />
      </View>
      <Label variant="small" lines={1} style={{ flex: 1, minWidth: 0 }}>
        {title()}
      </Label>
      <Label variant="caption" tone="muted" lines={1}>
        {relativeTime(props.task.updatedAt)}
      </Label>
    </View>
  );
}

import {
  compareTaskPinned,
  type BoardTaskStatus,
  type BoardTaskView,
} from "@yuki/client-contracts";
import type { Signal } from "nsh";
import type { Layout } from "../../components";
import { computed, View } from "nsh";
import {
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { control, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { Disclosure, hint } from "../../ui";
import { TaskTableRow } from "./list";
import { progressColor, statusName, TaskGlyph } from "./status";
import { UsageLine } from "./usage";

/** Order of status groups when the list is grouped by status. */
const statusOrder: BoardTaskStatus[] = [
  "todo",
  "in_progress",
  "in_review",
  "later",
  "blocked",
  "done",
  "backlog",
  "cancelled",
];

/** A parent's heading row over its subtasks (and the orphans'); its progress bar. */
const groupHeight = { tablet: 32, desktop: 28 } as const;
const progressWidth = { desktop: 80, tablet: 92 } as const;
const parentTitleMaxWidth = "55%";

export function TaskWorkspaceList(props: {
  layout: Layout;
  items: BoardTaskView[];
  groupByParent: boolean;
  foldedParents: Signal<string[]>;
  expanded: string[];
  onFoldStatus: (status: string) => void;
  onOpen: (id: string) => void;
}) {
  const host = useHost();
  const c = colors();
  const tablet = () => props.layout === "tablet";
  const column = (status: BoardTaskStatus) =>
    props.items
      .filter((task) => task.status === status)
      .sort(compareTaskPinned);
  /**
   * The tasks under their topmost parent, as deep as they go: a subtask of a subtask is a row
   * three levels in, not an orphan beside its grandparent's heading. A task whose parent the
   * filter left out is a root of its own, since the row it would sit under is not on the page.
   *
   * A parent heads a group while any of its subtasks is a row here, whether or not the host counts
   * it: `subtasks.total` leaves the cancelled ones out, and they stay on the board until they are
   * put away. A parent that is a heading only when it counts a subtask leaves those rows with
   * neither a group nor a place of their own.
   */
  const byParent = computed(() => {
    const shown = new Set(props.items.map((task) => task.id));
    const children = new Map<string, BoardTaskView[]>();
    for (const task of props.items) {
      if (task.parentId === null || task.parentId === undefined) continue;
      if (!shown.has(task.parentId)) continue;
      const entries = children.get(task.parentId) ?? [];
      entries.push(task);
      children.set(task.parentId, entries);
    }
    for (const list of children.values())
      list.sort((a, b) => a.number - b.number);
    /** A task with no parent on the page: the top of a tree of its own. */
    const atTop = (task: BoardTaskView) =>
      task.parentId === null ||
      task.parentId === undefined ||
      !shown.has(task.parentId);
    /** Every task under one parent, nearest first, each with how far under it sits. */
    const under = (parent: BoardTaskView) => {
      const found: { task: BoardTaskView; depth: number }[] = [];
      const walk = (id: string, depth: number) => {
        for (const child of children.get(id) ?? []) {
          found.push({ task: child, depth });
          walk(child.id, depth + 1);
        }
      };
      walk(parent.id, 1);
      return found;
    };
    const roots = props.items.filter(
      (task) =>
        (!!task.subtasks?.total || children.has(task.id)) && atTop(task),
    );
    const groups = roots
      .map((parent) => ({ parent, children: under(parent) }))
      .sort((a, b) =>
        compareTaskPinned(
          {
            pinned:
              a.parent.pinned === true ||
              a.children.some((one) => one.task.pinned === true),
          },
          {
            pinned:
              b.parent.pinned === true ||
              b.children.some((one) => one.task.pinned === true),
          },
        ),
      );
    const headed = new Set(groups.map((group) => group.parent.id));
    return {
      groups,
      // What stands alone: at the top of the page, and the head of no group.
      orphans: props.items
        .filter((task) => atTop(task) && !headed.has(task.id))
        .sort(compareTaskPinned),
    };
  });
  return (
    <SmoothScroll style={grow}>
      <View
        style={{
          padding: props.groupByParent ? 0 : space[24],
          gap: props.groupByParent ? 0 : space[12],
        }}
      >
        <If when={props.groupByParent}>
          <Each of={byParent().groups} key={(group) => group.parent.id}>
            {(group) => {
              const isFolded = () =>
                props.foldedParents().includes(group().parent.id);
              return (
                <View>
                  <Disclosure.Root
                    open={() => !isFolded()}
                    animated
                    onOpenChange={(next) =>
                      props.foldedParents.update((ids) =>
                        next
                          ? ids.filter((id) => id !== group().parent.id)
                          : [...ids, group().parent.id],
                      )
                    }
                  >
                    {/* The group's head folds its subtasks: a disclosure, arrow first; the
                        title still opens the parent task. */}
                    <Disclosure.Trigger
                      label={group().parent.title}
                      style={{
                        paddingLeft: tablet() ? space[16] : space[8],
                        gap: tablet() ? space[8] : 0,
                        borderBottomWidth: 1,
                        borderColor: c().border,
                        backgroundColor: tablet() ? c().selected : c().surface,
                      }}
                    >
                      <View
                        role="link"
                        accessibilityLabel={group().parent.title}
                        onPress={() => props.onOpen(group().parent.id)}
                        focusVisibleStyle={focusRing(c())}
                        style={{
                          ...row,
                          flex: 1,
                          height: tablet()
                            ? groupHeight.tablet
                            : groupHeight.desktop,
                          paddingRight: space[16],
                          gap: space[8],
                          cursor: "pointer",
                        }}
                      >
                        <TaskGlyph
                          status={group().parent.status}
                          size={icon.sm}
                        />
                        <Label
                          variant="small"
                          weight={weight.strong}
                          lines={1}
                          style={{
                            flexShrink: 1,
                            minWidth: 0,
                            maxWidth: parentTitleMaxWidth,
                          }}
                        >
                          {group().parent.title}
                        </Label>
                        <If when={group().parent.pinned === true}>
                          <View
                            testID={`task-group-pin-mark-${group().parent.id}`}
                            accessibilityLabel={uiText("taskPriorityPinned")}
                            tooltip={hint(uiText("taskPriorityPinned"), c)}
                            style={{ flexShrink: 0 }}
                          >
                            <Icon name="pin" size={icon.sm} tone="muted" />
                          </View>
                        </If>
                        <Label
                          variant="caption"
                          tone="muted"
                          lines={1}
                          style={{ flex: 1 }}
                        >
                          {uiText("subtasksDone", {
                            number: group().parent.number,
                            value2: group().parent.subtasks?.total ?? 0,
                            value3: group().parent.subtasks?.done ?? 0,
                            value4: group().parent.subtasks?.total ?? 0,
                          })}
                        </Label>
                        <UsageLine
                          task={group().parent}
                          variant="caption"
                          style={{ flexShrink: 0, marginRight: space[8] }}
                        />
                        <View
                          style={{
                            ...row,
                            gap: space[2],
                            width:
                              props.layout === "desktop"
                                ? progressWidth.desktop
                                : progressWidth.tablet,
                          }}
                        >
                          <Each
                            of={host
                              .tasks()
                              .filter(
                                (child) => child.parentId === group().parent.id,
                              )
                              .sort((a, b) => a.number - b.number)}
                            key={(child) => child.id}
                          >
                            {(child) => (
                              <View
                                style={{
                                  height: space[4],
                                  flex: 1,
                                  backgroundColor: progressColor(
                                    child().status,
                                    c(),
                                  ),
                                }}
                              />
                            )}
                          </Each>
                        </View>
                      </View>
                    </Disclosure.Trigger>
                    <Disclosure.Content>
                      <Each of={group().children} key={(one) => one.task.id}>
                        {(one) => (
                          <TaskTableRow
                            layout={props.layout}
                            depth={one().depth}
                            item={one().task}
                            onOpen={() => props.onOpen(one().task.id)}
                          />
                        )}
                      </Each>
                    </Disclosure.Content>
                  </Disclosure.Root>
                </View>
              );
            }}
          </Each>
          <If when={byParent().orphans.length}>
            <View>
              <View
                style={{
                  ...row,
                  height: tablet() ? groupHeight.tablet : groupHeight.desktop,
                  paddingHorizontal: space[16],
                  gap: tablet() ? space[8] : space[4],
                  backgroundColor: tablet() ? c().selected : c().surface,
                  borderBottomWidth: 1,
                  borderColor: c().border,
                }}
              >
                <Label variant="caption" tone="mutedInk">
                  {uiText("notPartOfAnything")}
                </Label>
                <Label variant="caption" tone="muted">
                  {byParent().orphans.length}
                </Label>
              </View>
              <Each of={byParent().orphans} key={(task) => task.id}>
                {(task) => (
                  <TaskTableRow
                    layout={props.layout}
                    item={task()}
                    onOpen={() => props.onOpen(task().id)}
                  />
                )}
              </Each>
            </View>
          </If>
        </If>
        <If when={!props.groupByParent}>
          <Each of={statusOrder}>
            {(status) => (
              <Disclosure.Root
                open={() => !props.expanded.includes(status())}
                onOpenChange={() => props.onFoldStatus(status())}
              >
                <Disclosure.Trigger
                  label={`${statusName(status())} ${column(status()).length}`}
                  style={{ alignSelf: "flex-start", minHeight: control.md }}
                />
                <Disclosure.Content>
                  <Each of={column(status())} key={(task) => task.id}>
                    {(task) => (
                      <TaskTableRow
                        layout={props.layout}
                        item={task()}
                        onOpen={() => props.onOpen(task().id)}
                      />
                    )}
                  </Each>
                </Disclosure.Content>
              </Disclosure.Root>
            )}
          </Each>
        </If>
      </View>
    </SmoothScroll>
  );
}

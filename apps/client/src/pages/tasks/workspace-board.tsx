import type { BoardTaskStatus, BoardTaskView } from "@eta/client-contracts";
import type { Layout } from "../../components";
import type { taskDropZones } from "./drag";
import { computed, Scroll, View } from "nsh";
import {
  colors,
  focusRing,
  grow,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { hoverFade } from "../../components/motion";
import { uiText } from "../../i18n";
import { DisclosureMark } from "../../ui/disclosure";
import { touchScreen } from "../../components/menu";
import { control, icon, space } from "../../components/tokens";
import { BoardCard } from "./board-card";
import { statusName, TaskGlyph } from "./status";

const mainStatuses: BoardTaskStatus[] = [
  "todo",
  "in_progress",
  "in_review",
  "blocked",
  "done",
];

/** Every column the board draws, in its order: where a task is waited on first, and the two that
 * are put away last. Each one is a column of its own, of the same width and with a card's room:
 * a status that holds a task is not a rail. */
export const visibleStatuses: BoardTaskStatus[] = [
  ...mainStatuses,
  "backlog",
  "cancelled",
];

/** Fixed column width for board view. */
const columnWidth = {
  desktop: 240,
  tablet: 160,
};
const foldedWidth = 132;

export function TaskWorkspaceBoard(props: {
  layout: Layout;
  items: BoardTaskView[];
  folded: BoardTaskStatus[];
  selected?: string;
  onToggle: (status: BoardTaskStatus) => void;
  drag: ReturnType<typeof taskDropZones<BoardTaskStatus>>;
  onOpen: (id: string) => void;
}) {
  const c = colors();
  const tablet = (): boolean => props.layout === "tablet";
  const boardDrag = props.drag;
  /** The column the pointer carries a held card over: it washes under it, over the pointer's
   * fade (`hoverFade`), and goes back when the card is dropped or put down. */
  const tinted = (status: BoardTaskStatus): boolean =>
    Boolean(boardDrag.active()) && boardDrag.over() === status;
  const grouped = computed(() => {
    const columns = new Map<BoardTaskStatus, BoardTaskView[]>();
    for (const task of props.items) {
      const group = columns.get(task.status);
      if (group) {
        group.push(task);
      } else {
        columns.set(task.status, [task]);
      }
    }
    return columns;
  });
  const column = (status: BoardTaskStatus): BoardTaskView[] =>
    grouped().get(status) ?? [];
  const folded = (status: BoardTaskStatus): boolean =>
    props.folded.includes(status);
  return (
    <Scroll
      horizontal
      style={{ ...grow }}
      contentStyle={{
        paddingHorizontal: tablet() ? space[16] : space[24],
        paddingTop: space[12],
        paddingBottom: tablet() ? space[12] : 0,
        gap: space[8],
        height: "100%",
      }}
    >
      <View
        style={{ ...row, gap: space[8], alignItems: "stretch", height: "100%" }}
      >
        <Each of={visibleStatuses}>
          {(status) => (
            <View
              ref={(view) => boardDrag.register(status(), view)}
              onMouseMove={() => boardDrag.pointerOver(status())}
              style={{
                width: folded(status())
                  ? foldedWidth
                  : tablet()
                    ? columnWidth.tablet
                    : columnWidth.desktop,
                minWidth: 0,
                backgroundColor: tinted(status())
                  ? c().selectedSoft
                  : c().canvas,
                ...hoverFade(),
              }}
            >
              <View
                role="button"
                accessibilityLabel={uiText("kanbanColumn", {
                  name: statusName(status()),
                  count: column(status()).length,
                })}
                accessibilityState={{ expanded: !folded(status()) }}
                onPress={() => props.onToggle(status())}
                focusVisibleStyle={focusRing(c(), "inset")}
                hoverStyle={{ backgroundColor: c().selectedSoft }}
                style={{
                  ...row,
                  cursor: "pointer",
                  gap: tablet() ? space[4] : space[8],
                  height: touchScreen ? control.touch : control.lg,
                  paddingLeft: tablet() ? 0 : space[2],
                }}
              >
                <DisclosureMark open={!folded(status())} />
                <If when={!folded(status())}>
                  <TaskGlyph status={status()} size={icon.sm} />
                </If>
                <Label variant="small" lines={1} style={{ flexShrink: 1 }}>
                  {statusName(status())}
                </Label>
                <Label variant="small" tone="muted">
                  {column(status()).length}
                </Label>
              </View>
              <If when={!folded(status())}>
                <SmoothScroll
                  style={{ ...grow, marginTop: space[8] }}
                  scrollbar={false}
                >
                  <View style={{ gap: space[8] }}>
                    <Each of={column(status())} key={(task) => task.id}>
                      {(task) => (
                        <BoardCard
                          task={task()}
                          selected={props.selected === task().id}
                          layout={props.layout}
                          drag={boardDrag}
                          draggable={
                            props.layout === "desktop" && !task().subtasks
                          }
                          onOpen={() => props.onOpen(task().id)}
                        />
                      )}
                    </Each>
                  </View>
                </SmoothScroll>
              </If>
            </View>
          )}
        </Each>
      </View>
    </Scroll>
  );
}

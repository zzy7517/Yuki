import type { JSX } from "nsh";
import type { Layout } from "../../components";
import { effect, signal, View } from "nsh";
import { colors, fill, grow, row } from "../../components";
import { border } from "../../components/tokens";
import { pushed } from "../../components/motion";
import { usePixelOffice } from "../../plugins/task-views";
import { TaskDetail } from "./task-detail";
import { Tasks } from "./tasks";

/** The list beside an open task on a tablet. */
export const taskPaneListWidth = 300;
const minimumSplitWidth = 840;
const minimumStackHeight = 700;
const officeHeight = "38%";
const officeWidth = "54%";

export function TaskWorkspace(props: {
  layout: Layout;
  taskId: string;
  hidden?: boolean;
  unread?: () => JSX.Element;
  /** Only the tasks of this project, when the list is a project's. */
  projectId?: string;
  onOpen: (id: string) => void;
  onRelatedTask: (id: string) => void;
  onClose: () => void;
  /** Off for a project where no task can be started: New is closed on the list. */
  canCreate?: boolean;
  onCreate: () => void;
}) {
  const c = colors();
  // On a phone the task comes in over the list and goes back off it, the list drawn while it
  // moves (`pushed`); another task taking its place comes in within it. The larger layouts
  // change at once.
  const phone = () => props.layout === "phone";
  const push = pushed();
  // Only a selection inside the room keeps it on screen. Deep links, history
  // and related tasks keep their normal workspace and navigation behaviour.
  const office = usePixelOffice();
  const roomTask = signal("");
  const size = signal({ width: 0, height: 0 });
  const sideBySide = () => size().width >= minimumSplitWidth;
  const canShare = () => sideBySide() || size().height >= minimumStackHeight;
  const inOffice = () => !!props.taskId && roomTask() === props.taskId;
  const sharing = () => inOffice() && canShare();
  const stacked = () => sharing() && !sideBySide();
  effect(() => {
    if (!props.taskId || !office.available()) roomTask.set("");
  });
  /** The task going back off the list, drawn while it goes. */
  let leaving = "";
  /** Runs a change of the open task, then moves it as it changed: done in the same turn, so no
   * frame shows the list or the task without the other. */
  const moving =
    <A extends unknown[]>(change: (...args: A) => void) =>
    (...args: A) => {
      const was = props.taskId;
      change(...args);
      const id = props.taskId;
      if (!phone() || id === was) return;
      if (id && !was) void push.enter();
      else if (id) push.swap("end");
      else {
        leaving = was;
        void push.leave();
      }
    };
  const open = moving((id: string) => props.onOpen(id));
  const related = moving((id: string) => props.onRelatedTask(id));
  const close = moving(() => props.onClose());
  function openInOffice(id: string) {
    if (!canShare()) return open(id);
    roomTask.set(id);
    props.onOpen(id);
  }
  const listHidden = () => !!props.taskId && !push.under();
  const detail = (id: string) => (
    <TaskDetail
      id={id}
      unread={props.unread}
      layout={sharing() ? (stacked() ? "phone" : "tablet") : props.layout}
      onClose={() => (inOffice() ? props.onClose() : close())}
      onTask={related}
    />
  );
  return (
    <View
      onLayout={({ bounds }) => size.set(bounds.size)}
      style={{
        ...grow,
        ...row,
        flexDirection: stacked() ? "column" : "row",
        alignItems: "stretch",
        backgroundColor: c().canvas,
      }}
    >
      <View
        style={
          sharing()
            ? {
                flexShrink: 0,
                borderColor: c().border,
                ...(stacked()
                  ? { height: officeHeight, borderBottomWidth: border.hair }
                  : { width: officeWidth, borderRightWidth: border.hair }),
              }
            : props.taskId && props.layout === "tablet"
              ? {
                  width: taskPaneListWidth,
                  flexShrink: 0,
                  borderRightWidth: 1,
                  borderColor: c().border,
                }
              : { ...grow, display: listHidden() ? "none" : "flex" }
        }
      >
        <Tasks
          hidden={props.hidden}
          layout={props.layout}
          projectId={props.projectId}
          condensed={!sharing() && !!props.taskId && props.layout === "tablet"}
          officeLayout={sharing() ? (stacked() ? "stack" : "side") : undefined}
          onOfficeOpen={openInOffice}
          onExpand={() => roomTask.set("")}
          selected={props.taskId}
          unread={() => <If when={!props.taskId}>{props.unread?.()}</If>}
          onOpen={open}
          canCreate={props.canCreate}
          onCreate={props.onCreate}
        />
      </View>
      <If when={props.taskId || (phone() && push.leaving())}>
        <If
          when={phone() && !inOffice()}
          else={<Each of={[props.taskId]}>{(id) => detail(id())}</Each>}
        >
          <View
            style={{
              ...fill,
              ...push.style(),
              pointerEvents: push.leaving() ? "none" : "auto",
            }}
          >
            <Each of={[props.taskId || leaving]}>{(id) => detail(id())}</Each>
          </View>
        </If>
      </If>
    </View>
  );
}

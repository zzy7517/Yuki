import { type Layout, colors, fill, grow, row, pushed } from "../../ui";
import { type JSX, View } from "nsh";

import { TaskDetail } from "./task-detail";
import { Tasks } from "./tasks";

/** The list beside an open task on a tablet. */
export const taskPaneListWidth = 300;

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
}): JSX.Element {
  const c = colors();
  // On a phone the task comes in over the list and goes back off it, the list drawn while it
  // moves (`pushed`); another task taking its place comes in within it. The larger layouts
  // change at once.
  const phone = (): boolean => props.layout === "phone";
  const push = pushed();
  /** The task going back off the list, drawn while it goes. */
  let leaving = "";
  /** Runs a change of the open task, then moves it as it changed: done in the same turn, so no
   * frame shows the list or the task without the other. */
  const moving =
    <A extends unknown[]>(change: (...args: A) => void) =>
    (...args: A): void => {
      const was = props.taskId;
      change(...args);
      const id = props.taskId;
      if (!phone() || id === was) {
        return;
      }
      if (id && !was) {
        void push.enter();
      } else if (id) {
        push.swap("end");
      } else {
        leaving = was;
        void push.leave();
      }
    };
  const open = moving((id: string) => {
    props.onOpen(id);
  });
  const related = moving((id: string) => {
    props.onRelatedTask(id);
  });
  const close = moving(() => {
    props.onClose();
  });
  const listHidden = (): boolean => props.taskId !== "" && !push.under();
  const detail = (id: string): JSX.Element => (
    <TaskDetail
      id={id}
      covered={props.hidden === true}
      unread={props.unread}
      layout={props.layout}
      onClose={close}
      onTask={related}
    />
  );
  return (
    <View
      style={{
        ...grow,
        ...row,
        alignItems: "stretch",
        backgroundColor: c().canvas,
      }}
    >
      <View
        style={
          props.taskId && props.layout === "tablet"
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
          condensed={!!props.taskId && props.layout === "tablet"}
          selected={props.taskId}
          unread={() => <If when={!props.taskId}>{props.unread?.()}</If>}
          onOpen={open}
          canCreate={props.canCreate}
          onCreate={props.onCreate}
        />
      </View>
      <If when={props.taskId || (phone() && push.leaving())}>
        <If
          when={phone()}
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

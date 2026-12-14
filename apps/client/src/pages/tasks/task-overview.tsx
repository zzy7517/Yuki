import type { BoardTaskDetail } from "@eta/client-contracts";
import type { Layout } from "../../components";
import type { TaskDetailState } from "./task-detail-state";
import { DesktopOverview } from "./desktop-overview";
import { PhoneOverview } from "./phone-overview";
import { TabletOverview } from "./tablet-overview";

/**
 * Which arrangement a task's page gets on a screen of its own: the desktop's column with its rail
 * beside it, the tablet's one column with the facts laid across it, or the phone's stack. The
 * parts are the same in all three; only where they sit changes. `TaskDetail` made the state this
 * reads, and a task opened in the chat's side panel is not one of the three: it is docked, which
 * `TaskDetail` arranges itself.
 */
export function TaskOverview(props: {
  item: BoardTaskDetail;
  layout: Layout;
  onTask: (id: string) => void;
  state: TaskDetailState;
}) {
  return (
    <If
      when={props.layout !== "tablet"}
      else={
        <TabletOverview
          item={props.item}
          onTask={props.onTask}
          state={props.state}
        />
      }
    >
      <If
        when={!props.state.side()}
        else={
          <DesktopOverview
            item={props.item}
            onTask={props.onTask}
            state={props.state}
          />
        }
      >
        <PhoneOverview
          item={props.item}
          layout={props.layout}
          onTask={props.onTask}
          state={props.state}
        />
      </If>
    </If>
  );
}

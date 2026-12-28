import type { JSX } from "nsh";
import { Button, control } from "../../ui";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import type { TaskDetailState } from "./task-detail-state";

export interface TaskStatusProps {
  state: Pick<
    TaskDetailState,
    "phone" | "task" | "changing" | "submitting" | "change"
  >;
  narrow: boolean;
}

export function TaskStatusActions(props: TaskStatusProps): JSX.Element {
  const host = useHost();
  const state = props.state;
  const disabled = (): boolean =>
    state.changing() || state.submitting() || host.status() !== "open";
  const size = (): number => (state.phone() ? control.touch : control.md);
  return (
    <>
      <Button
        testID="composer-task-done"
        label={uiText("taskCompleted")}
        tooltip={uiText("taskCompleted")}
        icon="check"
        iconOnly={props.narrow}
        size={size()}
        tone="ghost"
        disabled={disabled()}
        onPress={() => {
          state.change("done");
        }}
      />
      <If when={state.task()?.status !== "later"}>
        <Button
          testID="composer-task-later"
          label={uiText("taskLater")}
          tooltip={uiText("taskLater")}
          icon="clock"
          iconOnly={props.narrow}
          size={size()}
          tone="ghost"
          disabled={disabled()}
          onPress={() => {
            state.change("later");
          }}
        />
      </If>
    </>
  );
}

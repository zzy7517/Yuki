import {
  Button,
  Label,
  row,
  Selectable,
  control,
  space,
  weight,
  Meter,
} from "../../ui";
import type { StoredTask, TaskStatus } from "@yuki/client-contracts";
import { signal, View, type JSX } from "nsh";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";

import { TaskGlyph } from "../tasks/status";

const statuses = {
  pending: { glyph: "todo", label: "taskToDo" },
  in_progress: { glyph: "in_progress", label: "taskInProgress" },
  completed: { glyph: "done", label: "taskCompleted" },
  cancelled: { glyph: "cancelled", label: "taskCancelled" },
} as const satisfies Record<
  TaskStatus,
  { glyph: string; label: Parameters<typeof uiText>[0] }
>;

/** The runtime owns the plan. Only a running step can be stopped. */
export function AgentPlan(props: {
  session: string;
  steps: StoredTask[];
  completed: number;
  archived: boolean;
}): JSX.Element {
  const host = useHost();
  const online = (): boolean => host.state().status === "open";
  return (
    <View style={{ gap: space[4] }}>
      <Meter
        value={props.completed}
        max={props.steps.length}
        tone="ink"
        linear
      />
      <If when={!online()}>
        <View style={{ ...row, gap: space[8] }}>
          <Label variant="caption" tone="muted" style={{ flex: 1 }}>
            {uiText("runReconnectStatus")}
          </Label>
          <Button
            label={uiText("retry")}
            tone="ghost"
            onPress={host.reconnect}
          />
        </View>
      </If>
      <Each of={props.steps} key={(step) => step.id}>
        {(step) => {
          const status = () => statuses[step().status];
          const active = (): boolean => step().status === "in_progress";
          const busy = signal(false);
          async function stop(): Promise<void> {
            if (busy() || !active()) {
              return;
            }
            const args = { session: props.session, taskId: step().id };
            busy.set(true);
            try {
              await host.action(async () => {
                await host.call("sessions", "stopTask", args);
              });
            } finally {
              busy.set(false);
            }
          }
          return (
            <View style={{ ...row, minHeight: control.md, gap: space[8] }}>
              <TaskGlyph status={status().glyph} />
              <Selectable style={{ flex: 1, minWidth: 0 }}>
                <Label
                  variant="small"
                  weight={active() ? weight.medium : weight.regular}
                  tone={
                    step().status === "completed" ||
                    step().status === "cancelled"
                      ? "muted"
                      : "ink"
                  }
                >
                  {step().content}
                </Label>
              </Selectable>
              <Label variant="caption" tone={active() ? "blue" : "muted"}>
                {uiText(status().label)}
              </Label>
              <If
                when={
                  active() && !props.archived && host.can("sessions.stopTask")
                }
              >
                <Button
                  label={uiText("stop")}
                  tone="ghost"
                  size={control.sm}
                  labelVariant="caption"
                  disabled={!online()}
                  busy={busy()}
                  onPress={() => void stop()}
                />
              </If>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

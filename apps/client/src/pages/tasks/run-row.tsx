import type { LogBlock, TaskRunView } from "@eta/client-contracts";
import { signal, View } from "nsh";
import { Icon, Label, row } from "../../components";
import { SpinningIcon } from "../../components/spinner";
import { touchScreen } from "../../components/menu";
import { control, icon, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { Button } from "../../ui";
import { taskMoment } from "./facts";
import { useRunBlocks } from "./run-blocks";
import { latestSteps, runningActivity, runSteps } from "./run-fold";
import { isActiveRunStatus, runClock, runElapsed } from "./run-log";
import { runStateText } from "./run-state";

function RunMark(props: { status: TaskRunView["status"] }) {
  if (props.status === "failed")
    return <Icon name="warning" size={icon.md} tone="red" />;
  if (props.status === "completed")
    return <Icon name="check" size={icon.md} tone="green" />;
  if (props.status === "interrupted")
    return <Icon name="stop" size={icon.md} tone="muted" />;
  if (props.status === "queued")
    return <Icon name="info" size={icon.md} tone="muted" />;
  return <SpinningIcon name="spinner" running size={icon.md} tone="blue" />;
}

function stepLine(block: LogBlock): string {
  if (block.type === "tool") return block.name;
  if (
    block.type === "thinking" ||
    block.type === "text" ||
    block.type === "error"
  )
    return block.text.replace(/\s+/g, " ");
  return "";
}

/** One run on the task page: status, steps, duration, the log, and stop or retry. */
export function RunTimelineRow(props: {
  run: TaskRunView;
  taskId?: string;
  nextRunAt?: number;
  onLog?: (run: TaskRunView) => void;
  /** False while another run of the task has not ended: the host would refuse a new one. */
  canRetry?: boolean;
}) {
  const host = useHost();
  const open = signal(false);
  const earlier = signal(false);
  const now = runClock(() => isActiveRunStatus(props.run.status));
  const { blocks } = useRunBlocks(
    () => props.run,
    () => props.nextRunAt,
  );
  const steps = () => runSteps(blocks());
  const windowed = () => latestSteps(steps(), earlier());
  const active = () => isActiveRunStatus(props.run.status);
  const word = () =>
    props.run.status === "running"
      ? runningActivity(blocks()) || runStateText("running", "timeline")
      : runStateText(props.run.status, "timeline");
  const buttonSize = () => (touchScreen ? control.touch : control.sm);
  function stop() {
    const taskId = props.taskId;
    if (!taskId) return;
    void host
      .call("tasks", "interrupt", { taskId, runId: props.run.id })
      .catch(() => {});
  }
  function retry() {
    const taskId = props.taskId;
    if (!taskId) return;
    void host.call("tasks", "rerun", { taskId }).catch(() => {});
  }
  return (
    <View testID="run-row" style={{ gap: space[4] }}>
      <View
        style={{
          ...row,
          alignItems: "center",
          gap: space[8],
          flexWrap: "wrap",
          minWidth: 0,
        }}
      >
        <RunMark status={props.run.status} />
        {/* design-value: half the row, so a long status cannot stretch it */}
        <View style={{ maxWidth: "50%", flexShrink: 1, minWidth: 0 }}>
          <Label variant="small" lines={1}>
            {word()}
          </Label>
        </View>
        <Button
          label={uiText("runSteps", { count: steps().length })}
          tone="ghost"
          size={buttonSize()}
          expanded={open()}
          onPress={() => open.set(!open())}
        />
        <Label variant="caption" tone="muted">
          {runElapsed(props.run, now())}
        </Label>
        <If when={props.onLog && props.run.sessionId}>
          <Button
            icon="scroll"
            iconOnly
            tone="ghost"
            size={buttonSize()}
            label={uiText("executionLog")}
            tooltip={uiText("executionLog")}
            onPress={() => props.onLog?.(props.run)}
          />
        </If>
        <If when={props.taskId && active()}>
          <Button
            label={uiText("stop")}
            tone="ghost"
            size={buttonSize()}
            onPress={stop}
          />
        </If>
        <If when={props.taskId && !active() && props.canRetry !== false}>
          <Button
            label={uiText("runRetry")}
            tone="ghost"
            size={buttonSize()}
            onPress={retry}
          />
        </If>
      </View>
      <If when={open()}>
        <View
          testID="run-steps"
          style={{ gap: space[4], paddingLeft: space[24] }}
        >
          <If when={windowed().hidden > 0}>
            <Button
              label={uiText("earlierSteps", { count: windowed().hidden })}
              tone="ghost"
              size={buttonSize()}
              onPress={() => earlier.set(true)}
            />
          </If>
          <Each of={windowed().shown} key={(block) => block.id}>
            {(block) => (
              <Label variant="caption" tone="muted" lines={1}>
                {stepLine(block())}
              </Label>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

/** Consecutive finished runs that published nothing, as one line. */
export function QuietRuns(props: {
  runs: TaskRunView[];
  taskId?: string;
  /** False while another run of the task has not ended: the host would refuse a new one. */
  canRetry?: boolean;
}) {
  const host = useHost();
  const first = () => props.runs[0]!;
  const last = () => props.runs[props.runs.length - 1]!;
  const buttonSize = () => (touchScreen ? control.touch : control.sm);
  return (
    <View
      testID="quiet-runs"
      style={{
        ...row,
        alignItems: "center",
        gap: space[8],
        flexWrap: "wrap",
        minWidth: 0,
      }}
    >
      <Icon name="check" size={icon.md} tone="muted" />
      <Label variant="caption" tone="muted">
        {uiText("quietRunSpan", {
          count: props.runs.length,
          start: taskMoment(first().createdAt),
          end: taskMoment(last().finishedAt ?? last().createdAt),
        })}
      </Label>
      <If when={props.taskId && props.canRetry !== false}>
        <Button
          label={uiText("runRetry")}
          tone="ghost"
          size={buttonSize()}
          onPress={() => {
            const taskId = props.taskId;
            if (taskId)
              void host.call("tasks", "rerun", { taskId }).catch(() => {});
          }}
        />
      </If>
    </View>
  );
}

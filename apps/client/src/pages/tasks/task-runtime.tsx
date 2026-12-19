import type { AgentRuntimeInfo } from "@eta/client-contracts";
import { isActiveRunStatus } from "@eta/client-contracts";
import { signal } from "nsh";
import { ActionItem, ActionMenu } from "../../components";
import { control } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { runtimeName } from "../../services/machine-refusal";
import { askRuntime, askRuntimeIds } from "../settings/runtimes/status";
import type { TaskDetailState } from "./task-detail-state";

const phoneWidth = 108;
const desktopWidth = 220;
const menuWidth = 304;

export function TaskRuntime(props: { state: TaskDetailState }) {
  const host = useHost();
  const agent = props.state.executor;
  const task = props.state.task;
  const options = signal<AgentRuntimeInfo[]>([]);
  const loading = signal(false);
  const failed = signal(false);
  const saving = signal(false);
  let generation = 0;
  // Probe only on open. One slow CLI must not delay the other choices.
  async function load(ticket: number) {
    const machine = agent()?.machineId;
    loading.set(true);
    failed.set(false);
    options.set([]);
    try {
      const ids = await askRuntimeIds(host, machine);
      if (ticket !== generation) return;
      await Promise.all(
        ids
          .filter((id) => id !== agent()?.runtime)
          .map(async (id) => {
            const info = await askRuntime(host, machine, id).catch(() => {
              if (ticket === generation) failed.set(true);
              return undefined;
            });
            if (ticket === generation && info?.status === "available")
              options.update((rows) =>
                [...rows, info].sort((a, b) => a.label.localeCompare(b.label)),
              );
          }),
      );
    } finally {
      if (ticket === generation) loading.set(false);
    }
  }
  async function choose(runtime: string | null) {
    const item = task();
    if (
      !item ||
      saving() ||
      isActiveRunStatus(item.runStatus) ||
      (item.runtimeOverride ?? null) === runtime
    )
      return;
    saving.set(true);
    try {
      await host.action(() =>
        host.call("tasks", "setRuntime", { taskId: item.id, runtime }),
      );
    } finally {
      saving.set(false);
    }
  }
  const current = () =>
    runtimeName(task()?.runtimeOverride ?? agent()?.runtime ?? "");
  return (
    <ActionMenu
      label={uiText("taskRuntime")}
      sheetTitle={uiText("taskRuntime")}
      value={() =>
        props.state.phone() ? current() : [agent()?.name, current()].join(" · ")
      }
      truncateValue
      triggerStyle={{
        height: control.md,
        maxWidth: props.state.phone() ? phoneWidth : desktopWidth,
        flexShrink: 1,
      }}
      popupWidth={menuWidth}
      disabled={saving() || isActiveRunStatus(task()?.runStatus)}
      onOpenChange={(open) => {
        const ticket = ++generation;
        if (open) void host.action(() => load(ticket));
      }}
    >
      <ActionItem
        label={uiText("taskRuntimeDefault")}
        detail={runtimeName(agent()?.runtime ?? "")}
        checked={() => !task()?.runtimeOverride}
        onSelect={() => void choose(null)}
      />
      <Each of={options()}>
        {(one) => (
          <ActionItem
            label={one().label}
            checked={() => task()?.runtimeOverride === one().id}
            onSelect={() => void choose(one().id)}
          />
        )}
      </Each>
      <ActionItem
        disabled
        label={uiText("taskRuntimeHint")}
        onSelect={() => {}}
      />
      <If when={loading() || failed() || !options().length}>
        <ActionItem
          disabled
          label={
            loading()
              ? uiText("checking")
              : failed()
                ? uiText("runtimeProbeFailed")
                : uiText("taskRuntimeNone")
          }
          onSelect={() => {}}
        />
      </If>
    </ActionMenu>
  );
}

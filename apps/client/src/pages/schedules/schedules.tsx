import {
  type Layout,
  ActionItem,
  ActionMenu,
  Button,
  colors,
  dialogWidth,
  grow,
  Header,
  Icon,
  Label,
  Modal,
  row,
  Selectable,
  SmoothScroll,
  icon,
  radius,
  space,
  weight,
  Badge,
  Empty,
  Segmented,
} from "../../ui";
import type {
  MachineView,
  ScheduleRunView,
  ScheduleView,
} from "@yuki/client-contracts";

import { signal, View, type JSX } from "nsh";

import { ListSkeleton } from "../../components/loading-skeleton";
import { showToast } from "../../components/toast";

import { uiText, useText } from "../../i18n";
import { follow, relativeTime, useHost } from "../../services/host";
import { shortDateTime } from "../../services/time-format";
import { useLoadState } from "../../services/load-status";

import { ScheduleFormModal } from "./schedule-form";

type Bucket = "runnable" | "ended";

const runsModalHeight = 520;

function formatClock(ms: number | null): string {
  return shortDateTime(ms);
}

export function Schedules(props: {
  layout: Layout;
  onOpenConversation: (id: string) => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const text = useText();
  const phone = (): boolean => props.layout === "phone";

  follow(() => "schedules");
  const load = useLoadState({ targets: () => ["schedules"] });
  const bucket = signal<Bucket>("runnable");
  const formOpen = signal(false);
  const editing = signal<ScheduleView | undefined>();
  const runsFor = signal<ScheduleView | undefined>();
  const runsList = signal<ScheduleRunView[]>([]);
  const runsLoading = signal(false);
  const busyId = signal("");

  const machines = (): MachineView[] => host.list<MachineView>("machines");
  const allSchedules = (): ScheduleView[] =>
    host.list<ScheduleView>("schedules");
  const visibleSchedules = (): ScheduleView[] =>
    allSchedules().filter((entry) =>
      bucket() === "runnable"
        ? entry.status !== "completed"
        : entry.status === "completed",
    );

  const projectName = (projectId: string): string =>
    host.projectDisplay(projectId)?.name ?? projectId;

  const agentName = (schedule: ScheduleView): string => {
    if (schedule.agentId !== null && schedule.agentId !== "") {
      const found = host.agent(schedule.agentId);
      if (found) {
        return found.name;
      }
    }
    return schedule.runtimeId ?? uiText("schedulesFieldAgentDefault");
  };

  const creatorBadgeLabel = (schedule: ScheduleView): string => {
    if (
      schedule.createdByAgentId !== undefined &&
      schedule.createdByAgentId !== null &&
      schedule.createdByAgentId !== ""
    ) {
      const found = host.agent(schedule.createdByAgentId);
      if (found) {
        return uiText("schedulesCreatedByAgent", { name: found.name });
      }
    }
    return uiText("schedulesCreatedByAgentUnknown");
  };

  const machineName = (machineId: string): string =>
    machines().find((entry) => entry.id === machineId)?.name ?? machineId;

  const isRemote = (machineId: string): boolean => {
    const found = machines().find((entry) => entry.id === machineId);
    return found !== undefined && found.kind !== "primary";
  };

  function openCreate(): void {
    editing.set(undefined);
    formOpen.set(true);
  }

  function openEdit(schedule: ScheduleView): void {
    editing.set(schedule);
    formOpen.set(true);
  }

  let runsRequestSeq = 0;

  function closeRuns(): void {
    runsRequestSeq += 1;
    runsFor.set(undefined);
    runsLoading.set(false);
  }

  async function openRuns(schedule: ScheduleView): Promise<void> {
    const seq = ++runsRequestSeq;
    runsFor.set(schedule);
    runsList.set([]);
    runsLoading.set(true);
    try {
      const result = await host.action(() =>
        host.call<{ runs: ScheduleRunView[] }>("schedules", "runs", {
          id: schedule.id,
          limit: 50,
        }),
      );
      if (seq !== runsRequestSeq) {
        return;
      }
      if (result) {
        runsList.set(result.runs);
      }
    } finally {
      if (seq === runsRequestSeq) {
        runsLoading.set(false);
      }
    }
  }

  async function togglePause(schedule: ScheduleView): Promise<void> {
    if (busyId() !== "") {
      return;
    }
    busyId.set(schedule.id);
    try {
      const action = schedule.status === "paused" ? "resume" : "pause";
      const result = await host.action(() =>
        host.call("schedules", action, { id: schedule.id }),
      );
      if (result) {
        showToast({
          title: uiText(
            action === "pause"
              ? "schedulesToastPaused"
              : "schedulesToastResumed",
          ),
        });
      }
    } finally {
      busyId.set("");
    }
  }

  async function runNow(schedule: ScheduleView): Promise<void> {
    if (busyId() !== "") {
      return;
    }
    busyId.set(schedule.id);
    try {
      const result = await host.action(() =>
        host.call("schedules", "runNow", { id: schedule.id }),
      );
      if (result) {
        showToast({ title: uiText("schedulesToastRan") });
      }
    } finally {
      busyId.set("");
    }
  }

  async function remove(schedule: ScheduleView): Promise<void> {
    if (busyId() !== "") {
      return;
    }
    busyId.set(schedule.id);
    try {
      const result = await host.action(() =>
        host.call("schedules", "delete", { id: schedule.id }),
      );
      if (result) {
        showToast({ title: uiText("schedulesToastDeleted") });
      }
    } finally {
      busyId.set("");
    }
  }

  function statusBadge(status: ScheduleView["status"]) {
    if (status === "active") {
      return {
        label: uiText("schedulesStatusActive"),
        tone: "green" as const,
      };
    }
    if (status === "paused") {
      return {
        label: uiText("schedulesStatusPaused"),
        tone: "warning" as const,
      };
    }
    return {
      label: uiText("schedulesStatusCompleted"),
      tone: "neutral" as const,
    };
  }

  return (
    <View style={{ ...grow, backgroundColor: c().canvas }}>
      <Header title={text("schedules")} layout={props.layout}>
        <If when={host.can("schedules.create")}>
          <Button
            label={uiText("schedulesNew")}
            icon="plus"
            tone="primary"
            onPress={openCreate}
          />
        </If>
      </Header>

      <View
        style={{
          ...row,
          paddingHorizontal: space[16],
          paddingVertical: space[8],
          borderBottomWidth: 1,
          borderColor: c().border,
          justifyContent: "space-between",
        }}
      >
        <Segmented<Bucket>
          value={bucket()}
          options={[
            { value: "runnable", label: uiText("schedulesBucketRunnable") },
            { value: "ended", label: uiText("schedulesBucketEnded") },
          ]}
          onChange={(next) => {
            bucket.set(next);
          }}
        />
      </View>

      <View style={{ flex: 1, minHeight: 0 }}>
        <If
          when={load.status() === "loading" && allSchedules().length === 0}
          else={
            <If
              when={visibleSchedules().length > 0}
              else={
                <Empty
                  title={uiText("schedulesEmptyTitle")}
                  description={uiText("schedulesEmptyHint")}
                >
                  <If when={host.can("schedules.create")}>
                    <Button
                      label={uiText("schedulesNew")}
                      icon="plus"
                      tone="primary"
                      onPress={openCreate}
                    />
                  </If>
                </Empty>
              }
            >
              <SmoothScroll style={{ flex: 1 }}>
                <View style={{ padding: space[16], gap: space[8] }}>
                  <Each of={visibleSchedules()} key={(item) => item.id}>
                    {(item) => {
                      const badge = () => statusBadge(item().status);
                      const title = (): string =>
                        item().name.trim() !== "" ? item().name : item().prompt;
                      const metaLine = (): string => {
                        const parts = [
                          projectName(item().projectId),
                          agentName(item()),
                          `${item().cron} (${item().timezone})`,
                        ];
                        if (isRemote(item().machineId)) {
                          parts.push(
                            `${machineName(item().machineId)} · ${
                              item().remoteSyncedAt !== null
                                ? uiText("schedulesRemoteSynced")
                                : uiText("schedulesRemotePending")
                            }`,
                          );
                        }
                        return parts.join(" · ");
                      };
                      const timingLine = (): string => {
                        const parts: string[] = [];
                        const lastRunAt = item().lastRunAt;
                        if (lastRunAt !== null) {
                          parts.push(
                            uiText("schedulesLastRun", {
                              time: relativeTime(lastRunAt),
                            }),
                          );
                        } else {
                          parts.push(uiText("schedulesNeverRun"));
                        }
                        if (
                          item().status === "active" &&
                          item().nextRunAt !== null
                        ) {
                          parts.push(
                            uiText("schedulesNextRun", {
                              time: formatClock(item().nextRunAt),
                            }),
                          );
                        }
                        return parts.join(" · ");
                      };
                      return (
                        <View
                          style={{
                            padding: space[12],
                            borderWidth: 1,
                            borderColor: c().border,
                            borderRadius: radius.lg,
                            backgroundColor: c().surface,
                            gap: space[4],
                          }}
                        >
                          <View
                            style={{
                              ...row,
                              gap: space[8],
                              alignItems: "center",
                            }}
                          >
                            <Icon name="routines" size={icon.sm} tone="muted" />
                            <Label
                              weight={weight.strong}
                              lines={1}
                              style={{ flex: 1 }}
                            >
                              {title()}
                            </Label>
                            <If when={item().createdByKind === "agent"}>
                              <Badge
                                label={creatorBadgeLabel(item())}
                                tone="neutral"
                                size="caption"
                              />
                            </If>
                            <Badge
                              label={badge().label}
                              tone={badge().tone}
                              size="caption"
                            />
                            <ActionMenu
                              label={text("more")}
                              icon="more"
                              disabled={busyId() === item().id}
                            >
                              <If
                                when={
                                  item().status !== "completed" &&
                                  host.can("schedules.runNow")
                                }
                              >
                                <ActionItem
                                  label={uiText("schedulesActionRunNow")}
                                  onSelect={() => void runNow(item())}
                                />
                              </If>
                              <If
                                when={
                                  item().status === "active" &&
                                  host.can("schedules.pause")
                                }
                              >
                                <ActionItem
                                  label={uiText("schedulesActionPause")}
                                  onSelect={() => void togglePause(item())}
                                />
                              </If>
                              <If
                                when={
                                  item().status === "paused" &&
                                  host.can("schedules.resume")
                                }
                              >
                                <ActionItem
                                  label={uiText("schedulesActionResume")}
                                  onSelect={() => void togglePause(item())}
                                />
                              </If>
                              <If when={host.can("schedules.runs")}>
                                <ActionItem
                                  label={uiText("schedulesActionRuns")}
                                  onSelect={() => void openRuns(item())}
                                />
                              </If>
                              <If when={host.can("schedules.update")}>
                                <ActionItem
                                  label={uiText("schedulesActionEdit")}
                                  onSelect={() => {
                                    openEdit(item());
                                  }}
                                />
                              </If>
                              <If when={host.can("schedules.delete")}>
                                <ActionItem
                                  label={uiText("schedulesActionDelete")}
                                  tone="red"
                                  onSelect={() => void remove(item())}
                                />
                              </If>
                            </ActionMenu>
                          </View>

                          <Selectable>
                            <Label variant="caption" tone="mutedInk" lines={1}>
                              {metaLine()}
                            </Label>
                          </Selectable>
                          <Label variant="caption" tone="muted" lines={1}>
                            {timingLine()}
                          </Label>
                          <If when={item().lastError !== null}>
                            <Selectable>
                              <Label variant="caption" tone="red" lines={2}>
                                {item().lastError ?? ""}
                              </Label>
                            </Selectable>
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </SmoothScroll>
            </If>
          }
        >
          <ListSkeleton label={text("schedules")} />
        </If>
      </View>

      <If when={formOpen()}>
        <ScheduleFormModal
          layout={props.layout}
          editing={editing()}
          onClose={() => {
            formOpen.set(false);
          }}
        />
      </If>

      <If when={runsFor() !== undefined}>
        <Modal
          title={uiText("schedulesRunsTitle")}
          width={dialogWidth.md}
          height={runsModalHeight}
          phone={phone()}
          sheet={phone()}
          onClose={closeRuns}
        >
          <SmoothScroll style={{ flex: 1 }}>
            <View style={{ padding: space[16], gap: space[8] }}>
              <If
                when={runsLoading()}
                else={
                  <If
                    when={runsList().length > 0}
                    else={
                      <Label variant="caption" tone="muted">
                        {uiText("schedulesRunsEmpty")}
                      </Label>
                    }
                  >
                    <Each of={runsList()} key={(run) => run.id}>
                      {(run) => {
                        const tone = (): "blue" | "green" | "red" =>
                          run().status === "succeeded"
                            ? ("green" as const)
                            : run().status === "failed"
                              ? ("red" as const)
                              : ("blue" as const);
                        const statusLabel = (): string =>
                          run().status === "succeeded"
                            ? uiText("schedulesRunSucceeded")
                            : run().status === "failed"
                              ? uiText("schedulesRunFailed")
                              : uiText("schedulesRunRunning");
                        return (
                          <View
                            style={{
                              padding: space[12],
                              borderWidth: 1,
                              borderColor: c().border,
                              borderRadius: radius.md,
                              gap: space[4],
                            }}
                          >
                            <View
                              style={{
                                ...row,
                                justifyContent: "space-between",
                                gap: space[8],
                              }}
                            >
                              <Badge
                                label={statusLabel()}
                                tone={tone()}
                                size="caption"
                              />
                              <Label variant="caption" tone="muted">
                                {formatClock(run().startedAt)}
                              </Label>
                            </View>
                            <If
                              when={
                                run().output !== null || run().error !== null
                              }
                            >
                              <Selectable>
                                <Label
                                  variant="caption"
                                  tone={
                                    (run().error ?? "") !== ""
                                      ? "red"
                                      : "mutedInk"
                                  }
                                >
                                  {run().error ?? run().output ?? ""}
                                </Label>
                              </Selectable>
                            </If>
                            <If when={run().conversationId !== null}>
                              <View style={{ ...row }}>
                                <Button
                                  label={uiText("schedulesRunOpenChat")}
                                  tone="ghost"
                                  onPress={() => {
                                    const convId = run().conversationId;
                                    closeRuns();
                                    if (convId !== null && convId !== "") {
                                      props.onOpenConversation(convId);
                                    }
                                  }}
                                />
                              </View>
                            </If>
                          </View>
                        );
                      }}
                    </Each>
                  </If>
                }
              >
                <ListSkeleton label={uiText("schedulesRunsTitle")} />
              </If>
            </View>
          </SmoothScroll>
        </Modal>
      </If>
    </View>
  );
}

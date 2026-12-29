import type { BoardTaskView } from "@yuki/client-contracts";

import { cleanup, computed, signal, View, type JSX } from "nsh";

import { canHover } from "../../ui/pointer";

import { runtimeHasMark, RuntimeMark } from "../../components/runtime-mark";
import {
  sidebarStatusColor,
  LinearStatusIcon,
  type LinearStatusKind,
} from "../../components/status-dot";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { runtimeName } from "../../services/machine-refusal";
import {
  Disclosure,
  Tooltip,
  type Layout,
  colors,
  hint,
  Label,
  row,
  hoverFade,
  motion,
  border,
  control,
  icon,
  opacity,
  radius,
  space,
  weight,
} from "../../ui";
import { createPressable } from "../../ui/behaviors";
import { taskExecutorRuntime } from "../../services/task-facts";
import { TaskPinMark, TaskSwarmMark } from "../../components/task-marks";
import {
  type ClassifiedLeaderTask,
  describeLeaderTaskState,
  formatLeaderTaskTime,
  type LeaderTaskGroup,
  type LeaderTaskPartitions,
  linearKindOf,
} from "./leader-tasks-model";

const tooltipMaxWidth = 320;

interface MicroAction {
  label: string;
  danger: boolean;
  busy: boolean;
  run: () => void;
}

function GroupSection(props: {
  id: Exclude<LeaderTaskGroup, "history">;
  label: string;
  count: number;
  emphasized?: boolean;
  children: ReturnType<typeof View>;
}): JSX.Element {
  const c = colors();
  return (
    <View testID={`leader-tasks-group-${props.id}`} style={{ gap: space[4] }}>
      <View
        style={{
          ...row,
          justifyContent: "space-between",
          paddingHorizontal: space[4],
        }}
      >
        <Label variant="caption" tone="faint" weight={weight.medium}>
          {props.label}
        </Label>
        <Label
          variant="caption"
          tone="faint"
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {props.count}
        </Label>
      </View>
      <View
        testID={`leader-tasks-box-${props.id}`}
        style={{
          backgroundColor: c().surface,
          borderWidth: border.hair,
          borderColor: props.emphasized === true ? c().strong : c().border,
          borderRadius: radius.md,
          overflow: "hidden",
        }}
      >
        {props.children}
      </View>
    </View>
  );
}

export function LeaderTasks(props: {
  layout?: Layout;
  partitions: LeaderTaskPartitions;
  onTask: (id: string) => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const now = signal(Date.now());
  const tick = setInterval(() => {
    now.set(Date.now());
  }, 60_000);
  cleanup(() => {
    clearInterval(tick);
  });

  const busyTaskId = signal<string | undefined>();

  const partitions = (): LeaderTaskPartitions => props.partitions;
  const projects = computed(
    () =>
      new Map([
        ...host.deletedProjects().map((p) => [p.id, p.name] as const),
        ...host.projects().map((p) => [p.id, p.name] as const),
      ]),
  );

  const hasLive = (): boolean => partitions().active > 0;
  const footerEntries = computed(() => [
    ...partitions().history,
    ...partitions().archived,
  ]);
  const hasFooter = (): boolean => footerEntries().length > 0;
  const footerLabel = (): string => {
    const done = partitions().history.length;
    const archived = partitions().archived.length;
    if (done > 0 && archived > 0) {
      return uiText("leaderTasksFooterBoth", { done, archived });
    }
    if (done > 0) {
      return uiText("leaderTasksFooterHistory", { count: done });
    }
    return uiText("archived", { length: archived });
  };

  function runHostAction(taskId: string, work: () => Promise<unknown>): void {
    if (busyTaskId() === taskId) {
      return;
    }
    busyTaskId.set(taskId);
    void host.action(work).finally(() => {
      if (busyTaskId() === taskId) {
        busyTaskId.set(undefined);
      }
    });
  }

  function microActionFor(
    entry: ClassifiedLeaderTask,
  ): MicroAction | undefined {
    const { task, kind } = entry;
    const hostOpen = host.state().status === "open";
    const supportsInterrupt =
      host.state().ops.length === 0 || host.can("tasks.interrupt");
    const busy = busyTaskId() === task.id;
    switch (kind) {
      case "running":
      case "starting": {
        if (!hostOpen) {
          return undefined;
        }
        if (task.executionMode === "swarm" && host.can("tasks.stop")) {
          return {
            label: uiText("swarmStopAll"),
            danger: true,
            busy,
            run: () => {
              runHostAction(task.id, async () => {
                await host.call("tasks", "stop", { taskId: task.id });
              });
            },
          };
        }
        const runId = task.runId;
        if (
          !supportsInterrupt ||
          runId === undefined ||
          runId === null ||
          runId === ""
        ) {
          return undefined;
        }
        return {
          label: uiText("stop"),
          danger: true,
          busy,
          run: () => {
            runHostAction(task.id, async () => {
              await host.call("tasks", "interrupt", {
                taskId: task.id,
                runId,
              });
            });
          },
        };
      }
      case "review":
        if (partitions().includesOtherStates) {
          return undefined;
        }
        return {
          label: uiText("leaderTaskActionReview"),
          danger: false,
          busy: false,
          run: () => {
            props.onTask(task.id);
          },
        };
      case "question":
        return {
          label: uiText("leaderTaskActionReply"),
          danger: false,
          busy: false,
          run: () => {
            props.onTask(task.id);
          },
        };
      case "blocked_decision":
        return {
          label: uiText("leaderTaskActionHandle"),
          danger: false,
          busy: false,
          run: () => {
            props.onTask(task.id);
          },
        };
      case "failed":
        if (!hostOpen || !host.can("tasks.rerun")) {
          return undefined;
        }
        return {
          label: uiText("retry"),
          danger: false,
          busy,
          run: () => {
            runHostAction(task.id, () =>
              host.call("tasks", "rerun", {
                taskId: task.id,
                // Retrying a different failed run is a new request.
                clientMutationId: `rerun:${task.id}:${task.runId ?? task.updatedAt}`,
              }),
            );
          },
        };
      default:
        return undefined;
    }
  }

  return (
    <View
      testID="leader-tasks"
      style={{
        paddingHorizontal: space[12],
        paddingTop: space[12],
        paddingBottom: space[16],
        gap: space[12],
      }}
    >
      <If when={!partitions().total && !partitions().archived.length}>
        <Label
          variant="small"
          tone="muted"
          style={{ paddingHorizontal: space[4], paddingVertical: space[4] }}
        >
          {uiText("noTasksInThisGroupYet")}
        </Label>
      </If>
      <If when={partitions().attention.length}>
        <GroupSection
          id="attention"
          label={uiText("leaderTasksGroupAttention")}
          count={partitions().attention.length}
          emphasized
        >
          <Rows entries={partitions().attention} group="attention" />
        </GroupSection>
      </If>
      <If when={partitions().running.length}>
        <GroupSection
          id="running"
          label={uiText("leaderTasksGroupRunning")}
          count={partitions().running.length}
        >
          <Rows entries={partitions().running} group="running" />
        </GroupSection>
      </If>
      <If when={partitions().queued.length}>
        <GroupSection
          id="queued"
          label={uiText(
            partitions().includesOtherStates
              ? "needsProgress"
              : "leaderTasksGroupQueued",
          )}
          count={partitions().queued.length}
        >
          <Rows entries={partitions().queued} group="queued" />
        </GroupSection>
      </If>
      <If when={!hasLive() && hasFooter()}>
        <Label
          variant="small"
          tone="muted"
          style={{ paddingHorizontal: space[4], paddingVertical: space[4] }}
        >
          {uiText("leaderTasksNoOpen")}
        </Label>
      </If>
      <If when={hasFooter()}>
        <View testID="leader-tasks-footer" style={{ gap: space[4] }}>
          <Disclosure.Root>
            <Disclosure.Trigger
              label={footerLabel()}
              trailing={
                <Label
                  variant="caption"
                  tone="faint"
                  style={{ fontVariant: ["tabular-nums"], flexShrink: 0 }}
                >
                  {footerEntries().length}
                </Label>
              }
              style={{
                paddingHorizontal: space[12],
                paddingVertical: space[8],
                borderRadius: radius.md,
                borderWidth: border.hair,
                borderColor: c().border,
                backgroundColor: c().surface,
              }}
            >
              <Label
                variant="caption"
                tone="faint"
                lines={1}
                style={{ flex: 1, minWidth: 0 }}
              >
                {footerLabel()}
              </Label>
            </Disclosure.Trigger>
            <Disclosure.Content>
              <View
                testID="leader-tasks-box-history"
                style={{
                  marginTop: space[4],
                  backgroundColor: c().surface,
                  borderWidth: border.hair,
                  borderColor: c().border,
                  borderRadius: radius.md,
                  overflow: "hidden",
                }}
              >
                <Rows entries={footerEntries()} group="history" />
              </View>
            </Disclosure.Content>
          </Disclosure.Root>
        </View>
      </If>
    </View>
  );

  function Rows(propsRows: {
    entries: ClassifiedLeaderTask[];
    group: LeaderTaskGroup;
  }): JSX.Element {
    const isQuiet = (): boolean => propsRows.group === "queued";
    const isHistory = (): boolean => propsRows.group === "history";
    const titleTone = (): "mutedInk" | "muted" =>
      isHistory() || isQuiet() ? "muted" : "mutedInk";
    const titleWeight = (): 500 | 400 =>
      isHistory() || isQuiet() ? weight.regular : weight.medium;

    return (
      <Each of={propsRows.entries} key={(entry) => entry.task.id}>
        {(entry, index) => {
          const task = (): BoardTaskView => entry().task;
          const hovered = signal(false);
          const actionHovered = signal(false);
          const runtime = computed(() => {
            const id = taskExecutorRuntime(task(), host.agentDisplay);
            return id !== undefined && id !== "" && runtimeHasMark(id)
              ? id
              : undefined;
          });
          const state = computed(() =>
            describeLeaderTaskState(entry(), {
              agent: host.agent,
              machineName: host.names.machine,
            }),
          );
          const time = computed(() => formatLeaderTaskTime(entry(), now()));
          const glyphKind = (): LinearStatusKind => linearKindOf(entry().kind);
          const detail = (): string =>
            [`#${task().number}`, projects().get(task().projectId ?? "")]
              .filter(Boolean)
              .join(" · ");
          const fullLabel = (): string =>
            [
              task().title,
              state().meaning,
              detail(),
              runtimeName(runtime() ?? ""),
              time().label,
            ]
              .filter(Boolean)
              .join(" · ");
          const tooltipMeta = (): string =>
            [
              state().meaning,
              detail(),
              runtimeName(runtime() ?? ""),
              time().label,
            ]
              .filter(Boolean)
              .join(" · ");
          const action = computed(() => microActionFor(entry()));
          const showAction = (): boolean =>
            canHover &&
            props.layout !== "phone" &&
            hovered() &&
            action() !== undefined;
          const press = createPressable({
            label: fullLabel,
            focusRingKind: "inset",
            onPress: () => {
              props.onTask(task().id);
            },
          });

          return (
            <View>
              <If when={index() > 0}>
                <View
                  style={{
                    height: border.hair,
                    marginLeft: space[32],
                    marginRight: space[8],
                    backgroundColor: c().border,
                    opacity: opacity.muted,
                  }}
                />
              </If>
              <View
                onMouseEnter={() => {
                  hovered.set(canHover);
                }}
                onMouseLeave={() => {
                  hovered.set(false);
                  actionHovered.set(false);
                }}
                style={{
                  position: "relative",
                  backgroundColor:
                    canHover && hovered() ? c().selectedSoft : "transparent",
                  ...hoverFade(),
                }}
              >
                <View
                  testID={`leader-task-row-${task().id}`}
                  role="button"
                  accessibilityLabel={fullLabel()}
                  accessibilityState={press.accessibilityState()}
                  onPress={press.press}
                  focusVisibleStyle={press.focusVisibleStyle()}
                  tooltip={
                    <Tooltip
                      delay={300}
                      placement="top"
                      align="start"
                      offset={space[4]}
                      margin={space[8]}
                      style={{ maxWidth: tooltipMaxWidth, gap: space[4] }}
                    >
                      <Label variant="small" weight={weight.medium}>
                        {task().title}
                      </Label>
                      <Label variant="caption" tone="muted">
                        {tooltipMeta()}
                      </Label>
                    </Tooltip>
                  }
                  style={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    gap: space[8],
                    paddingHorizontal: space[8],
                    paddingVertical: space[8],
                    cursor: "pointer",
                  }}
                >
                  <View
                    style={{
                      width: icon.md,
                      height: icon.md,
                      marginTop: space[1],
                      flexShrink: 0,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <LinearStatusIcon
                      kind={glyphKind()}
                      color={sidebarStatusColor(c(), state().iconTone)}
                      size={icon.md}
                      testID={`leader-task-state-${glyphKind()}-${task().id}`}
                    />
                  </View>
                  <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                    <View style={{ ...row, gap: space[8], minWidth: 0 }}>
                      <View
                        style={{
                          ...row,
                          gap: space[4],
                          flex: 1,
                          minWidth: 0,
                          ...(showAction() ? { paddingRight: space[40] } : {}),
                        }}
                      >
                        <Label
                          variant="small"
                          tone={titleTone()}
                          weight={titleWeight()}
                          lines={1}
                          style={{ minWidth: 0, flexShrink: 1 }}
                        >
                          {task().title}
                        </Label>
                        <TaskSwarmMark
                          executionMode={task().executionMode}
                          testID={`leader-task-swarm-${task().id}`}
                        />
                        <TaskPinMark
                          pinned={task().pinned}
                          testID={`leader-task-pin-mark-${task().id}`}
                        />
                      </View>
                      <View
                        testID={`leader-task-time-${task().id}`}
                        style={{
                          flexShrink: 0,
                          opacity: showAction() ? 0 : 1,
                          transitionProperty: "opacity",
                          transitionDuration: motion.hover,
                        }}
                      >
                        <Label
                          variant="caption"
                          tone="faint"
                          lines={1}
                          style={{ fontVariant: ["tabular-nums"] }}
                        >
                          {time().shortLabel}
                        </Label>
                      </View>
                    </View>
                    <View
                      testID={`leader-task-meta-${task().id}`}
                      style={{
                        ...row,
                        justifyContent: "space-between",
                        gap: space[8],
                        minWidth: 0,
                      }}
                    >
                      <View
                        style={{
                          ...row,
                          gap: space[4],
                          flex: 1,
                          minWidth: 0,
                        }}
                      >
                        <Label
                          variant="caption"
                          tone="faint"
                          lines={1}
                          style={{
                            flexShrink: 1,
                            minWidth: 0,
                            fontVariant: ["tabular-nums"],
                          }}
                        >
                          {detail()}
                        </Label>
                        <If when={state().inlineLabel}>
                          {(label) => (
                            <>
                              <Label
                                variant="caption"
                                tone="faint"
                                style={{ flexShrink: 0 }}
                              >
                                {"·"}
                              </Label>
                              <View
                                testID={`leader-task-status-${task().id}`}
                                style={{ flexShrink: 0 }}
                              >
                                <Label
                                  variant="caption"
                                  tone={state().inlineTone}
                                  lines={1}
                                >
                                  {label()}
                                </Label>
                              </View>
                            </>
                          )}
                        </If>
                      </View>
                      <If when={runtime()}>
                        {(id) => (
                          <RuntimeMark
                            runtime={id()}
                            size={icon.sm}
                            monochrome
                            testID={`leader-task-runtime-${task().id}-${id()}`}
                          />
                        )}
                      </If>
                    </View>
                  </View>
                </View>
                <If when={showAction()}>
                  {() => {
                    const act = action();
                    if (!act) {
                      return null;
                    }
                    return (
                      <View
                        testID={`leader-task-action-${task().id}`}
                        role="button"
                        focusable={false}
                        accessibilityLabel={`${act.label} #${task().number}`}
                        accessibilityState={{ busy: act.busy }}
                        tooltip={hint(act.label, c)}
                        onMouseEnter={() => {
                          actionHovered.set(true);
                        }}
                        onMouseLeave={() => {
                          actionHovered.set(false);
                        }}
                        onPress={() => {
                          if (!act.busy) {
                            act.run();
                          }
                        }}
                        style={{
                          position: "absolute",
                          top: space[4],
                          right: space[8],
                          ...row,
                          justifyContent: "center",
                          height: control.sm,
                          paddingHorizontal: space[8],
                          borderRadius: radius.sm,
                          borderWidth: border.hair,
                          borderColor: actionHovered()
                            ? act.danger
                              ? c().red
                              : c().strong
                            : c().border,
                          backgroundColor: actionHovered()
                            ? c().selected
                            : c().surface,
                          cursor: act.busy ? "default" : "pointer",
                          opacity: act.busy ? opacity.disabled : 1,
                          ...hoverFade(),
                        }}
                      >
                        <Label
                          variant="caption"
                          weight={weight.medium}
                          tone={
                            actionHovered() && act.danger
                              ? "red"
                              : actionHovered()
                                ? "ink"
                                : "mutedInk"
                          }
                          lines={1}
                        >
                          {act.label}
                        </Label>
                      </View>
                    );
                  }}
                </If>
              </View>
            </View>
          );
        }}
      </Each>
    );
  }
}

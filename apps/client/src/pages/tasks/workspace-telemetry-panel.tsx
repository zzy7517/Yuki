import { executorOf, isExecutingRunStatus } from "@yuki/client-contracts";
import type {
  BoardTaskStatus,
  BoardTaskView,
  TranscriptSection,
} from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  createMotion,
  effect,
  Image,
  signal,
  View,
} from "nsh";
import type { Layout } from "../../components";
import {
  ActionItem,
  ActionMenu,
  Button,
  Caption,
  colors,
  Compact,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  Selectable,
  SmoothScroll,
} from "../../components";
import { AgentFace } from "../../components/agent-face";
import { hoverFade, motion } from "../../components/motion";
import { runtimeHasMark, RuntimeMark } from "../../components/runtime-mark";
import {
  avatar,
  border,
  control,
  icon,
  radius,
  shadow,
  sheen,
  space,
  weight,
} from "../../components/tokens";
import { formatLocale, uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { runtimeName } from "../../services/machine-refusal";
import {
  formatCost,
  formatHitRateValue,
  hitRateValue,
  tokens,
} from "../../usage";
import { dependentsOf, isWaiting, taskExecutorRuntime } from "./facts";
import {
  statusName,
  SubtaskSegments,
  subtasksOf,
  TaskGlyph,
  taskNeedsAttention,
  TaskStatus,
  tones,
} from "./status";
import { cardUsage, useLiveRate } from "./usage";
import { visibleStatuses } from "./workspace-board";

const rightPanelWidth = 424;
const fiberColumnWidth = 52;
const hubColumnWidth = 116;
const hubRowHeight = 48;
const streamRowHeight = 56;
const streamRowGap = 8;
const tokenBarHeight = 8;

export function isActivelyRunning(task: BoardTaskView): boolean {
  return task.status === "in_progress" && isExecutingRunStatus(task.runStatus);
}

export function needsIntervention(task: BoardTaskView): boolean {
  return (
    taskNeedsAttention(task) ||
    task.status === "blocked" ||
    (task.status === "in_progress" && task.runStatus === "failed")
  );
}

export function executorLabelOf(
  task: BoardTaskView,
  agentOf: (id: string) => { name: string; runtime: string } | undefined,
): string {
  const id = executorOf(task);
  if (!id) return uiText("unassigned");
  const found = agentOf(id);
  if (found) return found.name;
  if (id.startsWith("runtime:")) {
    const rt = id.slice("runtime:".length);
    return rt ? runtimeName(rt) : uiText("unassigned");
  }
  return uiText("taskDeletedAgent");
}

export function displayStateLabel(task: BoardTaskView): string {
  if (isWaiting(task)) return uiText("waitingForPrerequisites");
  if (task.status === "in_progress") {
    if (task.runStatus === "failed") return uiText("failed");
    if (task.runStatus === "interrupted") return uiText("taskRunStopped");
    if (task.runStatus === "queued")
      return uiText(
        task.queueReason === "machine_offline"
          ? "machineOffline"
          : "taskRunQueued",
      );
    if (task.runStatus === "completed") return uiText("taskRunDone");
  }
  return statusName(task.status);
}

export function displayStateTone(
  task: BoardTaskView,
): "faint" | "ink" | "blue" | "warning" | "red" | "green" | "muted" {
  if (isWaiting(task)) return "muted";
  if (task.status === "in_progress") {
    if (task.runStatus === "failed") return "red";
    if (!isActivelyRunning(task)) return "muted";
    return "blue";
  }
  return tones[task.status];
}

interface FiberRoute {
  task: BoardTaskView;
  executor: string;
  sy: number;
  ey: number;
  dim: boolean;
}

type SignalKind = "start" | "tool" | "result";

// Sample the same cubic as the static path once. Only the small light moves.
function FiberLight(props: { route: FiberRoute; kind: SignalKind }) {
  const c = colors();
  const light = createMotion();
  const { sy, ey } = props.route;
  const frames = Array.from({ length: 17 }, (_, i) => {
    const time = (1 - Math.cos((Math.PI * i) / 16)) / 2;
    const t = props.kind === "start" ? 1 - time : time;
    return {
      translateX: fiberColumnWidth * (1.5 * t * (1 - t) + t * t * t),
      translateY: sy + (ey - sy) * t * t * (3 - 2 * t),
      scale: Math.min(1, (i + 1) / 3, (17 - i) / 3),
    };
  });
  void light.play({
    keyframes: frames,
    duration: motion.dispatchSignal,
    easing: "linear",
  });
  cleanup(() => light.stop());
  return (
    <View
      testID={`dispatch-${props.kind}-${props.route.task.id}`}
      style={{
        position: "absolute",
        left: -space[8],
        top: -space[8],
        width: space[16],
        height: space[16],
        pointerEvents: "none",
        borderRadius: radius.pill,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: props.kind === "result" ? c().greenFill : c().blueFill,
        ...light.style,
      }}
    >
      <View
        style={{
          width: space[8],
          height: space[8],
          borderRadius: radius.pill,
          borderWidth: border.thick,
          borderColor: props.kind === "result" ? c().green : c().blue,
          backgroundColor: c().ink,
        }}
      />
    </View>
  );
}

function FiberEvents(props: { route: FiberRoute; animate: boolean }) {
  const host = useHost();
  const flashes = signal<{ kind: SignalKind }[]>([]);
  let previous:
    | {
        executor: string;
        running: boolean;
        session: string | null | undefined;
        seq: number | undefined;
        sy: number;
        ey: number;
      }
    | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    clearTimeout(timer);
    flashes.set([]);
  };
  cleanup(() => clearTimeout(timer));
  effect(() => {
    const { task, executor, sy, ey, dim } = props.route;
    if (!props.animate || dim || !executor) {
      previous = undefined;
      clear();
      return;
    }
    const running = isActivelyRunning(task);
    // Only the executor's own live session. A parent's aggregate can name a child.
    const session = running ? task.usage?.liveSessionId : undefined;
    const messages = session
      ? host.section<TranscriptSection>(`sessions.${session}`, "transcript")
          ?.messages
      : undefined;
    const seq = messages ? (messages.at(-1)?.seq ?? 0) : undefined;
    const before = previous;
    previous = { executor, running, session, seq, sy, ey };
    if (!before) return;
    if (
      before.executor !== executor ||
      before.sy !== sy ||
      before.ey !== ey ||
      before.running !== running
    )
      clear();
    let kind: SignalKind | undefined;
    if (running && (!before.running || before.executor !== executor))
      kind = "start";
    else if (
      before.executor === executor &&
      before.running &&
      task.runStatus === "completed"
    )
      kind = "result";
    else if (
      session &&
      session === before.session &&
      before.seq !== undefined &&
      seq !== undefined &&
      seq > before.seq
    ) {
      for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
        const entry = messages?.[i];
        if (!entry || entry.seq <= before.seq) break;
        const msg = entry.message;
        if (
          msg.role === "toolResult" ||
          (msg.role === "assistant" &&
            msg.content.some((block) => block.type === "toolCall"))
        ) {
          kind = "tool";
          break;
        }
      }
    }
    if (kind) {
      clearTimeout(timer);
      flashes.set([{ kind }]);
      timer = setTimeout(clear, motion.dispatchSignal);
    }
  });
  return (
    <Each of={flashes()}>
      {(flash) => <FiberLight route={props.route} kind={flash().kind} />}
    </Each>
  );
}

/**
 * Right-side Telemetry & Fiber-Routed Executor-to-Task Panel:
 * 1. Real Aggregated KPI Telemetry Grid & Token Mix Bar (omitted when no token data exists)
 * 2. Selected Workstation Inspector Card (or Needs-Attention Priority Banner)
 * 3. Fiber-Routed Executor Hubs -> Live Task Stream Cards (Bezier fiber links connecting executors to tasks)
 */
export function DispatchTelemetryPanel(props: {
  animate: boolean;
  chain: ReadonlySet<string>;
  layout: Layout;
  tasks: readonly BoardTaskView[];
  selectedTask: BoardTaskView | undefined;
  activeExecutor: string;
  totalRate: number | undefined;
  onSelectTask: (id: string) => void;
  onClearSelection: () => void;
  onOpenTask: (id: string) => void;
  onToggleExecutor: (agentId: string) => void;
}) {
  const host = useHost();
  const c = colors();
  const canUpdate = () => host.can("tasks.update");
  const canRemoveDep = () => host.can("tasks.removeDependency");

  const projectNames = computed(
    () =>
      new Map([
        ...host.deletedProjects().map((p) => [p.id, p.name] as const),
        ...host
          .projects()
          .filter((p) => p.kind === "project")
          .map((p) => [p.id, p.name] as const),
      ]),
  );

  // Aggregate real board-wide token metrics (only from tasks with real `usage.tokens`, never faked!)
  const boardMetrics = computed(() => {
    let input = 0;
    let output = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let total = 0;
    let cost = 0;
    let hasCost = false;
    let unpriced = 0;
    let repRead = 0;
    let repPrompt = 0;
    let runs = 0;
    let withData = 0;

    for (const t of props.tasks) {
      const u = t.usage;
      if (!u) continue;
      runs += u.runs;
      if (!u.tokens) continue;
      withData += 1;
      input += u.tokens.input;
      output += u.tokens.output;
      cacheRead += u.tokens.cacheRead;
      cacheWrite += u.tokens.cacheWrite;
      total += u.tokens.total;
      if (
        u.tokens.cost !== null &&
        u.tokens.cost !== undefined &&
        u.tokens.cost > 0
      ) {
        cost += u.tokens.cost;
        hasCost = true;
      }
      unpriced += u.tokens.unpriced ?? 0;
      repRead += u.tokens.cacheReportedRead ?? 0;
      repPrompt += u.tokens.cacheReportedPrompt ?? 0;
    }
    if (withData === 0) return undefined;
    const hit = hitRateValue(repRead, repPrompt);
    return {
      input,
      output,
      cacheRead,
      cacheWrite,
      total,
      cost: hasCost ? cost : undefined,
      unpriced,
      hit,
      runs,
    };
  });

  const attentionList = computed(() =>
    [...props.tasks]
      .filter(needsIntervention)
      .sort((a, b) => b.updatedAt - a.updatedAt || b.number - a.number),
  );

  // Keep both ends of a route still when a run changes state.
  const streamTasks = computed(() =>
    [...props.tasks].sort((a, b) => a.number - b.number),
  );

  // Executor hubs on the left of the Fiber Routing Graph
  const executorHubs = computed(() => {
    const map = new Map<
      string,
      {
        id: string;
        filterId: string;
        name: string;
        runtime: string | undefined;
        namedAgent: boolean;
        running: number;
        total: number;
      }
    >();
    for (const t of streamTasks()) {
      const rawId = executorOf(t);
      const key = rawId || "__unassigned__";
      const agent = rawId ? host.agent(rawId) : undefined;
      const rt = taskExecutorRuntime(t, host.agentDisplay);
      const cur = map.get(key) ?? {
        id: key,
        filterId: rawId ?? "",
        name: executorLabelOf(t, host.agentDisplay),
        runtime: rt && runtimeHasMark(rt) ? rt : undefined,
        namedAgent: Boolean(agent && !agent.runtimeOnly),
        running: 0,
        total: 0,
      };
      cur.total += 1;
      if (isActivelyRunning(t)) cur.running += 1;
      map.set(key, cur);
    }
    return [...map.values()];
  });

  // Curved Bezier Fiber SVG connecting Executor Hubs (left) -> Task Stream Cards (right)
  const fibers = computed(() => {
    const hubs = executorHubs();
    const cards = streamTasks();
    const hubPitch = hubRowHeight + streamRowGap;
    const cardPitch = streamRowHeight + streamRowGap;
    const svgHeight = Math.max(
      hubs.length * hubPitch,
      cards.length * cardPitch,
      hubRowHeight,
    );
    const hubY = new Map<string, number>();
    hubs.forEach((h, idx) => {
      hubY.set(h.id, idx * hubPitch + Math.round(hubRowHeight / 2));
    });

    const routes = cards.flatMap((task, idx) => {
      const executor = executorOf(task);
      if (!executor) return [];
      const sy = hubY.get(executor);
      if (sy === undefined) return [];
      return [
        {
          task,
          executor,
          sy,
          ey: idx * cardPitch + streamRowHeight / 2,
          dim: props.chain.size > 0 && !props.chain.has(task.id),
        },
      ];
    });
    return { routes, height: svgHeight };
  });

  const fiberSvg = computed(() => {
    const { routes, height: svgHeight } = fibers();
    const paths = routes.map(({ task: t, sy, ey, dim }) => {
      const chosen = props.chain.has(t.id);
      const active = isActivelyRunning(t);
      const stroke =
        t.status === "blocked" || t.runStatus === "failed"
          ? c().red
          : t.status === "in_review"
            ? c().warning
            : active
              ? c().blue
              : c().strong;
      const mx = Math.round(fiberColumnWidth / 2);
      const d = `M0,${sy} C${mx},${sy} ${mx},${ey} ${fiberColumnWidth},${ey}`;
      const halo =
        (chosen || active) && !dim
          ? `<path d="${d}" fill="none" stroke="${stroke}" stroke-opacity="0.28" stroke-width="${chosen ? "5.5" : "4"}" stroke-linecap="round"/>`
          : "";
      const dot = !dim
        ? `<circle cx="${fiberColumnWidth - 2}" cy="${ey}" r="${chosen ? "2.4" : "1.8"}" fill="${stroke}" fill-opacity="${chosen ? "1" : "0.85"}"/>`
        : "";
      return `${halo}<path d="${d}" fill="none" stroke="${stroke}" stroke-opacity="${dim ? "0.16" : chosen ? "1" : "0.74"}" stroke-width="${chosen ? "2.2" : active ? "1.6" : "1.1"}" stroke-linecap="round"/>${dot}`;
    });

    return {
      height: svgHeight,
      src: `data:image/svg+xml,${encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${fiberColumnWidth}" height="${svgHeight}" viewBox="0 0 ${fiberColumnWidth} ${svgHeight}">${paths.join("")}</svg>`,
      )}`,
    };
  });

  const selectedLiveRate = useLiveRate(() => {
    const t = props.selectedTask;
    if (!t || !isActivelyRunning(t)) return undefined;
    return cardUsage(t)?.brief.liveSessionId;
  });

  const byId = computed(
    () => new Map(host.tasks().map((one) => [one.id, one])),
  );
  const openIds = computed(() => new Set(props.tasks.map((one) => one.id)));
  const navigateLinked = (id: string) => {
    if (openIds().has(id)) props.onSelectTask(id);
    else props.onOpenTask(id);
  };

  async function changeStatus(task: BoardTaskView, status: BoardTaskStatus) {
    if (task.status === status || task.subtasks?.total) return;
    await host.action(() =>
      host.optimistic(task.id, { status }, () =>
        host.call("tasks", "update", { taskId: task.id, status }),
      ),
    );
  }

  async function unblockNow(task: BoardTaskView) {
    const cancelled = (task.waitingOn ?? []).filter(
      (edge) => edge.state === "cancelled" && edge.via === null,
    );
    if (!cancelled.length) return;
    await host.action(async () => {
      for (const edge of cancelled) {
        await host.call("tasks", "removeDependency", {
          taskId: task.id,
          dependsOn: edge.taskId,
        });
      }
    });
  }

  return (
    <Compact>
      <View
        testID="dispatch-inspector"
        style={{
          width: props.layout === "desktop" ? rightPanelWidth : "100%",
          flex: props.layout === "desktop" ? undefined : 1,
          flexShrink: 0,
          borderLeftWidth: props.layout === "desktop" ? border.hair : 0,
          borderTopWidth: props.layout === "desktop" ? 0 : border.hair,
          borderColor: c().border,
          backgroundColor: c().surface,
          minHeight: 0,
        }}
      >
        <SmoothScroll style={grow}>
          <View style={{ padding: space[12], gap: space[12] }}>
            {/* 1. Real KPI Telemetry Grid & Token Mix Bar (strictly omitted when no token data) */}
            <If when={boardMetrics()}>
              {(m) => {
                const cacheSum = () => m().cacheRead + m().cacheWrite;
                const denom = () =>
                  Math.max(1, m().input + m().output + cacheSum());
                return (
                  <View
                    testID="dispatch-kpi-panel"
                    style={{
                      padding: space[12],
                      borderRadius: radius.lg,
                      borderWidth: border.hair,
                      borderColor: c().border,
                      backgroundColor: c().canvas,
                      backgroundImage: sheen,
                      boxShadow: shadow().card,
                      gap: space[8],
                    }}
                  >
                    <View style={{ gap: space[8] }}>
                      <View style={{ ...row, gap: space[8] }}>
                        <View
                          style={{
                            flex: 1,
                            padding: space[8],
                            borderRadius: radius.md,
                            backgroundColor: c().surface,
                            gap: space[2],
                          }}
                        >
                          <Label variant="caption" tone="muted" lines={1}>
                            {uiText("dispatchMetricTokens")}
                          </Label>
                          <Label
                            variant="subtitle"
                            weight={weight.strong}
                            mono
                            lines={1}
                          >
                            {tokens(m().total)}
                          </Label>
                        </View>
                        <If when={props.totalRate}>
                          {(rate) => (
                            <View
                              style={{
                                flex: 1,
                                padding: space[8],
                                borderRadius: radius.md,
                                backgroundColor: c().surface,
                                gap: space[2],
                              }}
                            >
                              <Label variant="caption" tone="muted" lines={1}>
                                {uiText("dispatchMetricRate")}
                              </Label>
                              <Label
                                variant="subtitle"
                                weight={weight.strong}
                                tone="green"
                                mono
                                lines={1}
                              >
                                {uiText("usageRate", {
                                  rate: rate().toFixed(1),
                                })}
                              </Label>
                            </View>
                          )}
                        </If>
                      </View>
                      <If when={m().cost !== undefined || m().hit !== null}>
                        <View style={{ ...row, gap: space[8] }}>
                          <If when={m().cost !== undefined}>
                            <View
                              style={{
                                flex: 1,
                                padding: space[8],
                                borderRadius: radius.md,
                                backgroundColor: c().surface,
                                gap: space[2],
                              }}
                            >
                              <Label variant="caption" tone="muted" lines={1}>
                                {uiText("dispatchMetricCost")}
                              </Label>
                              <Label
                                variant="subtitle"
                                weight={weight.strong}
                                tone="warning"
                                mono
                                lines={1}
                              >
                                {formatCost(
                                  m().cost!,
                                  m().unpriced,
                                  formatLocale(),
                                )}
                              </Label>
                            </View>
                          </If>
                          <If when={m().hit !== null}>
                            <View
                              style={{
                                flex: 1,
                                padding: space[8],
                                borderRadius: radius.md,
                                backgroundColor: c().surface,
                                gap: space[2],
                              }}
                            >
                              <Label variant="caption" tone="muted" lines={1}>
                                {uiText("dispatchMetricCache")}
                              </Label>
                              <Label
                                variant="subtitle"
                                weight={weight.strong}
                                mono
                                lines={1}
                              >
                                {formatHitRateValue(m().hit!)}
                              </Label>
                            </View>
                          </If>
                        </View>
                      </If>
                    </View>

                    {/* Proportional 4-series Token Distribution Bar */}
                    <View
                      style={{
                        ...row,
                        height: tokenBarHeight,
                        borderRadius: radius.pill,
                        overflow: "hidden",
                        backgroundColor: c().selected,
                        gap: space[1],
                      }}
                    >
                      <If when={m().input > 0}>
                        <View
                          style={{
                            flex: m().input / denom(),
                            height: "100%",
                            backgroundColor: c().chartInput,
                          }}
                        />
                      </If>
                      <If when={m().output > 0}>
                        <View
                          style={{
                            flex: m().output / denom(),
                            height: "100%",
                            backgroundColor: c().chartOutput,
                          }}
                        />
                      </If>
                      <If when={m().cacheWrite > 0}>
                        <View
                          style={{
                            flex: m().cacheWrite / denom(),
                            height: "100%",
                            backgroundColor: c().chartCacheWrite,
                          }}
                        />
                      </If>
                      <If when={m().cacheRead > 0}>
                        <View
                          style={{
                            flex: m().cacheRead / denom(),
                            height: "100%",
                            backgroundColor: c().chartCacheRead,
                          }}
                        />
                      </If>
                    </View>
                  </View>
                );
              }}
            </If>

            {/* 2. Selected Workstation Inspector Card */}
            <If when={props.selectedTask}>
              {(sel) => {
                const usage = () => cardUsage(sel());
                const tok = () => usage()?.brief.tokens;
                const parentTask = () =>
                  sel().parentId ? byId().get(sel().parentId!) : undefined;
                const children = () => subtasksOf(host.tasks(), sel());
                const dependents = () => dependentsOf(sel(), host.tasks());
                const cancelledPrereq = () =>
                  sel().status === "blocked"
                    ? sel().waitingOn?.find(
                        (edge) =>
                          edge.state === "cancelled" && edge.via === null,
                      )
                    : undefined;
                const rt = () => {
                  const id = taskExecutorRuntime(sel(), host.agentDisplay);
                  return id && runtimeHasMark(id) ? id : undefined;
                };
                const projectName = () =>
                  projectNames().get(sel().projectId ?? "") ??
                  uiText("dispatchUnassignedSector");

                return (
                  <View
                    testID="dispatch-selected-card"
                    style={{
                      padding: space[12],
                      borderRadius: radius.lg,
                      borderWidth: border.hair,
                      borderColor: c().strong,
                      backgroundColor: c().canvas,
                      backgroundImage: sheen,
                      boxShadow: shadow().float,
                      gap: space[8],
                    }}
                  >
                    <View
                      style={{
                        ...row,
                        justifyContent: "space-between",
                        gap: space[8],
                      }}
                    >
                      <View style={{ ...row, gap: space[8], minWidth: 0 }}>
                        <Selectable>
                          <Label variant="small" weight={weight.strong} mono>
                            {`#${sel().number}`}
                          </Label>
                        </Selectable>
                        <TaskStatus task={sel()} />
                      </View>
                      <Button
                        label={uiText("dispatchClearSelection")}
                        tooltip={uiText("dispatchClearSelection")}
                        icon="close"
                        iconOnly
                        tone="ghost"
                        size={control.sm}
                        onPress={props.onClearSelection}
                      />
                    </View>

                    <Selectable>
                      <Label variant="body" weight={weight.strong}>
                        {sel().title}
                      </Label>
                    </Selectable>

                    <View style={{ ...row, gap: space[12], flexWrap: "wrap" }}>
                      <View style={{ ...row, gap: space[4] }}>
                        <Icon name="folder" size={icon.sm} tone="muted" />
                        <Selectable>
                          <Label variant="caption" tone="mutedInk">
                            {projectName()}
                          </Label>
                        </Selectable>
                      </View>
                      <View style={{ ...row, gap: space[4] }}>
                        <If
                          when={rt()}
                          else={
                            <Icon name="robot" size={icon.sm} tone="muted" />
                          }
                        >
                          {(runtime) => (
                            <RuntimeMark runtime={runtime()} size={icon.sm} />
                          )}
                        </If>
                        <Selectable>
                          <Label variant="caption" tone="ink">
                            {executorLabelOf(sel(), host.agentDisplay)}
                          </Label>
                        </Selectable>
                      </View>
                      <If when={tok()}>
                        {(totals) => (
                          <Label variant="caption" tone="muted" mono>
                            {uiText("usageTok", {
                              count: tokens(totals().total),
                            })}
                          </Label>
                        )}
                      </If>
                      <If when={selectedLiveRate()}>
                        {(rate) => (
                          <Label variant="caption" tone="green" mono>
                            {uiText("usageRate", { rate: rate().toFixed(1) })}
                          </Label>
                        )}
                      </If>
                    </View>

                    <If when={children().length > 0}>
                      <View style={{ ...row, gap: space[8] }}>
                        <SubtaskSegments
                          subtasks={children()}
                          width={space[12]}
                          gap={space[2]}
                        />
                        <Label variant="caption" tone="muted">
                          {`${sel().subtasks?.done ?? 0}/${sel().subtasks?.total ?? children().length}`}
                        </Label>
                      </View>
                    </If>

                    <If when={canRemoveDep() ? cancelledPrereq() : undefined}>
                      {(prereq) => (
                        <View
                          style={{
                            padding: space[8],
                            borderRadius: radius.md,
                            backgroundColor: c().redFill,
                            gap: space[8],
                          }}
                        >
                          <Selectable>
                            <Label variant="caption" tone="red">
                              {uiText("taskBlockedReason", {
                                title: prereq().title,
                              })}
                            </Label>
                          </Selectable>
                          <Button
                            label={uiText("stopWaitingStartNow")}
                            tone="plain"
                            size={control.sm}
                            onPress={() => void unblockNow(sel())}
                          />
                        </View>
                      )}
                    </If>

                    <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
                      <Button
                        label={uiText("dispatchOpenTaskChat")}
                        icon="arrowRight"
                        tone="plain"
                        size={control.md}
                        onPress={() => props.onOpenTask(sel().id)}
                      />
                      <If when={canUpdate() && !sel().subtasks?.total}>
                        <ActionMenu
                          label={uiText("status")}
                          value={statusName(sel().status)}
                        >
                          <Each of={visibleStatuses}>
                            {(st) => (
                              <ActionItem
                                label={statusName(st())}
                                checked={sel().status === st()}
                                onSelect={() => void changeStatus(sel(), st())}
                              />
                            )}
                          </Each>
                        </ActionMenu>
                      </If>
                    </View>

                    <If
                      when={
                        Boolean(parentTask()) ||
                        (sel().dependsOn?.length ?? 0) > 0 ||
                        dependents().length > 0 ||
                        children().length > 0
                      }
                    >
                      <View
                        style={{
                          ...row,
                          gap: space[4],
                          flexWrap: "wrap",
                          paddingTop: space[4],
                          borderTopWidth: border.hair,
                          borderColor: c().border,
                        }}
                      >
                        <If when={parentTask()}>
                          {(p) => (
                            <Button
                              label={uiText("dispatchParentLink", {
                                number: p().number,
                              })}
                              tone="ghost"
                              size={control.sm}
                              onPress={() => navigateLinked(p().id)}
                            />
                          )}
                        </If>
                        <Each
                          of={sel().dependsOn ?? []}
                          key={(edge) => edge.taskId}
                        >
                          {(edge) => (
                            <Button
                              label={uiText("dispatchPrerequisiteLink", {
                                number: edge().number,
                              })}
                              tone="ghost"
                              size={control.sm}
                              onPress={() => navigateLinked(edge().taskId)}
                            />
                          )}
                        </Each>
                        <Each
                          of={dependents().slice(0, 3)}
                          key={(dep) => dep.id}
                        >
                          {(dep) => (
                            <Button
                              label={uiText("dispatchDependentLink", {
                                number: dep().number,
                              })}
                              tone="ghost"
                              size={control.sm}
                              onPress={() => navigateLinked(dep().id)}
                            />
                          )}
                        </Each>
                        <Each
                          of={children().slice(0, 3)}
                          key={(child) => child.id}
                        >
                          {(child) => (
                            <Button
                              label={uiText("dispatchSubtaskLink", {
                                number: child().number,
                              })}
                              tone="ghost"
                              size={control.sm}
                              onPress={() => navigateLinked(child().id)}
                            />
                          )}
                        </Each>
                      </View>
                    </If>
                  </View>
                );
              }}
            </If>

            {/* 3. Needs-Your-Attention Compact Alert Strip (when items await user review/unblock) */}
            <If when={attentionList().length > 0 && !props.selectedTask}>
              <View
                testID="dispatch-attention-list"
                style={{
                  padding: space[12],
                  borderRadius: radius.lg,
                  borderWidth: border.hair,
                  borderColor: c().warningLine,
                  backgroundColor: c().warningFill,
                  gap: space[8],
                }}
              >
                <View style={{ ...row, justifyContent: "space-between" }}>
                  <Caption text={uiText("dispatchAttentionTitle")} />
                  <Label variant="caption" tone="warning" mono>
                    {String(attentionList().length)}
                  </Label>
                </View>
                <Each of={attentionList().slice(0, 3)} key={(item) => item.id}>
                  {(item) => (
                    <View
                      style={{
                        ...row,
                        gap: space[8],
                        justifyContent: "space-between",
                      }}
                    >
                      <View
                        role="button"
                        accessibilityLabel={`#${item().number} ${item().title}`}
                        onPress={() => props.onSelectTask(item().id)}
                        focusVisibleStyle={focusRing(c(), "inset")}
                        style={{
                          ...row,
                          flex: 1,
                          minWidth: 0,
                          gap: space[8],
                          cursor: "pointer",
                        }}
                      >
                        <TaskGlyph status={item().status} size={icon.sm} />
                        <Label
                          variant="small"
                          weight={weight.medium}
                          lines={1}
                          style={{ flex: 1, minWidth: 0 }}
                        >
                          {`#${item().number} ${item().title}`}
                        </Label>
                      </View>
                      <Button
                        label={uiText("taskCardOpenTask", {
                          number: item().number,
                        })}
                        tooltip={uiText("dispatchOpenTaskChat")}
                        icon="arrowRight"
                        iconOnly
                        tone="ghost"
                        size={control.sm}
                        onPress={() => props.onOpenTask(item().id)}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </If>

            {/* 4. Fiber-Routed Executor Hubs -> Task Stream Graph */}
            <View testID="dispatch-fiber-stream" style={{ gap: space[8] }}>
              <View style={{ ...row, justifyContent: "space-between" }}>
                <Caption text={uiText("dispatchExecutorsTitle")} />
                <Caption text={uiText("dispatchTaskStreamTitle")} />
              </View>

              <View style={{ ...row, alignItems: "flex-start" }}>
                {/* Left Sub-column: Executor / Runtime Hub Nodes */}
                <View
                  testID="dispatch-executors-list"
                  style={{
                    width: hubColumnWidth,
                    flexShrink: 0,
                    gap: streamRowGap,
                  }}
                >
                  <Each of={executorHubs()} key={(hub) => hub.id}>
                    {(hub) => {
                      const activeFilter = () =>
                        Boolean(hub().filterId) &&
                        props.activeExecutor === hub().filterId;
                      return (
                        <View
                          role="button"
                          accessibilityLabel={uiText(
                            "dispatchFilterByExecutor",
                            { name: hub().name },
                          )}
                          accessibilityState={{ selected: activeFilter() }}
                          onPress={() => {
                            if (hub().filterId) {
                              props.onToggleExecutor(hub().filterId);
                            }
                          }}
                          hoverStyle={{ backgroundColor: c().selectedSoft }}
                          focusVisibleStyle={focusRing(c(), "inset")}
                          style={{
                            ...row,
                            height: hubRowHeight,
                            paddingHorizontal: space[8],
                            gap: space[8],
                            borderRadius: radius.md,
                            borderWidth: border.hair,
                            borderColor: activeFilter() ? c().ink : c().border,
                            backgroundColor: activeFilter()
                              ? c().selected
                              : c().canvas,
                            cursor: hub().filterId ? "pointer" : "default",
                          }}
                        >
                          <If
                            when={hub().namedAgent}
                            else={
                              <If
                                when={hub().runtime}
                                else={
                                  <Icon
                                    name="robot"
                                    size={icon.md}
                                    tone="muted"
                                  />
                                }
                              >
                                {(rt) => (
                                  <RuntimeMark
                                    runtime={rt()}
                                    size={avatar.sm}
                                  />
                                )}
                              </If>
                            }
                          >
                            <AgentFace id={hub().id} size={avatar.sm} />
                          </If>
                          <View style={{ flex: 1, minWidth: 0 }}>
                            <Label
                              variant="small"
                              weight={weight.medium}
                              lines={1}
                            >
                              {hub().name}
                            </Label>
                            <Label variant="caption" tone="muted" mono>
                              {hub().running > 0
                                ? `${hub().running}/${hub().total}`
                                : String(hub().total)}
                            </Label>
                          </View>
                        </View>
                      );
                    }}
                  </Each>
                </View>

                {/* Center Sub-column: Curved Bezier Fiber Routing Conduits */}
                <View
                  style={{
                    width: fiberColumnWidth,
                    height: fiberSvg().height,
                    flexShrink: 0,
                  }}
                >
                  <Image
                    src={fiberSvg().src}
                    fadeDuration={0}
                    style={{
                      width: fiberColumnWidth,
                      height: fiberSvg().height,
                      pointerEvents: "none",
                    }}
                  />
                  <Each of={fibers().routes} key={(route) => route.task.id}>
                    {(route) => (
                      <FiberEvents route={route()} animate={props.animate} />
                    )}
                  </Each>
                </View>

                {/* Right Sub-column: Compact Industrial Task Stream Cards */}
                <View style={{ flex: 1, minWidth: 0, gap: streamRowGap }}>
                  <Each of={streamTasks()} key={(item) => item.id}>
                    {(item) => {
                      const chosen = () => props.selectedTask?.id === item().id;
                      const active = () => isActivelyRunning(item());
                      const fail = () =>
                        item().status === "blocked" ||
                        (item().status === "in_progress" &&
                          item().runStatus === "failed");
                      const tok = () => cardUsage(item())?.brief.tokens?.total;
                      const model = () => cardUsage(item())?.brief.model;
                      const pName = () =>
                        projectNames().get(item().projectId ?? "");
                      return (
                        <View
                          hoverStyle={{
                            borderColor: c().strong,
                            backgroundColor: c().selectedSoft,
                          }}
                          style={{
                            ...row,
                            height: streamRowHeight,
                            paddingHorizontal: space[8],
                            gap: space[8],
                            borderRadius: radius.md,
                            borderWidth: chosen() ? border.thick : border.hair,
                            borderColor: chosen()
                              ? c().ink
                              : fail()
                                ? c().red
                                : item().status === "in_review"
                                  ? c().warning
                                  : active()
                                    ? c().blue
                                    : c().border,
                            backgroundColor: chosen()
                              ? c().selected
                              : c().canvas,
                            backgroundImage:
                              chosen() || active() ? sheen : undefined,
                            ...hoverFade(),
                          }}
                        >
                          <View
                            role="button"
                            accessibilityLabel={`#${item().number} ${item().title}`}
                            onPress={() => {
                              if (chosen()) props.onOpenTask(item().id);
                              else props.onSelectTask(item().id);
                            }}
                            focusVisibleStyle={focusRing(c(), "inset")}
                            style={{
                              flex: 1,
                              minWidth: 0,
                              justifyContent: "center",
                              gap: space[2],
                              cursor: "pointer",
                            }}
                          >
                            <View
                              style={{
                                ...row,
                                justifyContent: "space-between",
                                gap: space[4],
                              }}
                            >
                              <Label
                                variant="small"
                                weight={weight.medium}
                                lines={1}
                                style={{ flex: 1, minWidth: 0 }}
                              >
                                {item().title}
                              </Label>
                              <If when={tok()}>
                                {(val) => (
                                  <Label
                                    variant="caption"
                                    tone="mutedInk"
                                    mono
                                    style={{ flexShrink: 0 }}
                                  >
                                    {tokens(val())}
                                  </Label>
                                )}
                              </If>
                            </View>
                            <View
                              style={{
                                ...row,
                                justifyContent: "space-between",
                                gap: space[4],
                              }}
                            >
                              <Label
                                variant="caption"
                                tone="muted"
                                lines={1}
                                style={{ flex: 1, minWidth: 0 }}
                              >
                                {[`#${item().number}`, pName(), model()]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </Label>
                              <Label
                                variant="caption"
                                tone={displayStateTone(item())}
                                style={{ flexShrink: 0 }}
                              >
                                {displayStateLabel(item())}
                              </Label>
                            </View>
                          </View>
                          <Button
                            label={uiText("taskCardOpenTask", {
                              number: item().number,
                            })}
                            tooltip={uiText("dispatchOpenTaskChat")}
                            icon="arrowRight"
                            iconOnly
                            tone="ghost"
                            size={control.sm}
                            onPress={() => props.onOpenTask(item().id)}
                          />
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </View>
            </View>
          </View>
        </SmoothScroll>
      </View>
    </Compact>
  );
}

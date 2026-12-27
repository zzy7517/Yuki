import { executorOf, type BoardTaskView } from "@yuki/client-contracts";
import {
  computed,
  Image,
  List,
  signal,
  View,
  type ListRef,
  type TextStyle,
  type JSX,
} from "nsh";

import { AgentFace } from "../../components/agent-face";
import { LinearStatusIcon } from "../../components/status-dot";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import {
  hint,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  SmoothScroll,
  type Layout,
  avatar,
  border,
  control,
  icon,
  radius,
  space,
  weight,
  Segmented,
} from "../../ui";

import { formatDuration } from "../../usage/format";
import type { ClassifiedLeaderTask } from "../chat/leader-tasks-model";
import { NeedsYou } from "../chat/needs-you";
import { needsYou } from "../chat/needs-you-model";
import { SubtaskProgress } from "../chat/panel-tasks";
import { executorName } from "./facts";
import {
  describeOverviewTask,
  projectNames,
  type OverviewFilter,
} from "./overview-model";
import { TaskPinMark } from "./priority-badge";
import { timingRows, type TimingStats } from "./timing-model";

const railWidth = 352;
const splitWidth = 932;
const stackedWidth = 560;
const labelWidth = "46%";
const elapsedWidth = 72;
const rowHeight = 56;
const phoneRowHeight = 72;
const tabular: TextStyle = { fontVariant: ["tabular-nums"] };
const metricWidth = { narrow: "50%", wide: "25%" } as const;

function elapsed(ms: number | undefined): string {
  if (ms === undefined) {
    return "—";
  }
  const minutes = ms / 60_000;
  if (minutes < 1) {
    return uiText("taskUnderOneMinute");
  }
  if (minutes < 60) {
    return uiText("taskMinutes", { count: Math.floor(minutes) });
  }
  if (minutes < 1440) {
    return uiText("taskHours", { count: Math.round(minutes / 6) / 10 });
  }
  return uiText("subDays", { n: Math.round(minutes / 144) / 10 });
}

export function TimingStrip(props: {
  stats: TimingStats;
  compact: boolean;
  filter: OverviewFilter;
  onChange: (value: OverviewFilter) => void;
}): JSX.Element {
  const c = colors();
  const sample = (
    key: "timingWaitingCount" | "timingDeliveryRuns",
    count: number,
  ): string => (count ? uiText(key, { count }) : uiText("timingNoSamples"));
  const metrics = computed(() => {
    const { pendingCount, runs, waiting, accepted, laterCount, laterTotal } =
      props.stats;
    return [
      {
        id: "pending",
        filter: "in_review",
        label: uiText("taskInReview"),
        value: String(pendingCount),
        tone: "ink",
        note:
          waiting.longest !== undefined
            ? uiText("timingOldest", { time: elapsed(waiting.longest) })
            : uiText(pendingCount ? "timingNoSamples" : "timingClear"),
      },
      {
        id: "runs",
        filter: undefined,
        label: uiText("timingRunMean"),
        value: elapsed(runs.mean),
        tone: "blue",
        note: sample("timingDeliveryRuns", runs.count),
      },
      {
        id: "waiting",
        filter: undefined,
        label: uiText("timingWaitMean"),
        value: elapsed(waiting.mean),
        tone: "warningInk",
        note:
          accepted.mean === undefined
            ? sample("timingWaitingCount", waiting.count)
            : uiText("timingAcceptedMean", { time: elapsed(accepted.mean) }),
      },
      {
        id: "later",
        filter: "later",
        label: uiText("taskLater"),
        value: String(laterCount),
        tone: "ink",
        note:
          laterTotal === undefined
            ? uiText(laterCount ? "timingNoSamples" : "timingLaterClear")
            : uiText("timingLaterTotal", { time: elapsed(laterTotal) }),
      },
    ] as const;
  });
  return (
    <View
      testID="timing-summary"
      style={{
        ...row,
        flexWrap: "wrap",
        alignItems: "stretch",
        marginTop: space[12],
        borderWidth: border.hair,
        borderColor: c().border,
        borderRadius: radius.lg,
        overflow: "hidden",
      }}
    >
      <Each of={metrics()} key={(item) => item.id}>
        {(item, index) => {
          const filter = item().filter;
          const selected = (): boolean => props.filter === filter;
          return (
            <View
              testID={`timing-${item().id}`}
              role={filter ? "button" : undefined}
              accessibilityState={filter ? { selected: selected() } : undefined}
              focusVisibleStyle={focusRing(c(), "inset")}
              hoverStyle={
                filter ? { backgroundColor: c().selectedSoft } : undefined
              }
              onPress={
                filter
                  ? (): void => {
                      props.onChange(selected() ? "all" : filter);
                    }
                  : undefined
              }
              accessibilityLabel={[
                item().label,
                item().value,
                item().note,
              ].join(" · ")}
              style={{
                width: props.compact ? metricWidth.narrow : metricWidth.wide,
                cursor: filter ? "pointer" : undefined,
                backgroundColor: selected() ? c().selected : undefined,
                minWidth: 0,
                gap: space[2],
                paddingHorizontal: props.compact ? space[8] : space[12],
                paddingVertical: props.compact ? space[8] : space[12],
                borderLeftWidth:
                  index() % (props.compact ? 2 : 4) ? border.hair : 0,
                borderTopWidth: props.compact && index() >= 2 ? border.hair : 0,
                borderColor: c().border,
              }}
            >
              <View style={{ ...row, gap: space[4] }}>
                <Label
                  variant="caption"
                  tone="mutedInk"
                  lines={1}
                  style={{ flexShrink: 1 }}
                >
                  {item().label}
                </Label>
                <If when={filter}>
                  <Icon
                    name={selected() ? "down" : "right"}
                    size={icon.sm}
                    tone="muted"
                  />
                </If>
              </View>
              <Label
                variant={props.compact ? "subtitle" : "title"}
                weight={weight.strong}
                tone={item().value === "—" ? "muted" : item().tone}
                lines={1}
                style={tabular}
              >
                {item().value}
              </Label>
              <Label variant="caption" tone="muted" lines={1}>
                {item().note}
              </Label>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

type Timeline = ReturnType<typeof timingRows>;

function LongestRun(props: {
  run: NonNullable<Timeline["longestRun"]>;
  onOpen: (id: string) => void;
}): JSX.Element {
  const c = colors();
  const host = useHost();
  const task = (): BoardTaskView => props.run.task;
  const id = (): string | null => executorOf(task());
  const name = (): string => executorName(id(), host.agentDisplay);
  const title = (): string => `#${task().number} ${task().title}`;
  const time = (): string => elapsed(props.run.duration);
  return (
    <View
      testID={`timing-longest-${task().id}`}
      role="button"
      accessibilityLabel={[
        uiText("timingLongestRun"),
        name(),
        title(),
        time(),
      ].join(" · ")}
      focusVisibleStyle={focusRing(c(), "inset")}
      hoverStyle={{ backgroundColor: c().selectedSoft }}
      activeStyle={{ backgroundColor: c().selected }}
      onPress={() => {
        props.onOpen(task().id);
      }}
      style={{
        cursor: "pointer",
        padding: space[12],
        gap: space[8],
        borderBottomWidth: border.hair,
        borderColor: c().border,
      }}
    >
      <View style={{ ...row, gap: space[8] }}>
        <AgentFace id={id()} size={avatar.sm} />
        <Label weight={weight.strong} lines={1} style={grow}>
          {name()}
        </Label>
        <Label variant="caption" tone="muted">
          {uiText("timingLongestRun")}
        </Label>
        <Label variant="small" tone="blue" style={tabular}>
          {time()}
        </Label>
      </View>
      <Label lines={2} variant="small">
        {title()}
      </Label>
      <If when={task().subtasks?.total}>
        <View style={{ ...row, gap: space[8] }}>
          <Label variant="caption" tone="muted">
            {uiText("subtasks")}
          </Label>
          <SubtaskProgress task={task()} />
        </View>
      </If>
    </View>
  );
}

function ExecutorWaits(props: { ranking: Timeline["ranking"] }): JSX.Element {
  const c = colors();
  const host = useHost();
  const max = (): number => props.ranking[0]?.mean || 1;
  return (
    <View style={{ padding: space[12], gap: space[12] }}>
      <View style={{ gap: space[2] }}>
        <Label weight={weight.strong}>{uiText("timingRank")}</Label>
        <Label variant="caption" tone="muted">
          {uiText("timingRankHint")}
        </Label>
      </View>
      <Each of={props.ranking} key={(item) => item.id}>
        {(item) => (
          <View
            testID={`timing-rank-${item().id}`}
            style={{ ...row, gap: space[8] }}
          >
            <AgentFace id={item().id} size={avatar.sm} />
            <View style={{ ...grow, gap: space[4] }}>
              <View style={{ ...row, gap: space[4] }}>
                <Label variant="small" lines={1} style={{ flexShrink: 1 }}>
                  {executorName(item().id, host.agentDisplay)}
                </Label>
                <Label variant="caption" tone="muted">
                  {uiText("timingWaitingCount", { count: item().count })}
                </Label>
                <View style={grow} />
                <Label variant="caption" tone="warningInk" style={tabular}>
                  {elapsed(item().mean)}
                </Label>
              </View>
              <View
                style={{
                  backgroundColor: c().surface,
                  borderRadius: radius.pill,
                }}
              >
                <View
                  style={{
                    height: space[4],
                    borderRadius: radius.pill,
                    backgroundColor: c().warning,
                    width: `${(100 * item().mean) / max()}%`,
                  }}
                />
              </View>
            </View>
          </View>
        )}
      </Each>
    </View>
  );
}

const sections = {
  attention: "leaderTasksGroupAttention",
  running: "leaderTasksGroupRunning",
  queued: "overviewWaiting",
  later: "taskLater",
  history: "timingHistory",
} as const;
const legend = {
  run: "timingExecution",
  wait: "timingReview",
  later: "taskLater",
} as const;
type Part = keyof typeof legend;
type TimelineRow = Timeline["rows"][number];

/** A clipped strip keeps the pitch of the hatching constant, even on very short waits. */
const stripeWidth = 1120;
const stripeHeight = space[8];
function Mark(props: { part: Part }): JSX.Element {
  const c = colors();
  const stripe = (): string =>
    `data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${stripeWidth}" height="${stripeHeight}"><defs><pattern id="h" width="8" height="8" patternUnits="userSpaceOnUse"><path stroke="${c().warning}" stroke-width="3" d="M-2 2L2 -2M0 8L8 0M6 10L10 6"/></pattern></defs><rect width="100%" height="100%" fill="url(#h)"/></svg>`,
    )}`;
  return (
    <View
      style={{
        height: props.part === "later" ? space[4] : stripeHeight,
        borderRadius: space[2],
        overflow: "hidden",
        backgroundColor:
          props.part === "run"
            ? c().blue
            : props.part === "wait"
              ? c().selected
              : c().muted,
      }}
    >
      <If when={props.part === "wait"}>
        <Image
          src={stripe()}
          fadeDuration={0}
          style={{ width: stripeWidth, height: stripeHeight }}
        />
      </If>
    </View>
  );
}

const divisions = [0, 1, 2, 3] as const;

function TimelineKey(props: { stacked: boolean; span: number }): JSX.Element {
  const c = colors();
  return (
    <View
      style={{
        ...row,
        flexDirection: props.stacked ? "column" : "row",
        padding: space[12],
        gap: props.stacked ? space[8] : 0,
        borderBottomWidth: border.hair,
        borderColor: c().border,
      }}
    >
      <View
        style={{
          ...row,
          width: props.stacked ? "100%" : labelWidth,
          gap: space[8],
          flexWrap: "wrap",
        }}
      >
        <Each of={["run", "wait", "later"] as const}>
          {(part) => (
            <View style={{ ...row, gap: space[4] }}>
              <View style={{ width: space[16] }}>
                <Mark part={part()} />
              </View>
              <Label variant="caption" tone="mutedInk">
                {uiText(legend[part()])}
              </Label>
            </View>
          )}
        </Each>
      </View>
      <View
        style={{
          ...row,
          ...(props.stacked ? { width: "100%" } : grow),
          justifyContent: "space-between",
        }}
      >
        <Each of={divisions}>
          {(i) => (
            <Label
              variant="caption"
              tone={i() === 3 ? "ink" : "muted"}
              style={tabular}
            >
              {i() === 3
                ? uiText("timingNow")
                : `−${elapsed((props.span * (3 - i())) / 3)}`}
            </Label>
          )}
        </Each>
      </View>
      <If when={!props.stacked}>
        <View style={{ width: elapsedWidth }} />
      </If>
    </View>
  );
}

function Track(props: {
  item: TimelineRow;
  now: number;
  span: number;
}): JSX.Element {
  const c = colors();
  const periods = () => {
    const { run, waits } = props.item.timing;
    return run ? [{ part: "run" as const, ...run }, ...waits] : waits;
  };
  return (
    <View
      accessibilityElementsHidden
      style={{
        height: space[24],
        justifyContent: "center",
        overflow: "hidden",
      }}
    >
      <Each of={divisions}>
        {(i) => (
          <View
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              width: border.hair,
              backgroundColor: c().border,
              ...(i() === 3 ? { right: 0 } : { left: `${(i() * 100) / 3}%` }),
            }}
          />
        )}
      </Each>
      <Each of={periods()}>
        {(interval) => (
          <View
            testID={`timing-${interval().part}-${props.item.entry.task.id}`}
            style={{
              position: "absolute",
              top:
                interval().part === "later" ? space[16] + space[2] : space[8],
              right: `${(100 * (props.now - interval().end)) / props.span}%`,
              width: `${(100 * interval().duration) / props.span}%`,
              minWidth: space[2],
            }}
          >
            <Mark part={interval().part} />
          </View>
        )}
      </Each>
    </View>
  );
}

function TimingRow(props: {
  item: TimelineRow;
  count: number;
  selected: boolean;
  laterRunning: number;
  onToggleLater: (() => void) | undefined;
  names: ReadonlyMap<string, string>;
  stacked: boolean;
  span: number;
  now: number;
  onOpen: (id: string) => void;
}): JSX.Element {
  const c = colors();
  const host = useHost();
  const entry = (): ClassifiedLeaderTask => props.item.entry;
  const task = (): BoardTaskView => entry().task;
  const timing = () => props.item.timing;
  const state = computed(() =>
    describeOverviewTask(entry(), {
      agent: host.agent,
      machineName: host.names.machine,
    }),
  );
  const meta = (): string =>
    [
      `#${task().number}`,
      executorName(executorOf(task()), host.agentDisplay),
      projectNames(task(), props.names),
      entry().archived === true ? uiText("archivedTitle") : state().meaning,
    ]
      .filter(Boolean)
      .join(" · ");
  const details = (): string => {
    const { run, reviewMs, laterMs } = timing();
    return [
      task().title,
      meta(),
      run && uiText("timingRunTime", { time: formatDuration(run.duration) }),
      reviewMs !== undefined &&
        uiText("timingWaitTime", { time: formatDuration(reviewMs) }),
      laterMs !== undefined &&
        uiText("timingLaterTime", { time: formatDuration(laterMs) }),
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const later = (): boolean => props.item.group === "later";
  const collapsible = (): boolean =>
    later() && props.onToggleLater !== undefined;
  const showWait = (): boolean =>
    timing().pending || timing().reviewMs !== undefined;
  const values = (): JSX.Element => (
    <View style={{ width: elapsedWidth, alignItems: "flex-end" }}>
      <If when={timing().run}>
        {(run) => (
          <Label variant="caption" tone="blue" style={tabular}>
            {elapsed(run().duration)}
          </Label>
        )}
      </If>
      <If when={showWait()}>
        <Label variant="caption" tone="warningInk" style={tabular}>
          {elapsed(timing().reviewMs)}
        </Label>
      </If>
      <If
        when={
          later() ||
          timing().laterMs !== undefined ||
          (!showWait() && !timing().run)
        }
      >
        <Label variant="caption" tone="muted" style={tabular}>
          {elapsed(timing().laterMs)}
        </Label>
      </If>
    </View>
  );
  return (
    <View>
      <If when={props.item.first}>
        <View
          testID={`timing-group-${props.item.group}`}
          role={collapsible() ? "button" : undefined}
          accessibilityState={
            collapsible() ? { expanded: !props.item.folded } : undefined
          }
          onPress={later() ? props.onToggleLater : undefined}
          focusVisibleStyle={focusRing(c(), "inset")}
          style={{
            ...row,
            cursor: collapsible() ? "pointer" : undefined,
            gap: space[8],
            backgroundColor: c().surface,
            paddingHorizontal: space[12],
            height: control.lg,
          }}
        >
          <If when={collapsible()}>
            <Icon
              name={props.item.folded ? "right" : "down"}
              size={icon.sm}
              tone="muted"
            />
          </If>
          <Label variant="small" weight={weight.strong}>
            {uiText(sections[props.item.group])}
          </Label>
          <Label variant="caption" tone="muted">
            {props.count}
          </Label>
          <If when={later() && props.laterRunning > 0}>
            <Label variant="caption" tone="blue">
              {uiText("taskCountRunning", { count: props.laterRunning })}
            </Label>
          </If>
        </View>
      </If>
      <If when={!props.item.folded}>
        <View
          testID={`timing-row-${task().id}`}
          role="button"
          accessibilityLabel={details()}
          tooltip={hint(details(), c)}
          onPress={() => {
            props.onOpen(task().id);
          }}
          focusVisibleStyle={focusRing(c(), "inset")}
          hoverStyle={{ backgroundColor: c().selectedSoft }}
          activeStyle={{ backgroundColor: c().selected }}
          style={{
            ...row,
            flexDirection: props.stacked ? "column" : "row",
            justifyContent: "center",
            cursor: "pointer",
            backgroundColor: props.selected ? c().selected : undefined,
            height: props.stacked ? phoneRowHeight : rowHeight,
            paddingHorizontal: space[12],
            borderBottomWidth: border.hair,
            borderColor: c().border,
          }}
        >
          <View
            style={{
              ...row,
              width: props.stacked ? "100%" : labelWidth,
              gap: space[8],
              paddingRight: props.stacked ? 0 : space[12],
            }}
          >
            <LinearStatusIcon
              kind={state().iconKind}
              color={c()[state().iconTone]}
              size={icon.md}
            />
            <View style={{ ...grow, gap: space[2] }}>
              <View style={{ ...row, gap: space[4] }}>
                <Label
                  variant="small"
                  lines={1}
                  style={{ minWidth: 0, flexShrink: 1 }}
                  tone={entry().group === "history" ? "muted" : "ink"}
                  weight={weight.medium}
                >
                  {task().title}
                </Label>
                <TaskPinMark pinned={task().pinned} />
              </View>
              <Label variant="caption" tone="muted" lines={1}>
                {meta()}
              </Label>
            </View>
            <If when={props.stacked}>{values()}</If>
          </View>
          <View style={props.stacked ? { width: "100%" } : grow}>
            <Track item={props.item} span={props.span} now={props.now} />
          </View>
          <If when={!props.stacked}>{values()}</If>
        </View>
      </If>
    </View>
  );
}

export function TimingBoard(props: {
  entries: ClassifiedLeaderTask[];
  narrowed: boolean;
  names: ReadonlyMap<string, string>;
  now: number;
  layout: Layout;
  listRef: (node: ListRef) => void;
  onOpen: (id: string) => void;
}): JSX.Element {
  const c = colors();
  const host = useHost();
  const width = signal(0);
  const split = (): boolean => width() >= splitWidth;
  const stacked = (): boolean => width() < stackedWidth;
  const pane = signal<"timeline" | "reviews">("timeline");
  const folded = signal(true);
  const selection = signal<string | undefined>();
  const timeline = computed(() =>
    timingRows(props.entries, props.now, folded() && !props.narrowed),
  );
  // Keep the inbox delivery id and all its guards. A task id alone cannot approve a resubmission.
  const reviews = computed(() => {
    if (!host.can("inbox.review")) {
      return [];
    }
    const pending = new Map(
      timeline()
        .rows.filter((row) => row.timing.pending)
        .map((row) => [row.entry.task.id, row.timing.reviewMs] as const),
    );
    if (pending.size === 0) {
      return [];
    }
    return needsYou(host, props.now)
      .actions.flatMap((item) =>
        item.kind === "review" && pending.has(item.taskId)
          ? [{ ...item, reviewMs: pending.get(item.taskId) }]
          : [],
      )
      .sort((a, b) => (b.reviewMs ?? -1) - (a.reviewMs ?? -1) || a.at - b.at);
  });
  const selected = computed(
    () => reviews().find((item) => item.id === selection()) ?? reviews()[0],
  );
  const open = (id: string): void => {
    const review = reviews().find((item) => item.taskId === id);
    if (!review) {
      props.onOpen(id);
      return;
    }
    selection.set(review.id);
    if (!split()) {
      pane.set("reviews");
    }
  };
  const showRail = (): boolean =>
    !!reviews().length ||
    !!timeline().ranking.length ||
    (split() && !!timeline().longestRun);
  const showTimeline = (): boolean =>
    split() || !showRail() || pane() === "timeline";
  return (
    <View
      testID="timing-board"
      onLayout={({ bounds }) => {
        width.set(bounds.size.width);
      }}
      style={{ ...grow, gap: space[8], paddingBottom: space[12] }}
    >
      <If when={!split() && showRail()}>
        <Segmented
          options={[
            { value: "timeline", label: uiText("timingTimeline") },
            {
              value: "reviews",
              label: uiText(reviews().length ? "needsReview" : "timingRankTab"),
            },
          ]}
          value={pane()}
          onChange={pane.set}
        />
      </If>
      <View style={{ ...grow, ...row, alignItems: "stretch", gap: space[12] }}>
        <If when={showTimeline()}>
          <View
            style={{
              ...grow,
              borderColor: c().border,
              borderWidth: border.hair,
              borderRadius: radius.lg,
              overflow: "hidden",
            }}
          >
            <TimelineKey stacked={stacked()} span={timeline().span} />
            <List
              testID="timing-list"
              ref={props.listRef}
              style={grow}
              each={timeline().rows}
              keyExtractor={(item) =>
                item.folded ? "later-group" : item.entry.task.id
              }
              estimatedItemSize={stacked() ? phoneRowHeight : rowHeight}
              maintainVisibleContentPosition={{}}
            >
              {(item) => (
                <TimingRow
                  item={item()}
                  count={timeline().counts[item().group]}
                  selected={
                    split() && selected()?.taskId === item().entry.task.id
                  }
                  laterRunning={timeline().laterRunning}
                  onToggleLater={
                    props.narrowed
                      ? undefined
                      : (): void => {
                          folded.set(!folded());
                        }
                  }
                  names={props.names}
                  stacked={stacked()}
                  span={timeline().span}
                  now={props.now}
                  onOpen={open}
                />
              )}
            </List>
          </View>
        </If>
        <If when={showRail() && (split() || pane() === "reviews")}>
          <View
            style={{
              ...(split() ? { width: railWidth } : grow),
              borderWidth: border.hair,
              borderColor: c().border,
              borderRadius: radius.lg,
              overflow: "hidden",
            }}
          >
            <SmoothScroll style={grow} scrollbar={false}>
              <If when={reviews().length}>
                <NeedsYou
                  actionSelection={selection}
                  actionTimeLabel={elapsed(selected()?.reviewMs)}
                  items={{
                    actions: reviews(),
                    reports: [],
                    expiresAt: Infinity,
                  }}
                  layout={props.layout}
                  onTask={props.onOpen}
                />
              </If>
              <If when={split() ? timeline().longestRun : undefined}>
                {(run) => <LongestRun run={run()} onOpen={props.onOpen} />}
              </If>
              <If when={timeline().ranking.length}>
                <ExecutorWaits ranking={timeline().ranking} />
              </If>
            </SmoothScroll>
          </View>
        </If>
      </View>
    </View>
  );
}

import {
  executorOf,
  TASK_STATUSES,
  type BoardTaskView,
  type InboxItemView,
} from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  effect,
  lifecycle,
  List,
  signal,
  View,
  type JSX,
  type ListRef,
  type Signal,
} from "nsh";
import {
  Button,
  colors,
  focusRing,
  grow,
  Label,
  row,
  type Layout,
} from "../../components";
import { hoverFade } from "../../components/motion";
import { RollingNumber } from "../../components/rolling-number";
import { LinearStatusIcon } from "../../components/status-dot";
import {
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../components/tokens";
import { uiText } from "../../i18n";
import { PixelOffice } from "../../plugins/pixel-office";
import { Train } from "../../plugins/train";
import { useTaskViews } from "../../plugins/task-views";
import { justCompleted } from "../../services/completed";
import { useHost } from "../../services/host";
import { runtimeName } from "../../services/machine-refusal";
import { clock24 } from "../../services/time-format";
import { Empty, hint, SearchField } from "../../ui";
import { createRovingFocus } from "../../ui/behaviors";
import { type ActiveFilter, FilterBar } from "../../ui/filter-bar";
import {
  buildQuestionIndex,
  describeLeaderTaskState,
  formatLeaderTaskTime,
  linearKindOf,
  type ClassifiedLeaderTask,
} from "../chat/leader-tasks-model";
import { PhoneRowEnd } from "./list";
import { FilterTrigger, TaskMenu, TaskMenuItem } from "./menu";
import {
  localDay,
  overviewOf,
  projectNames,
  stages,
  type OverviewFilter,
  type Stage,
} from "./overview-model";
import { statusName, TaskGlyph } from "./status";

const columnWidth = 1080;
const compactRow = 60;
const statusWidth = 124;
const projectWidth = 144;
const ownerWidth = 96;
const numberWidth = 56;
const statusMenuWidth = 200;
const stageLabels = {
  attention: "leaderTasksGroupAttention",
  running: "leaderTasksGroupRunning",
  queued: "overviewWaiting",
  today: "overviewToday",
} as const;
const stageIcons = {
  attention: "review",
  running: "running",
  queued: "queued",
  today: "done",
} as const;
const tones = {
  attention: "warning",
  running: "blue",
  queued: "muted",
  today: "green",
} as const;

function filterName(filter: OverviewFilter) {
  switch (filter) {
    case "all":
      return uiText("overviewAllStatuses");
    case "attention":
    case "running":
    case "queued":
    case "today":
      return uiText(stageLabels[filter]);
    default:
      return statusName(filter);
  }
}

/** The 24 marks share the local day's clock. Only hours with deliveries rise above the baseline. */
function DeliveryHours(props: { hours: number[] }) {
  const c = colors();
  const peak = computed(() => Math.max(1, ...props.hours));
  return (
    <View
      testID="overview-hours"
      accessibilityElementsHidden
      style={{
        ...row,
        alignItems: "flex-end",
        height: space[24],
        gap: space[2],
      }}
    >
      <Each of={props.hours}>
        {(value, hour) => (
          <View
            style={{
              flex: 1,
              height: value()
                ? space[4] + Math.round((space[20] * value()) / peak())
                : hour() % 6 === 0
                  ? space[4]
                  : space[2],
              backgroundColor: value() ? c().green : c().strong,
            }}
          />
        )}
      </Each>
    </View>
  );
}

function ActivityStrip(props: {
  summary: ReturnType<typeof overviewOf>;
  compact: boolean;
  filter: OverviewFilter;
  onChange: (value: OverviewFilter) => void;
}) {
  const c = colors();
  const roving = createRovingFocus<Stage>({
    items: () => stages.map((id) => ({ id })),
  });
  return (
    <View
      captureKeys={roving.captureKeys}
      onKeyDown={roving.onKeyDown}
      style={{
        ...row,
        paddingVertical: space[12],
        borderBottomWidth: border.hair,
        borderColor: c().border,
      }}
    >
      <Each of={stages}>
        {(stage) => {
          const count = () => props.summary.counts[stage()];
          const unavailable = () =>
            stage() === "today" && props.summary.missingTime && !count();
          const clear = () => stage() === "attention" && !count();
          const selected = () => props.filter === stage();
          const label = () =>
            clear() ? uiText("overviewClear") : filterName(stage());
          const description = () =>
            unavailable()
              ? uiText("overviewNoTime")
              : stage() === "today"
                ? uiText("overviewHours")
                : filterName(stage());
          return (
            <View
              testID={`overview-${stage()}`}
              role="button"
              ref={(node) => roving.register(stage(), node)}
              focusable={roving.isTabStop(stage())}
              accessibilityLabel={
                unavailable()
                  ? uiText("overviewNoTime")
                  : uiText("overviewStageCount", {
                      name: filterName(stage()),
                      count: count(),
                    })
              }
              accessibilityState={{ selected: selected() }}
              tooltip={hint(description(), c)}
              onPress={() => {
                roving.focusId(stage());
                props.onChange(selected() ? "all" : stage());
              }}
              hoverStyle={{ backgroundColor: c().selectedSoft }}
              focusVisibleStyle={focusRing(c(), "inset")}
              style={{
                ...row,
                flex: stage() === "today" ? (props.compact ? 1.2 : 2) : 1,
                minWidth: 0,
                gap: space[4],
                paddingHorizontal: props.compact ? space[2] : space[12],
                paddingVertical: space[8],
                cursor: "pointer",
                borderRadius: radius.md,
                backgroundColor: selected() ? c().selected : undefined,
                ...hoverFade(),
              }}
            >
              <View style={{ gap: space[4], minWidth: 0, flexShrink: 1 }}>
                <Label
                  variant={props.compact ? "caption" : "small"}
                  lines={1}
                  tone={selected() ? "ink" : "mutedInk"}
                  weight={selected() ? weight.strong : weight.medium}
                >
                  {label()}
                </Label>
                <View style={{ ...row, gap: space[8], height: space[32] }}>
                  <LinearStatusIcon
                    kind={clear() ? "done" : stageIcons[stage()]}
                    size={icon.md}
                    color={
                      clear()
                        ? c().green
                        : count()
                          ? c()[tones[stage()]]
                          : c().muted
                    }
                  />
                  <If
                    when={!unavailable()}
                    else={
                      <Label variant="caption" tone="muted" lines={1}>
                        {uiText("overviewUnknown")}
                      </Label>
                    }
                  >
                    <RollingNumber
                      value={count()}
                      variant={props.compact ? "subtitle" : "title"}
                      tone="ink"
                    />
                  </If>
                </View>
              </View>
              <If
                when={stage() === "today" && !props.compact && !unavailable()}
              >
                <View
                  style={{
                    flex: 1,
                    marginLeft: space[8],
                    gap: space[4],
                  }}
                >
                  <View style={row}>
                    <Each of={[0, 6, 12, 18]}>
                      {(hour) => (
                        <Label
                          variant="caption"
                          mono
                          tone="muted"
                          style={{ flex: 1 }}
                        >
                          {String(hour()).padStart(2, "0")}
                        </Label>
                      )}
                    </Each>
                  </View>
                  <DeliveryHours hours={props.summary.hours} />
                </View>
              </If>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

function OverviewRow(props: {
  entry: ClassifiedLeaderTask;
  selected: boolean;
  compact: boolean;
  phone: boolean;
  names: ReadonlyMap<string, string>;
  now: number;
  onOpen: (id: string) => void;
}) {
  const c = colors();
  const host = useHost();
  const task = () => props.entry.task;
  const state = computed(() =>
    describeLeaderTaskState(props.entry, {
      agent: host.agent,
      machineName: host.names.machine,
    }),
  );
  const project = () =>
    projectNames(task(), props.names) || uiText("dispatchUnassignedSector");
  const executor = () => {
    const id = executorOf(task());
    if (!id) return uiText("unassigned");
    return (
      host.agentDisplay(id)?.name ??
      (id.startsWith("runtime:")
        ? runtimeName(id.slice("runtime:".length))
        : uiText("taskDeletedAgent"))
    );
  };
  const number = () => `#${task().number}`;
  const time = () => {
    const at = task().completedAt;
    return at !== undefined && localDay(at) === localDay(props.now)
      ? clock24(at)
      : formatLeaderTaskTime(props.entry, props.now).shortLabel;
  };
  const status = () => {
    if (props.entry.archived) return uiText("archivedTitle");
    if (props.entry.kind === "waiting" || props.entry.kind === "running")
      return state().meaning;
    return state().inlineLabel ?? state().meaning;
  };
  const impact = () => {
    const count = task().downstreamBlockCount ?? 0;
    return count > 0 ? uiText("taskPriorityBlocks", { count }) : undefined;
  };
  const full = () =>
    [
      number(),
      task().title,
      project(),
      executor(),
      state().meaning,
      impact(),
      time(),
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <View
      testID={`overview-row-${task().id}`}
      role="button"
      accessibilityLabel={full()}
      accessibilityState={{ selected: props.selected }}
      tooltip={hint(full(), c)}
      onPress={() => props.onOpen(task().id)}
      hoverStyle={{ backgroundColor: c().selectedSoft }}
      activeStyle={{ backgroundColor: c().selected }}
      focusVisibleStyle={focusRing(c(), "inset")}
      style={{
        ...row,
        height: props.compact ? compactRow : control.touch,
        gap: space[12],
        paddingHorizontal: props.compact ? space[4] : space[12],
        borderBottomWidth: border.hair,
        borderColor: c().border,
        cursor: "pointer",
        backgroundColor:
          props.selected || justCompleted(task().id) ? c().selected : undefined,
        ...hoverFade(),
      }}
    >
      <LinearStatusIcon
        kind={
          props.entry.kind === "blocked_decision"
            ? "question"
            : linearKindOf(props.entry.kind)
        }
        color={
          props.entry.kind === "done"
            ? c().green
            : props.entry.kind === "blocked_decision"
              ? c().warning
              : c()[state().iconTone]
        }
        size={icon.md}
      />
      <If when={!props.compact}>
        <Label
          variant="caption"
          tone="muted"
          mono
          style={{ width: numberWidth }}
          lines={1}
        >
          {number()}
        </Label>
      </If>
      <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
        <View style={{ ...row, gap: space[8] }}>
          <Label
            lines={1}
            weight={
              props.entry.group === "attention" ? weight.medium : weight.regular
            }
            tone={props.entry.group === "history" ? "muted" : "ink"}
            style={{ minWidth: 0, flexShrink: 1 }}
          >
            {task().title}
          </Label>
          <If when={!props.compact && impact()}>
            <Label variant="caption" tone="muted">
              {impact()}
            </Label>
          </If>
        </View>
        <If when={props.compact}>
          <Label lines={1} variant="caption" tone="muted">
            {[number(), status(), project(), impact()]
              .filter(Boolean)
              .join(" · ")}
          </Label>
        </If>
      </View>
      <If when={!props.compact}>
        <Label
          variant="small"
          lines={1}
          tone="muted"
          style={{ width: projectWidth }}
        >
          {project()}
        </Label>
        <Label
          variant="small"
          lines={1}
          tone="muted"
          style={{ width: ownerWidth }}
        >
          {executor()}
        </Label>
        <Label
          variant="small"
          lines={1}
          tone="mutedInk"
          style={{ width: statusWidth }}
        >
          {status()}
        </Label>
      </If>
      <If
        when={props.phone}
        else={
          <Label
            variant="caption"
            tone="muted"
            lines={1}
            style={{ width: numberWidth, textAlign: "right" }}
          >
            {time()}
          </Label>
        }
      >
        <PhoneRowEnd task={task()} time={time()} />
      </If>
    </View>
  );
}

export function TaskWorkspaceOverview(props: {
  filter: Signal<OverviewFilter>;
  officeLayout?: "stack" | "side" | undefined;
  hidden: boolean;
  selected?: string | undefined;
  onOfficeOpen: (id: string) => void;
  onExpand?: (() => void) | undefined;
  items: BoardTaskView[];
  archived: BoardTaskView[];
  names: ReadonlyMap<string, string>;
  layout: Layout;
  filters: () => JSX.Element;
  activeFilters: ActiveFilter[];
  clearFilters: () => void;
  query: string;
  onQuery: (query: string) => void;
  onOpen: (id: string) => void;
  onCreate?: (() => void) | undefined;
}) {
  const host = useHost();
  const views = useTaskViews();
  const train = () => views.active() === "yuki.train";
  const phone = () => props.layout === "phone";
  const compact = () => !!props.officeLayout || props.layout !== "desktop";
  const now = signal(Date.now());
  effect(() => {
    if (lifecycle() === "background") return;
    now.set(Date.now());
    const timer = setInterval(() => now.set(Date.now()), 60_000);
    cleanup(() => clearInterval(timer));
  });
  const day = computed(() => localDay(now()));
  const questions = computed(() =>
    buildQuestionIndex(
      host.list<InboxItemView>("inbox", "items"),
      host.pending(),
    ),
  );
  const summary = computed(() =>
    overviewOf(props.items, props.archived, questions(), day()),
  );
  // Project, executor and parent filters scope the strip, never the journey.
  const journey = computed(() => {
    const board = host.confirmedTasks("list");
    const archive = host.confirmedTasks("archived");
    // Reuse the strip unless a filter or optimistic edit changed its inputs.
    const same = (rows: readonly BoardTaskView[], shown: BoardTaskView[]) =>
      rows.length === shown.length &&
      rows.every((item, index) => item === shown[index]);
    return same(board, props.items) && same(archive, props.archived)
      ? summary()
      : overviewOf(board, archive, questions(), day());
  });
  const filter = props.filter;
  const open = signal(false);
  const rows = computed(() =>
    summary().results(filter(), props.query, props.names),
  );
  const searching = () => !!props.query.trim();
  const narrowed = () => filter() !== "all" || !!props.activeFilters.length;
  const seeToday = () =>
    !searching() && filter() === "attention" && summary().counts.today > 0;
  const emptyTitle = () => {
    if (searching())
      return uiText("noTasksMatchQuery", { query: props.query.trim() });
    if (filter() === "attention") return uiText("overviewNoActions");
    if (filter() === "queued") return uiText("overviewQueueClear");
    if (filter() === "today" && summary().missingTime)
      return uiText("overviewNoTime");
    return uiText(narrowed() ? "noTasksMatchTheFilters" : "noTasksYet");
  };
  const scopeKey = computed(() =>
    props.activeFilters.map((item) => item.label).join("\n"),
  );
  const openEntry = (entry: ClassifiedLeaderTask) =>
    views.active() && !entry.archived && entry.group !== "history"
      ? props.onOfficeOpen
      : props.onOpen;
  const renderRecord = (entry: () => ClassifiedLeaderTask) => (
    <OverviewRow
      entry={entry()}
      selected={train() && props.selected === entry().task.id}
      compact={compact() || views.active() === "yuki.pixel-office"}
      phone={phone()}
      names={props.names}
      now={now()}
      onOpen={openEntry(entry())}
    />
  );
  let list: ListRef | undefined;
  effect(() => {
    // Reset only on user filtering, not when a task moves within the current results.
    props.query;
    filter();
    scopeKey();
    list?.scrollToOffset({ offset: 0, animated: false });
  });
  return (
    <View
      testID="task-overview"
      style={{
        ...grow,
        width: "100%",
        maxWidth: columnWidth,
        alignSelf: "center",
        paddingHorizontal: compact() ? space[12] : space[24],
      }}
    >
      <If when={props.officeLayout !== "stack"}>
        <ActivityStrip
          summary={summary()}
          compact={phone() || !!props.officeLayout}
          filter={filter()}
          onChange={filter.set}
        />
        <View
          style={{
            ...row,
            gap: compact() ? space[2] : space[8],
            paddingVertical: space[12],
          }}
        >
          <SearchField
            label={uiText("searchTasks")}
            placeholder={uiText(
              phone() && views.available().length > 1
                ? "searchTasks"
                : compact()
                  ? "overviewCompactSearch"
                  : "overviewSearch",
            )}
            clearLabel={uiText("clearSearch")}
            value={props.query}
            onChange={props.onQuery}
            onSubmit={() => {
              const first = rows()[0];
              if (searching() && first) openEntry(first)(first.task.id);
            }}
            style={{ flex: 1 }}
          />
          <If when={!compact() && (searching() || narrowed())}>
            <Label variant="caption" tone="muted">
              {uiText("overviewResults", { count: rows().length })}
            </Label>
          </If>
          <If when={!props.officeLayout}>
            <Each of={views.available()} key={(view) => view.id}>
              {(view) => (
                <Button
                  icon={view().icon}
                  label={uiText(view().name)}
                  tooltip={uiText(view().name)}
                  iconOnly={compact()}
                  selected={views.active() === view().id}
                  testID={view().testID}
                  tone="ghost"
                  size={phone() ? control.touch : control.lg}
                  onPress={() => views.toggle(view().id)}
                />
              )}
            </Each>
          </If>
          <TaskMenu
            width={statusMenuWidth}
            open={open()}
            onOpenChange={open.set}
            align="end"
            trigger={
              <FilterTrigger
                label={filterName(filter())}
                iconOnly={phone() && views.available().length > 1}
                tablet={compact()}
                active={open() || filter() !== "all"}
              />
            }
          >
            <TaskMenuItem
              label={filterName("all")}
              checked={filter() === "all"}
              onSelect={() => filter.set("all")}
            />
            <Each of={TASK_STATUSES}>
              {(status) => (
                <TaskMenuItem
                  label={statusName(status())}
                  checked={filter() === status()}
                  leading={<TaskGlyph status={status()} size={icon.sm} />}
                  onSelect={() => filter.set(status())}
                />
              )}
            </Each>
          </TaskMenu>
          <If when={!phone() && !props.officeLayout}>{props.filters()}</If>
        </View>
        <FilterBar
          items={props.activeFilters}
          clear={props.clearFilters}
          style={{ paddingBottom: space[8] }}
        />
      </If>
      <If when={train()}>
        <Train
          counts={journey().counts}
          scoped={!!props.activeFilters.length}
          missingTime={journey().missingTime}
          hidden={props.hidden}
          shared={props.officeLayout}
          onExpand={props.onExpand}
        />
      </If>
      <If
        when={rows().length}
        else={
          <Empty title={emptyTitle()} announce>
            <If when={searching() || narrowed() || props.onCreate}>
              <Button
                label={uiText(
                  seeToday()
                    ? "overviewSeeToday"
                    : searching()
                      ? "clearSearch"
                      : filter() !== "all"
                        ? "overviewShowAll"
                        : narrowed()
                          ? "clearFilters"
                          : "newTask",
                )}
                onPress={() => {
                  if (seeToday()) filter.set("today");
                  else if (searching()) props.onQuery("");
                  else if (filter() !== "all") filter.set("all");
                  else if (narrowed()) props.clearFilters();
                  else props.onCreate?.();
                }}
              />
            </If>
          </Empty>
        }
      >
        <If
          when={views.active() === "yuki.pixel-office"}
          else={
            <List
              style={grow}
              testID="overview-list"
              ref={(node) => {
                list = node;
              }}
              each={rows()}
              keyExtractor={(entry) => entry.task.id}
              maintainVisibleContentPosition={{}}
              estimatedItemSize={compact() ? compactRow : control.touch}
            >
              {renderRecord}
            </List>
          }
        >
          <PixelOffice
            entries={rows()}
            recordHeight={compactRow}
            names={props.names}
            selected={props.officeLayout ? props.selected : undefined}
            hidden={props.hidden}
            onOpen={props.onOfficeOpen}
            onRecord={props.onOpen}
            onExpand={props.onExpand}
            listRef={(node) => {
              list = node;
            }}
            renderRecord={renderRecord}
          />
        </If>
      </If>
    </View>
  );
}

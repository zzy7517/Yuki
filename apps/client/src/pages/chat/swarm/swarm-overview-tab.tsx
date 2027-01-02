import type {
  SwarmMemberView,
  SwarmSnapshotView,
} from "@yuki/client-contracts";
import { type JSX, signal, View } from "nsh";
import {
  SwarmMemberDot,
  swarmStateLabel,
  swarmStateTone,
} from "../../../components/swarm-dot";
import { showToast } from "../../../components/toast";
import { uiText } from "../../../i18n";
import { problemText } from "../../../services/problem-text";
import {
  buildOverviewSections,
  type ConversationSwarmController,
  swarmDisplayTitle,
  swarmLiveWorkers,
  type SwarmOverviewSection,
} from "../../../services/swarms";
import {
  Button,
  Card,
  colors,
  ConfirmDialog,
  control,
  Empty,
  focusRing,
  hoverFade,
  Icon,
  icon,
  Label,
  opacity,
  radius,
  row,
  Selectable,
  Separator,
  SmoothScroll,
  space,
  StatusDot,
  WarningLine,
  weight,
} from "../../../ui";
import { tabularStyle } from "./swarm-shared";
import { SwarmUsageBadge } from "./swarm-worker-bar";

export { formatSwarmUsageCompact } from "./swarm-worker-bar";

const threadColumnWidth = 148;
const COMPACT_BAR_THRESHOLD = 24;

interface CountLegendItem {
  key: string;
  dotColor: string;
  dotOpacity?: number;
  label: string;
  labelTone: "muted" | "warningInk";
  countTone: "ink" | "warningInk" | "muted";
  count: number;
}

function segmentRank(worker: SwarmMemberView): number {
  if (worker.done) {
    return 0;
  }
  if (worker.state === "working" || worker.state === "starting") {
    return 1;
  }
  if (worker.state === "blocked") {
    return 2;
  }
  if (worker.state === "waiting") {
    return 3;
  }
  return 4;
}

function workerTaskSummary(
  worker: SwarmMemberView,
  snapshot: SwarmSnapshotView,
): string {
  if (
    worker.state === "working" &&
    worker.activity !== null &&
    worker.activity.trim() !== ""
  ) {
    return worker.activity.trim();
  }
  const planLine = snapshot.plan?.tasks?.[worker.name]?.trim() ?? "";
  if (planLine !== "") {
    return planLine;
  }
  if (worker.group !== null && worker.group !== "") {
    const groupLine = snapshot.plan?.tasks?.[worker.group]?.trim() ?? "";
    if (groupLine !== "") {
      return groupLine;
    }
  }
  return worker.brief?.trim() ?? "";
}

export interface SwarmOverviewTabProps {
  snapshot: () => SwarmSnapshotView;
  swarm: ConversationSwarmController;
  phone: boolean;
  wide: boolean;
  onOpenConversation: (id: string) => void;
}

/**
 * Swarm Panel Overview tab: goal, finished summary, segmented worker progress, member counts,
 * stall alerts, plan threads/tasks table, and explicit-confirmation End action.
 */
export function SwarmOverviewTab(props: SwarmOverviewTabProps): JSX.Element {
  const c = colors();
  const confirmEnd = signal(false);
  const ending = signal(false);
  const endError = signal("");

  const workers = (): SwarmMemberView[] =>
    swarmLiveWorkers(props.snapshot().members);
  const sortedWorkers = (): SwarmMemberView[] =>
    [...workers()].toSorted((a, b) => segmentRank(a) - segmentRank(b));
  const doneWorkers = (): number =>
    workers().filter((worker) => worker.done).length;
  const sections = (): SwarmOverviewSection[] =>
    buildOverviewSections(props.snapshot());

  const goalTitle = (): string => {
    const raw = props.snapshot().plan?.goal?.title?.trim() ?? "";
    const header = swarmDisplayTitle(props.snapshot());
    return raw !== "" && raw !== header ? raw : "";
  };
  const goalLine = (): string =>
    props.snapshot().plan?.goal?.line?.trim() ?? "";
  const showGoal = (): boolean => goalTitle() !== "" || goalLine() !== "";

  const segmentColor = (worker: SwarmMemberView): string => {
    if (worker.done) {
      return c().green;
    }
    if (worker.state === "working" || worker.state === "starting") {
      return c().blue;
    }
    if (worker.state === "blocked") {
      return c().warning;
    }
    if (worker.state === "waiting") {
      return c().border;
    }
    return c().faint;
  };

  const countLegend = (): CountLegendItem[] => {
    const counts = props.snapshot().swarm.counts;
    const palette = c();
    const entries: CountLegendItem[] = [
      {
        key: "working",
        dotColor: palette.blue,
        label: uiText("swarmStateWorking"),
        labelTone: "muted",
        countTone: "ink",
        count: counts.working,
      },
      {
        key: "starting",
        dotColor: palette.blue,
        dotOpacity: opacity.muted,
        label: uiText("swarmStateStarting"),
        labelTone: "muted",
        countTone: "ink",
        count: counts.starting,
      },
      {
        key: "blocked",
        dotColor: palette.warning,
        label: uiText("swarmStateBlocked"),
        labelTone: "warningInk",
        countTone: "warningInk",
        count: counts.blocked,
      },
      {
        key: "waiting",
        dotColor: palette.faint,
        label: uiText("swarmStateWaiting"),
        labelTone: "muted",
        countTone: "ink",
        count: counts.waiting,
      },
      {
        key: "stopped",
        dotColor: palette.faint,
        label: uiText("swarmStateStopped"),
        labelTone: "muted",
        countTone: "muted",
        count: counts.stopped,
      },
    ];
    return entries.filter((item) => item.count > 0);
  };

  async function runEnd(): Promise<void> {
    if (ending()) {
      return;
    }
    ending.set(true);
    endError.set("");
    try {
      await props.swarm.end();
      confirmEnd.set(false);
      showToast({ title: uiText("swarmEndedToast") });
    } catch (error) {
      endError.set(problemText(error));
    } finally {
      ending.set(false);
    }
  }

  return (
    <View testID="swarm-tab-overview" style={{ flex: 1, minHeight: 0 }}>
      <SmoothScroll
        style={{ flex: 1 }}
        contentStyle={{
          padding: props.phone ? space[16] : space[20],
          gap: space[16],
        }}
        scrollbar={false}
      >
        <If when={showGoal()}>
          <View testID="swarm-overview-goal" style={{ gap: space[4] }}>
            <If when={goalTitle() !== ""}>
              <Selectable>
                <Label variant="subtitle" weight={weight.strong}>
                  {goalTitle()}
                </Label>
              </Selectable>
            </If>
            <If when={goalLine() !== ""}>
              <Selectable>
                <Label variant="small" tone="mutedInk">
                  {goalLine()}
                </Label>
              </Selectable>
            </If>
          </View>
        </If>

        <If when={props.snapshot().swarm.done}>
          {(done) => (
            <Card
              testID="swarm-finished-card"
              surface="surface"
              padding={space[12]}
              gap={space[8]}
            >
              <View style={{ ...row, gap: space[8] }}>
                <Icon name="check" size={icon.sm} tone="green" />
                <Label variant="small" weight={weight.strong} tone="green">
                  {uiText("swarmFinished")}
                </Label>
              </View>
              <If when={done().summary.trim() !== ""}>
                <Selectable>
                  <Label variant="small" tone="mutedInk">
                    {done().summary.trim()}
                  </Label>
                </Selectable>
              </If>
            </Card>
          )}
        </If>

        <If when={workers().length > 0}>
          <View style={{ gap: space[8] }}>
            <View
              testID="swarm-progress-bar"
              style={{
                ...row,
                gap:
                  workers().length > COMPACT_BAR_THRESHOLD
                    ? space[1]
                    : space[4],
              }}
            >
              <Each of={sortedWorkers()} key={(worker) => worker.name}>
                {(worker) => (
                  <View
                    style={{
                      flex: 1,
                      height: space[4],
                      borderRadius: radius.pill,
                      backgroundColor: segmentColor(worker()),
                    }}
                  />
                )}
              </Each>
            </View>
            <View
              style={{
                ...row,
                flexWrap: "wrap",
                justifyContent: "space-between",
                gap: space[8],
              }}
            >
              <View style={{ ...row, flexWrap: "wrap", gap: space[12] }}>
                <Each of={countLegend()} key={(item) => item.key}>
                  {(item) => (
                    <View style={{ ...row, gap: space[4] }}>
                      <StatusDot
                        color={item().dotColor}
                        opacity={item().dotOpacity}
                      />
                      <Label variant="caption" tone={item().labelTone}>
                        {item().label}
                      </Label>
                      <Label
                        variant="caption"
                        tone={item().countTone}
                        style={tabularStyle}
                      >
                        {item().count}
                      </Label>
                    </View>
                  )}
                </Each>
              </View>
              <View style={{ ...row, flexWrap: "wrap", gap: space[12] }}>
                <SwarmUsageBadge
                  testID="swarm-overview-usage"
                  usage={props.snapshot().swarm.usage}
                  tone="mutedInk"
                />
                <Label variant="caption" tone="mutedInk" style={tabularStyle}>
                  {uiText("swarmOfDone", {
                    done: doneWorkers(),
                    total: workers().length,
                  })}
                </Label>
              </View>
            </View>
          </View>
        </If>

        <If
          when={
            props.snapshot().swarm.done === null &&
            props.snapshot().swarm.stalls > 0
          }
        >
          <WarningLine
            text={
              props.snapshot().swarm.stalls === 1
                ? uiText("swarmStallAlertOne")
                : uiText("swarmStallAlerts", {
                    count: props.snapshot().swarm.stalls,
                  })
            }
          />
        </If>

        <If
          when={workers().length === 0 && props.snapshot().swarm.done === null}
        >
          <Empty
            testID="swarm-overview-empty"
            title={uiText("swarmNoWorkersYet")}
          />
        </If>

        <View style={{ gap: space[12] }}>
          <Each of={sections()} key={(section) => section.id}>
            {(section, sectionIndex) => (
              <View style={{ gap: space[12] }}>
                <If when={sectionIndex() > 0}>
                  <Separator />
                </If>
                <View
                  style={
                    props.wide
                      ? {
                          ...row,
                          alignItems: "flex-start",
                          gap: space[16],
                        }
                      : { gap: space[8] }
                  }
                >
                  <View
                    style={
                      props.wide
                        ? {
                            width: threadColumnWidth,
                            flexShrink: 0,
                            gap: space[2],
                            paddingTop: space[4],
                          }
                        : { gap: space[2] }
                    }
                  >
                    <Label variant="small" weight={weight.strong} tone="ink">
                      {section().title}
                    </Label>
                    <If when={section().goal !== ""}>
                      <Label variant="caption" tone="muted">
                        {section().goal}
                      </Label>
                    </If>
                  </View>
                  <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                    <Each of={section().members} key={(member) => member.name}>
                      {(member, memberIndex) => {
                        const taskText = (): string =>
                          workerTaskSummary(member(), props.snapshot());
                        const showStateNote = (): boolean =>
                          !member().done && member().state !== "working";
                        const canOpen = (): boolean =>
                          member().conversationId !== "";

                        return (
                          <View
                            testID={`swarm-overview-worker-${member().name}`}
                            role="button"
                            accessibilityLabel={uiText("swarmOpenMemberChat", {
                              name: member().name,
                            })}
                            accessibilityState={{ disabled: !canOpen() }}
                            onPress={() => {
                              if (canOpen()) {
                                props.onOpenConversation(
                                  member().conversationId,
                                );
                              }
                            }}
                            focusVisibleStyle={focusRing(c(), "inset")}
                            hoverStyle={
                              canOpen()
                                ? { backgroundColor: c().selectedSoft }
                                : undefined
                            }
                            style={{
                              ...row,
                              ...hoverFade(),
                              minHeight: props.phone
                                ? control.touch
                                : control.lg,
                              paddingHorizontal: space[8],
                              paddingVertical: space[4],
                              gap: space[8],
                              borderRadius: radius.md,
                              cursor: canOpen() ? "pointer" : "default",
                            }}
                          >
                            <SwarmMemberDot
                              state={member().state}
                              done={member().done}
                              phaseIndex={memberIndex()}
                            />
                            <Label
                              variant="small"
                              weight={weight.strong}
                              tone="ink"
                              lines={1}
                              style={{ flexShrink: 0 }}
                            >
                              {member().name}
                            </Label>
                            <Label
                              variant="small"
                              tone="mutedInk"
                              lines={1}
                              style={{ flex: 1, minWidth: 0 }}
                            >
                              {taskText()}
                            </Label>
                            <If when={showStateNote()}>
                              <Label
                                variant="caption"
                                tone={swarmStateTone(
                                  member().state,
                                  member().done,
                                )}
                                style={{ flexShrink: 0 }}
                              >
                                {swarmStateLabel(member().state, member().done)}
                              </Label>
                            </If>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </View>
              </View>
            )}
          </Each>
        </View>

        <If when={props.snapshot().swarm.done === null && props.swarm.canEnd()}>
          <View
            style={{
              ...row,
              justifyContent: "flex-end",
              paddingTop: space[8],
            }}
          >
            <Button
              testID="swarm-end-btn"
              label={uiText("swarmEnd")}
              tone="plain"
              size={props.phone ? control.touch : control.md}
              onPress={() => {
                endError.set("");
                confirmEnd.set(true);
              }}
            />
          </View>
        </If>
      </SmoothScroll>

      <If when={confirmEnd()}>
        <ConfirmDialog
          title={uiText("swarmEndConfirmTitle")}
          description={uiText("swarmEndConfirmBody")}
          confirmLabel={uiText("swarmEnd")}
          tone="danger"
          phone={props.phone}
          busy={ending()}
          error={endError()}
          onConfirm={() => {
            void runEnd();
          }}
          onClose={() => {
            confirmEnd.set(false);
            endError.set("");
          }}
        />
      </If>
    </View>
  );
}

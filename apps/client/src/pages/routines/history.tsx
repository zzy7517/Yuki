import type { RoutineSummary, RunView } from "@eta/client-contracts";
import { View } from "nsh";
import { Button, colors, focusRing, Icon, Label, row } from "../../components";
import { chatText, shownMentions } from "../../components/eta-editor";
import { StatusDot } from "../../components/status-dot";
import { control, icon, space, weight } from "../../components/tokens";
import { TimelineItem } from "../../ui/timeline";
import { formatDuration } from "../../usage/format";
import { uiText } from "../../i18n";
import { useAgentMentions } from "../../services/agent-mentions";
import { problemText } from "../../services/problem-text";
import {
  clockDistance,
  feedTime,
  isCron,
  runHistory,
  scheduleLabel,
} from "./schedule";

export function RoutineHistory(props: {
  runs: RoutineSummary["runs"];
  full?: boolean;
}) {
  const c = colors();
  return (
    <View
      style={{ ...row, gap: props.full ? space[4] : space[2], flexShrink: 0 }}
    >
      <Each of={runHistory(props.runs)} key="index">
        {(status) => (
          <View
            style={{
              ...(props.full
                ? { flex: 1, height: space[8] }
                : { width: space[8], height: space[8] }),
              backgroundColor:
                status() === "failed"
                  ? c().red
                  : status() === "running"
                    ? c().blue
                    : status() === "sent" || status() === "no_news"
                      ? c().ink
                      : c().border,
            }}
          />
        )}
      </Each>
    </View>
  );
}

export function PhoneRoutineRow(props: {
  item: RoutineSummary;
  paused: boolean;
  onOpen: () => void;
}) {
  const c = colors();
  const failed = () => props.item.runs[0]?.status === "failed";
  const status = () =>
    props.paused
      ? uiText("captainIsOff")
      : !props.item.enabled
        ? uiText("paused")
        : props.item.nextRunAt
          ? uiText("nextWithCount", {
              clockDistance: clockDistance(props.item.nextRunAt!),
            })
          : uiText("noUpcomingRun");

  return (
    <View
      role="button"
      accessibilityLabel={props.item.name}
      accessibilityDescription={`${scheduleLabel(props.item.schedule)} · ${status()}`}
      onPress={props.onOpen}
      hoverStyle={{ backgroundColor: c().selected }}
      focusVisibleStyle={focusRing(c(), "inset")}
      style={{
        ...row,
        paddingVertical: space[12],
        paddingLeft: space[16],
        paddingRight: space[12],
        gap: space[12],
        borderBottomWidth: 1,
        borderColor: c().border,
        cursor: "pointer",
      }}
    >
      <View
        style={{ flex: 1, minWidth: 0, gap: space[2], paddingBottom: space[8] }}
      >
        <View style={{ ...row, gap: space[8] }}>
          <Label lines={1} style={{ flex: 1, minWidth: 0 }}>
            {props.item.name}
          </Label>
          <If when={!props.paused}>
            <RoutineHistory runs={props.item.runs} />
          </If>
        </View>
        <View style={{ ...row, gap: space[8] }}>
          <Label
            variant="caption"
            tone="muted"
            lines={1}
            style={{ flex: 1, minWidth: 0 }}
            mono={isCron(props.item.schedule)}
          >
            {scheduleLabel(props.item.schedule)}
          </Label>
          <Label
            variant="caption"
            tone={props.paused ? "warningInk" : "muted"}
            lines={1}
          >
            {status()}
          </Label>
        </View>
      </View>
      <If
        when={props.item.unseenFailures || failed() || props.item.unseenReports}
      >
        <StatusDot
          color={props.item.unseenFailures || failed() ? c().red : c().blue}
        />
      </If>
      <Icon name="right" size={icon.md} />
    </View>
  );
}

function runTitle(run: RunView) {
  return run.status === "sent"
    ? (run.title ?? uiText("report"))
    : run.status === "running"
      ? uiText("running")
      : uiText("noReport");
}

/** The report without a first heading that only repeats its title, which is shown above it. */
export function reportBody(run: RunView) {
  const report = run.report ?? "";
  const heading = /^#{1,6}\s+(.+)\n*/.exec(report);
  return heading && heading[1]!.trim() === run.title?.trim()
    ? report.slice(heading[0].length)
    : report;
}

/** The newest report, in full, at the top of a routine's feed. */
/** How much of the latest report its card shows before it is opened. */
const reportPreviewHeight = 280;

export function LatestReportCard(props: {
  run: RunView;
  /** The phone shows the whole report in a tighter card. */
  phone?: boolean;
  onOpen: () => void;
}) {
  const agentMentions = useAgentMentions();
  const c = colors();
  const inset = () => (props.phone ? 12 : 16);
  return (
    <View style={{ borderWidth: 1, borderColor: c().border }}>
      <View style={{ padding: inset(), gap: space[4] }}>
        <Label variant="small" tone="muted">
          {feedTime(props.run.startedAt)}
        </Label>
        <View style={{ gap: space[8] }}>
          <Label variant="subtitle" weight={weight.strong}>
            {runTitle(props.run)}
          </Label>
          <If when={props.run.report}>
            <View
              style={
                props.phone
                  ? undefined
                  : { maxHeight: reportPreviewHeight, overflow: "hidden" }
              }
            >
              <chatText.View
                plugins={[shownMentions()]}
                text={{
                  text: reportBody(props.run),
                  mentions: agentMentions(),
                }}
                label={runTitle(props.run)}
              />
            </View>
          </If>
        </View>
      </View>
      <View
        style={{
          ...row,
          height: space[32],
          paddingHorizontal: inset(),
          borderTopWidth: 1,
          borderColor: c().border,
        }}
      >
        <View
          role="button"
          accessibilityLabel={uiText("readReport")}
          onPress={props.onOpen}
          focusVisibleStyle={focusRing(c(), "inset")}
          style={{ ...row, gap: space[4], cursor: "pointer" }}
        >
          <Label variant="small" weight={weight.strong}>
            {uiText("readReport")}
          </Label>
          <Icon name="arrowRight" size={icon.sm} />
        </View>
      </View>
    </View>
  );
}

/** The same status vocabulary for the routine history and the pending reports feed. */
export function RunEvent(props: {
  run: RoutineSummary["runs"][number];
  last: boolean;
  onOpen: () => void;
  routineName?: string;
  detail?: string;
  onRetry?: () => void;
  canRetry?: boolean;
}) {
  const title = () =>
    props.run.title?.trim() ||
    uiText(
      props.run.status === "running"
        ? "running"
        : props.run.status === "sent"
          ? "report"
          : "noReport",
    );
  const state = () => props.run.status;
  const duration = () => {
    const { startedAt, finishedAt } = props.run;
    return finishedAt !== null &&
      finishedAt > startedAt &&
      state() !== "skipped"
      ? formatDuration(finishedAt - startedAt)
      : undefined;
  };
  return (
    <TimelineItem
      status={uiText(
        state() === "failed"
          ? "failed"
          : state() === "running"
            ? "running"
            : state() === "skipped"
              ? "routineSkipped"
              : state() === "sent"
                ? "routineReported"
                : "routineNoNews",
      )}
      tone={
        state() === "failed"
          ? "failed"
          : state() === "running"
            ? "running"
            : state() === "sent"
              ? "success"
              : "neutral"
      }
      title={props.routineName ? `${props.routineName}: ${title()}` : title()}
      time={feedTime(props.run.startedAt)}
      duration={duration()}
      detail={props.detail}
      last={props.last}
      openLabel={
        props.routineName
          ? uiText(state() === "sent" ? "openReport" : "viewRun")
          : undefined
      }
      onOpen={props.onOpen}
    >
      <If when={state() === "failed" && !!props.onRetry}>
        <Button
          label={uiText("retry")}
          tone="ghost"
          size={control.md}
          style={{ alignSelf: "flex-start" }}
          disabled={!props.canRetry}
          onPress={() => props.onRetry?.()}
        />
      </If>
    </TimelineItem>
  );
}

export function RunTimeline(props: {
  runs: RunView[];
  onOpen: (id: string) => void;
  onRetry: () => void;
  canRetry: boolean;
}) {
  const detail = (run: RunView) => {
    if (run.error) return problemText(run.error);
    return reportBody(run)
      .split(/\n\s*\n/)
      .map((part) => part.trim())
      .find((part) => part && !part.startsWith("#"));
  };
  return (
    <View>
      <Each of={props.runs} key={(run) => run.id}>
        {(run) => (
          <RunEvent
            run={run()}
            last={props.runs.at(-1)?.id === run().id}
            detail={detail(run())}
            onOpen={() => props.onOpen(run().id)}
            onRetry={props.onRetry}
            canRetry={props.canRetry}
          />
        )}
      </Each>
    </View>
  );
}

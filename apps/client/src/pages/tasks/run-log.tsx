import type {
  BoardTaskDetail,
  MachineView,
  TaskRunView,
  TaskUsageView,
} from "@eta/client-contracts";
import type { Layout } from "../../components";
import { cleanup, effect, signal, View } from "nsh";
import { Button, colors, grow, Label, row } from "../../components";
import { space, weight } from "../../components/tokens";
import { formatLocale, uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import {
  formatCost,
  formatHitRateValue,
  hitRateValue,
  tokens,
} from "../../usage";
import { taskMoment } from "./facts";
import { useRunBlocks } from "./run-blocks";
import { runOutcome } from "./run-fold";
import { runStateText } from "./run-state";
import { useSshHosts } from "../../services/ssh-hosts";
import {
  MachineLinkNote,
  machineLinkOf,
  machineLinkWhat,
} from "../hosts/machine-link";
import { MemberRun } from "../chat/run/member-run";
import { RunPanel } from "../chat/run/run-panel";

/** The bar under a running run's log, with its stop button. */
const stopBarHeight = { phone: 56, regular: 44 } as const;

export function isActiveRunStatus(status: TaskRunView["status"]): boolean {
  return status === "queued" || status === "starting" || status === "running";
}

export function activeTaskRun(run: TaskRunView): boolean {
  return isActiveRunStatus(run.status);
}

/** The executor's own runs, oldest first: a mentioned agent answering is not the task running. */
function executorRuns(item: BoardTaskDetail): TaskRunView[] {
  return item.runs.filter((run) => run.agentId === null);
}

/** The executor's newest run: what the task's own run state and timing say. */
export function latestExecutorRun(
  item: BoardTaskDetail,
): TaskRunView | undefined {
  return executorRuns(item).at(-1);
}

/** Which of its agent's runs on the task a run is, from 1: the executor's and each mentioned agent's count apart. */
function runNumber(runs: TaskRunView[], run: TaskRunView): number {
  const own = runs.filter((other) => other.agentId === run.agentId);
  return Math.max(1, own.findIndex((other) => other.id === run.id) + 1);
}

/** A run's name, with whose it is: "Run 2 · Ada", or "Answer 1 · Bob (mentioned)". */
export function runTitle(
  runs: TaskRunView[],
  run: TaskRunView,
  name: string,
): string {
  return uiText(run.agentId === null ? "taskRunExecutor" : "taskRunMentioned", {
    number: runNumber(runs, run),
    name,
  });
}

/** A run's number alone, for a line whose title already says whose it is: "Run 2", "Answer 1 (mentioned)". */
export function runOrdinal(runs: TaskRunView[], run: TaskRunView): string {
  return uiText(
    run.agentId === null ? "taskRunOfNumber" : "taskAnswerOfNumber",
    {
      number: runNumber(runs, run),
    },
  );
}

/** What a run that has not ended is doing; "delivered" is the executor's run once the task is in review. */
export type RunDoing =
  | "working"
  | "answering"
  | "starting"
  | "queued"
  | "delivered";

/**
 * What is going on a task right now, one line per run, as on the web: the executor working, an
 * agent mentioned on the task answering, a run waiting its turn. While the task is in review, its
 * executor's delivered run leads. A mentioned agent's answer never reads as the task running.
 */
export function liveRuns(
  item: BoardTaskDetail,
): { run: TaskRunView; doing: RunDoing }[] {
  const lines = item.runs
    .filter((run) => activeTaskRun(run))
    .map((run) => ({
      run,
      doing: (run.status === "queued"
        ? "queued"
        : run.status === "starting"
          ? "starting"
          : run.agentId === null
            ? "working"
            : "answering") as RunDoing,
    }));
  const own = latestExecutorRun(item);
  if (own && !activeTaskRun(own) && item.status === "in_review")
    lines.unshift({ run: own, doing: "delivered" });
  return lines;
}

/** "Ada is working", "Bob is answering (mentioned)", "Ada is queued". */
export function runDoingText(doing: RunDoing, name: string): string {
  return uiText(
    doing === "answering"
      ? "taskIsAnswering"
      : doing === "queued"
        ? "taskIsQueued"
        : doing === "starting"
          ? "taskIsStarting"
          : doing === "delivered"
            ? "taskDeliveredTurn"
            : "taskIsWorking",
    { name },
  );
}

/** Who works in a run, by name: the agent mentioned into it, or the task's executor. */
export function useRunName(executor: () => { name: string } | undefined) {
  const host = useHost();
  return (run: TaskRunView) =>
    (run.agentId === null ? executor()?.name : host.agent(run.agentId)?.name) ??
    uiText("executor");
}

/**
 * The link to the machine of the task's active run, where it is down: what runs there goes on
 * all the same, and the task says so over its runs.
 */
export function useRunLink(item: () => BoardTaskDetail) {
  const sshHosts = useSshHosts();
  return () => {
    const active = liveRuns(item()).filter((line) => activeTaskRun(line.run));
    // One under way says so for all; one that has not begun waits for the link instead.
    const line = active.find((one) => one.run.status !== "queued") ?? active[0];
    if (!line) return undefined;
    const link = machineLinkOf(sshHosts(), line.run.machineId);
    return link && { link, what: machineLinkWhat(line.run) };
  };
}

/** The time now, ticking each second while `on` holds: what a running run's clock reads. */
export function runClock(on: () => boolean) {
  const now = signal(Date.now());
  effect(() => {
    if (!on()) return;
    now.set(Date.now());
    const timer = setInterval(() => now.set(Date.now()), 1000);
    cleanup(() => clearInterval(timer));
  });
  return now;
}

/** How long a run has gone, or went: "4m 12s". `now` is a ticking clock's reading, for one still going. */
export function runElapsed(run: TaskRunView, now = Date.now()): string {
  const start = run.startedAt ?? run.createdAt;
  const seconds = Math.max(
    0,
    Math.floor(((run.finishedAt ?? now) - start) / 1000),
  );
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function triggerOf(run: TaskRunView): string {
  if (run.queueReason === "task_busy") return uiText("runTriggerBusy");
  if (run.queueReason === "waiting_deps") return uiText("runTriggerDeps");
  if (run.queueReason === "machine_offline") return uiText("runTriggerOffline");
  if (run.continuesRunId) return uiText("runTriggerComment");
  return uiText("runTriggerStarted");
}

/** Who ran it, how it was started, how long, and this run's tokens, plus the facts behind an info mark. */
function RunFacts(props: {
  run: TaskRunView;
  taskId?: string;
  branch?: string | null;
  agentId: string;
  executor: string;
  nextRunAt?: number;
}) {
  const host = useHost();
  const c = colors();
  const open = signal(false);
  const now = runClock(() => activeTaskRun(props.run));
  follow(() => (props.taskId ? `tasks.${props.taskId}` : undefined));
  const { blocks, loaded } = useRunBlocks(
    () => props.run,
    () => props.nextRunAt,
  );
  const usage = () =>
    props.taskId
      ? host
          .section<TaskUsageView>(`tasks.${props.taskId}`, "usage")
          ?.runs.find((entry) => entry.runId === props.run.id)
      : undefined;
  const usageText = () => {
    const run = usage();
    if (!run) return "";
    if (!run.tokens) return uiText("runNoUsage");
    const parts = [
      uiText("runUsageTokens", { count: tokens(run.tokens.total) }),
    ];
    const cost = run.tokens.cost;
    const unpriced = run.tokens.unpriced ?? 0;
    if (cost !== null && cost !== undefined && cost > 0) {
      parts.push(formatCost(cost, unpriced, formatLocale()));
    } else if (unpriced > 0) {
      parts.push(uiText("usageUnpricedCount", { count: String(unpriced) }));
    }
    const hit = hitRateValue(
      run.tokens.cacheReportedRead,
      run.tokens.cacheReportedPrompt,
    );
    if (hit !== null) {
      parts.push(
        uiText("usageCacheHitShort", { rate: formatHitRateValue(hit) }),
      );
    }
    return parts.join(" · ");
  };
  const outcome = () =>
    props.run.sessionId && loaded() ? runOutcome(blocks()) : undefined;
  const agent = () => host.agent(props.run.agentId ?? props.agentId);
  const facts = () => {
    const lines: { label: string; value: string; mono?: boolean }[] = [];
    const runtime = agent()?.runtime;
    if (runtime)
      lines.push({ label: uiText("runInfoRuntime"), value: runtime });
    const model = usage()?.models[0];
    const provider =
      model?.provider ||
      (agent()?.model?.includes(":") ? agent()!.model!.split(":")[0]! : "");
    if (provider)
      lines.push({ label: uiText("runInfoProvider"), value: provider });
    const modelName = model?.model || agent()?.model || "";
    if (modelName)
      lines.push({
        label: uiText("runInfoModel"),
        value: modelName,
        mono: true,
      });
    if (props.run.workspace)
      lines.push({
        label: uiText("runInfoWorkdir"),
        value: props.run.workspace,
        mono: true,
      });
    if (props.branch)
      lines.push({
        label: uiText("runInfoBranch"),
        value: props.branch,
        mono: true,
      });
    lines.push({
      label: uiText("runInfoCreated"),
      value: taskMoment(props.run.createdAt),
    });
    if (props.run.startedAt)
      lines.push({
        label: uiText("runInfoStarted"),
        value: taskMoment(props.run.startedAt),
      });
    if (
      (props.run.status === "failed" || props.run.status === "interrupted") &&
      props.run.error
    )
      lines.push({
        label: uiText("runInfoReason"),
        value: problemText(props.run.error),
      });
    return lines;
  };
  const showOutcome = () => {
    const result = outcome();
    return (
      !!result && (result.files > 0 || result.commands > 0 || !!props.branch)
    );
  };
  return (
    <View
      testID="run-identity"
      style={{
        gap: space[8],
        paddingHorizontal: space[16],
        paddingVertical: space[12],
        borderBottomWidth: 1,
        borderColor: c().border,
      }}
    >
      <View
        style={{
          ...row,
          alignItems: "center",
          gap: space[8],
          flexWrap: "wrap",
        }}
      >
        <Label variant="small" weight={weight.strong}>
          {runStateText(props.run.status, "log")}
        </Label>
        <Label variant="small">{props.executor}</Label>
        <Label variant="caption" tone="muted">
          {triggerOf(props.run)}
        </Label>
        <Label variant="caption" tone="muted">
          {runElapsed(props.run, now())}
        </Label>
        <If when={usageText()}>
          <Label variant="caption" tone="muted">
            {usageText()}
          </Label>
        </If>
        <Button
          icon="info"
          iconOnly
          tone="ghost"
          label={uiText("runDetails")}
          tooltip={uiText("runDetails")}
          onPress={() => open.set(!open())}
        />
      </View>
      <If when={open()}>
        <View style={{ gap: space[4] }}>
          <Each of={facts()} key={(fact) => fact.label}>
            {(fact) => (
              <View style={{ ...row, gap: space[8], minWidth: 0 }}>
                <Label variant="caption" tone="muted">
                  {fact().label}
                </Label>
                <Label
                  variant="caption"
                  mono={fact().mono}
                  lines={1}
                  style={{ flex: 1, minWidth: 0 }}
                >
                  {fact().value}
                </Label>
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={showOutcome()}>
        <View
          testID="run-outcome"
          style={{ ...row, gap: space[12], flexWrap: "wrap" }}
        >
          <If when={(outcome()?.files ?? 0) > 0}>
            <Label variant="caption">
              {uiText("runFilesChanged", { count: outcome()!.files })}
            </Label>
          </If>
          <If
            when={outcome()?.added !== null && outcome()?.added !== undefined}
          >
            <Label variant="caption" tone="muted">
              {uiText("runLineDelta", {
                added: outcome()!.added ?? 0,
                removed: outcome()!.removed ?? 0,
              })}
            </Label>
          </If>
          <If when={(outcome()?.commands ?? 0) > 0}>
            <Label variant="caption">
              {uiText("runCommandCount", { count: outcome()!.commands })}
            </Label>
          </If>
          <If when={props.branch}>
            <Label variant="caption" mono lines={1}>
              {props.branch}
            </Label>
          </If>
        </View>
      </If>
    </View>
  );
}

export function TaskRunLog(props: {
  run: TaskRunView;
  /** The task's runs, oldest first: which of its agent's runs this one is. */
  runs: TaskRunView[];
  /** Whose run it is: the executor's name, or the mentioned agent's. */
  executor: string;
  agentId: string;
  layout: Layout;
  nextRunAt?: number;
  stopping: boolean;
  onStop: () => void;
  onClose: () => void;
  /** The task whose usage this run belongs to. */
  taskId?: string;
  /** The task worktree's branch, when it has one. */
  branch?: string | null;
}) {
  const c = colors();
  const phone = () => props.layout === "phone";
  const host = useHost();
  follow(() => "machines");
  const machine = () =>
    host
      .list<MachineView>("machines")
      .find((entry) => entry.id === props.run.machineId)?.name;
  // A run on an SSH machine goes on while the link to it is down: said over its log.
  const sshHosts = useSshHosts();
  const link = () =>
    activeTaskRun(props.run)
      ? machineLinkOf(sshHosts(), props.run.machineId)
      : undefined;
  /** "Run 1 · took 4m 12s · Running · Machine This machine". */
  const meta = () =>
    [
      uiText(props.run.agentId === null ? "taskRunTook" : "taskAnswerTook", {
        number: runNumber(props.runs, props.run),
        elapsed: runElapsed(props.run),
      }),
      runStateText(props.run.status, "log"),
      machine() && uiText("taskRunMachine", { name: machine()! }),
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <RunPanel
      title={
        phone()
          ? runTitle(props.runs, props.run, props.executor)
          : `${runTitle(props.runs, props.run, props.executor)} · ${runElapsed(props.run)}`
      }
      phone={phone()}
      hideHeader={!phone() && !!props.run.sessionId}
      onClose={props.onClose}
    >
      <If when={link()}>
        {(one) => (
          <MachineLinkNote link={one()} what={machineLinkWhat(props.run)} />
        )}
      </If>
      <RunFacts
        run={props.run}
        taskId={props.taskId}
        branch={props.branch}
        agentId={props.agentId}
        executor={props.executor}
        nextRunAt={props.nextRunAt}
      />
      <If
        when={props.run.sessionId}
        else={
          <View style={{ ...grow, padding: space[16], gap: space[8] }}>
            <Label variant="small" tone={props.run.error ? "red" : "muted"}>
              {(props.run.error && problemText(props.run.error)) ??
                (props.run.status === "queued"
                  ? uiText("awaitingTaskSession")
                  : uiText("noLogEntriesYet"))}
            </Label>
          </View>
        }
      >
        {(session) => (
          <MemberRun
            session={session()}
            agentId={props.agentId}
            executorName={props.executor}
            taskRun={props.run}
            meta={phone() ? undefined : meta()}
            nextRunAt={props.nextRunAt}
            phone={phone()}
            onClose={props.onClose}
          />
        )}
      </If>
      <If when={activeTaskRun(props.run)}>
        <View
          style={{
            ...row,
            paddingHorizontal: space[16],
            minHeight: phone() ? stopBarHeight.phone : stopBarHeight.regular,
            gap: space[8],
            borderTopWidth: 1,
            borderColor: c().border,
          }}
        >
          <Label variant="small" tone="muted" style={{ flex: 1 }}>
            {uiText("readOnlyReplyOnTheTask", { executor: props.executor })}
          </Label>
          <Button
            label={uiText("stop")}
            disabled={props.stopping}
            onPress={props.onStop}
          />
        </View>
      </If>
    </RunPanel>
  );
}

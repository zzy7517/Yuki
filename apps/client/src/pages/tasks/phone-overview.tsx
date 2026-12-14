import type {
  BoardTaskDetail,
  TaskDependencyView,
  TaskRunView,
} from "@eta/client-contracts";
import type { Layout } from "../../components";
import type { RunDoing } from "./run-log";
import type { TaskDetailState } from "./task-detail-state";
import { View } from "nsh";
import {
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
} from "../../components";
import { chatText, shownMentions } from "../../components/eta-editor";
import { StatusDot } from "../../components/status-dot";
import { control, icon, radius, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useAgentMentions } from "../../services/agent-mentions";
import { relativeTime, useHost } from "../../services/host";
import { MachineLinkNote } from "../hosts/machine-link";
import { actorLabel } from "./creator";
import { Prerequisites, Subtasks, TaskLink } from "./dependencies";
import { runLine, taskWhen } from "./facts";
import {
  activeTaskRun,
  liveRuns,
  runClock,
  runDoingText,
  runElapsed,
  runOrdinal,
  runTitle,
  useRunLink,
  useRunName,
} from "./run-log";
import { runStateText } from "./run-state";
import { statusName, TaskGlyph } from "./status";
import {
  cardStyle,
  descriptionRoom,
  pageRowHeight,
  PartTitle,
  standingOf,
} from "./page-bits";
import {
  ActivityPart,
  DescriptionEditor,
  EditDescriptionLink,
  TitleInPlace,
} from "./task-parts";
import { TaskCommentBox } from "./task-fields";
import { restingColumn } from "./reading-column";
import { TaskPageScroll } from "./task-page-scroll";
import { PhoneRunTokens, TaskUsageSection } from "./usage-section";

/**
 * What is going on the task, on the phone's page: one box per run (the executor working, an agent
 * mentioned on the task answering), each opening that run's own log.
 */
function RunSummary(props: { item: BoardTaskDetail; state: TaskDetailState }) {
  const c = colors();
  const { log, stop, submitting } = props.state;
  const name = useRunName(props.state.executor);
  const lines = () => liveRuns(props.item);
  const now = runClock(() => lines().some((line) => activeTaskRun(line.run)));
  const link = useRunLink(() => props.item);
  const caption = (entry: TaskRunView, doing: RunDoing) => {
    // The card's title says whose run it is and its chevron that it opens the log, so the line
    // under it says only which run and how long: on a phone it has one line of room.
    const which = runOrdinal(props.item.runs, entry);
    return doing === "delivered"
      ? `${which} · ${uiText("taskRunCompletedIn", { time: runElapsed(entry) })}`
      : `${which} · ${runElapsed(entry, now())}`;
  };
  return (
    <If when={lines().length ? lines() : undefined}>
      {(list) => (
        <View style={{ gap: space[8] }}>
          <If when={link()}>
            {(one) => <MachineLinkNote link={one().link} what={one().what} />}
          </If>
          <Each of={list()} key={(line) => line.run.id}>
            {(line) => (
              <View
                style={{
                  ...cardStyle(),
                  ...row,
                  alignItems: "center",
                  paddingVertical: space[8],
                  paddingRight: space[8],
                  gap: space[8],
                }}
              >
                {/* Delivered: waiting for the user; going: the run's own blue. */}
                <View style={{ width: space[20], alignItems: "center" }}>
                  <StatusDot
                    color={
                      line().doing === "delivered" ? c().warning : c().blue
                    }
                  />
                </View>
                <View
                  role="button"
                  accessibilityLabel={`${uiText("executionLog")} · ${name(line().run)}`}
                  hoverStyle={{ backgroundColor: c().selected }}
                  focusVisibleStyle={focusRing(c(), "inset")}
                  style={{
                    ...row,
                    flex: 1,
                    minWidth: 0,
                    paddingVertical: space[4],
                    gap: space[8],
                    borderRadius: radius.sm,
                    cursor: "pointer",
                  }}
                  onPress={() => log.set(line().run)}
                >
                  <View style={{ flex: 1, gap: space[2] }}>
                    <Label variant="small" weight={weight.strong}>
                      {runDoingText(line().doing, name(line().run))}
                    </Label>
                    <Label variant="caption" tone="muted">
                      {caption(line().run, line().doing)}
                    </Label>
                  </View>
                  <Icon name="right" size={icon.md} tone="muted" />
                </View>
                <If when={activeTaskRun(line().run)}>
                  <Button
                    label={uiText("stop")}
                    disabled={submitting()}
                    onPress={() => stop(line().run)}
                  />
                </If>
              </View>
            )}
          </Each>
        </View>
      )}
    </If>
  );
}

/** One run on the phone's task page: its state and how long, the whole row opening its log. */
function RunRow(props: {
  run: TaskRunView;
  runs: TaskRunView[];
  taskId: string;
  /** The first row of the card the runs are listed in: the card's edge is above it. */
  first: boolean;
  executor: string;
  onPress: () => void;
}) {
  const c = colors();
  const host = useHost();
  const active = () => activeTaskRun(props.run);
  const state = () => runStateText(props.run.status, "phone");
  return (
    <View
      role="button"
      accessibilityLabel={uiText("executionLog")}
      onPress={props.onPress}
      activeStyle={{ backgroundColor: c().selected }}
      style={{
        ...row,
        height: control.touch,
        gap: space[8],
        borderTopWidth: props.first ? 0 : 1,
        borderColor: c().border,
        cursor: "pointer",
      }}
    >
      <View style={{ marginHorizontal: space[12] }}>
        <StatusDot
          color={
            active()
              ? c().blue
              : props.run.status === "completed"
                ? c().green
                : props.run.status === "failed"
                  ? c().red
                  : c().muted
          }
        />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Label variant="small" lines={1}>
          {runTitle(
            props.runs,
            props.run,
            (props.run.agentId && host.agent(props.run.agentId)?.name) ||
              props.executor,
          )}
        </Label>
        <Label variant="caption" lines={1} tone={active() ? "blue" : "muted"}>
          {`${state()} · ${runElapsed(props.run)}`}
        </Label>
      </View>
      <PhoneRunTokens
        taskId={props.taskId}
        runId={props.run.id}
        session={props.run.sessionId}
      />
      <Icon name="right" size={icon.md} tone="muted" />
    </View>
  );
}

/**
 * A task's page on a phone: one column, the parts stacked in the order they are read, and the
 * status a line under the title that opens the sheet to change it.
 */
export function PhoneOverview(props: {
  item: BoardTaskDetail;
  layout: Layout;
  state: TaskDetailState;
  onTask: (id: string) => void;
}) {
  const agentMentions = useAgentMentions();
  const host = useHost();
  const c = colors();
  const {
    activity,
    cancelling,
    describing,
    editDescription,
    executor,
    log,
    phone,
    replacing,
    resolveBlock,
    saveDescription,
    search,
    status,
    stop,
    submitting,
  } = props.state;
  const runName = useRunName(props.state.executor);
  const item = () => props.item;
  const parent = () => !!item().subtasks?.total;
  const partOf = () => {
    const up = item().ancestors?.at(-1);
    if (!up) return "";
    return phone()
      ? ` · ${uiText("taskPartOf", { number: up.number, title: up.title })}`
      : ` · Part of #${up.number}`;
  };
  const standing = () => standingOf(item(), executor());
  const statusTone = () =>
    item().status === "in_progress"
      ? "blue"
      : item().status === "in_review"
        ? parent()
          ? "mutedInk"
          : "warning"
        : item().status === "done"
          ? "green"
          : "mutedInk";
  const prerequisiteState = (edge: TaskDependencyView) => {
    if (edge.status === "cancelled" || edge.state === "cancelled")
      return uiText("taskEdgeCancelled");
    if (edge.status === "done") return uiText("taskEdgeDone");
    if (edge.state === "resolved") return uiText("taskEdgeDelivered");
    if (edge.status === "in_progress") {
      const task = host.tasks().find((other) => other.id === edge.taskId);
      return task ? runLine(task, host) : uiText("running");
    }
    return statusName(edge.status);
  };
  return (
    <View style={{ ...row, ...grow, alignItems: "stretch" }}>
      <TaskPageScroll
        taskId={item().id}
        scrollbar={false}
        entries={activity().length}
      >
        <View
          testID="task-column"
          style={{
            paddingHorizontal: phone() ? space[16] : space[20],
            paddingTop: phone() ? space[16] : space[12],
            paddingBottom: phone() ? space[16] : space[20],
            width: "100%",
            maxWidth: restingColumn,
            alignSelf: "center",
            gap: phone() ? space[24] : space[16],
          }}
        >
          <View style={{ gap: space[8] }}>
            {/* On a phone the line has one row of room: that it is a parent, its subtasks say below. */}
            <Label variant="caption" tone="muted">
              {uiText("createdBy", {
                number: item().number,
                value2: !phone() && item().subtasks?.total ? " · Parent" : "",
                value3: actorLabel(item().createdBy, host.agent),
                relativeTime: phone()
                  ? taskWhen(item().createdAt)
                  : relativeTime(item().createdAt),
                value5: partOf(),
              })}
            </Label>
            <View style={{ ...row, alignItems: "center", gap: space[12] }}>
              <TaskGlyph
                status={item().status}
                size={phone() ? icon.lg : icon.md}
              />
              <TitleInPlace
                title={item().title}
                state={props.state}
                variant="title"
                weight={weight.strong}
              />
            </View>
            <If when={phone()}>
              {/* The status is changed from the line that says it: a press opens the sheet. */}
              <View
                role={parent() ? undefined : "button"}
                accessibilityLabel={
                  parent() ? undefined : uiText("changeStatus")
                }
                onPress={parent() ? undefined : () => status.set(true)}
                hoverStyle={
                  parent() ? undefined : { backgroundColor: c().selected }
                }
                focusVisibleStyle={parent() ? undefined : focusRing(c())}
                style={{
                  ...row,
                  alignSelf: "flex-start",
                  flexWrap: "wrap",
                  alignItems: "center",
                  columnGap: space[8],
                  marginLeft: -space[8],
                  paddingHorizontal: space[8],
                  borderRadius: radius.sm,
                }}
              >
                <Label
                  variant="small"
                  weight={weight.strong}
                  tone={statusTone()}
                >
                  {standing()[0]}
                </Label>
                <Each of={standing().slice(1)} key={(part) => part}>
                  {(part) => (
                    <View
                      style={{
                        ...row,
                        alignItems: "center",
                        gap: space[8],
                      }}
                    >
                      <Label variant="small" tone="faint">
                        ·
                      </Label>
                      <Label variant="small" tone="muted" lines={1}>
                        {part()}
                      </Label>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>
          <If when={phone()}>
            <RunSummary item={item()} state={props.state} />
          </If>
          <Prerequisites
            item={item()}
            submitting={submitting()}
            onResolve={() => resolveBlock()}
            onReplace={() => {
              search.set("");
              replacing.set(true);
            }}
            onCancel={() => cancelling.set(true)}
            onTask={props.onTask}
          />
          <If when={item().children?.length}>
            <Subtasks item={item()} phone={phone()} onTask={props.onTask} />
          </If>
          <If when={phone() && describing()}>
            <DescriptionEditor
              phone
              value={editDescription()}
              attachments={item().descriptionAttachments}
              taskId={item().id}
              disabled={submitting()}
              onCancel={() => describing.set(false)}
              onSave={saveDescription}
            />
          </If>
          <If
            when={
              phone() &&
              !describing() &&
              !item().description.trim() &&
              !(item().descriptionAttachments?.length ?? 0)
            }
          >
            <EditDescriptionLink
              iconSize={icon.sm}
              onPress={() => {
                editDescription.set("");
                describing.set(true);
              }}
            />
          </If>
          <If
            when={
              (item().description ||
                (item().descriptionAttachments?.length ?? 0) > 0) &&
              !(phone() && describing())
            }
          >
            <View
              style={{
                ...cardStyle(),
                paddingHorizontal: phone() ? space[16] : space[20],
                paddingVertical: space[16],
                gap: space[12],
              }}
            >
              <chatText.View
                plugins={[shownMentions(), descriptionRoom()]}
                text={{
                  text: item().description,
                  mentions: agentMentions(),
                }}
                label={uiText("description")}
                variant="body"
              />
              <If when={phone()}>
                <EditDescriptionLink
                  iconSize={icon.sm}
                  onPress={() => {
                    editDescription.set(item().description);
                    describing.set(true);
                  }}
                />
              </If>
            </View>
          </If>
          <TaskUsageSection
            item={item()}
            layout={phone() ? "phone" : props.layout}
          />
          <If
            when={
              item().waitingOn?.length ||
              item().dependsOn?.length ||
              item().dependents?.length
            }
          >
            <View style={{ gap: space[8] }}>
              <PartTitle title={uiText("dependencies")} />
              <View style={{ ...cardStyle(), overflow: "hidden" }}>
                <Each of={item().dependsOn ?? []} key={(entry) => entry.taskId}>
                  {(entry, index) => (
                    <TaskLink
                      onTask={props.onTask}
                      item={entry()}
                      card
                      first={index() === 0}
                      suffix={uiText("taskWaitsForIt", {
                        state: prerequisiteState(entry()),
                      })}
                      tone={
                        entry().status === "in_progress" &&
                        entry().state !== "resolved"
                          ? "blue"
                          : undefined
                      }
                    />
                  )}
                </Each>
                <Each
                  of={item().dependents ?? []}
                  key={(entry) => entry.taskId}
                >
                  {(entry, index) => (
                    <TaskLink
                      onTask={props.onTask}
                      item={entry()}
                      card
                      first={index() === 0 && !item().dependsOn?.length}
                      suffix={
                        item().status === "in_review"
                          ? `${uiText("taskWaitsForThisTask")} · ${uiText("taskGoesNext")}`
                          : uiText("taskWaitsForThisTask")
                      }
                    />
                  )}
                </Each>
              </View>
            </View>
          </If>
          <If
            when={
              item().runs.length && (!phone() || item().status !== "blocked")
            }
          >
            <View style={{ gap: space[8] }}>
              <PartTitle
                title={uiText("runs", { length: item().runs.length })}
              />
              <If
                when={phone()}
                else={
                  <View style={{ ...cardStyle(), overflow: "hidden" }}>
                    <Each of={item().runs} key={(run) => run.id}>
                      {(run, index) => (
                        <View
                          style={{
                            ...row,
                            gap: space[8],
                            height: pageRowHeight.regular,
                            paddingHorizontal: space[12],
                            borderTopWidth: index() === 0 ? 0 : 1,
                            borderColor: c().border,
                          }}
                        >
                          <Label variant="small" lines={1} style={{ flex: 1 }}>
                            {`${runTitle(item().runs, run(), runName(run()))} · ${run().status}`}
                          </Label>
                          <Button
                            label={uiText("runLog")}
                            accessibilityLabel={`${uiText("runLog")} · ${runName(run())}`}
                            end="right"
                            onPress={() => log.set(run())}
                          />
                          <If when={activeTaskRun(run())}>
                            <Button
                              label={uiText("stop")}
                              disabled={submitting()}
                              onPress={() => stop(run())}
                            />
                          </If>
                        </View>
                      )}
                    </Each>
                  </View>
                }
              >
                <View style={{ ...cardStyle(), overflow: "hidden" }}>
                  <Each of={item().runs} key={(run) => run.id}>
                    {(run, index) => (
                      <RunRow
                        run={run()}
                        runs={item().runs}
                        taskId={item().id}
                        first={index() === 0}
                        executor={executor()?.name ?? uiText("executor")}
                        onPress={() => log.set(run())}
                      />
                    )}
                  </Each>
                </View>
              </If>
            </View>
          </If>
          <ActivityPart
            item={item()}
            state={props.state}
            onTask={props.onTask}
          />
          <If when={!phone()}>
            <TaskCommentBox state={props.state} />
          </If>
        </View>
      </TaskPageScroll>
    </View>
  );
}

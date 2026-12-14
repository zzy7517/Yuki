import type { BoardTaskDetail } from "@eta/client-contracts";
import type { TaskDetailState } from "./task-detail-state";
import { View } from "nsh";
import { colors, grow, Icon, Label, row } from "../../components";
import { useAgentMentions } from "../../services/agent-mentions";
import { chatText, shownMentions } from "../../components/eta-editor";
import { propertyHeight } from "../../components/rail-section";
import { control, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { actorLabel } from "./creator";
import { NeighbourStrip, Prerequisites, Subtasks } from "./dependencies";
import { taskMoment, workspaceText } from "./facts";
import { activeTaskRun, latestExecutorRun } from "./run-log";
import { Segmented } from "./segmented";
import { statusName, TaskGlyph, tones } from "./status";
import { StatusSelect } from "./status-select";
import { cardStyle, descriptionRoom, pageWidth, standingOf } from "./page-bits";
import { TaskCommentBox, taskRunText } from "./task-fields";
import { TaskPageScroll } from "./task-page-scroll";
import {
  ActivityPart,
  DescriptionEditor,
  EditDescriptionLink,
  RunLine,
  TitleInPlace,
} from "./task-parts";
import { TaskUsageSection } from "./usage-section";

/**
 * A task's page on tablet: what is read in one column, its facts in a grid under the title, and
 * the reply box pinned below. It is the desktop page without its rail: the same title and the same
 * line under it, the same cards, and what the rail would have said laid out across the page.
 */
export function TabletOverview(props: {
  item: BoardTaskDetail;
  onTask: (id: string) => void;
  state: TaskDetailState;
}) {
  const host = useHost();
  const agentMentions = useAgentMentions();
  const {
    activity,
    cancelling,
    describing,
    editDescription,
    executor,
    plan,
    replacing,
    resolveBlock,
    saveDescription,
    search,
    submitting,
  } = props.state;
  const item = () => props.item;
  const parent = () => !!item().children?.length;
  const creator = () => actorLabel(item().createdBy, host.agent);
  const standing = () => standingOf(item(), executor());
  /** The status' own colour, for the first word of the line under the title. */
  const statusTone = () =>
    item().status === "in_progress"
      ? "blue"
      : item().status === "in_review" && !parent()
        ? "warning"
        : item().status === "done"
          ? "green"
          : "mutedInk";
  return (
    <View style={grow}>
      <TaskPageScroll
        taskId={item().id}
        scrollbar={false}
        entries={activity().length}
      >
        <View
          testID="task-column"
          style={{
            width: "100%",
            maxWidth: pageWidth,
            alignSelf: "center",
            paddingHorizontal: space[24],
            paddingTop: space[20],
            paddingBottom: space[24],
            gap: space[24],
          }}
        >
          <View style={{ gap: space[8] }}>
            <View style={{ ...row, alignItems: "center", gap: space[8] }}>
              <Label variant="caption" tone="muted" style={{ flex: 1 }}>
                {parent()
                  ? uiText("parentCreatedBy", {
                      number: item().number,
                      name: creator(),
                    })
                  : uiText("createdBy", {
                      number: item().number,
                      value2: "",
                      value3: creator(),
                      relativeTime: taskMoment(item().createdAt),
                      value5: item().ancestors?.at(-1)
                        ? ` · ${uiText("taskPartOf", {
                            number: item().ancestors!.at(-1)!.number,
                            title: item().ancestors!.at(-1)!.title,
                          })}`
                        : "",
                    })}
              </Label>
              <If when={parent()}>
                <Segmented
                  options={[
                    { value: "overview", label: uiText("overview") },
                    { value: "plan", label: uiText("plan") },
                  ]}
                  value={plan() ? "plan" : "overview"}
                  height={control.sm}
                  labelVariant="caption"
                  paddingHorizontal={space[8]}
                  strong
                  onChange={(value) => plan.set(value === "plan")}
                />
              </If>
            </View>
            <View style={{ ...row, alignItems: "center", gap: space[12] }}>
              <TaskGlyph status={item().status} size={icon.lg} />
              <TitleInPlace
                title={item().title}
                state={props.state}
                variant="title"
                weight={weight.strong}
              />
              <If
                when={!parent()}
                else={
                  <Label variant="small" tone={tones[item().status]}>
                    {statusName(item().status)}
                  </Label>
                }
              >
                <StatusSelect
                  item={item()}
                  state={props.state}
                  align="end"
                  quiet
                />
              </If>
            </View>
            <View
              style={{
                ...row,
                flexWrap: "wrap",
                alignItems: "center",
                columnGap: space[8],
              }}
            >
              <Label variant="small" weight={weight.strong} tone={statusTone()}>
                {standing()[0]}
              </Label>
              <Each of={standing().slice(1)} key={(part) => part}>
                {(part) => (
                  <View style={{ ...row, alignItems: "center", gap: space[8] }}>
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
          </View>
          <Prerequisites
            item={item()}
            compact
            tablet
            submitting={submitting()}
            onResolve={() => resolveBlock()}
            onReplace={() => {
              search.set("");
              replacing.set(true);
            }}
            onCancel={() => cancelling.set(true)}
            onTask={props.onTask}
          />
          <Properties item={item()} state={props.state} />
          <If
            when={parent()}
            else={<NeighbourStrip item={item()} tablet onTask={props.onTask} />}
          >
            <Subtasks item={item()} tablet onTask={props.onTask} />
          </If>
          <If when={describing()}>
            <DescriptionEditor
              tablet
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
              !describing() &&
              (item().description ||
                (item().descriptionAttachments?.length ?? 0) > 0)
            }
          >
            <View
              style={{
                ...cardStyle(),
                paddingHorizontal: space[20],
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
              <EditDescriptionLink
                onPress={() => {
                  editDescription.set(item().description);
                  describing.set(true);
                }}
              />
            </View>
          </If>
          <TaskUsageSection item={item()} layout="tablet" />
          <ActivityPart
            item={item()}
            state={props.state}
            onTask={props.onTask}
          />
        </View>
      </TaskPageScroll>
      <View
        style={{
          width: "100%",
          maxWidth: pageWidth,
          alignSelf: "center",
          paddingHorizontal: space[24],
          paddingBottom: space[16],
          gap: space[12],
        }}
      >
        <RunLine item={item()} state={props.state} tablet />
        <TaskCommentBox state={props.state} />
      </View>
    </View>
  );
}

/**
 * What is not already said above, in two columns: the task's run and when it last moved on the
 * left, what it waits for on the right. Who works on it and where are the line under the title,
 * and which task it is part of is the line above that; saying them again here is what made the
 * page crowded.
 */
/** A property's label column (a parent has shorter labels); the inline Rerun beside the run. */
const fieldLabelWidth = { parent: 64, task: 76 } as const;
const rerunHeight = 20;

function Properties(props: { item: BoardTaskDetail; state: TaskDetailState }) {
  const c = colors();
  const host = useHost();
  const item = () => props.item;
  const parent = () => !!item().children?.length;
  const run = () => latestExecutorRun(item());
  /** A stopped or finished run starts over from its row, as on the desktop rail. */
  const canStartOver = () => !parent() && !!run() && !activeTaskRun(run()!);
  const workspace = () => workspaceText(item());
  const group = () => host.conversation(item().originConversationId)?.name;
  /** Part of no other task: the row asks for one then, which nothing else on the page does. */
  const needsParent = () => !parent() && !item().ancestors?.length;
  const edges = (
    list: { number: number; title: string }[] | undefined,
    state?: (index: number) => string,
  ) =>
    (list ?? [])
      .map(
        (edge, index) =>
          `#${edge.number} ${edge.title}${state ? ` · ${state(index)}` : ""}`,
      )
      .join(", ");
  const left = () =>
    parent()
      ? [
          [uiText("taskGroup"), group()],
          [uiText("taskUpdated"), taskMoment(item().updatedAt)],
        ]
      : [
          ...(needsParent() ? [[uiText("taskBelongsTo"), ""]] : []),
          [uiText("taskRun"), taskRunText(item())],
          [uiText("taskUpdated"), taskMoment(item().updatedAt)],
        ];
  const right = () =>
    parent()
      ? [[uiText("workspace"), workspace()]]
      : [
          [
            uiText("taskWaitsForLabel"),
            edges(item().dependsOn, (index) => {
              const edge = item().dependsOn![index]!;
              return edge.state === "resolved"
                ? uiText("taskReady")
                : edge.state === "cancelled"
                  ? statusName("cancelled")
                  : uiText("taskWaitingState");
            }),
          ],
          [uiText("waitedOnBy"), edges(item().dependents)],
        ];
  return (
    <View
      style={{
        ...row,
        alignItems: "flex-start",
        gap: space[24],
      }}
    >
      <Each
        of={[left(), right()].map((column) =>
          column.filter(
            ([label, value]) => value || label === uiText("taskBelongsTo"),
          ),
        )}
        key="index"
      >
        {(column) => (
          <View style={{ flex: 1, minWidth: 0, gap: space[4] }}>
            <Each of={column()} key={(field) => field[0]!}>
              {(field) => (
                <View
                  style={{
                    ...row,
                    alignItems: "center",
                    gap: space[8],
                    minHeight: propertyHeight,
                  }}
                >
                  <Label
                    variant="caption"
                    tone="muted"
                    style={{
                      width: parent()
                        ? fieldLabelWidth.parent
                        : fieldLabelWidth.task,
                      flexShrink: 0,
                    }}
                  >
                    {field()[0]}
                  </Label>
                  <If
                    when={field()[1]}
                    else={
                      <Label variant="caption" tone="muted">
                        {uiText("pickAPieceOfWork")}
                      </Label>
                    }
                  >
                    <Label variant="small" style={{ flex: 1, minWidth: 0 }}>
                      {field()[1]}
                    </Label>
                    <If
                      when={field()[0] === uiText("taskRun") && canStartOver()}
                    >
                      <View
                        role="button"
                        accessibilityLabel={uiText("rerun")}
                        accessibilityDescription={uiText("startOverHint")}
                        onPress={() =>
                          void props.state.mutate(async () => {
                            await host.call("tasks", "rerun", {
                              taskId: item().id,
                            });
                          })
                        }
                        hoverStyle={{ backgroundColor: c().selected }}
                        style={{
                          ...row,
                          height: rerunHeight,
                          marginVertical: -space[2],
                          paddingHorizontal: space[4],
                          gap: space[4],
                          flexShrink: 0,
                          cursor: "pointer",
                        }}
                      >
                        <Icon name="refresh" size={icon.sm} />
                        <Label variant="caption" weight={weight.strong}>
                          {uiText("rerun")}
                        </Label>
                      </View>
                    </If>
                  </If>
                </View>
              )}
            </Each>
          </View>
        )}
      </Each>
    </View>
  );
}

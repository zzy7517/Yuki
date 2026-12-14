import type { BoardTaskDetail } from "@eta/client-contracts";
import type { TaskDetailState } from "./task-detail-state";
import { signal, View, windowSize } from "nsh";
import {
  chatWidthPreference,
  desktopSidebarCollapsed,
  ensureChatWidth,
} from "../../app/appearance-preferences";
import { paneWidth } from "../../app/pane-width";
import {
  Button,
  colors,
  Field,
  focusRing,
  grow,
  Icon,
  Label,
  PaneHandle,
  row,
  textFaces,
  textStyle,
} from "../../components";
import { chatText, shownMentions } from "../../components/eta-editor";
import { icon, radius, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useAgentMentions } from "../../services/agent-mentions";
import { relativeTime, useHost } from "../../services/host";
import { actorLabel } from "./creator";
import { NeighbourStrip, Prerequisites, Subtasks } from "./dependencies";
import { taskMoment } from "./facts";
import { cardStyle, descriptionRoom, standingOf } from "./page-bits";
import { TaskGlyph } from "./status";
import {
  chatColumnCap,
  formatJumpCount,
  readingColumnWidth,
} from "./reading-column";
import { ActivityPart, DescriptionEditor, RunLine } from "./task-parts";
import { TaskCommentBox, TaskRail } from "./task-fields";
import { TaskPageScroll } from "./task-page-scroll";
import { TaskUsageSection } from "./usage-section";

/** The chat width the desktop column stops at. A full setting has no pixel cap. */
function taskChatCap(): number | undefined {
  ensureChatWidth();
  return chatColumnCap(chatWidthPreference(), desktopSidebarCollapsed());
}

/** A task's page on desktop: what is read in the middle, its facts in the rail beside it. */
export function DesktopOverview(props: {
  item: BoardTaskDetail;
  onTask: (id: string) => void;
  state: TaskDetailState;
}) {
  const agentMentions = useAgentMentions();
  const host = useHost();
  const c = colors();
  const type = textFaces();
  const {
    activity,
    cancelling,
    describing,
    editDescription,
    editTitle,
    executor,
    renaming,
    replacing,
    resolveBlock,
    saveDescription,
    saveTitle,
    search,
    submitting,
  } = props.state;
  const item = () => props.item;
  const parent = () => !!item().children?.length;
  /** The status' own colour, for the first word of the line under the title. */
  const statusTone = () =>
    item().status === "in_progress"
      ? "blue"
      : item().status === "in_review" && !parent()
        ? "warning"
        : item().status === "done"
          ? "green"
          : "mutedInk";
  const standing = () => standingOf(item(), executor());
  /** The page row, column and rail together. 70% of this is the reading column. */
  const frame = signal(0);
  /** Entries that arrived while the reader was away from the newest round. */
  const fresh = signal(0);
  let jumpToEnd = () => {};
  const columnWidth = () =>
    readingColumnWidth(frame() || windowSize().width, taskChatCap());
  return (
    <View
      testID="task-frame"
      onLayout={({ bounds }) => frame.set(bounds.size.width)}
      style={{ ...row, ...grow, alignItems: "stretch" }}
    >
      <View style={{ ...grow, minWidth: 0 }}>
        <View style={{ ...grow, position: "relative", minHeight: 0 }}>
          <TaskPageScroll
            taskId={item().id}
            entries={activity().length}
            jump={false}
            onFresh={fresh.set}
            bindStick={(stick) => {
              jumpToEnd = stick;
            }}
          >
            <View
              testID="task-column"
              style={{
                width: "100%",
                maxWidth: columnWidth(),
                alignSelf: "center",
                paddingTop: space[24],
                paddingHorizontal: space[32],
                paddingBottom: space[32],
              }}
            >
              <View style={{ gap: space[32] }}>
                <View style={{ gap: space[8] }}>
                  <Label variant="caption" tone="muted">
                    {parent()
                      ? uiText("parentCreatedBy", {
                          number: item().number,
                          name: actorLabel(item().createdBy, host.agent),
                        })
                      : uiText("createdBy", {
                          number: item().number,
                          value2: "",
                          value3: actorLabel(item().createdBy, host.agent),
                          relativeTime: taskMoment(item().createdAt),
                          value5: item().ancestors?.at(-1)
                            ? ` · ${uiText("taskPartOf", {
                                number: item().ancestors!.at(-1)!.number,
                                title: item().ancestors!.at(-1)!.title,
                              })}`
                            : "",
                        })}
                  </Label>
                  <View
                    style={{ ...row, alignItems: "center", gap: space[12] }}
                  >
                    <TaskGlyph status={item().status} size={icon.lg} />
                    <If
                      when={renaming()}
                      else={
                        <View
                          role="button"
                          accessibilityLabel={uiText("changeTitle")}
                          onPress={() => {
                            editTitle.set(item().title);
                            renaming.set(true);
                          }}
                          style={{ flex: 1, minWidth: 0, cursor: "text" }}
                        >
                          <Label variant="title" weight={weight.strong}>
                            {item().title}
                          </Label>
                        </View>
                      }
                    >
                      <Field
                        label={uiText("changeTitle")}
                        value={editTitle()}
                        onChange={editTitle.set}
                        onSubmit={saveTitle}
                        onBlur={saveTitle}
                        inputRef={(ref) => queueMicrotask(() => ref.focus())}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          height: space[32],
                          paddingHorizontal: space[8],
                          borderColor: c().ink,
                          ...textStyle(type("title")),
                          fontWeight: weight.strong,
                        }}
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
                </View>
                <RunLine item={item()} state={props.state} />
                <Prerequisites
                  item={item()}
                  compact
                  submitting={submitting()}
                  onResolve={() => resolveBlock()}
                  onReplace={() => {
                    search.set("");
                    replacing.set(true);
                  }}
                  onCancel={() => cancelling.set(true)}
                  onTask={props.onTask}
                />
                <If when={parent()}>
                  <Subtasks item={item()} onTask={props.onTask} />
                </If>
                <If
                  when={
                    describing() ||
                    item().description ||
                    (item().descriptionAttachments?.length ?? 0) > 0
                  }
                >
                  {/* Read, a description is prose on the page, not a card: the box comes with its editor. */}
                  <View
                    style={{
                      ...(describing() ? cardStyle() : {}),
                      paddingHorizontal: describing() ? space[24] : 0,
                      paddingVertical: describing() ? space[16] : 0,
                    }}
                  >
                    <If
                      when={!describing()}
                      else={
                        <DescriptionEditor
                          value={editDescription()}
                          attachments={item().descriptionAttachments}
                          taskId={item().id}
                          disabled={submitting()}
                          onCancel={() => describing.set(false)}
                          onSave={saveDescription}
                        />
                      }
                    >
                      <View style={{ gap: space[16] }}>
                        <chatText.View
                          plugins={[shownMentions(), descriptionRoom()]}
                          text={{
                            text: item().description,
                            mentions: agentMentions(),
                          }}
                          label={uiText("description")}
                          variant="body"
                        />
                        <View
                          role="button"
                          accessibilityLabel={uiText("editDescription")}
                          hoverStyle={{ backgroundColor: c().selected }}
                          focusVisibleStyle={focusRing(c())}
                          onPress={() => {
                            editDescription.set(item().description);
                            describing.set(true);
                          }}
                          style={{
                            ...row,
                            alignSelf: "flex-start",
                            gap: space[4],
                            paddingHorizontal: space[4],
                            marginLeft: -space[4],
                            borderRadius: radius.sm,
                            cursor: "pointer",
                          }}
                        >
                          <Icon name="pencil" size={icon.sm} tone="muted" />
                          <Label variant="caption" tone="muted">
                            {uiText("editDescription")}
                          </Label>
                        </View>
                      </View>
                    </If>
                  </View>
                </If>
                <If when={!parent()}>
                  <NeighbourStrip item={item()} onTask={props.onTask} />
                </If>
                <TaskUsageSection item={item()} layout="desktop" />
                <ActivityPart
                  item={item()}
                  state={props.state}
                  onTask={props.onTask}
                />
              </View>
            </View>
          </TaskPageScroll>
          <View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 0,
              height: space[16],
              pointerEvents: "none",
              backgroundImage: `linear-gradient(0deg, ${c().canvas} 0%, ${c().canvas}00 100%)`,
            }}
          />
        </View>
        <View
          style={{
            width: "100%",
            maxWidth: columnWidth(),
            alignSelf: "center",
            paddingHorizontal: space[32],
            paddingBottom: space[16],
            gap: space[8],
            backgroundColor: c().canvas,
          }}
        >
          <If when={fresh() > 0}>
            <View
              testID="jump-latest"
              style={{ ...row, justifyContent: "flex-end" }}
            >
              <Button
                icon="down"
                label={uiText("jumpToLatest", {
                  count: formatJumpCount(fresh()),
                })}
                onPress={() => jumpToEnd()}
              />
            </View>
          </If>
          <TaskCommentBox state={props.state} />
        </View>
      </View>
      <View
        style={{
          width: paneWidth("task"),
          borderLeftWidth: 1,
          borderColor: c().border,
          flexShrink: 0,
        }}
      >
        <TaskRail item={item()} state={props.state} onTask={props.onTask} />
        <PaneHandle pane="task" />
      </View>
    </View>
  );
}

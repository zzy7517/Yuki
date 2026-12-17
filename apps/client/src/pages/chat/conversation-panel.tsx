import type {
  BoardTaskView,
  CaptainOperationView,
  ConversationInfo,
  MemberView,
} from "@eta/client-contracts";
import type { JSX, Signal, ViewRef } from "nsh";
import type { Layout } from "../../components";
import { signal, View } from "nsh";
import { useFocusArea } from "../../app/focus-areas";
import {
  Button,
  Caption,
  colors,
  Compact,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { ModelSelect } from "../../components/model-select";
import { hoverFade } from "../../components/motion";
import { CloseButton } from "../../components/navigation-buttons";
import { control, icon, shadow, space, weight } from "../../components/tokens";
import { classic, corner, Skin } from "../../components/window-style";
import { chromeBackdrop, chromeSurface } from "../../ui/desktop-frame";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { useFeatures } from "../../services/features";
import { taskInProject } from "../../services/bindings";
import { TaskGlyph, taskNeedsAttention } from "../tasks/status";
import { Proposal, Question } from "./approvals";
import { ConversationMembers } from "./member-list";
import { GroupStatus } from "./panel-status";
import { PanelTask } from "./panel-task";
import { ContextTasks, TasksTab } from "./panel-tasks";
import { SectionHeading } from "./section-heading";

export type PanelTab = "Context" | "Tasks";

const panelTabs = [
  ["Context", "context", "chatContext"],
  ["Tasks", "tasks", "tasks2"],
] as const;

/** How much of the panel what waits for the user may take at most; the rest stays the middle's. */
const waitingMaxHeight = "50%";

/** Captain's proposals that wait for the user in a conversation, oldest first. */
export function waitingProposals(
  host: ReturnType<typeof useHost>,
  id: string,
): CaptainOperationView[] {
  return host
    .list<CaptainOperationView>("captain", "operations")
    .filter(
      (op) =>
        op.status === "pending" &&
        op.requiresApproval &&
        op.payload.originConversationId === id,
    )
    .sort((a, b) => a.createdAt - b.createdAt);
}

// The Leader panel already lists delivered work. Reserve the prompt area for decisions.
const needsPrompt = (task: BoardTaskView, leaderPanel: boolean) =>
  taskNeedsAttention(task) && !(leaderPanel && task.status === "in_review");

/** How many things in a conversation wait for the user: the panel button's dot. */
export function panelAttention(
  host: ReturnType<typeof useHost>,
  id: string,
  leaderProjectId?: string,
) {
  return (
    host.pending().filter((entry) => entry.conversationId === id).length +
    host
      .tasks()
      .filter((entry) =>
        leaderProjectId
          ? taskInProject(entry, leaderProjectId)
          : entry.conversationId === id,
      )
      .filter((task) => needsPrompt(task, !!leaderProjectId)).length +
    waitingProposals(host, id).length
  );
}

/**
 * The conversation's panel (docs/DESIGN.md §2, the conversation page): the group's state in one
 * line on top; a tabbed middle (the context and its members, the tasks); what waits for the user
 * at the bottom, a question with its options where it is answered. A task opened from here takes
 * the middle's place.
 */
export function ConversationPanel(props: {
  id: string;
  layout: Layout;
  captain?: boolean;
  taskId?: string;
  drawer: boolean;
  tab: Signal<PanelTab>;
  model: Signal<string>;
  info?: ConversationInfo;
  members: MemberView[];
  group: boolean;
  /** Who a message that names nobody goes to (the Leader version). */
  leaderId?: string | null;
  /** The project's main chat: its tasks are the project's, not only this chat's. */
  isMain?: boolean;
  /** Opens a project's settings, where its Leader is changed. */
  onManageProject?: (projectId: string) => void;
  memberSteps: string;
  onToggleSteps: (session: string) => void;
  onInvite: () => void;
  onRemove: (agentId: string) => void;
  onTask: (id: string) => void;
  onRelatedTask: (id: string) => void;
  onCloseTask: () => void;
  onCloseDrawer: () => void;
  /** Desktop only: the fold control, on the tab row's side toward the transcript. */
  edge?: JSX.Element;
}) {
  const host = useHost();
  const c = colors();
  const skin = Skin();
  // A tab is drawn where the host has what fills it (the context's own parts likewise).
  const features = useFeatures();
  const tabs = () =>
    panelTabs.filter(([tab]) => tab !== "Tasks" || features.tasks());
  const panel = props.tab;
  const model = props.model;
  const savingModel = signal(false);
  const phone = () => props.layout === "phone";
  /** The project whose tasks the main chat lists; another chat lists its own. */
  /**
   * A project's chat on this host's version: its tasks are the whole project's in the main chat,
   * and only its own in a topic. A free chat's, or an older host's, are its own, as ever.
   */
  const scope = () =>
    props.info?.type === "project"
      ? props.isMain
        ? "project"
        : "chat"
      : undefined;
  const projectScope = () =>
    scope() === "project" ? (props.info?.projectId ?? null) : null;
  const tasks = () =>
    projectScope()
      ? host.tasks().filter((entry) => taskInProject(entry, projectScope()!))
      : host.tasks().filter((entry) => entry.conversationId === props.id);
  /** The tablet drawer: tabs start at the left, the close button sits at the right. */
  const docked = () => props.drawer && !phone();
  /** The questions waiting in this conversation, oldest first: the first one takes the keys. */
  const questions = () =>
    host
      .pending()
      .filter((entry) => entry.conversationId === props.id)
      .sort((a, b) => a.createdAt - b.createdAt);
  const proposals = () => waitingProposals(host, props.id);
  const reviews = () =>
    tasks().filter((task) =>
      needsPrompt(task, !!props.info?.directAgentId && !!props.isMain),
    );
  /** The questions drawn here: where the host has them, in a group (Captain's are its
   * proposals). */
  const asks = () =>
    props.captain ? [] : features.pending() ? questions() : [];
  /** What waits for the user here, as the status line counts it and the bottom lists it. */
  const waiting = () => asks().length + proposals().length + reviews().length;
  return <PanelTabs />;

  function PanelTabs() {
    let panelNode: ViewRef | undefined;
    const holdsFocus = signal(false);
    // F6 stops here too (DESIGN §12): the region takes the keys without a tab
    // stop of its own.
    useFocusArea({
      id: "panel",
      focus: () => panelNode?.focus(),
      focused: () => holdsFocus(),
    });
    return (
      <Compact>
        <View
          role="region"
          focusable
          accessibilityLabel={uiText("panel")}
          {...chromeBackdrop(skin(), !props.drawer)}
          ref={(node) => {
            panelNode = node;
          }}
          onFocusIn={() => holdsFocus.set(true)}
          onFocusOut={() => holdsFocus.set(false)}
          style={{
            ...grow,
            backgroundColor: chromeSurface(skin(), c(), !props.drawer),
          }}
        >
          <GroupStatus waiting={waiting()} members={props.members} />
          <View
            style={{
              ...row,
              justifyContent: docked()
                ? "space-between"
                : props.edge
                  ? "flex-start"
                  : "center",
              gap: props.edge ? 0 : space[2],
              paddingLeft: docked() ? space[12] : 0,
              paddingRight: docked() ? space[8] : 0,
              height: space[40],
              flexShrink: 0,
              borderBottomWidth: 1,
              borderColor: c().border,
            }}
          >
            <If when={props.edge}>
              {(edge) => (
                <View style={{ flexShrink: 0, marginLeft: space[4] }}>
                  {edge()}
                </View>
              )}
            </If>
            <View
              style={
                props.edge
                  ? {
                      ...row,
                      flexGrow: 1,
                      flexShrink: 1,
                      minWidth: 0,
                      justifyContent: "center",
                    }
                  : { ...row, flexShrink: 0 }
              }
            >
              <View
                style={{
                  ...row,
                  flexShrink: 0,
                  gap: space[2],
                  padding: space[2],
                  borderWidth: 1,
                  borderColor: c().border,
                  borderRadius: corner(skin(), "md"),
                  backgroundColor: c().overlay,
                }}
              >
                <Each of={tabs()}>
                  {(tab) => {
                    const selected = () =>
                      props.taskId
                        ? tab()[0] === "Tasks"
                        : panel() === tab()[0];
                    return (
                      <View
                        role="button"
                        accessibilityLabel={uiText(tab()[2])}
                        accessibilityState={{ selected: selected() }}
                        onPress={() => {
                          panel.set(tab()[0]);
                          if (props.taskId) props.onCloseTask();
                        }}
                        hoverStyle={{
                          backgroundColor: selected()
                            ? c().canvas
                            : c().selectedSoft,
                        }}
                        focusVisibleStyle={focusRing(c(), "inset")}
                        style={{
                          ...row,
                          gap: space[4],
                          height: space[24],
                          paddingHorizontal: space[12],
                          borderRadius: corner(skin(), "sm"),
                          cursor: "pointer",
                          backgroundColor: selected()
                            ? c().canvas
                            : "transparent",
                          boxShadow:
                            selected() && !classic(skin())
                              ? shadow().control
                              : undefined,
                          ...hoverFade(),
                        }}
                      >
                        <Icon
                          name={tab()[1]}
                          size={icon.sm}
                          tone={selected() ? "ink" : "muted"}
                        />
                        <If when={selected()}>
                          <Label variant="small" weight={weight.medium}>
                            {uiText(tab()[2])}
                          </Label>
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </View>
            <If when={props.edge}>
              <View style={{ width: control.md + space[4], flexShrink: 0 }} />
            </If>
            <If when={docked()}>
              <CloseButton
                iconSize={icon.sm}
                style={{ backgroundColor: "transparent" }}
                onPress={props.onCloseDrawer}
              />
            </If>
          </View>
          <If when={props.taskId}>
            {(id) => (
              // Keyed by the task: a related task opened from this one is a new detail, not this one renamed.
              <Each of={[id()]}>
                {(task) => (
                  <PanelTask
                    id={task()}
                    layout={props.layout}
                    onClose={props.onCloseTask}
                    onTask={props.onRelatedTask}
                  />
                )}
              </Each>
            )}
          </If>
          <If when={!props.taskId}>
            <SmoothScroll style={grow} scrollbar={false}>
              <If when={props.captain && panel() === "Context"}>
                <View
                  style={{
                    padding: space[12],
                    gap: space[4],
                    borderBottomWidth: 1,
                    borderColor: c().border,
                  }}
                >
                  <Caption text={uiText("captainModel")} />
                  <View style={{ ...row, gap: space[8] }}>
                    <View style={{ flex: 1 }}>
                      <ModelSelect
                        value={model() || host.captain()?.model || ""}
                        onChange={model.set}
                      />
                    </View>
                    <Button
                      label={uiText("saveModel")}
                      tone="primary"
                      disabled={!model()}
                      busy={savingModel()}
                      onPress={() => {
                        if (savingModel() || !model()) return;
                        savingModel.set(true);
                        void host
                          .action(async () => {
                            await host.call("captain", "setModel", {
                              model: model(),
                            });
                            model.set("");
                          })
                          .finally(() => savingModel.set(false));
                      }}
                    />
                  </View>
                  <Label variant="caption" tone="muted">
                    {uiText("chooseTheModelUsedForCaptains")}
                  </Label>
                </View>
              </If>
              <If
                when={
                  features.tasks() && panel() === "Context" && !props.captain
                }
              >
                <ContextTasks
                  tasks={tasks()}
                  projectId={projectScope() ?? undefined}
                  scope={scope()}
                  onTask={props.onTask}
                  onViewAll={() => panel.set("Tasks")}
                />
              </If>
              <If when={panel() === "Tasks"}>
                <TasksTab
                  conversationId={props.id}
                  projectId={projectScope() ?? undefined}
                  scope={scope()}
                  onTask={props.onTask}
                />
              </If>
              <If when={panel() === "Context"}>
                <ConversationMembers
                  members={props.members}
                  group={props.group}
                  info={props.info}
                  leaderId={props.leaderId}
                  onManageProject={props.onManageProject}
                  expandedSession={props.memberSteps}
                  onToggleSteps={props.onToggleSteps}
                  onInvite={props.onInvite}
                  onRemove={props.onRemove}
                />
              </If>
            </SmoothScroll>
          </If>
          {/* Not while a task is open: its page has its own question card. At most half the
              panel, so the middle keeps its room however much waits; what does not fit
              scrolls inside. One card here takes the window's keys: the first question's, or
              the first proposal's where no question waits. */}
          <If when={waiting() > 0 && !props.taskId}>
            <View
              testID="panel-waiting"
              style={{
                flexShrink: 0,
                maxHeight: waitingMaxHeight,
                borderTopWidth: 1,
                borderColor: c().border,
                backgroundColor: c().canvas,
              }}
            >
              <SectionHeading
                label={uiText("waitingForYouCaption")}
                count={waiting()}
              />
              {/* Sized by what it holds, shrunk only where the half is reached: `flex: 1` here
                  would give it no height at all under a bottom sized by its content. */}
              <SmoothScroll
                style={{ flexShrink: 1, minHeight: 0 }}
                scrollbar={false}
              >
                <View style={{ gap: space[8], padding: space[12] }}>
                  <Each of={asks()} key={(entry) => entry.id}>
                    {(entry, index) => (
                      <Question item={entry()} keys={index() === 0} />
                    )}
                  </Each>
                  <Each of={proposals()} key={(op) => op.id}>
                    {(op, index) => (
                      <Proposal
                        operation={op()}
                        keys={!asks().length && index() === 0}
                      />
                    )}
                  </Each>
                  <If when={reviews().length}>
                    <SectionHeading
                      label={uiText("tasksToCheckCaption")}
                      count={reviews().length}
                    />
                  </If>
                  <Each of={reviews()} key={(item) => item.id}>
                    {(item) => (
                      <View
                        role="button"
                        accessibilityLabel={`#${item().number} ${item().title}`}
                        onPress={() => props.onTask(item().id)}
                        hoverStyle={{ backgroundColor: c().selected }}
                        focusVisibleStyle={focusRing(c())}
                        style={{
                          ...row,
                          minHeight: space[32],
                          gap: space[8],
                          paddingHorizontal: space[4],
                          cursor: "pointer",
                        }}
                      >
                        <TaskGlyph status={item().status} size={icon.md} />
                        <Label
                          variant="small"
                          lines={1}
                          style={{ flex: 1, minWidth: 0 }}
                        >
                          {`#${item().number} ${item().title}`}
                        </Label>
                        <Label
                          variant="small"
                          tone={item().status === "blocked" ? "ink" : "warning"}
                        >
                          {item().status === "blocked"
                            ? uiText("decideAction")
                            : uiText("reviewAction")}
                        </Label>
                      </View>
                    )}
                  </Each>
                </View>
              </SmoothScroll>
            </View>
          </If>
        </View>
      </Compact>
    );
  }
}

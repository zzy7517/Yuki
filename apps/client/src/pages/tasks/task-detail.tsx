import { corner, Skin } from "../../components/window-style";
import type { Layout } from "../../components";
import type { TaskDetailState } from "./task-detail-state";
import { signal, View } from "nsh";
import {
  Button,
  colors,
  grow,
  Header,
  Icon,
  Label,
  Modal,
  row,
} from "../../components";
import { AgentFace } from "../../components/agent-face";
import { settled } from "../../components/pending";
import { control, icon, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { Conversation } from "../chat/conversation";
import { StatusSelect } from "./status-select";
import { TaskQuestions } from "./task-questions";
import { DockedOverview } from "./docked-overview";
import { TaskMenu, TaskMenuItem } from "./menu";
import { TaskPlan } from "./plan";
import { activeTaskRun, latestExecutorRun } from "./run-log";
import { Segmented } from "./segmented";
import { TaskDetailSkeleton } from "./skeleton";
import { TaskDetailDialogs } from "./task-detail-dialogs";
import { TaskDetailMissing } from "./task-detail-missing";
import { createTaskDetailState } from "./task-detail-state";
import { TaskCommentBox, TaskReviewActions } from "./task-fields";
import { TaskOverview } from "./task-overview";
import { TaskTopBar } from "./top-bar";

/** The task's ⋯ menu and its rows. */
const menuWidth = 172;
const menuRowHeight = 32;

interface TaskDetailProps {
  id: string;
  layout: Layout;
  onClose: () => void;
  fromChat?: boolean;
  /** Opens a task related to this one: over it, with a way back to it. */
  onTask: (id: string) => void;
  /** In the chat's side panel: under its tabs, its own top bar, a way back to the tabs. */
  docked?: boolean;
}

/** Use the same page from the board, a report, the inbox or a docked task.
 * The conversation owns a draft and a history cursor, both keyed to its id. */
export function TaskDetail(props: TaskDetailProps) {
  const state = createTaskDetailState(props);
  const host = useHost();
  const c = colors();
  const chat = () =>
    !state.gone() ? state.task()?.executionConversationId : undefined;
  const workspace = () => {
    const item = state.task();
    if (!item) return "";
    const project = host.projects().find((p) => p.id === item.projectId);
    return (
      item.workspace.branch ??
      (item.workspace.mode === "worktree"
        ? uiText("draftWorktree")
        : project?.name || project?.path || "")
    );
  };
  const readOnly = () => {
    const item = state.task();
    return (
      !item ||
      !!item.archivedAt ||
      !!item.children?.length ||
      !state.executor() ||
      item.status === "done" ||
      item.status === "cancelled" ||
      item.status === "backlog"
    );
  };
  const header = () => (
    <View
      testID="task-chat-context"
      style={{
        ...row,
        gap: space[8],
        paddingHorizontal: space[16],
        paddingVertical: space[8],
        borderBottomWidth: 1,
        borderColor: c().border,
      }}
    >
      <If when={state.executor()}>
        {(agent) => <AgentFace id={agent().id} size={icon.md} />}
      </If>
      <Label variant="small" lines={1} style={{ flexShrink: 1 }}>
        {state.executor()?.name}
      </Label>
      <Label
        variant="caption"
        tone="muted"
        lines={1}
        style={{ flex: 1, minWidth: 0 }}
      >
        {workspace()}
      </Label>
      <If when={state.task()}>
        {(item) => (
          <If
            when={item().archivedAt}
            else={
              <>
                <StatusSelect item={item()} state={state} compact align="end" />
                <Button
                  label={uiText("archive")}
                  icon="archive"
                  iconOnly
                  tone="ghost"
                  size={control.md}
                  onPress={() => state.archive.set(true)}
                />
              </>
            }
          >
            <Button
              label={uiText("unarchive")}
              size={control.md}
              onPress={() =>
                void host.action(() =>
                  host.call("tasks", "unarchive", { taskId: props.id }),
                )
              }
            />
          </If>
        )}
      </If>
    </View>
  );
  return (
    <If when={chat()} else={<LegacyTaskPage {...props} state={state} />}>
      {(chatId) => (
        <Each of={[chatId()]} key={(id) => id}>
          {(id) => (
            <View
              testID="task-chat"
              style={{ ...grow, backgroundColor: c().canvas }}
            >
              <Conversation
                id={id()}
                layout={props.layout}
                onBack={props.onClose}
                onTask={props.onTask}
                onTaskPage={props.onTask}
                onRelatedTask={props.onTask}
                onAccessLost={props.onClose}
                onCloseTask={props.onClose}
                execution={{
                  title: `#${state.task()?.number} ${state.task()?.title}`,
                  header,
                  beforeComposer: () => <TaskQuestions state={state} />,
                  readOnly: readOnly(),
                }}
              />
              <TaskDetailDialogs
                id={props.id}
                layout={props.layout}
                onClose={props.onClose}
                state={state}
              />
            </View>
          )}
        </Each>
      )}
    </If>
  );
}

/** Older hosts and notes without an executor have no execution conversation. */
function LegacyTaskPage(props: TaskDetailProps & { state: TaskDetailState }) {
  const state = props.state;
  return (
    <If
      when={!props.docked}
      else={
        <DockedOverview
          layout={props.layout}
          onClose={props.onClose}
          onTask={props.onTask}
          state={state}
        />
      }
    >
      <ScreenPage
        fromChat={props.fromChat}
        layout={props.layout}
        onClose={props.onClose}
        onTask={props.onTask}
        state={state}
      />
    </If>
  );
}

/** The page on a screen of its own: the header it is opened from, and the task under it. */
function ScreenPage(props: {
  layout: Layout;
  onClose: () => void;
  fromChat?: boolean;
  onTask: (id: string) => void;
  state: TaskDetailState;
}) {
  const { state } = props;
  const skin = Skin();
  const host = useHost();
  const c = colors();
  /** The desktop page, which edits its title and description in place and
   * starts over from its rail. */
  const page = () => props.layout === "desktop";
  /** Beside the task list on tablet: no way back, the list is there. */
  const paned = () => props.layout === "tablet";
  const {
    archive,
    editing,
    editDescription,
    editTitle,
    panel,
    phone,
    plan,
    task,
  } = state;
  /** The phone's … sheet, titled with the task. */
  const more = signal(false);
  // The skeleton, once it appeared, stays its least time before the task (#380).
  const shown = settled(() => !!task());
  const parent = () => !!task()?.children?.length;
  const run = () => {
    const item = task();
    return item ? latestExecutorRun(item) : undefined;
  };
  /** The task's … actions. The desktop and tablet pages and the phone edit the
   * title and description in place, change status from the status itself and
   * start over from the run row, so their menu is mostly Archive. */
  const actions = () => {
    const item = task();
    if (!item) return [];
    const list: { label: string; run: () => void }[] = [];
    const inPlace = page() || paned() || phone();
    if (!inPlace || (page() && parent()))
      list.push({
        label: uiText("edit"),
        run: () => {
          editTitle.set(item.title);
          editDescription.set(item.description ?? "");
          editing.set(true);
        },
      });
    // The phone has no run row to start over from; it offers it here once the run has stopped.
    const startOver = phone()
      ? !!run() && !activeTaskRun(run()!)
      : !page() && !paned() && item.runs.length > 0;
    if (!parent() && startOver)
      list.push({
        label: uiText("rerun"),
        run: () =>
          void host.action(() =>
            host.call("tasks", "rerun", { taskId: state.id }),
          ),
      });
    list.push(
      item.archivedAt
        ? {
            label: uiText("unarchive"),
            run: () =>
              void host.action(() =>
                host.optimistic(state.id, { archivedAt: null }, () =>
                  host.call("tasks", "unarchive", { taskId: state.id }),
                ),
              ),
          }
        : { label: uiText("archive"), run: () => archive.set(true) },
    );
    return list;
  };
  /** The header's … button, filled muted while hovered or open. */
  const MoreTrigger = (trigger: { onPress?: () => void }) => (
    <View
      role={trigger.onPress ? "button" : undefined}
      accessibilityLabel={uiText("taskActions")}
      onPress={trigger.onPress}
      hoverStyle={{ backgroundColor: c().selected }}
      expandedStyle={{ backgroundColor: c().selected }}
      style={{
        ...row,
        justifyContent: "center",
        minWidth: space[32],
        height: control.lg,
        borderRadius: corner(skin(), "md"),
        cursor: "pointer",
      }}
    >
      <Icon name="more" size={icon.md} />
    </View>
  );
  return (
    <View
      style={{ ...grow, position: "relative", backgroundColor: c().canvas }}
    >
      <If when={phone() && more() ? task() : undefined}>
        {(item) => (
          <Modal
            title={`#${item().number} ${item().title}`}
            phone
            sheet
            overPhoneNavigation
            onClose={() => more.set(false)}
          >
            <View style={{ paddingTop: space[4], paddingBottom: space[24] }}>
              <Each of={actions()} key={(action) => action.label}>
                {(action, index) => (
                  <View
                    role="button"
                    accessibilityLabel={action().label}
                    onPress={() => {
                      more.set(false);
                      action().run();
                    }}
                    activeStyle={{ backgroundColor: c().selectedSoft }}
                    style={{
                      ...row,
                      height: space[48],
                      paddingHorizontal: space[16],
                      borderBottomWidth: index() < actions().length - 1 ? 1 : 0,
                      borderColor: c().border,
                    }}
                  >
                    <Label style={{ flex: 1 }}>{action().label}</Label>
                  </View>
                )}
              </Each>
            </View>
          </Modal>
        )}
      </If>
      <If
        when={phone()}
        else={
          <Header
            title={task()?.title ?? "Task"}
            layout={props.layout}
            onBack={paned() && !props.fromChat ? undefined : props.onClose}
            inset={paned() ? space[16] : undefined}
            end={paned() ? space[12] : undefined}
            titleVariant={props.layout === "desktop" ? "small" : undefined}
            backIcon={props.layout === "desktop" ? "arrowLeft" : undefined}
            backIconSize={props.layout === "desktop" ? icon.md : undefined}
          >
            <View style={{ flex: 1 }} />
            <If when={task()}>
              <If when={task()?.children?.length && (!paned() || plan())}>
                <Segmented
                  options={[
                    { value: "overview", label: uiText("overview") },
                    { value: "plan", label: uiText("plan") },
                  ]}
                  value={plan() ? "plan" : "overview"}
                  height={control.sm}
                  labelVariant="caption"
                  boldActive={!paned()}
                  paddingHorizontal={paned() ? space[8] : undefined}
                  strong={paned()}
                  onChange={(value) => plan.set(value === "plan")}
                />
                <View style={{ width: paned() ? 0 : space[8] }} />
              </If>
              <If when={paned()}>
                <Button
                  label={uiText("panel")}
                  icon="sidebar"
                  iconSize={icon.md}
                  labelVariant="caption"
                  onPress={() => panel.set(true)}
                />
              </If>
              <TaskMenu width={menuWidth} align="end" trigger={<MoreTrigger />}>
                <Each of={actions()} key={(action) => action.label}>
                  {(action) => (
                    <TaskMenuItem
                      label={action().label}
                      height={menuRowHeight}
                      onSelect={action().run}
                    />
                  )}
                </Each>
              </TaskMenu>
            </If>
          </Header>
        }
      >
        <TaskTopBar
          number={task()?.number}
          inset={space[16]}
          touch
          background="canvas"
          back={
            props.fromChat
              ? { label: uiText("conversation"), hint: uiText("backToChat") }
              : undefined
          }
          onBack={props.onClose}
        >
          <If when={task()}>
            <MoreTrigger onPress={() => more.set(true)} />
          </If>
        </TaskTopBar>
      </If>
      <If
        when={state.gone() || !shown() ? undefined : task()}
        else={
          <TaskDetailMissing
            fromChat={props.fromChat}
            state={state}
            skeleton={<TaskDetailSkeleton label={uiText("loadingTask")} />}
            onBack={props.onClose}
          />
        }
      >
        {(item) => (
          <>
            <If
              when={!phone() && plan() && item().children?.length}
              else={
                <TaskOverview
                  item={item()}
                  layout={props.layout}
                  onTask={props.onTask}
                  state={state}
                />
              }
            >
              <TaskPlan
                task={item}
                onOpen={props.onTask}
                desktop={props.layout === "desktop"}
                tablet={props.layout === "tablet"}
              />
            </If>
            <If
              when={
                props.layout === "tablet" &&
                !plan() &&
                item().status === "in_review" &&
                !item().children?.length &&
                !item().archivedAt
              }
            >
              <View
                style={{
                  ...row,
                  justifyContent: "space-between",
                  padding: space[16],
                  gap: space[12],
                  borderTopWidth: 1,
                  borderColor: c().border,
                }}
              >
                <Label variant="small" tone="muted" style={{ flex: 1 }}>
                  {uiText("forYouToCheck2")}
                </Label>
                <TaskReviewActions state={state} />
              </View>
            </If>
            <If when={phone()}>
              <If
                when={
                  item().status === "in_review" &&
                  !item().archivedAt &&
                  !item().children?.length
                }
              >
                <View
                  style={{
                    paddingVertical: space[8],
                    paddingHorizontal: space[16],
                    gap: space[8],
                    borderTopWidth: 1,
                    borderColor: c().border,
                  }}
                >
                  {/* Its status is the line under the title: here only what helps decide, and the two actions. */}
                  <Label variant="small" tone="muted">
                    {uiText("taskReviewLetsDependentsGo")}
                  </Label>
                  <TaskReviewActions state={state} />
                </View>
              </If>
              <TaskCommentBox state={state} />
            </If>
          </>
        )}
      </If>
      <TaskDetailDialogs
        id={state.id}
        layout={props.layout}
        onClose={props.onClose}
        state={state}
      />
    </View>
  );
}

import type { ProjectView } from "@eta/client-contracts";
import type { JSX, ViewRef } from "nsh";
import type { Layout } from "../../components";
import { computed, signal, View, windowSize } from "nsh";
import { useDesktopPanel } from "../../app/desktop-panel";
import { paneWidth } from "../../app/pane-width";
import { useFeatures } from "../../services/features";
import { taskInProject } from "../../services/bindings";
import { ContextTasks, TasksTab } from "./panel-tasks";
import {
  grow,
  Header,
  row,
  colors,
  Compact,
  Modal,
  PaneHandle,
  SmoothScroll,
  dialogWidth,
} from "../../components";
import { RailButton } from "../../navigation/rail-controls";
import { control, icon, space } from "../../components/tokens";
import { uiText, useText } from "../../i18n";
import { useHost } from "../../services/host";
import { Composer } from "./composer";
import {
  discardOutgoing,
  openComposerDraft,
  retryOutgoing,
} from "./composer-draft";
import { ChatGreeting } from "./conversation-timeline";
import { Message } from "./message";
import { deliveries, outgoingRow } from "./outbox";
import {
  hasProjectChats,
  coordinationMachines,
  projectChatLocation,
  projectSwitchAgents,
} from "../../services/project-chats";
import { ProjectNotices } from "./project-notices";
import {
  projectRecipients,
  pendingMainChat,
} from "../../services/conversation-kind";

/**
 * The first messages on their way, and the ones the host would not take: a message that failed
 * stays above the box with Retry, Edit and Discard, as in a chat's transcript, until it is sent,
 * taken back into the box, or dropped. Its words and files are never lost to a failure.
 */
function PendingOutgoing(props: {
  id: string;
  phone: boolean;
  onSent: (conversationId: string) => void;
}) {
  const host = useHost();
  const origin = host.address()!.origin;
  const store = openComposerDraft(origin, props.id);
  const rows = computed(() =>
    deliveries({
      outgoing: store.value().outgoing,
      landed: store.landed(),
      shown: new Set<string>(),
    }),
  );
  const told = (answer: { message: { conversationId: string } }) =>
    props.onSent(answer.message.conversationId);
  const actions = (id: string) => ({
    onRetry: () => retryOutgoing(store, host, origin, props.id, id, told),
    onEdit: () => {
      const message = store.value().outgoing.find((item) => item.id === id);
      if (message) store.editing.set(message);
    },
    onDiscard: () => discardOutgoing(store, host, props.id, id),
  });
  return (
    <View testID="project-main-outgoing">
      <Each of={rows()} key={(entry) => entry.message.id}>
        {(entry) => (
          <Message
            item={outgoingRow(props.id, entry().message)}
            additions={[]}
            canInsert={false}
            onInsert={() => {}}
            delivery={
              entry().landed
                ? undefined
                : { failure: entry().failure, ...actions(entry().message.id) }
            }
            phone={props.phone}
            members={[]}
            onWidgetDraft={() => {}}
            onTask={() => {}}
            onReadDraft={() => {}}
            registerAction={() => () => {}}
          />
        )}
      </Each>
    </View>
  );
}

/**
 * A project's main chat before its first message: the Leader's face, the composer, and what the
 * project lacks to send (its Leader, a folder). Nothing is made by opening it: the first message
 * that goes through is addressed to the project (`conversations.send` with `projectId` and
 * `main`), and the host makes the chat with it; the page then gives way to that chat
 * (`onCreated`). Another window's first message makes the chat too, and the page gives way the
 * moment the project names one.
 */
export function ProjectMainChat(props: {
  project: ProjectView;
  layout: Layout;
  onTask: (id: string) => void;
  onCreated: (conversationId: string) => void;
  onGlobalLeader?: () => void;
  onManageProject?: ((projectId: string) => void) | undefined;
  onCreateAgent?: ((machineId: string | undefined) => void) | undefined;
  phoneStatus?: (() => JSX.Element) | undefined;
  onBack?: () => void;
  /** A tablet's list is folded away: the button that brings it back, before the title. */
  onExpandList?: () => void;
  attachExpandList?: (node: ViewRef | null) => void;
  /** Opens that agent's own chat. Choosing the Leader before a chat exists stays on this page. */
  onOpenAgent?: (projectId: string, agentId: string) => void | Promise<void>;
  contentWidth?: number;
  alignComposer?: boolean;
}) {
  const host = useHost();
  const c = colors();
  const text = useText();
  const phone = () => props.layout === "phone";
  const project = () => props.project;
  const features = useFeatures();
  const panel = useDesktopPanel();
  const desktop = () => props.layout === "desktop";
  const allTasks = signal(false);
  const showTask = (id: string) => {
    allTasks.set(false);
    props.onTask(id);
  };
  const taskList = () => (
    <TasksTab
      conversationId={pendingMainChat(project().id)}
      projectId={project().id}
      scope={desktop() ? "project" : undefined}
      onTask={showTask}
    />
  );
  const leader = () => project().leaderAgentId ?? null;
  const switchAgents = () =>
    props.onOpenAgent && hasProjectChats(host)
      ? projectSwitchAgents(host, project(), leader()).map((agent) => agent.id)
      : [];
  const addressable = computed(() =>
    hasProjectChats(host) ? undefined : projectRecipients(host, project()),
  );
  return (
    <View style={{ ...row, ...grow, alignItems: "stretch" }}>
      <View style={grow}>
        <Header
          title={project().name}
          layout={props.layout}
          onBack={props.onBack}
          inset={phone() ? undefined : space[12]}
          end={phone() ? space[4] : undefined}
          compact={phone()}
          leading={
            props.onExpandList ? (
              <RailButton
                label={text("expandSidebar")}
                icon="sidebar"
                size={control.md}
                iconSize={icon.md}
                expanded={false}
                attach={props.attachExpandList}
                onPress={() => props.onExpandList?.()}
              />
            ) : undefined
          }
        >
          <If when={!phone()}>
            <View style={{ flex: 1 }} />
          </If>
          <If when={features.tasks()}>
            <RailButton
              label={uiText("projectTasksLabel")}
              icon="tasks"
              size={phone() ? control.touch : control.md}
              iconSize={icon.md}
              expanded={desktop() ? panel.open() : allTasks()}
              onPress={() =>
                desktop() ? panel.set(!panel.open()) : allTasks.set(true)
              }
            />
          </If>
          <If when={props.onManageProject}>
            <RailButton
              label={uiText("manageProject")}
              icon="settings"
              size={phone() ? control.touch : control.md}
              iconSize={icon.md}
              expanded={false}
              onPress={() => props.onManageProject?.(project().id)}
            />
          </If>
        </Header>
        {props.phoneStatus?.()}
        <ProjectNotices
          project={project()}
          layout={props.layout}
          onManageProject={props.onManageProject}
          onGlobalLeader={props.onGlobalLeader}
          onCreateAgent={props.onCreateAgent}
        />
        <View
          style={{
            ...grow,
            width: "100%",
            maxWidth: props.contentWidth,
            alignSelf: "center",
            // design-value: the greeting sits a little above the middle, over the composer
            paddingTop: "12%",
            backgroundColor: c().canvas,
          }}
        >
          <If when={leader()}>
            {(id) => (
              <ChatGreeting
                agentId={id()}
                directory={
                  coordinationMachines(host, project())
                    ? undefined
                    : hasProjectChats(host)
                      ? projectChatLocation(project())
                      : project().directories?.length === 0
                        ? undefined
                        : project().display
                }
              />
            )}
          </If>
        </View>
        <PendingOutgoing
          id={pendingMainChat(project().id)}
          phone={phone()}
          onSent={props.onCreated}
        />
        <Composer
          id={pendingMainChat(project().id)}
          name={project().name}
          members={[]}
          leader={leader()}
          agentPicker={switchAgents().length > 0 ? "project" : undefined}
          switchAgents={switchAgents()}
          onRelocate={(agentId) => {
            if (leader() && agentId === leader()) return;
            return props.onOpenAgent?.(project().id, agentId);
          }}
          main
          group={!hasProjectChats(host)}
          type="project"
          projectId={project().id}
          directoryId={project().directories?.[0]?.id}
          addressable={addressable()}
          missingDirectory={project().directories?.length === 0}
          commandsEnabled={false}
          canAttach={false}
          writing={false}
          held={[]}
          phone={phone()}
          tablet={props.layout === "tablet"}
          alignWithContent={props.alignComposer}
          onSent={props.onCreated}
        />
      </View>
      <If when={features.tasks() && desktop() && panel.open()}>
        <View
          style={{
            width: paneWidth("panel"),
            backgroundColor: c().surface,
            borderLeftWidth: 1,
            borderColor: c().border,
            flexShrink: 0,
          }}
        >
          <Compact>
            <SmoothScroll style={grow} scrollbar={false}>
              <If
                when={allTasks()}
                else={
                  <ContextTasks
                    tasks={host
                      .tasks()
                      .filter((task) => taskInProject(task, project().id))}
                    projectId={project().id}
                    scope="project"
                    onTask={showTask}
                    onViewAll={() => allTasks.set(true)}
                  />
                }
              >
                {taskList()}
              </If>
            </SmoothScroll>
          </Compact>
          <PaneHandle pane="panel" />
        </View>
      </If>
      <If when={features.tasks() && !desktop() && allTasks()}>
        <Modal
          title={uiText("projectTasksLabel")}
          width={dialogWidth.sm}
          side={!phone()}
          sheet={phone()}
          overPhoneNavigation
          height={phone() ? Math.max(0, windowSize().height - 104) : "100%"}
          phone={phone()}
          onClose={() => allTasks.set(false)}
        >
          <SmoothScroll style={grow}>{taskList()}</SmoothScroll>
        </Modal>
      </If>
    </View>
  );
}

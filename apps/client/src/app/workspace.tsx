import { leaderName } from "../services/leader";
import {
  type Layout,
  colors,
  fill,
  grow,
  keyboardShown,
  row,
  sizes,
  border,
  control,
  icon,
  space,
  fade,
  motion,
  passing,
  pushed,
} from "../ui";
import type {
  AgentView,
  ConversationInfo,
  ConversationResults,
  ConversationSummary,
  GlobalLeaderView,
  InboxItemView,
  MachineView,
  ProjectView,
} from "@yuki/client-contracts";
import {
  type ViewRef,
  cleanup,
  computed,
  effect,
  keymap,
  platform,
  signal,
  untracked,
  UrlScheme,
  View,
  windowSize,
  type JSX,
} from "nsh";
import {
  type PaletteCommand,
  CommandPalette,
} from "../components/command-palette";

import type { PaletteId } from "../components/palettes";
import { ownsTasks, taskRoute, type TaskAction } from "./task-navigation";
import { type Page, sectionsOf } from "../navigation/routes";
import type { ChatWidth, Theme } from "../pages/settings/appearance";
import type { SettingsSection } from "../pages/settings/overview";

import { BackHandler } from "nsh/mobile";

import { ZenHeaderLeading } from "../ui/header";
import { RailButton } from "../navigation/rail-controls";
import { useZenLayout } from "./zen-layout";
import { WindowCaption } from "../ui/window-caption";
import {
  nativeWindowControls,
  windowCaption,
  noWindowChrome,
  trafficLightHeight,
  trafficLightWidth,
  useDesktopFrame,
  WindowChrome,
  type WindowChromeState,
  WindowResizeEdges,
} from "../ui/desktop-frame";
import { SubscriptionBar } from "./subscription-bar";
import { paneWidth } from "./pane-width";
import { PRODUCT } from "../product";
import { Island } from "../components/island";
import { showToast } from "../components/toast";

import {
  PluginReportModal,
  invokePluginAction,
  pluginActionLabel,
  pluginActionIcon,
  pluginActionsOf,
} from "../plugins";
import { useModels } from "../services/models";

import { projectsOf } from "../services/bindings";
import { hasProjectChats, singleLeader } from "../services/project-chats";
import { ChatList } from "../navigation/chat-list";
import { setChatOpener } from "../services/chat-opener";
import {
  clearAcceptedConversationDraft,
  isKnownConversationDraft,
  isUnsavedConversationDraft,
  registerConversationDraft,
} from "../services/conversation-drafts";
import {
  chatTabs,
  MAIN_TAB_ID,
  taskTabs,
} from "../pages/chat/center-tabs-state";
import {
  isPendingMainChat,
  mainChatIdOf,
  pendingMainChat,
  pendingProjectId,
} from "../services/conversation-kind";
import { createFocusAreas, FocusAreas } from "./focus-areas";
import { ChatColumn } from "../pages/tasks/reading-column";
import { link, workspaceLocation } from "../navigation/location";

import { PhoneNavigation } from "../navigation/phone-tabs";
import { DesktopSidebar } from "../navigation/sidebar";
import { TabletRail } from "../navigation/tablet-rail";
import { markTaskRead } from "../services/inbox-trail";
import { Attention, swarmAttentionItems } from "../services/attention";
import {
  hasLeaderInbox,
  hasNeeds,
  LeaderInbox,
  needsYou,
} from "../services/needs-you";
import {
  findSwarmForTask,
  findTaskSwarmMemberByConversation,
  swarmPanelFocus,
  swarmWorkerConversationIds,
} from "../services/swarms";
import { Conversation } from "../pages/chat/conversation";
import { GlobalLeaderHome } from "../pages/chat/global-leader-home";
import { ConversationEmpty } from "../pages/chat/conversation-empty";
import { ReconnectingBanner } from "../pages/connection/reconnecting-banner";
import { connectionMode } from "../pages/connection/mode";
import { PhoneHostSwitcher } from "../pages/settings/paired-hosts";
import { More } from "../pages/more";
import {
  lastChatAgent,
  rememberChatAgent,
} from "../pages/chat/last-chat-agent";
import { directChatArgs, planDirectChat } from "../pages/chat/start-chat";
import { handDraft } from "../pages/chat/composer-draft";
import { TopicDirectoriesDialog } from "../pages/chat/topic-directories";
import { Onboard } from "../pages/onboarding";
import { PhoneHostSetup } from "../pages/onboarding/phone-host-setup";
import { Projects } from "../pages/projects/projects";
import { ArtifactsPage } from "../pages/artifacts/artifacts";
import { Schedules } from "../pages/schedules/schedules";
import { NewChatPicker } from "./new-chat";
import { createTaskLinks } from "./task-links";
import { AgentEditor } from "../pages/settings/agents/editor";
import { Settings } from "../pages/settings/settings";
import { NewTask } from "../pages/tasks/new-task";
import { TaskDetail } from "../pages/tasks/task-detail";
import { TaskWorkspace } from "../pages/tasks/task-workspace";
import { openAgentChat } from "../pages/templates/agent-chat";
import { TemplateGallery } from "../pages/templates/gallery";
import { requestedTemplate } from "../pages/templates/link";
import { uiText, useText } from "../i18n";
import { useFeatures } from "../services/features";
import { machineRefusalText } from "../services/machine-refusal";
import { problemText } from "../services/problem-text";
import { hostDisplayOrigin, hostIdentity } from "../services/host-storage-key";
import { follow, useHost } from "../services/host";
import { dismissTop, shortcuts, topDismissable } from "../ui/behaviors";
import { bindEscapeStack, trackPopup } from "../ui/behaviors/dismissable";
import { backAction } from "./back";

/** The conversation list on a narrow tablet. */
const narrowListWidth = 280;
/** What covers the workspace's own panes: a task opened over a page, Settings over all of it. */
const paneOrder = { task: 10, settings: 30 } as const;

export function Workspace(props: {
  layout: Layout;
  theme: Theme;
  onTheme: (mode: Theme) => void;
  paletteId: PaletteId;
  onPalette: (id: PaletteId) => void;
  chatWidth: ChatWidth;
  onChatWidth: (width: ChatWidth) => void;
  chatRail: boolean;
  onChatRail: (on: boolean) => void;
  onFonts: (fonts: { interface: string; mono: string }) => void;
}): JSX.Element {
  const host = useHost();
  const features = useFeatures();
  const c = colors();
  const windowTitle = signal<string>(PRODUCT);
  const win = useDesktopFrame();
  const framed = () =>
    props.layout !== "phone" ? windowCaption(win) : undefined;
  const start = workspaceLocation();
  const page = signal<Page>(
    start.page === "settings" || start.page === "onboard" ? "chat" : start.page,
  );
  /**
   * A project whose old entry address (`project:<id>`, the page before the first message of the
   * Leader version) is still open: it resolves to that chat once the host lists it, and to
   * nothing where the project never had one.
   */
  const projectChat = signal(
    isPendingMainChat(start.conversation)
      ? pendingProjectId(start.conversation)
      : "",
  );
  const conversation = signal(
    isPendingMainChat(start.conversation) ? "" : start.conversation,
  );
  const mobileOpen = signal(Boolean(start.conversation));
  const zen = useZenLayout();
  const collapsed = (): boolean => zen.sidebarCollapsed();
  const resolveSettings = (): "Update" | "Agents" | undefined => {
    if (start.page === "settings") {
      return start.update === true ? "Update" : "Agents";
    }
    return undefined;
  };
  const settings = signal<SettingsSection | undefined>(resolveSettings());
  // Only a breakpoint change should remount the workspace and reset the settings section.
  const layout = computed(() => props.layout);
  const desktopSettings = (): boolean =>
    layout() === "desktop" && settings() !== undefined;
  const sidebar = (): boolean => props.layout === "desktop";

  /** A tablet's group list folded away, so the conversation takes the width. */
  const listFolded = signal(false);
  const listHidden = (): boolean => props.layout === "tablet" && listFolded();
  // The button that folds the list and the one that brings it back are two views: the one pressed
  // is gone once the list changes, so the other takes the focus, as the desktop toggle does.
  let focusListToggle = false;
  function toggleList(): void {
    focusListToggle = true;
    listFolded.set(!listFolded());
  }
  function attachListToggle(node: ViewRef | null): void {
    if (!node || !focusListToggle) {
      return;
    }
    focusListToggle = false;
    node.focus();
  }
  const zenActive = (): boolean => sidebar() && zen.zenMode();
  const desktopSidebarShown = (): boolean => sidebar() && !zenActive();
  const desktopRail = (): boolean => desktopSidebarShown() && collapsed();
  const leftColumnWidth = (): number => {
    if (desktopSidebarShown()) {
      return desktopRail() ? sizes.rail : paneWidth("sidebar");
    }
    if (props.layout === "tablet") {
      return sizes.rail;
    }
    return 0;
  };
  const chrome = (): WindowChromeState => {
    if (framed() || props.layout === "phone" || !win || !nativeWindowControls) {
      return noWindowChrome;
    }
    const lights = trafficLightWidth(win);
    const overlap = Math.max(0, lights - leftColumnWidth());
    return {
      drag: true,
      topInset: trafficLightHeight(win),
      headerLeftInset: overlap > 0 ? overlap + space[8] : 0,
      trafficLights: lights,
    };
  };
  const paneChrome = (): WindowChromeState => ({
    ...chrome(),
    headerLeftInset: 0,
  });
  const toggleSidebar = (): void => {
    zen.toggleSidebar();
  };
  const zenLeading = (): JSX.Element =>
    zenActive() ? (
      <RailButton
        testID="zen-expand-sidebar"
        label={text("expandSidebar")}
        icon="sidebar"
        size={control.md}
        iconSize={icon.md}
        expanded={false}
        onPress={() => {
          zen.showSidebar();
        }}
      />
    ) : undefined;
  const chatColumn = (): {
    width: "compact" | "comfortable" | "standard" | "wide";
    rail: boolean;
  } => ({
    width: props.chatWidth,
    rail: props.chatRail,
  });
  const taskStack = signal<readonly string[]>([]);
  const task = computed(() => taskStack().at(-1) ?? "");
  const phone = (): boolean => layout() === "phone";
  const pane = passing();
  /**
   * On a desktop or a tablet the page, the chat or the task taking the place of another fades
   * in where it lands (`motion.pageSwap`); the one before is gone at once, so nothing of it
   * plays out and nothing waits for it. The first one to show is simply there.
   */
  let swappedFor: string | undefined;
  function swapIn(of: string): void {
    if (phone() || of === swappedFor) {
      return;
    }
    const first = swappedFor === undefined;
    swappedFor = of;
    if (!first) {
      void pane.play(fade(1, motion.pageSwap), true);
    }
  }
  const chatPush = pushed();
  const taskPush = pushed();
  const settingsPush = pushed();
  /** The task going back off the page it opened from, drawn while it goes. */
  let leavingTask = "";
  // Chats opened by a settings or project operation have one place to return to.
  // A deliberate navigation discards the return address, even if it revisits this chat.
  const chatOrigin = signal<{
    destination: string;
    page: Page;
    projectId: string;
    conversationId: string;
    projectChatId: string;
    mobileOpen: boolean;
    taskStack: readonly string[];
  }>();
  let projectDetailId = "";
  function changeTask(action: TaskAction): void {
    const was = task();
    const route = taskRoute(
      {
        stack: taskStack(),
        page: page(),
        tasksAvailable: features.tasks(),
        projectDetailOpen: projectDetailId !== "",
        settingsOpen: Boolean(settings()),
      },
      action,
    );
    if (route.show) {
      showPage(route.show);
    }
    taskStack.set(route.stack);
    // Tasks and projects animate their own detail pane.
    const next = task();
    if (
      next &&
      !(`tasks.${next}` in host.state().missing) &&
      taskTabs(host, next).activeId() === MAIN_TAB_ID
    ) {
      markTaskRead(host, next);
    }
    if (
      !phone() ||
      ownsTasks(page()) ||
      action.type === "clear" ||
      route.show
    ) {
      taskPush.settle();
    } else if (action.type === "back" && !next && was) {
      leavingTask = was;
      void taskPush.leave();
    } else if (next && was !== next) {
      if (action.type === "back") {
        taskPush.swap("start");
      } else if (was || action.type === "related") {
        taskPush.swap("end");
      } else {
        void taskPush.enter();
      }
    }
    // Pressing the row of the task already open blurs its composer (the web
    // host drops a field's focus on a press that lands on no input), and no
    // remount re-fires the autoFocus #135 added: the next key would be lost.
    // Give the keyboard back to the task's composer.
    if (
      next &&
      next === was &&
      props.layout === "desktop" &&
      action.type !== "back" &&
      action.type !== "clear"
    ) {
      areas.focusComposer();
    }
  }
  function openChatTask(id: string, focusMain = false): void {
    if (!features.tasks() || host.state().missing[`tasks.${id}`]) {
      showToast({ title: uiText("taskUnavailable"), tone: "red" });
      return;
    }
    if (focusMain) {
      taskTabs(host, id).select(MAIN_TAB_ID);
    }
    changeTask({ type: "transcript", id });
  }
  /** Opens a task on the global Tasks page and returns its center strip to the main task chat. */
  function openTaskMain(id: string): void {
    if (!id) {
      leaveTasks();
      return;
    }
    openChatTask(id, true);
  }
  const taskLinks = createTaskLinks(host, openChatTask);
  /** Opens a conversation by id, routing task-workspace temp sessions and Swarm members into their task's center tabs. */
  function openConversationTarget(id: string, write = false): void {
    const target = host.conversation(id);
    if (target?.workspaceTask) {
      const wt = target.workspaceTask;
      if (features.tasks() && !host.state().missing[`tasks.${wt.taskId}`]) {
        taskLinks.open(wt.taskId, { kind: "session", chat: target });
      } else {
        openChatTask(wt.taskId);
      }
      return;
    }
    if (features.swarms()) {
      const swarmMatch = findTaskSwarmMemberByConversation(
        host.list("swarms"),
        id,
      );
      if (swarmMatch !== undefined) {
        if (
          features.tasks() &&
          !(`tasks.${swarmMatch.taskId}` in host.state().missing)
        ) {
          if (swarmMatch.member.role === "coordinator") {
            taskLinks.open(swarmMatch.taskId, "main");
          } else {
            taskLinks.open(swarmMatch.taskId, {
              kind: "swarmWorker",
              conversationId: id,
              memberName: swarmMatch.member.name,
            });
          }
        } else {
          openChatTask(swarmMatch.taskId);
        }
        return;
      }
    }
    chatTabs(host, id).select(MAIN_TAB_ID);
    open(id, write);
  }
  function openTask(id: string): void {
    if (id) {
      changeTask({ type: "current", id });
    } else {
      leaveTasks();
    }
  }
  function openRelatedTask(id: string): void {
    changeTask({ type: "related", id });
  }
  function closeTask(): void {
    changeTask({ type: "back" });
  }
  function leaveTasks(): void {
    changeTask({ type: "clear" });
  }
  /** On a phone, the conversation comes in over the chat list or goes back off it. */
  let leavingChat = "";
  function showConversation(shown: boolean): void {
    if (!shown) {
      leavingChat = conversation();
    }
    if (phone() && shown !== mobileOpen()) {
      void (shown ? chatPush.enter() : chatPush.leave());
    }
    mobileOpen.set(shown);
  }
  /** A free chat waiting on the agent list (or the machine list) before it can pick someone. */
  const pendingDirect = signal(false);
  /** No agent on this machine: the creator, and what asked for the agent goes on once it exists. */
  const agentCreator = signal<
    | {
        machineId?: string;
        onCreated: (agent: AgentView) => void;
        /** The agent is to be a Leader's: its form leaves out what cannot be one. */
        leader: boolean;
      }
    | undefined
  >();
  const startingChat = signal(false);
  const choosingChat = signal<
    { projectId: string; onCancel?: (() => void) | undefined } | undefined
  >();
  /** Opens the agent creator on a machine; `onCreated` goes on with the agent it made. */
  function createAgent(
    machineId: string | undefined,
    onCreated: (agent: AgentView) => void,
    leader = false,
  ): void {
    if (agentCreator()) {
      return;
    }
    agentCreator.set({ machineId, onCreated, leader });
  }
  const primaryMachineId = (): string | undefined =>
    host.list<MachineView>("machines").find((one) => one.kind === "primary")
      ?.id;
  function directInput(projectId?: string) {
    const project =
      projectId !== undefined && projectId !== ""
        ? host.projects().find((entry) => entry.id === projectId)
        : undefined;
    const known = (name: string): boolean =>
      host.hasTarget(name) || host.missing(name);
    const machinesKnown =
      host.state().ops.length > 0 && !host.can("machines.rename")
        ? true
        : known("machines");
    const inherited = globalLeader()?.agentId;
    const runtime = host.can("agents.resolveRuntime");
    const people = host.people();
    return planDirectChat({
      agents: runtime
        ? people
            .filter((one) => one.id === inherited || one.id === lastChatAgent())
            .map((one) => ({ ...one, isDefault: one.id === inherited }))
        : people,
      rememberedId: lastChatAgent(),
      projectMachineId: project?.machineId ?? undefined,
      primaryId: primaryMachineId(),
      agentsKnown: known("agents"),
      machinesKnown,
    });
  }
  function beginDirect(agentId: string, projectId?: string): void {
    if (startingChat()) {
      return;
    }
    if (host.state().ops.length > 0 && !host.can("conversations.create")) {
      showToast({ title: uiText("groupsReadOnly"), tone: "red" });
      return;
    }
    startingChat.set(true);
    void finishDirect(agentId, projectId);
  }
  async function finishDirect(
    agentId: string,
    projectId?: string,
  ): Promise<void> {
    try {
      const origin = hostIdentity(host.address());
      const draft = host.can("conversations.discardDraft") ? true : undefined;
      const created = await host.call<ConversationResults["create"]>(
        "conversations",
        "create",
        {
          ...directChatArgs(agentId, projectId),
          ...(draft ? { draft: true } : {}),
        },
      );
      if (created.draft && origin !== undefined && origin !== "") {
        registerConversationDraft(origin, {
          id: created.conversation.id,
          summary: created.conversation,
        });
      }
      rememberChatAgent(agentId);
      open(created.conversation.id);
    } catch (problem) {
      showToast({
        title: uiText("chatDidNotOpen"),
        body:
          machineRefusalText(problem, host.names) ??
          (problem instanceof Error ? problem.message : String(problem)),
        tone: "red",
      });
    } finally {
      startingChat.set(false);
    }
  }
  /** The project a free chat (or, on an older host, a project's chat) waits to be opened in. */
  const pendingProject = signal<string | undefined>();
  function openDirectChat(projectId?: string, onCancel?: () => void): void {
    if (startingChat() || agentCreator()) {
      return;
    }
    if (
      (projectId === undefined || projectId === "") &&
      host.can("agents.resolveRuntime") &&
      host.can("conversations.create")
    ) {
      choosingChat.set({ projectId: "", onCancel });
      return;
    }
    const plan = directInput(projectId);
    if (plan.kind === "wait") {
      pendingDirect.set(true);
      pendingProject.set(projectId);
      return;
    }
    pendingDirect.set(false);
    if (plan.kind === "need-agent") {
      createAgent(plan.machineId, (agent) => {
        beginDirect(agent.id, projectId);
      });
      return;
    }
    beginDirect(plan.agentId, projectId);
  }
  // A click that landed before the agent list arrived tries again once it has.
  effect(() => {
    if (!pendingDirect()) {
      return;
    }
    host.state();
    host.people();
    const projectId = pendingProject();
    const plan = directInput(projectId);
    if (plan.kind === "wait") {
      return;
    }
    untracked(() => {
      pendingDirect.set(false);
      pendingProject.set(undefined);
      if (plan.kind === "need-agent") {
        createAgent(plan.machineId, (agent) => {
          beginDirect(agent.id, projectId);
        });
      } else {
        beginDirect(plan.agentId, projectId);
      }
    });
  });
  /**
   * A new topic of a project, made at once: no members to pick, as anyone on the project's
   * machine can be named in it. It works in the project's primary folder and opens. A project
   * with several folders asks first which the topic works in (`TopicDirectoriesDialog`), the
   * primary ticked first.
   */
  const startingTopic = signal(false);
  /** The dialog on a topic's folders: one being made in a project with several folders, or one that exists. */
  const topicFolders = signal<
    { project?: string; topic?: string } | undefined
  >();
  /** One chat per project and agent. A late answer cannot take over later navigation. */
  let openingContact = 0;
  const currentLocation = (): (string | boolean | undefined)[] => [
    page(),
    conversation(),
    projectChat(),
    task(),
    settings(),
    mobileOpen(),
    managed()?.id,
  ];
  async function openContact(
    projectId: string,
    agentId: string,
  ): Promise<void> {
    const request = ++openingContact;
    const from = currentLocation();
    const origin = hostIdentity(host.address());
    const stillHere = (): boolean =>
      request === openingContact &&
      currentLocation().every((part, index) => part === from[index]);
    try {
      const draft = host.can("conversations.discardDraft") ? true : undefined;
      const result = await host.call("conversations", "openProjectChat", {
        projectId,
        agentId,
        ...(draft ? { draft: true } : {}),
      });
      if (!stillHere()) {
        if (result.draft && host.can("conversations.discardDraft")) {
          void host
            .call("conversations", "discardDraft", {
              conversationId: result.conversation.id,
            })
            .catch(() => {});
        }
        return;
      }
      if (result.draft && origin !== undefined && origin !== "") {
        registerConversationDraft(origin, {
          id: result.conversation.id,
          summary: result.conversation,
        });
      }
      open(result.conversation.id);
    } catch (problem) {
      if (stillHere()) {
        showToast({
          title: uiText("chatDidNotOpen"),
          body: problemText(problem, host.names),
          tone: "red",
        });
      }
    }
  }
  async function newTopic(projectId: string): Promise<void> {
    const project = host.projects().find((entry) => entry.id === projectId);
    if (!project || startingTopic()) {
      return;
    }
    if (host.state().ops.length > 0 && !host.can("conversations.create")) {
      showToast({ title: uiText("groupsReadOnly"), tone: "red" });
      return;
    }
    if ((project.directories?.length ?? 0) > 1) {
      topicFolders.set({ project: projectId });
      return;
    }
    const firstDirectory = project.directories?.at(0);
    startingTopic.set(true);
    try {
      const created = await host.call<ConversationResults["create"]>(
        "conversations",
        "create",
        {
          projectId,
          directoryIds: firstDirectory ? [firstDirectory.id] : undefined,
        },
      );
      open(created.conversation.id);
    } catch (problem) {
      showToast({
        title: uiText("chatDidNotOpen"),
        body:
          machineRefusalText(problem, host.names) ??
          (problem instanceof Error ? problem.message : String(problem)),
        tone: "red",
      });
    } finally {
      startingTopic.set(false);
    }
  }
  /**
   * A free chat picks its executor before creation. A project's own new chat picks who answers,
   * then opens (or makes) that agent's chat. On an older host a project's "+" makes a chat with
   * the default agent in it, as it did: a chat there needs a steward to answer.
   */
  function createChat(projectId?: string, onCancel?: () => void) {
    if (singleLeader(host)) {
      if (projectId !== undefined && projectId !== "") {
        // A project's own new chat: pick who answers, then open (or make) the direct chat.
        if (
          host.can("agents.resolveRuntime") &&
          host.can("conversations.openProjectChat")
        ) {
          choosingChat.set({ projectId, onCancel });
          return;
        }
        const plan = directInput(projectId);
        if (plan.kind === "create") {
          return void openContact(projectId, plan.agentId);
        }
        if (plan.kind === "need-agent") {
          createAgent(plan.machineId, (agent) => {
            void openContact(projectId, agent.id);
          });
          return;
        }
        return;
      }
      openDirectChat(undefined, onCancel);
      return;
    }
    if (projectId !== undefined && projectId !== "") {
      void newTopic(projectId);
    } else {
      openDirectChat();
    }
  }
  /** A project's page, opened from wherever its settings are asked for. */
  const managed = signal<{ id: string; n: number } | undefined>();
  function manage(request: { id: string; n: number }): void {
    chatOrigin.set(undefined);
    leaveTasks();
    settings.set(undefined);
    settingsPush.settle();
    chatPush.settle();
    page.set("projects");
    mobileOpen.set(false);
    link("projects");
    managed.set(request);
  }
  /** The template gallery, open on a template id ("" for none in particular). */
  const templateGallery = signal<string | undefined>();
  // A template link (`yuki://template?id=…`, `?template=…`) opens the gallery on it.
  effect(() => {
    const id = requestedTemplate();
    if (id === undefined || id === "") {
      return;
    }
    requestedTemplate.set(undefined);
    // An agent is made in Settings › Agents now: a link gets out of Settings first.
    const section = settings();
    if (section) {
      closeSettings(section);
    }
    templateGallery.set(id);
  });
  const newTask = signal(false);
  /** The project a task being made belongs to: set when it is made from that project's page. */
  const newTaskProject = signal("");
  /** The command palette, opened by `mod+k` or the sidebar's search (DESIGN §12). */
  const palette = signal(false);
  /** The areas F6 moves between (DESIGN §12): registered by the sidebar, timeline, composer and panel. */
  const areas = createFocusAreas();
  // Bind in the workspace scope so closing the first modal keeps Escape available.
  bindEscapeStack();
  // Settings keeps the previous page mounted, including its tab shortcuts.
  trackPopup(() => Boolean(settings()));
  keymap.bind(
    shortcuts.palette,
    () => {
      palette.set(true);
    },
    { when: "always" },
  );
  keymap.bind(
    shortcuts.zen,
    () => {
      if (props.layout === "desktop" && !desktopSettings() && !setup()) {
        zen.toggle();
      }
    },
    { when: "notEditing" },
  );
  // Plain F6 for the app, with `mod` for a browser whose toolbar takes the plain one.
  keymap.bind({
    [shortcuts.focusNext]: () => {
      areas.next();
    },
    [shortcuts.focusPrev]: () => {
      areas.next(true);
    },
    [shortcuts.focusNextBrowser]: () => {
      areas.next();
    },
    [shortcuts.focusPrevBrowser]: () => {
      areas.next(true);
    },
  });
  const hasGlobalHome = (): boolean =>
    host.can("conversations.ensureGlobalLeader");
  const globalLeader = (): GlobalLeaderView | null | undefined =>
    host.section<GlobalLeaderView | null>("conversations", "globalLeader");
  function openGlobalLeader(): void {
    open(globalLeader()?.conversationId ?? "", true);
  }
  const leaderInbox = {
    items: computed(() => needsYou(host, Date.now())),
    requested: signal(false),
    open: (): void => {
      openGlobalLeader();
      leaderInbox.requested.set(true);
    },
  };
  const createChatLabel = (): string =>
    singleLeader(host) ? uiText("newFreeChat") : text("newGroup");
  const paletteCommands = (): PaletteCommand[] => {
    const out: PaletteCommand[] = [];
    for (const [target, name, iconName] of sectionsOf(features)) {
      out.push({
        id: `page:${target}`,
        label: text(name),
        icon: iconName,
        run: () => {
          navigate(target);
        },
      });
    }
    out.push({
      id: "settings",
      label: text("settings"),
      icon: "settings",
      run: () => {
        showSettings();
      },
    });
    const door = globalLeader();
    if (hasGlobalHome() || door) {
      out.push({
        id: "global-leader",
        label: hasGlobalHome()
          ? leaderName(host)
          : `${uiText("globalLeaderEntry")} · ${
              host.conversation(door?.conversationId)?.name ??
              host.agent(door?.agentId)?.name ??
              ""
            }`,
        icon: "chat",
        run: openGlobalLeader,
      });
    }
    out.push({
      id: "new-group",
      label: createChatLabel(),
      icon: "plus",
      run: () => {
        createChat();
      },
    });
    if (props.layout === "desktop") {
      out.push({
        id: "zen-mode",
        label: uiText(zen.zenMode() ? "zenModeExit" : "zenModeEnter"),
        icon: "sidebar",
        shortcut: shortcuts.zen,
        run: () => {
          zen.toggle();
        },
      });
    }
    for (const action of pluginActionsOf(host)) {
      if (action.palette !== true) {
        continue;
      }
      out.push({
        id: `plugin:${action.id}`,
        label:
          action.slash !== undefined && action.slash !== ""
            ? `${pluginActionLabel(action)} (/${action.slash})`
            : pluginActionLabel(action),
        icon: pluginActionIcon(action.icon),
        run: () => {
          const activeTaskId = task();
          const activeChatId = conversation();
          void invokePluginAction(
            host,
            action.id,
            {
              ...(activeTaskId ? { taskId: activeTaskId } : {}),
              ...(activeChatId ? { conversationId: activeChatId } : {}),
            },
            { openReport: true },
          );
        },
      });
    }
    return out;
  };
  const setup = signal(start.page === "onboard");
  let checkedSetup = false;
  const models = useModels();
  const phoneTabs = (): boolean => phone() && !keyboardShown();
  const waitingForHost = (): boolean =>
    phone() &&
    start.page === "chat" &&
    host.state().status === "open" &&
    Boolean(host.state().targets.agents) &&
    Boolean(host.state().targets.conversations) &&
    !host.can("agents.resolveRuntime") &&
    !host.people().length &&
    !host.conversations().some((item) => item.kind === "group");
  // Only what the host has is followed (`services/features`): a target it lacks is not asked for.
  const text = useText();
  follow(() => "agents");
  follow(() => "conversations");
  follow(() => "projects");
  // The machines too, where the host has them: a refusal of what was asked of another machine is
  // said with their names, wherever it comes from.
  follow(() => "machines");
  follow(() => (features.pending() ? "inbox" : undefined));
  follow(() => (features.tasks() ? "tasks" : undefined));
  follow(() => (features.swarms() ? "swarms" : undefined));
  follow(() => (host.can("plugins.invokeAction") ? "plugins" : undefined));
  follow(() => (features.artifacts() ? "artifacts" : undefined));
  follow(() => (host.can("sshHosts.add") ? "sshHosts" : undefined));
  if (platform.os === "web") {
    cleanup(
      UrlScheme.on("change", () => {
        const next = workspaceLocation();
        page.set(
          next.page === "settings" || next.page === "onboard"
            ? "chat"
            : next.page,
        );
        setup.set(next.page === "onboard");
        settings.set(next.page === "settings" ? "Agents" : undefined);
        if (isPendingMainChat(next.conversation)) {
          projectChat.set(pendingProjectId(next.conversation));
          conversation.set("");
        } else {
          projectChat.set("");
          conversation.set(next.conversation);
        }
        showConversation(Boolean(next.conversation));
      }),
    );
  }
  // The system back key on Android: what closes next comes from backAction, which reads the
  // layers in the order a user sees them. The web and desktop builds never register it, so their
  // behavior is unchanged.
  if (platform.os === "android") {
    cleanup(
      BackHandler.on("press", () => {
        const action = backAction({
          overlay: topDismissable(),
          settings: settings(),
          // Any task that is open, not only one pushed over its page: on the tasks page too
          // the key closes it first, instead of leaving the app with the task still showing.
          task: Boolean(task()),
          phone: phone(),
          page: page(),
          conversation: mobileOpen(),
          onboarding: setup(),
        });
        switch (action.kind) {
          case "dismiss-overlay":
            dismissTop();
            break;
          case "close-settings":
            closeSettings(action.section);
            break;
          case "close-task":
            closeTask();
            break;
          case "back-to-list":
            back();
            break;
          case "leave-onboarding":
            setup.set(false);
            link("chat");
            break;
          case "exit-app":
            BackHandler.exitApp();
            break;
        }
        return true;
      }),
    );
  }
  // The groups opened before this one, newest last: archiving the open group goes back to them.
  const previous: string[] = [];
  /** The main chats whose page-draft was handed over in this run: asked of the storage once each. */
  const handed = new Set<string>();
  // A restored page still takes workspace shortcuts. Only an explicit chat
  // selection asks for the keyboard in an empty composer.
  let selectedChat = "";
  function openFromPage(id: string): void {
    const origin = {
      destination: id,
      page: page(),
      projectId: page() === "projects" ? projectDetailId : "",
      conversationId: conversation(),
      projectChatId: projectChat(),
      mobileOpen: mobileOpen(),
      taskStack: taskStack(),
    };
    open(id);
    if (origin.page !== "chat" || origin.conversationId !== id) {
      chatOrigin.set(origin);
    }
  }
  function open(id: string, write = false): void {
    chatOrigin.set(undefined);
    selectedChat = write ? id : "";
    const reselect = page() === "chat" && !task() && conversation() === id;
    openingContact++;
    leaveTasks();
    settings.set(undefined);
    settingsPush.settle();
    page.set("chat");
    if (conversation() && conversation() !== id) {
      previous.push(conversation());
    }
    projectChat.set("");
    conversation.set(id);
    showConversation(true);
    link("chat", id);
    if (write && reselect && props.layout === "desktop") {
      areas.focusComposer();
    }
  }
  function back(): void {
    const location = chatOrigin();
    chatOrigin.set(undefined);
    if (
      location &&
      location.destination === conversation() &&
      page() === "chat"
    ) {
      if (location.projectId !== "") {
        manage({ id: location.projectId, n: Date.now() });
      } else {
        showPage(location.page);
      }
      conversation.set(location.conversationId);
      projectChat.set(location.projectChatId);
      mobileOpen.set(location.mobileOpen);
      taskStack.set(location.taskStack);
      if (location.page === "chat") {
        link(
          "chat",
          location.projectChatId !== ""
            ? `project:${location.projectChatId}`
            : location.conversationId || undefined,
        );
      }
      return;
    }
    const origin = hostIdentity(host.address());
    const abandoningDraft = isUnsavedConversationDraft(origin, conversation());
    showConversation(false);
    if (abandoningDraft) {
      conversation.set("");
    }
    link("chat");
  }
  /** The section Settings goes back off the page under it with. */
  let leavingSettings: SettingsSection = "Agents";
  function showSettings(section: SettingsSection = "Agents"): void {
    if (phone() && !settings()) {
      void settingsPush.enter();
    }
    settings.set(section);
    link("settings");
  }
  /** Settings closes the way its own close does, off the page under it. */
  function closeSettings(section: SettingsSection): void {
    leavingSettings = section;
    settings.set(undefined);
    if (phone() && page() === "chat" && !conversation()) {
      navigate("more");
    } else {
      link(page(), page() === "chat" ? conversation() : undefined);
    }
    if (phone()) {
      void settingsPush.leave();
    }
  }
  /** The chat of an agent just made from a template: a group of its own, opened. */
  async function chatWith(agent: AgentView): Promise<void> {
    const id = await openAgentChat(host, agent);
    if (id !== undefined && id !== "") {
      open(id);
    }
  }
  function navigate(next: Page): void {
    // Desktop settings cover the task. Back should return to it.
    if (next !== "settings" || props.layout !== "desktop") {
      leaveTasks();
    }
    if (next === "settings") {
      showSettings();
      return;
    }
    showPage(next);
  }
  function showPage(next: Page): void {
    chatOrigin.set(undefined);
    settings.set(undefined);
    settingsPush.settle();
    chatPush.settle();
    page.set(next);
    mobileOpen.set(false);
    link(next);
  }
  setChatOpener(open);
  const activeId = (): string => conversation();
  /**
   * The agent creator, opened for the global Leader: the home's own chat, where there is nobody
   * to choose one from. The agent it makes is seated as the global Leader, so its form is a
   * Leader's (what cannot be one is left out, saying why).
   */
  const createLeaderAgent = (
    machineId: string | undefined,
    onCreated: (agent: AgentView) => void,
  ): void => {
    createAgent(machineId, onCreated, true);
  };
  const toProjectSettings = (id: string): void => {
    manage({ id, n: Date.now() });
  };
  function defaultChat(
    all: readonly ConversationSummary[],
    exclude = "",
  ): ConversationSummary | undefined {
    const leaderId = hasGlobalHome()
      ? globalLeader()?.conversationId
      : undefined;
    if (
      leaderId !== undefined &&
      leaderId !== "" &&
      leaderId !== exclude &&
      !host.missing(`conversations.${leaderId}`)
    ) {
      const home = all.find((item) => item.id === leaderId && !item.archived);
      if (home) {
        return home;
      }
    }
    return all.find(
      (item) =>
        item.kind === "group" &&
        !item.archived &&
        item.id !== exclude &&
        !host.missing(`conversations.${item.id}`),
    );
  }
  function leaveUnavailableChat(): void {
    const next = defaultChat(host.conversations(), activeId());
    if (!phone() && next) {
      open(next.id);
      return;
    }
    conversation.set("");
    // The tasks are the page a group leaves to on a computer, where the host has them.
    navigate(phone() || !features.tasks() ? "chat" : "tasks");
  }
  /** A group archived from the sidebar: if it was open, the one opened before it, else the empty page. */
  function leaveArchived(id: string): void {
    if (conversation() !== id) {
      return;
    }
    const live = (other: string): boolean =>
      host
        .conversations()
        .some(
          (item) =>
            item.id === other && item.kind === "group" && !item.archived,
        );
    let returnRoute = previous.pop();
    while (
      returnRoute !== undefined &&
      (returnRoute === id || !live(returnRoute))
    ) {
      returnRoute = previous.pop();
    }
    if (returnRoute !== undefined && returnRoute !== "" && !phone()) {
      open(returnRoute);
      return;
    }
    conversation.set("");
    if (!phone()) {
      link("chat");
    }
  }
  /** The conversation drawn: the open one, or on a phone the one going back off the list. */
  const shownChat = (): string =>
    page() === "chat" && phone() && !mobileOpen() && chatPush.leaving()
      ? leavingChat
      : activeId();
  const conversationVisible = (): boolean =>
    Boolean(shownChat()) && (!phone() || mobileOpen() || chatPush.leaving());
  let trackedChat = "";
  let activeWasListed = false;
  effect(() => {
    if (
      !checkedSetup &&
      host.hasTarget("conversations") &&
      host.hasTarget("agents") &&
      host.status() === "open"
    ) {
      checkedSetup = true;
      // A phone opens home once. Back must still reveal the list.
      if (
        phone() &&
        hasGlobalHome() &&
        start.page === "chat" &&
        !start.conversation &&
        page() === "chat" &&
        !settings() &&
        !projectChat() &&
        !conversation()
      ) {
        mobileOpen.set(true);
      }
      if (
        start.page === "chat" &&
        !phone() &&
        !host.can("agents.resolveRuntime") &&
        !host.people().length &&
        !host.conversations().some((item) => item.kind === "group")
      ) {
        setup.set(true);
      }
    }
    const all = host.conversations();
    /**
     * The main chat a project's page waited for before its first message: the page gives way to
     * that chat the moment the project names one (made here, or from another window), and to the
     * list if the project is gone. What was kept under the page's name is the chat's own from
     * then on (`handDraft`), whoever made the chat and wherever the person is.
     */
    const pending = projectChat();
    const from = hostIdentity(host.address());
    if (from !== undefined && from !== "" && host.hasTarget("conversations")) {
      for (const item of all) {
        clearAcceptedConversationDraft(from, item.id);
      }
    }
    if (host.hasTarget("projects") && host.hasTarget("conversations")) {
      for (const project of host.projects()) {
        const made = mainChatIdOf(project, all);
        if (
          made === undefined ||
          made === "" ||
          from === undefined ||
          from === "" ||
          handed.has(made)
        ) {
          continue;
        }
        handed.add(made);
        void handDraft(from, pendingMainChat(project.id), made);
      }
    }
    if (pending && host.hasTarget("projects")) {
      // An old entry address resolves to the chat it stood for; a project that has none, or is
      // gone or put away, leaves the chat column empty instead.
      const project = host.projects().find((entry) => entry.id === pending);
      const made = project && !project.archived && mainChatIdOf(project, all);
      if (made) {
        projectChat.set("");
        conversation.set(made);
        if (page() === "chat" && (!phone() || mobileOpen())) {
          link("chat", made);
        }
      } else if (!project || project.archived) {
        projectChat.set("");
        if (phone()) {
          showConversation(false);
        } else if (!conversation()) {
          link("chat");
        }
      }
    }
    const active = conversation();
    if (active !== trackedChat) {
      trackedChat = active;
      activeWasListed = false;
    }
    const inList = Boolean(active) && all.some((item) => item.id === active);
    if (inList) {
      activeWasListed = true;
    }
    const disappearedFromList =
      activeWasListed &&
      host.section<ConversationInfo>(`conversations.${active}`, "info")
        ?.archived !== true;
    // Archived chats are not in `conversations.list` until `archivedConversations` is subscribed,
    // yet their individual `conversations.<id>` target still loads on the host. Fall back only
    // when a previously listed live chat vanishes without being archived (e.g. machine removal),
    // or when a background chat is confirmed missing while not viewing it.
    if (
      active &&
      host.hasTarget("conversations") &&
      !inList &&
      !isKnownConversationDraft(from, active) &&
      (disappearedFromList ||
        (host.missing(`conversations.${active}`) &&
          (Boolean(settings()) || page() !== "chat")))
    ) {
      const next = phone() ? undefined : defaultChat(all, active);
      conversation.set(next?.id ?? "");
      if (phone()) {
        showConversation(false);
      }
      if (!settings() && page() === "chat") {
        link("chat", (next?.id ?? "") || undefined);
      }
    }
    if (conversation() || projectChat()) {
      return;
    }
    if (hasGlobalHome()) {
      // Stay on the requested chat or project if creation finishes after navigation.
      const id = globalLeader()?.conversationId;
      if (id !== undefined && id !== "" && all.some((item) => item.id === id)) {
        conversation.set(id);
      }
    } else if (!phone() && host.hasTarget("conversations")) {
      const first = all.find(
        (item) =>
          item.kind === "group" &&
          !item.archived &&
          !host.missing(`conversations.${item.id}`),
      );
      if (first) {
        conversation.set(first.id);
      }
    }
  });
  /** The project whose main chat is open before it has a chat, while the host lists that project
   * (one the address names and the host has not is nothing, until the effect above sends the
   * page elsewhere). */
  const pendingPage = (): ProjectView | undefined => {
    const id = projectChat();
    return id
      ? (host.projects().find((entry) => entry.id === id) ?? undefined)
      : undefined;
  };
  // In a phone chat, give the unread line space under the header so it never covers a
  // notice, the first message, or a button of the chat that is open.
  const viewingChat = (): boolean =>
    page() === "chat" && !settings() && (!phone() || mobileOpen());
  const visibleTaskId = (): string | undefined =>
    !settings() ? task() || undefined : undefined;
  const phoneChatList = (): boolean =>
    phone() && page() === "chat" && !settings() && !mobileOpen();
  const phoneHostMenu = (): boolean =>
    phoneChatList() &&
    connectionMode(platform.os) === "mobile-pair" &&
    Boolean(host.address()?.relay);
  const listStatus = (): boolean => phoneChatList() && hasProjectChats(host);
  // Reserve a row where the first control sits directly below the title.
  const taskStatus = (): boolean => page() === "tasks" && !settings();
  const moreStatus = (): boolean => phone() && page() === "more" && !settings();
  const inlineStatus = (): boolean =>
    taskStatus() ||
    moreStatus() ||
    listStatus() ||
    (phone() && viewingChat() && Boolean(pendingPage() || conversation()));
  const chat = (): JSX.Element => (
    <If
      when={conversationVisible()}
      else={
        <If
          when={
            hasGlobalHome() &&
            globalLeader() === null &&
            !setup() &&
            !settings()
          }
          else={
            <ConversationEmpty
              captain={false}
              onCreate={() => {
                createChat();
              }}
              onExpandList={
                listHidden()
                  ? toggleList
                  : zenActive()
                    ? (): void => {
                        zen.showSidebar();
                      }
                    : undefined
              }
              attachExpandList={attachListToggle}
            />
          }
        >
          <GlobalLeaderHome
            layout={props.layout}
            onBack={phone() ? back : undefined}
            onExpandList={listHidden() ? toggleList : undefined}
            attachExpandList={attachListToggle}
            onCreateAgent={(choose) => {
              createLeaderAgent(primaryMachineId(), (agent) => {
                choose(agent.id);
              });
            }}
          />
        </If>
      }
    >
      <Each of={[shownChat()]}>
        {(id) => (
          <Conversation
            id={id()}
            covered={!viewingChat()}
            focusComposer={
              props.layout === "desktop" &&
              selectedChat === id() &&
              !task() &&
              !settings()
            }
            onReadDraft={() => {
              mobileOpen.set(true);
            }}
            captain={false}
            layout={props.layout}
            onExpandList={listHidden() ? toggleList : undefined}
            attachExpandList={attachListToggle}
            onPending={
              hasLeaderInbox(host) && hasNeeds(leaderInbox.items())
                ? leaderInbox.open
                : undefined
            }
            onTask={openTask}
            onNeedConversation={openConversationTarget}
            onOpenTasksOverview={
              features.tasks()
                ? (): void => {
                    navigate("tasks");
                  }
                : undefined
            }
            onTaskPage={page() === "chat" ? openChatTask : undefined}
            onAccessLost={leaveUnavailableChat}
            onRelatedTask={openRelatedTask}
            taskId={task()}
            onCloseTask={closeTask}
            phoneStatus={inlineStatus() ? status : undefined}
            onBack={
              page() === "chat" &&
              (phone() || chatOrigin()?.destination === id())
                ? back
                : undefined
            }
            onManageProject={toProjectSettings}
          />
        )}
      </Each>
    </If>
  );
  const status = (): JSX.Element => (
    <Island
      phone={phone()}
      inline={inlineStatus()}
      compact={taskStatus() && Boolean(task())}
      conversations={() => {
        const chats = host.conversations();
        const workerIds = features.swarms()
          ? swarmWorkerConversationIds(host.list("swarms"))
          : undefined;
        // Keep unread counts intact. The open chat already has its own unread marker.
        const visible = viewingChat() && !pendingPage() ? conversation() : "";
        return chats.filter(
          (candidateChat) =>
            candidateChat.id !== visible &&
            (workerIds === undefined || !workerIds.has(candidateChat.id)),
        );
      }}
      inbox={() => {
        const rows = host.list<InboxItemView>("inbox", "items");
        if (!features.swarms()) {
          return rows;
        }
        const alerts = swarmAttentionItems(
          host.list("swarms"),
          host.tasks(),
          visibleTaskId(),
          host.hasTarget("projects") ? host.projects() : undefined,
        );
        return alerts.length > 0 ? [...rows, ...alerts] : rows;
      }}
      onOpenConversation={openConversationTarget}
      onOpenTask={(id) => {
        if (features.swarms()) {
          const swarm = findSwarmForTask(host.list("swarms"), id);
          if (
            swarm !== undefined &&
            swarm.done === null &&
            (swarm.asks.length > 0 || swarm.stalls > 0)
          ) {
            swarmPanelFocus.set({
              swarmId: swarm.id,
              taskId: id,
              tab: "board",
            });
          }
        }
        openTaskMain(id);
      }}
    />
  );
  // Keep navigation reactive without re-creating the whole workspace and its subscriptions.
  effect(() => {
    swapIn(`${page()}|${conversation()}|${task()}`);
  });
  const workspace = (): JSX.Element => {
    layout();
    return (
      <FocusAreas.Provider value={areas}>
        <WindowChrome.Provider value={chrome}>
          <ZenHeaderLeading.Provider value={zenLeading}>
            <View
              style={{
                ...grow,
                ...(framed()
                  ? { borderWidth: border.hair, borderColor: c().border }
                  : {}),
              }}
            >
              <If when={framed()}>
                {(native) => (
                  <WindowCaption
                    win={native()}
                    title={desktopSettings() ? PRODUCT : windowTitle()}
                    wordmark={
                      desktopSettings() ||
                      !desktopSidebarShown() ||
                      desktopRail()
                    }
                  />
                )}
              </If>
              <If
                when={
                  host.status() === "incompatible" ||
                  host.pairingIssue() !== undefined ||
                  (host.disconnected() &&
                    (!phone() ||
                      !(page() === "chat" && mobileOpen() && conversation())))
                }
              >
                <ReconnectingBanner phone={phone()} inline={phoneHostMenu()} />
              </If>
              {/* Keep the current page and its draft mounted for Back. The outer flex wrapper holds
              the vertical space while desktop Settings is open so the bottom bar never jumps. */}
              <View style={{ ...grow, minHeight: 0 }}>
                <View
                  accessibilityElementsHidden={desktopSettings()}
                  style={{
                    ...row,
                    ...grow,
                    alignItems: "stretch",
                    display: desktopSettings() ? "none" : "flex",
                  }}
                >
                  <If when={desktopSidebarShown()}>
                    <DesktopSidebar
                      page={page()}
                      onNavigate={navigate}
                      // A group reads as current only while its conversation is open.
                      selected={
                        page() === "chat" && !settings() ? conversation() : ""
                      }
                      onConversation={(id) => {
                        open(id, host.conversation(id)?.type === "free");
                      }}
                      onOpenContact={openContact}
                      onGlobalLeader={openGlobalLeader}
                      taskLinks={taskLinks}
                      onCreate={createChat}
                      onArchived={leaveArchived}
                      onPalette={() => {
                        palette.set(true);
                      }}
                      onManageProject={(id) => {
                        manage({ id, n: Date.now() });
                      }}
                      onTopicDirectories={(id) => {
                        topicFolders.set({ topic: id });
                      }}
                      collapsed={desktopRail()}
                      onToggle={toggleSidebar}
                      taskId={task()}
                    />
                  </If>
                  <If when={props.layout === "tablet" && !sidebar()}>
                    <TabletRail
                      page={settings() ? "settings" : page()}
                      onNavigate={navigate}
                    />
                  </If>
                  <View
                    accessibilityElementsHidden={
                      props.layout === "tablet" && settings() !== undefined
                    }
                    importantForAccessibility={
                      props.layout === "tablet" && settings()
                        ? "no-hide-descendants"
                        : "auto"
                    }
                    style={{
                      ...row,
                      ...grow,
                      alignItems: "stretch",
                      ...pane.style(),
                      display:
                        props.layout === "tablet" && settings()
                          ? "none"
                          : "flex",
                      visibility:
                        props.layout === "tablet" && settings()
                          ? "hidden"
                          : "visible",
                    }}
                  >
                    <If
                      when={
                        page() === "chat" &&
                        (props.layout === "tablet" ||
                          (phone() && (!mobileOpen() || chatPush.under()))) &&
                        !sidebar() &&
                        !listHidden()
                      }
                    >
                      <ChatList
                        phoneTitle={
                          phoneHostMenu() ? <PhoneHostSwitcher /> : undefined
                        }
                        phoneStatus={listStatus() ? status : undefined}
                        width={
                          windowSize().width < sizes.wideListAt
                            ? narrowListWidth
                            : sizes.tabletList
                        }
                        layout={props.layout}
                        selected={conversation()}
                        onConversation={open}
                        onOpenContact={openContact}
                        onGlobalLeader={openGlobalLeader}
                        taskLinks={taskLinks}
                        onCreate={createChat}
                        onArchived={leaveArchived}
                        onPalette={() => {
                          palette.set(true);
                        }}
                        onManageProject={(id) => {
                          manage({ id, n: Date.now() });
                        }}
                        onTopicDirectories={(id) => {
                          topicFolders.set({ topic: id });
                        }}
                        onFold={
                          props.layout === "tablet" ? toggleList : undefined
                        }
                        attachFold={attachListToggle}
                      />
                    </If>
                    <If
                      when={
                        page() === "chat" &&
                        (!phone() || mobileOpen() || chatPush.leaving())
                      }
                    >
                      <WindowChrome.Provider
                        value={() =>
                          props.layout === "tablet" &&
                          !sidebar() &&
                          !listHidden()
                            ? paneChrome()
                            : chrome()
                        }
                      >
                        <If when={phone() && page() === "chat"} else={chat()}>
                          <View
                            style={{
                              ...fill,
                              backgroundColor: c().canvas,
                              ...chatPush.style(),
                              pointerEvents: chatPush.leaving()
                                ? "none"
                                : "auto",
                            }}
                          >
                            {chat()}
                          </View>
                        </If>
                      </WindowChrome.Provider>
                    </If>
                    <If when={page() === "tasks"}>
                      <TaskWorkspace
                        hidden={!!settings()}
                        unread={() => <If when={taskStatus()}>{status()}</If>}
                        layout={props.layout}
                        taskId={task()}
                        onOpen={openTask}
                        onRelatedTask={openRelatedTask}
                        onClose={closeTask}
                        onCreate={() => {
                          newTask.set(true);
                        }}
                      />
                    </If>
                    <If when={page() === "projects"}>
                      <Projects
                        layout={props.layout}
                        taskId={task()}
                        onDetailChange={(id) => {
                          projectDetailId = id;
                        }}
                        openProject={managed()}
                        onOpenConversation={openFromPage}
                        onOpenContact={openContact}
                        onNewTopic={newTopic}
                        onOpenTask={(id) => {
                          if (!settings()) {
                            openTask(id);
                          }
                        }}
                        onRelatedTask={openRelatedTask}
                        onCloseTask={closeTask}
                        onLeaveTasks={leaveTasks}
                        onCreateTask={(projectId) => {
                          newTaskProject.set(projectId);
                          newTask.set(true);
                        }}
                      />
                    </If>
                    <If when={page() === "artifacts" && features.artifacts()}>
                      <ArtifactsPage
                        layout={props.layout}
                        onBack={
                          phone()
                            ? (): void => {
                                navigate("more");
                              }
                            : undefined
                        }
                      />
                    </If>
                    <If when={page() === "schedules" && features.schedules()}>
                      <Schedules
                        layout={props.layout}
                        onOpenConversation={openConversationTarget}
                      />
                    </If>
                    <If when={page() === "more"}>
                      <More
                        layout={props.layout}
                        phoneStatus={moreStatus() ? status : undefined}
                        onSettings={() => {
                          showSettings();
                        }}
                        onSchedules={() => {
                          navigate("schedules");
                        }}
                        onArtifacts={() => {
                          navigate("artifacts");
                        }}
                      />
                    </If>
                  </View>
                </View>
              </View>
              <If
                when={
                  !setup() && (!phone() || host.can("subscription.refresh"))
                }
              >
                <SubscriptionBar
                  phone={phone()}
                  hidden={phone() && keyboardShown()}
                  subscriptionEnabled={host.can("subscription.refresh")}
                  onSettings={
                    !phone()
                      ? (): void => {
                          navigate("settings");
                        }
                      : undefined
                  }
                  settingsSelected={!phone() && Boolean(settings())}
                  settingsUpdateAvailable={
                    !phone() && host.upgradeCheck()?.available === true
                  }
                  taskId={task() || undefined}
                  conversationId={
                    !task() && page() === "chat" && (!phone() || mobileOpen())
                      ? shownChat() || undefined
                      : undefined
                  }
                  projectId={
                    task()
                      ? host.tasks().find((one) => one.id === task())?.projectId
                      : page() === "chat" && (!phone() || mobileOpen())
                        ? (pendingPage()?.id ??
                          host.conversation(shownChat())?.projectId)
                        : undefined
                  }
                />
              </If>
              {/* The keyboard covers the tab bar, as a native tab bar is: the space
          above it goes to the page and its input. */}
              <If when={phoneTabs()}>
                <PhoneNavigation
                  page={settings() ? "settings" : page()}
                  onNavigate={navigate}
                />
              </If>
              <If when={setup()}>
                <Onboard
                  phone={phone()}
                  onClose={() => {
                    setup.set(false);
                    link("chat");
                  }}
                />
              </If>
              <If
                when={
                  settings() ??
                  (settingsPush.leaving() ? leavingSettings : undefined)
                }
              >
                {(section) => {
                  return (
                    <View
                      style={{
                        ...fill,
                        ...settingsPush.style(),
                        pointerEvents: settingsPush.leaving() ? "none" : "auto",
                        zIndex: paneOrder.settings,
                        left: props.layout === "tablet" ? sizes.rail : 0,
                        top: framed() ? control.lg : 0,
                        bottom: phoneTabs()
                          ? sizes.phoneNav
                          : !phone() && !setup()
                            ? control.lg
                            : 0,
                      }}
                    >
                      <Settings
                        onConversation={openFromPage}
                        initial={section()}
                        layout={props.layout}
                        theme={props.theme}
                        onTheme={props.onTheme}
                        paletteId={props.paletteId}
                        onPalette={props.onPalette}
                        chatWidth={props.chatWidth}
                        onChatWidth={props.onChatWidth}
                        chatRail={props.chatRail}
                        onChatRail={props.onChatRail}
                        onFonts={props.onFonts}
                        onTask={(id) => {
                          if (settings()) {
                            navigate("tasks");
                            openTask(id);
                          }
                        }}
                        onClose={() => {
                          closeSettings(section());
                        }}
                        onTemplates={() => {
                          closeSettings(section());
                          templateGallery.set("");
                        }}
                      />
                    </View>
                  );
                }}
              </If>
              <If when={choosingChat()}>
                {(request) => (
                  <NewChatPicker
                    layout={props.layout}
                    initialProject={request().projectId}
                    onSelect={(id, projectId) => {
                      if (projectId) {
                        void openContact(projectId, id);
                      } else {
                        beginDirect(id);
                      }
                    }}
                    onClose={(cancelled) => {
                      const restore = request().onCancel;
                      choosingChat.set(undefined);
                      if (cancelled) {
                        restore?.();
                      }
                    }}
                  />
                )}
              </If>
              <If when={agentCreator()}>
                {(pending) => (
                  <AgentEditor
                    mode="named"
                    phone={phone()}
                    tablet={props.layout === "tablet"}
                    machineId={pending().machineId}
                    leader={pending().leader}
                    onClose={() => {
                      agentCreator.set(undefined);
                    }}
                    onCreated={(agent) => {
                      const goOn = agentCreator()?.onCreated;
                      agentCreator.set(undefined);
                      goOn?.(agent);
                    }}
                  />
                )}
              </If>
              <If when={templateGallery() !== undefined}>
                <TemplateGallery
                  phone={phone()}
                  initialId={(templateGallery() ?? "") || undefined}
                  onClose={() => {
                    templateGallery.set(undefined);
                  }}
                  onCreated={(agent) => {
                    templateGallery.set(undefined);
                    void chatWith(agent);
                  }}
                />
              </If>
              <If when={newTask()}>
                <NewTask
                  phone={phone()}
                  conversation={conversation() || undefined}
                  projectId={newTaskProject() || undefined}
                  onOpen={openTask}
                  onClose={() => {
                    newTask.set(false);
                    newTaskProject.set("");
                  }}
                />
              </If>
              {/* The folders a topic works in, as it is made or as it exists (§7 scenario 4: one
              topic on A+B, another on B alone). */}
              <If when={topicFolders()}>
                {(asked) => {
                  const topic = (): ConversationSummary | undefined =>
                    host.conversation(asked().topic ?? "");
                  const found = (): ProjectView | undefined =>
                    host
                      .projects()
                      .find(
                        (entry) =>
                          entry.id === (asked().project ?? topic()?.projectId),
                      );
                  return (
                    <If
                      when={
                        found()
                          ? { project: found()!, topic: topic() }
                          : undefined
                      }
                    >
                      {(one) => (
                        <TopicDirectoriesDialog
                          project={one().project}
                          topic={one().topic}
                          phone={phone()}
                          onClose={() => {
                            topicFolders.set(undefined);
                          }}
                          onCreated={open}
                        />
                      )}
                    </If>
                  );
                }}
              </If>
              <If
                when={
                  (task() || taskPush.leaving()) &&
                  !ownsTasks(page()) &&
                  phone()
                }
              >
                {() => {
                  return (
                    <View
                      style={{
                        ...fill,
                        zIndex: paneOrder.task,
                        ...taskPush.style(),
                        pointerEvents: taskPush.leaving() ? "none" : "auto",
                      }}
                    >
                      <Each of={[task() || leavingTask]}>
                        {(id) => (
                          <TaskDetail
                            id={id()}
                            layout={props.layout}
                            onClose={closeTask}
                            onTask={openRelatedTask}
                          />
                        )}
                      </Each>
                    </View>
                  );
                }}
              </If>
              <If when={!desktopSettings() && !inlineStatus()}>{status()}</If>
              <If when={framed()}>
                {(native) => <WindowResizeEdges win={native()} />}
              </If>
              <Attention
                activeTaskId={visibleTaskId()}
                onTitle={windowTitle.set}
                onOpenConversation={openConversationTarget}
                onOpenTask={openTaskMain}
              />
              <CommandPalette
                open={palette()}
                phone={phone()}
                onClose={() => {
                  palette.set(false);
                }}
                groups={() => {
                  const workerIds = features.swarms()
                    ? swarmWorkerConversationIds(host.list("swarms"))
                    : new Set<string>();
                  const names = new Map(
                    host
                      .projects()
                      .map((p) => [
                        p.id,
                        p.kind === "agent_home"
                          ? uiText("chatFreeFolder")
                          : p.name,
                      ]),
                  );
                  return host
                    .conversations()
                    .filter(
                      (one) =>
                        !workerIds.has(one.id) &&
                        (!hasGlobalHome() ||
                          one.id !== globalLeader()?.conversationId),
                    )
                    .map((one) => {
                      const wt = one.workspaceTask;
                      return {
                        id: one.id,
                        name: one.name,
                        projects: wt
                          ? [`#${wt.number}`, wt.title]
                          : projectsOf(one).map((id) => names.get(id) ?? ""),
                        detail: wt
                          ? `#${wt.number} ${wt.title}`.trim()
                          : undefined,
                        unread: one.archived ? 0 : one.unread,
                      };
                    });
                }}
                tasks={() => {
                  const names = new Map([
                    ...host
                      .deletedProjects()
                      .map((p) => [p.id, p.name] as const),
                    ...host
                      .projects()
                      .filter((p) => p.kind !== "agent_home")
                      .map((p) => [p.id, p.name] as const),
                  ]);
                  return host.tasks().map((one) => ({
                    id: one.id,
                    number: one.number,
                    title: one.title,
                    projects: projectsOf(one)
                      .map((id) => names.get(id))
                      .filter((name): name is string => Boolean(name)),
                  }));
                }}
                commands={paletteCommands}
                onGroup={openConversationTarget}
                onTask={(id) => {
                  taskTabs(host, id).select(MAIN_TAB_ID);
                  openTask(id);
                }}
              />
              <PluginReportModal phone={phone()} />
            </View>
          </ZenHeaderLeading.Provider>
        </WindowChrome.Provider>
      </FocusAreas.Provider>
    );
  };
  return (
    <LeaderInbox.Provider value={leaderInbox}>
      <ChatColumn.Provider value={chatColumn}>
        <If when={waitingForHost()} else={workspace()}>
          <PhoneHostSetup
            noModel={models().length === 0}
            hostName={hostDisplayOrigin(host.address()) || undefined}
          />
        </If>
      </ChatColumn.Provider>
    </LeaderInbox.Provider>
  );
}

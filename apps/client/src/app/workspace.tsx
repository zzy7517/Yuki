import type {
  AgentView,
  ConversationResults,
  GlobalLeaderView,
  InboxItemView,
  MachineView,
} from "@eta/client-contracts";
import type { JSX, ViewRef } from "nsh";
import type { PaletteCommand } from "../components/command-palette";
import type { Layout } from "../components";
import type { PaletteId } from "../components/palettes";
import type { Page } from "../navigation/routes";
import type { ChatWidth, Theme } from "../pages/settings/appearance";
import type { SettingsSection } from "../pages/settings/overview";
import {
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
} from "nsh";
import { BackHandler } from "nsh/mobile";
import { colors, fill, grow, keyboardShown, row, sizes } from "../components";
import { space } from "../components/tokens";
import {
  Skin,
  captionHeight,
  classic,
  windowEdge,
} from "../components/window-style";
import { WindowCaption } from "../ui/window-caption";
import {
  nativeWindowControls,
  needsWindowCaption,
  noWindowChrome,
  trafficLightHeight,
  trafficLightWidth,
  useDesktopFrame,
  WindowChrome,
  type WindowChromeState,
  WindowResizeEdges,
} from "../ui/desktop-frame";
import { paneWidth } from "./pane-width";
import { PRODUCT } from "../product";
import { Island } from "../components/island";
import { showToast } from "../components/toast";
import { CommandPalette } from "../components/command-palette";
import { useModels } from "../components/model-select";
import { fade, motion, passing, pushed } from "../components/motion";
import { projectsOf } from "../services/bindings";
import {
  hasProjectChats,
  projectChatTitle,
  singleLeader,
} from "../services/project-chats";
import { ChatList } from "../navigation/chat-list";
import { setChatOpener } from "../services/chat-opener";
import {
  hasLeader,
  isPendingMainChat,
  mainChatIdOf,
  pendingMainChat,
  pendingProjectId,
} from "../services/conversation-kind";
import { createFocusAreas, FocusAreas } from "./focus-areas";
import { chatColumnCap } from "../pages/tasks/reading-column";
import { desktopSidebarCollapsed } from "./appearance-preferences";
import { link, workspaceLocation } from "../navigation/location";
import { sectionsOf } from "../navigation/routes";
import { PhoneNavigation } from "../navigation/phone-tabs";
import { DesktopSidebar } from "../navigation/sidebar";
import { TabletRail } from "../navigation/tablet-rail";
import { Attention } from "../services/attention";
import { inboxTrail } from "../services/inbox-trail";
import { Conversation } from "../pages/chat/conversation";
import { GlobalLeaderHome } from "../pages/chat/global-leader-home";
import { ConversationEmpty } from "../pages/chat/conversation-empty";
import { Pending } from "../pages/chat/pending";
import { ReconnectingBanner } from "../pages/connection/reconnecting-banner";
import { More } from "../pages/more";
import {
  lastChatAgent,
  rememberChatAgent,
} from "../pages/chat/last-chat-agent";
import { directChatArgs, planDirectChat } from "../pages/chat/start-chat";
import { handDraft } from "../pages/chat/composer-draft";
import { ProjectMainChat } from "../pages/chat/project-main";
import { TopicDirectoriesDialog } from "../pages/chat/topic-directories";
import { Onboard } from "../pages/onboarding";
import { PhoneHostSetup } from "../pages/onboarding/phone-host-setup";
import { Projects } from "../pages/projects/projects";
import { AgentEditor } from "../pages/settings/agents/editor";
import { Settings } from "../pages/settings/settings";
import { NewTask } from "../pages/tasks/new-task";
import { TaskDetail } from "../pages/tasks/task-detail";
import {
  TaskWorkspace,
  taskPaneListWidth,
} from "../pages/tasks/task-workspace";
import { openAgentChat } from "../pages/templates/agent-chat";
import { TemplateGallery } from "../pages/templates/gallery";
import { requestedTemplate } from "../pages/templates/link";
import { uiText, useText } from "../i18n";
import { useFeatures } from "../services/features";
import { machineRefusalText } from "../services/machine-refusal";
import { problemText } from "../services/problem-text";
import { rememberLeader } from "../services/leader";
import { follow, useHost } from "../services/host";
import { dismissTop, topDismissable } from "../ui/behaviors";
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
  onConnect: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const skin = Skin();
  const windowTitle = signal<string>(PRODUCT);
  // All skins share the workspace caption outside the phone layout.
  const framed = (): boolean =>
    props.layout !== "phone" && needsWindowCaption(skin(), win);
  // The float is positioned against this view, the whole window. The caption's
  // trailing slot is only the space beside the title, so mounting the line
  // there puts it on the right and cuts it to the bar. Classic skins keep it
  // in the bar, as a control.
  const islandInCaption = (): boolean => framed() && classic(skin());
  const win = useDesktopFrame();
  const chatCaption = signal<(() => JSX.Element) | undefined>(undefined);
  const start = workspaceLocation();
  const page = signal<Page>(
    start.page === "settings" || start.page === "onboard" ? "chat" : start.page,
  );
  /**
   * A project's main chat that is open before it has a chat (the Leader version): the project's
   * id, and `conversation` is empty meanwhile. The address says it as `project:<id>`.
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
  const collapsed = signal(false);
  const settings = signal<SettingsSection | undefined>(
    start.page === "settings"
      ? start.update
        ? "Update"
        : "Agents"
      : undefined,
  );
  // swapIn reads the layout while mounting the workspace. Only a breakpoint
  // change should remount it and reset the current settings section.
  const layout = computed(() => props.layout);
  const desktopSettings = (): boolean => layout() === "desktop" && !!settings();
  // Classic chat uses one sidebar instead of a rail plus a separate chat
  // list: the project tree stays the classic windows' own. Keep the tablet
  // drawer and other pages' tablet navigation.
  const explorer = (): boolean =>
    framed() &&
    classic(skin()) &&
    (props.layout === "desktop" || (page() === "chat" && !settings()));
  const sidebar = (): boolean => props.layout === "desktop" || explorer();
  const narrowTree = (): boolean =>
    explorer() && windowSize().width < sizes.wideListAt;
  const narrowCollapsed = signal(true);
  /** A tablet's group list folded away, so the conversation takes the width. */
  const listFolded = signal(false);
  const listHidden = (): boolean =>
    props.layout === "tablet" && !explorer() && listFolded();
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
  const desktopRail = (): boolean =>
    sidebar() && (narrowTree() ? narrowCollapsed() : collapsed());
  const leftColumnWidth = (): number => {
    if (sidebar()) {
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
  const toggleSidebar = (): void =>
    (narrowTree() ? narrowCollapsed : collapsed).set(!desktopRail());
  const narrowChat = (): boolean =>
    props.layout === "desktop" &&
    desktopRail() &&
    props.chatWidth === "standard";
  effect(() => {
    desktopSidebarCollapsed.set(props.layout === "desktop" && desktopRail());
  });
  const conversationWidth = (): number | undefined =>
    chatColumnCap(props.chatWidth, narrowChat());
  const task = signal("");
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
  /** The pages that draw a task beside its own list (`TaskWorkspace`): a task opened there stays in
   * it, and the page does the moving itself. */
  const ownTasks = (): boolean => page() === "tasks" || page() === "projects";
  /** A task changed in the layer it opened in: it comes in over the page under it, or another
   * takes its place. On a page that owns its tasks the page itself does the same. */
  const taskLayer = (): boolean => phone() && !ownTasks();
  const taskBackStack: string[] = [];
  /** The chat to return to after the task and any related tasks are closed. */
  const taskChat = signal("");
  /** Whether the inbox's own list is on the page: every layout but a desktop sidebar that is
   * expanded, whose section keeps the rows in view wherever the page has gone. A tablet keeps
   * that list beside the open task, so it counts too. */
  const inboxOnPage = (): boolean => props.layout !== "desktop" || collapsed();
  /** The tasks page in place of the page that is up. The page is set here rather than by
   * `navigate`, which closes the open task and clears the inbox trail first. */
  function showTasksPage(): void {
    settings.set(undefined);
    settingsPush.settle();
    chatPush.settle();
    page.set("tasks");
    mobileOpen.set(false);
    link("tasks");
  }
  /** A row of the inbox opens the task page the task list already uses. On a tablet the inbox
   * list stays beside that page, with the row marked. Elsewhere the tasks page replaces the one
   * that was up: covering it with another copy read as a separate page. */
  function openOnTaskPage(id: string): void {
    if (!id) {
      return;
    }
    if (features.tasks() && props.layout === "tablet") {
      settings.set(undefined);
      settingsPush.settle();
      chatPush.settle();
      page.set("pending");
      mobileOpen.set(false);
      link("pending");
    } else if (features.tasks()) {
      showTasksPage();
    }
    openTask(id);
  }
  /** A transcript link uses the task list's page on every layout, including tablet. */
  function openChatTask(id: string): void {
    if (!features.tasks() || host.state().missing[`tasks.${id}`]) {
      showToast({ title: uiText("taskUnavailable"), tone: "red" });
      return;
    }
    showTasksPage();
    openTask(id);
  }
  function openTask(id: string): void {
    taskChat.set("");
    // A task opened while the inbox page is up goes to the task page, whatever opened it (one of
    // its rows, the palette, a banner): the page the task list uses, not a layer over the inbox.
    // A tablet is the exception: the list stays beside the task.
    if (
      id &&
      page() === "pending" &&
      features.tasks() &&
      props.layout !== "tablet"
    ) {
      showTasksPage();
    }
    if (!id || !(inboxTrail() ?? []).includes(id)) {
      inboxTrail.set(null);
    }
    taskBackStack.length = 0;
    const was = task();
    task.set(id);
    if (!id || !taskLayer()) {
      taskPush.settle();
    } else if (!was) {
      void taskPush.enter();
    } else if (was !== id) {
      taskPush.swap("end");
    }
  }
  function openRelatedTask(id: string): void {
    if (!(inboxTrail() ?? []).includes(id)) {
      inboxTrail.set(null);
    }
    if (id === task()) {
      return;
    }
    if (task()) {
      taskBackStack.push(task());
    }
    task.set(id);
    if (taskLayer()) {
      taskPush.swap("end");
    }
  }
  function closeTask(): void {
    const was = task();
    const next = taskBackStack.pop() ?? "";
    if (!next && taskChat()) {
      if (isPendingMainChat(taskChat())) {
        openProject(pendingProjectId(taskChat()));
      } else {
        open(taskChat());
      }
      return;
    }
    // A task opened from the inbox, closed on the page that keeps its own tasks, goes back to the
    // inbox when the inbox's list is the page's, as closing one did when it opened over the list.
    // A tablet never left that list: closing just clears the task beside it.
    const toInbox =
      !next &&
      ownTasks() &&
      (inboxTrail() ?? []).includes(was) &&
      inboxOnPage();
    task.set(next);
    if (toInbox) {
      navigate("pending");
      return;
    }
    if (!taskLayer()) {
      return;
    }
    if (next) {
      taskPush.swap("start");
    } else if (was) {
      leavingTask = was;
      void taskPush.leave();
    }
  }
  /** The page that owned the open task is left (a project's page): no task stays open after it,
   * and none of the related ones under it is gone back to. */
  function leaveTasks(): void {
    openTask("");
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
      }
    | undefined
  >(undefined);
  const startingChat = signal(false);
  /** Opens the agent creator on a machine; `onCreated` goes on with the agent it made. */
  function createAgent(
    machineId: string | undefined,
    onCreated: (agent: AgentView) => void,
  ): void {
    if (agentCreator()) {
      return;
    }
    agentCreator.set({ machineId, onCreated });
  }
  const primaryMachineId = (): string | undefined =>
    host.list<MachineView>("machines").find((one) => one.kind === "primary")
      ?.id;
  function directInput(
    projectId?: string,
  ):
    | { kind: "wait" }
    | { kind: "create"; agentId: string }
    | { kind: "need-agent"; machineId: string | undefined } {
    const project = projectId
      ? host.projects().find((entry) => entry.id === projectId)
      : undefined;
    const known = (name: string): boolean =>
      host.state().targets[name] !== undefined ||
      Boolean(host.state().missing[name]);
    const machinesKnown =
      host.state().ops.length > 0 && !host.can("machines.rename")
        ? true
        : known("machines");
    return planDirectChat({
      agents: host.people(),
      rememberedId: lastChatAgent(),
      projectMachineId: project?.machineId,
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
      const created = await host.call<ConversationResults["create"]>(
        "conversations",
        "create",
        directChatArgs(agentId, projectId),
      );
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
  const pendingProject = signal<string | undefined>(undefined);
  function openDirectChat(projectId?: string): void {
    if (startingChat() || agentCreator()) {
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
      createAgent(plan.machineId, (agent) => beginDirect(agent.id, projectId));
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
        createAgent(plan.machineId, (agent) =>
          beginDirect(agent.id, projectId),
        );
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
  const topicFolders = signal<{ project?: string; topic?: string } | undefined>(
    undefined,
  );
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
    const stillHere = (): boolean =>
      request === openingContact &&
      currentLocation().every((part, index) => part === from[index]);
    try {
      const result = await host.call("conversations", "openProjectChat", {
        projectId,
        agentId,
      });
      if (!stillHere()) {
        return;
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
    if (hasProjectChats(host)) {
      return openProject(projectId);
    }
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
    startingTopic.set(true);
    try {
      const created = await host.call<ConversationResults["create"]>(
        "conversations",
        "create",
        {
          projectId,
          directoryIds: project.directories?.length
            ? [project.directories[0].id]
            : undefined,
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
   * New chat: a free chat with the default agent, or (with a project) a topic of it. On an
   * older host a project's "+" makes a chat with the default agent in it, as it did: a chat
   * there needs a steward to answer.
   */
  function createChat(projectId?: string): void {
    if (singleLeader(host)) {
      if (projectId) {
        return openProject(projectId);
      }
      openDirectChat();
      return;
    }
    if (projectId && hasLeader(host)) {
      void newTopic(projectId);
    } else {
      openDirectChat(projectId);
    }
  }
  /**
   * A project's name pressed: its main chat opens. Where the project has none yet (this host's
   * version), the chat page opens on the Leader with the composer, and nothing is made until the
   * first message; on an older host the project's page opens.
   */
  function openProject(projectId: string): void {
    openingContact++;
    if (!hasLeader(host)) {
      manage({ id: projectId, n: Date.now() });
      return;
    }
    const project = host.projects().find((entry) => entry.id === projectId);
    if (!project) {
      return;
    }
    const main = mainChatIdOf(project, host.conversations());
    if (main) {
      open(main);
      return;
    }
    openTask("");
    page.set("chat");
    if (narrowTree()) {
      narrowCollapsed.set(true);
    }
    projectChat.set(projectId);
    conversation.set("");
    showConversation(true);
    link("chat", `project:${projectId}`);
  }
  /** A project's page, opened from wherever its settings are asked for. */
  const managed = signal<{ id: string; n: number } | undefined>(undefined);
  function manage(request: { id: string; n: number }): void {
    openTask("");
    settings.set(undefined);
    settingsPush.settle();
    chatPush.settle();
    page.set("projects");
    mobileOpen.set(false);
    link("projects");
    managed.set(request);
  }
  /** The template gallery, open on a template id ("" for none in particular). */
  const templateGallery = signal<string | undefined>(undefined);
  // A template link (`eta://template?id=…`, `?template=…`) opens the gallery on it.
  effect(() => {
    const id = requestedTemplate();
    if (!id) {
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
  keymap.bind("mod+k", () => palette.set(true), { when: "always" });
  // Plain F6 for the app, with `mod` for a browser whose toolbar takes the plain one.
  keymap.bind({
    f6: () => areas.next(),
    "shift+f6": () => areas.next(true),
    "mod+f6": () => areas.next(),
    "mod+shift+f6": () => areas.next(true),
  });
  const hasGlobalHome = (): boolean =>
    host.can("conversations.ensureGlobalLeader");
  const globalLeader = (): GlobalLeaderView | null | undefined =>
    host.section<GlobalLeaderView | null>("conversations", "globalLeader");
  function openGlobalLeader(): void {
    open(globalLeader()?.conversationId ?? "");
  }
  const createChatLabel = (): string =>
    singleLeader(host) ? uiText("newFreeChat") : text("newGroup");
  /** What the palette runs: the pages the host has, settings, and a new chat.
   * Inbox is one of those pages (`sectionsOf`), not a second command beside it. */
  const paletteCommands = (): PaletteCommand[] => {
    const out: PaletteCommand[] = [];
    for (const [target, name, icon] of sectionsOf(features)) {
      out.push({
        id: `page:${target}`,
        label: text(name),
        icon,
        run: () => navigate(target),
      });
    }
    out.push({
      id: "settings",
      label: text("settings"),
      icon: "settings",
      run: () => showSettings(),
    });
    const door = globalLeader();
    if (hasGlobalHome() || door) {
      out.push({
        id: "global-leader",
        label: hasGlobalHome()
          ? uiText("globalLeader")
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
      run: () => createChat(),
    });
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
    !host.people().length &&
    !host.conversations().some((item) => item.kind === "group");
  // Only what the host has is followed (`services/features`): a target it lacks is not asked for.
  const features = useFeatures();
  const text = useText();
  follow(() => "agents");
  follow(() => "conversations");
  follow(() => "projects");
  // The machines too, where the host has them: a refusal of what was asked of another machine is
  // said with their names, wherever it comes from.
  follow(() => "machines");
  follow(() => (features.pending() ? "inbox" : undefined));
  follow(() => (features.tasks() ? "tasks" : undefined));
  follow(() => (host.can("sshHosts.add") ? "sshHosts" : undefined));
  if (platform.os === "web") {
    cleanup(
      UrlScheme.on("change", () => {
        const next = workspaceLocation();
        if (taskChat() && next.page !== "tasks") openTask("");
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
  /**
   * The main chat a project's page waited for exists, made here or from another window: that page
   * gives way to the chat. Only the page moves: where it is what is shown the chat takes its
   * place (the address with it); on another page, under the settings, or over the list on a
   * phone, the chat is only the one the chat column shows when the person comes back to it. A
   * task, another page and another chat stay as they are (§4: explicit navigation is not
   * swallowed by the main chat).
   */
  function mainChatMade(projectId: string, made: string): void {
    if (projectChat() !== projectId) {
      return;
    }
    projectChat.set("");
    conversation.set(made);
    if (page() === "chat" && (!phone() || mobileOpen())) {
      link("chat", made);
    }
  }
  function open(id: string): void {
    openingContact++;
    openTask("");
    settings.set(undefined);
    settingsPush.settle();
    page.set("chat");
    if (narrowTree()) {
      narrowCollapsed.set(true);
    }
    if (conversation() && conversation() !== id) {
      previous.push(conversation());
    }
    projectChat.set("");
    conversation.set(id);
    showConversation(true);
    link("chat", id);
  }
  function back(): void {
    showConversation(false);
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
    if (id) {
      open(id);
    }
  }
  function navigate(next: Page): void {
    // Desktop settings cover the task. Back should return to it.
    if (next !== "settings" || props.layout !== "desktop") {
      openTask("");
    }
    if (next === "settings") {
      showSettings();
      return;
    }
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
   * An agent made from a project's chat (where there was nobody to choose a Leader from): it
   * becomes that project's Leader, and the one the next project opens with.
   */
  const makeLeader = (
    projectId: string | undefined,
    agent: AgentView,
  ): void => {
    if (!projectId) {
      return;
    }
    void host
      .call("projects", "setLeader", { projectId, agentId: agent.id })
      .then(() => rememberLeader(host, agent))
      .catch((problem: unknown) => {
        showToast({
          title: uiText("leaderChangeFailed"),
          body: problemText(problem, host.names),
          tone: "red",
        });
      });
  };
  /** The agent creator, for a project's chat whose machine has no agent to be its Leader. */
  const createLeaderAgent = (machineId: string | undefined): void =>
    createAgent(machineId, (agent) =>
      makeLeader(
        projectChat() || host.conversation(conversation())?.projectId,
        agent,
      ),
    );
  const toProjectSettings = (id: string): void => manage({ id, n: Date.now() });
  function leaveUnavailableChat(): void {
    const next = host
      .conversations()
      .find(
        (item) =>
          item.kind === "group" &&
          !item.archived &&
          item.id !== activeId() &&
          !host.state().missing[`conversations.${item.id}`],
      );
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
    let back: string | undefined;
    while (back === undefined && previous.length) {
      const other = previous.pop()!;
      if (other !== id && live(other)) {
        back = other;
      }
    }
    if (back && !phone()) {
      open(back);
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
  effect(() => {
    if (
      !checkedSetup &&
      host.state().targets.conversations &&
      host.state().targets.agents &&
      host.state().status === "open"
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
    const from = host.address()?.origin;
    if (host.state().targets.projects && host.state().targets.conversations) {
      for (const project of host.projects()) {
        const made = mainChatIdOf(project, all);
        if (!made || !from || handed.has(made)) {
          continue;
        }
        handed.add(made);
        void handDraft(from, pendingMainChat(project.id), made);
      }
    }
    if (
      pending &&
      host.state().ops.length > 0 &&
      host.state().targets.projects &&
      !hasLeader(host)
    ) {
      // An older host has no main chat before a chat is: the address that asks for one opens the
      // project's page instead, and says what is missing.
      showToast({ title: uiText("upgradeForLeader"), tone: "warning" });
      manage({ id: pending, n: Date.now() });
    } else if (pending && host.state().targets.projects) {
      const project = host.projects().find((entry) => entry.id === pending);
      const made = project && mainChatIdOf(project, all);
      if (made) {
        mainChatMade(pending, made);
      } else if (!project || project.archived) {
        projectChat.set("");
        if (phone()) {
          showConversation(false);
        } else if (!conversation()) {
          link("chat");
        }
      }
    }
    if (
      conversation() &&
      host.state().targets.conversations &&
      !all.some((item) => item.id === conversation()) &&
      // Archived summaries are only subscribed while the archive is expanded.
      !host
        .projects()
        .some((item) => item.mainConversationId === conversation())
    ) {
      const next = phone()
        ? undefined
        : all.find(
            (item) =>
              item.kind === "group" &&
              !item.archived &&
              !host.state().missing[`conversations.${item.id}`],
          );
      conversation.set(next?.id ?? "");
      if (phone()) {
        showConversation(false);
      }
      if (!settings() && page() === "chat") {
        link("chat", next?.id || undefined);
      }
    }
    if (conversation() || projectChat()) {
      return;
    }
    if (hasGlobalHome()) {
      // Stay on the requested chat or project if creation finishes after navigation.
      const id = globalLeader()?.conversationId;
      if (id && all.some((item) => item.id === id)) {
        conversation.set(id);
      }
    } else if (!phone() && host.state().targets.conversations) {
      const first = all.find(
        (item) =>
          item.kind === "group" &&
          !item.archived &&
          !host.state().missing[`conversations.${item.id}`],
      );
      if (first) {
        conversation.set(first.id);
      }
    }
  });
  /** The project whose main chat is open before it has a chat, while the host lists that project
   * (one the address names and the host has not is nothing, until the effect above sends the
   * page elsewhere). */
  const pendingPage = () => {
    const id = projectChat();
    return id
      ? (host.projects().find((entry) => entry.id === id) ?? undefined)
      : undefined;
  };
  // In a phone chat, give the unread line space under the header so it never covers a
  // project notice, the first message, or the button for choosing a Leader.
  const viewingChat = (): boolean =>
    hasLeader(host) &&
    page() === "chat" &&
    !settings() &&
    (!phone() || mobileOpen());
  const listStatus = (): boolean =>
    phone() &&
    page() === "chat" &&
    !settings() &&
    !mobileOpen() &&
    hasProjectChats(host);
  const inlineStatus = (): boolean =>
    listStatus() ||
    (phone() && viewingChat() && Boolean(pendingPage() || conversation()));
  const chat = (): JSX.Element => (
    <If
      when={pendingPage()}
      else={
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
                  onCreate={() => createChat()}
                  onExpandList={listHidden() ? toggleList : undefined}
                  attachExpandList={attachListToggle}
                />
              }
            >
              <GlobalLeaderHome
                layout={props.layout}
                onBack={phone() ? back : undefined}
                onExpandList={listHidden() ? toggleList : undefined}
                attachExpandList={attachListToggle}
                onCreateAgent={(choose) =>
                  createAgent(primaryMachineId(), (agent) => choose(agent.id))
                }
              />
            </If>
          }
        >
          <Each of={[shownChat()]}>
            {(id) => (
              <Conversation
                id={id()}
                caption={explorer() ? chatCaption : undefined}
                onReadDraft={() => mobileOpen.set(true)}
                captain={false}
                layout={props.layout}
                onExpandList={listHidden() ? toggleList : undefined}
                attachExpandList={attachListToggle}
                onPending={() => navigate("pending")}
                onTask={openTask}
                onTaskPage={page() === "chat" ? openChatTask : undefined}
                onAccessLost={leaveUnavailableChat}
                onRelatedTask={openRelatedTask}
                contentWidth={conversationWidth()}
                alignComposer={narrowChat()}
                rail={props.chatRail}
                taskId={task()}
                onCloseTask={closeTask}
                phoneStatus={inlineStatus() ? status : undefined}
                onBack={phone() && page() === "chat" ? back : undefined}
                onManageProject={toProjectSettings}
                onCreateAgent={createLeaderAgent}
              />
            )}
          </Each>
        </If>
      }
    >
      {(project) => (
        <Each of={[project()]} key={(item) => item.id}>
          {(current) => {
            const projectId = current().id;
            return (
              <ProjectMainChat
                project={current()}
                layout={props.layout}
                onGlobalLeader={openGlobalLeader}
                onCreated={(made) => mainChatMade(projectId, made)}
                onTask={openChatTask}
                onManageProject={toProjectSettings}
                onCreateAgent={createLeaderAgent}
                phoneStatus={inlineStatus() ? status : undefined}
                onBack={phone() && page() === "chat" ? back : undefined}
                onExpandList={listHidden() ? toggleList : undefined}
                attachExpandList={attachListToggle}
                contentWidth={conversationWidth()}
                alignComposer={narrowChat()}
              />
            );
          }}
        </Each>
      )}
    </If>
  );
  const status = (): JSX.Element => (
    <Island
      phone={phone()}
      inline={inlineStatus()}
      conversations={() => {
        const chats = host.conversations();
        // Keep unread counts intact. The open chat already has its own unread marker.
        const visible = viewingChat() && !pendingPage() ? conversation() : "";
        return visible ? chats.filter((chat) => chat.id !== visible) : chats;
      }}
      inbox={() => host.list<InboxItemView>("inbox", "items")}
      onOpenConversation={open}
      onOpenTask={openTask}
      onOpenInbox={() => navigate("pending")}
    />
  );
  const workspace = (): JSX.Element => {
    swapIn(`${page()}|${conversation()}|${task()}`);
    return (
      <FocusAreas.Provider value={areas}>
        <WindowChrome.Provider value={chrome}>
          <View
            style={{ ...grow, ...(framed() ? windowEdge(skin(), c()) : {}) }}
          >
            <If when={framed() && desktopSettings()}>
              <WindowCaption workspace win={win} title={PRODUCT} />
            </If>
            <If when={framed() && !desktopSettings()}>
              <WindowCaption
                workspace
                win={win}
                title={windowTitle()}
                // The expanded sidebar already draws the portrait and the name.
                wordmark={classic(skin()) || !sidebar() || desktopRail()}
                collapsed={desktopRail()}
                onToggleSidebar={explorer() ? toggleSidebar : undefined}
                createLabel={createChatLabel()}
                onCreate={explorer() ? (): void => createChat() : undefined}
                onSearch={
                  classic(skin()) ? (): void => palette.set(true) : undefined
                }
                onAppearance={
                  classic(skin())
                    ? (): void => showSettings("Appearance")
                    : undefined
                }
              >
                <If when={chatCaption()}>{(render) => render()()}</If>
                <If when={islandInCaption()}>{status()}</If>
              </WindowCaption>
            </If>
            <If
              when={
                host.disconnected() &&
                (!phone() ||
                  !(page() === "chat" && mobileOpen() && conversation()))
              }
            >
              <ReconnectingBanner phone={phone()} onConnect={props.onConnect} />
            </If>
            {/* Keep the current page and its draft mounted for Back. */}
            <View
              accessibilityElementsHidden={desktopSettings()}
              style={{
                ...row,
                ...grow,
                alignItems: "stretch",
                display: desktopSettings() ? "none" : "flex",
              }}
            >
              <If when={sidebar()}>
                <DesktopSidebar
                  page={desktopRail() && settings() ? "settings" : page()}
                  onNavigate={navigate}
                  // A group reads as current only while its conversation is open.
                  selected={
                    page() === "chat" && !settings() ? conversation() : ""
                  }
                  onConversation={open}
                  onOpenContact={openContact}
                  onGlobalLeader={openGlobalLeader}
                  onOpenTask={openChatTask}
                  onCreate={createChat}
                  onArchived={leaveArchived}
                  onPalette={() => palette.set(true)}
                  project={
                    page() === "chat" && !settings() ? projectChat() : ""
                  }
                  onOpenProject={openProject}
                  onManageProject={(id) => manage({ id, n: Date.now() })}
                  onTopicDirectories={(id) => topicFolders.set({ topic: id })}
                  collapsed={desktopRail()}
                  fixedWidth={narrowTree() ? narrowListWidth : undefined}
                  onToggle={toggleSidebar}
                  taskId={task()}
                  onOpenInboxTask={openOnTaskPage}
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
                  props.layout === "tablet" && !!settings()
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
                    props.layout === "tablet" && settings() ? "none" : "flex",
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
                    onOpenTask={openChatTask}
                    onCreate={createChat}
                    onArchived={leaveArchived}
                    onPalette={() => palette.set(true)}
                    project={page() === "chat" ? projectChat() : ""}
                    onOpenProject={openProject}
                    onManageProject={(id) => manage({ id, n: Date.now() })}
                    onTopicDirectories={(id) => topicFolders.set({ topic: id })}
                    onFold={props.layout === "tablet" ? toggleList : undefined}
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
                      props.layout === "tablet" && !sidebar() && !listHidden()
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
                          pointerEvents: chatPush.leaving() ? "none" : "auto",
                        }}
                      >
                        {chat()}
                      </View>
                    </If>
                  </WindowChrome.Provider>
                </If>
                <If when={page() === "tasks"}>
                  <TaskWorkspace
                    layout={props.layout}
                    fromChat={!!taskChat()}
                    taskId={task()}
                    onOpen={openTask}
                    onRelatedTask={openRelatedTask}
                    onClose={closeTask}
                    onCreate={() => newTask.set(true)}
                  />
                </If>
                <If when={page() === "projects"}>
                  <Projects
                    layout={props.layout}
                    taskId={task()}
                    openProject={managed()}
                    onOpenConversation={open}
                    onOpenProject={openProject}
                    onOpenContact={openContact}
                    onNewTopic={newTopic}
                    onCreateAgent={(machineId, made) =>
                      createAgent(machineId, (agent) => {
                        // An agent made where a new project had nobody to be its Leader: the
                        // form's picker lists it as soon as it exists, and remembers it. One made
                        // from a project's own settings is that project's Leader (`made`).
                        rememberLeader(host, agent);
                        made?.(agent);
                      })
                    }
                    onOpenTask={openTask}
                    onRelatedTask={openRelatedTask}
                    onCloseTask={closeTask}
                    onLeaveTasks={leaveTasks}
                    onCreateTask={(projectId) => {
                      newTaskProject.set(projectId);
                      newTask.set(true);
                    }}
                  />
                </If>
                <If when={page() === "pending"}>
                  <View
                    style={{
                      ...row,
                      ...grow,
                      alignItems: "stretch",
                      backgroundColor: c().canvas,
                    }}
                  >
                    <View
                      style={
                        props.layout === "tablet" && task() && features.tasks()
                          ? {
                              width: taskPaneListWidth,
                              flexShrink: 0,
                              borderRightWidth: 1,
                              borderColor: c().border,
                            }
                          : grow
                      }
                    >
                      <Pending
                        layout={props.layout}
                        taskId={task()}
                        listInSidebar={
                          props.layout === "desktop" && !collapsed()
                        }
                        onTask={openOnTaskPage}
                        onConversation={open}
                      />
                    </View>
                    <If
                      when={
                        props.layout === "tablet" &&
                        !!task() &&
                        features.tasks()
                      }
                    >
                      <WindowChrome.Provider value={paneChrome}>
                        <TaskDetail
                          id={task()}
                          layout="tablet"
                          onClose={closeTask}
                          onTask={openRelatedTask}
                        />
                      </WindowChrome.Provider>
                    </If>
                  </View>
                </If>
                <If when={page() === "more"}>
                  <More
                    layout={props.layout}
                    onSettings={() => showSettings()}
                  />
                </If>
              </View>
            </View>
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
                      top: framed() ? captionHeight(skin()) : 0,
                      bottom: phoneTabs() ? sizes.phoneNav : 0,
                    }}
                  >
                    <Settings
                      onConversation={(id) => {
                        closeSettings(section());
                        open(id);
                      }}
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
                        navigate("tasks");
                        openTask(id);
                      }}
                      onConnect={props.onConnect}
                      onClose={() => closeSettings(section())}
                      onTemplates={() => {
                        closeSettings(section());
                        templateGallery.set("");
                      }}
                    />
                  </View>
                );
              }}
            </If>
            <If when={agentCreator()}>
              {(pending) => (
                <AgentEditor
                  phone={phone()}
                  tablet={props.layout === "tablet"}
                  machineId={pending().machineId}
                  onClose={() => agentCreator.set(undefined)}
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
                initialId={templateGallery() || undefined}
                onClose={() => templateGallery.set(undefined)}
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
                const topic = () => host.conversation(asked().topic ?? "");
                const found = () =>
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
                        onClose={() => topicFolders.set(undefined)}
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
                !ownTasks() &&
                // A tablet draws the task beside the inbox list. A phone, and a
                // desktop still on the inbox, draws it over the page under it.
                (phone() || page() === "pending") &&
                !(props.layout === "tablet" && features.tasks())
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
            <If
              when={!desktopSettings() && !islandInCaption() && !inlineStatus()}
            >
              {status()}
            </If>
            <If when={framed() && !nativeWindowControls ? win : undefined}>
              {(native) => <WindowResizeEdges win={native()} />}
            </If>
            <Attention
              onTitle={windowTitle.set}
              onOpenConversation={open}
              onOpenTask={openTask}
            />
            <CommandPalette
              open={palette()}
              phone={phone()}
              onClose={() => palette.set(false)}
              groups={() => {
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
                      !hasGlobalHome() ||
                      one.id !== globalLeader()?.conversationId,
                  )
                  .map((one) => ({
                    id: one.id,
                    name: projectChatTitle(host, one),
                    projects: projectsOf(one).map((id) => names.get(id) ?? ""),
                    unread: one.archived ? 0 : one.unread,
                  }));
              }}
              tasks={() => host.tasks()}
              commands={paletteCommands}
              onGroup={open}
              onTask={openTask}
            />
          </View>
        </WindowChrome.Provider>
      </FocusAreas.Provider>
    );
  };
  return (
    <If when={waitingForHost()} else={workspace()}>
      <PhoneHostSetup
        noModel={!models().length}
        hostName={host.address()?.origin}
      />
    </If>
  );
}

import type {
  AgentView,
  CaptainResults,
  ConversationResults,
  InboxItemView,
  MachineView,
  ProvidersView,
} from "@eta/client-contracts";
import type { JSX, ViewRef } from "nsh";
import type { PaletteCommand } from "../components/command-palette";
import type { Layout } from "../components";
import type { MotionFrom } from "../components/motion";
import type { PaletteId } from "../components/palettes";
import type { Page } from "../navigation/routes";
import type { ChatWidth, Theme } from "../pages/settings/appearance";
import type { SettingsSection } from "../pages/settings/overview";
import {
  cleanup,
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
import {
  Skin,
  captionHeight,
  classic,
  windowEdge,
} from "../components/window-style";
import { WindowCaption } from "../ui/window-caption";
import { useDesktopFrame, WindowResizeEdges } from "../ui/desktop-frame";
import { PRODUCT } from "../product";
import { Island } from "../components/island";
import { showToast } from "../components/toast";
import { CommandPalette } from "../components/command-palette";
import { useModels } from "../components/model-select";
import { fade, fadeIn, motion, passing, pushed } from "../components/motion";
import { ChatList } from "../navigation/chat-list";
import {
  chatListTab,
  setChatListTab,
  type ChatListKind,
} from "../navigation/chat-list-tab";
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
import { ConversationEmpty } from "../pages/chat/conversation-empty";
import { Pending } from "../pages/chat/pending";
import { ReconnectingBanner } from "../pages/connection/reconnecting-banner";
import { More } from "../pages/more";
import {
  lastChatAgent,
  rememberChatAgent,
} from "../pages/chat/last-chat-agent";
import { directChatArgs, planDirectChat } from "../pages/chat/start-chat";
import { NewGroup } from "../pages/new-group";
import { Onboard } from "../pages/onboarding";
import { PhoneHostSetup } from "../pages/onboarding/phone-host-setup";
import { Plugins } from "../pages/plugins/plugins";
import { Projects } from "../pages/projects/projects";
import { PullRequests } from "../pages/pull-requests";
import { Routines } from "../pages/routines/routines";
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
}) {
  const host = useHost();
  const c = colors();
  const skin = Skin();
  const windowTitle = signal<string>(PRODUCT);
  // The desktop window is the app's own: the system frame comes off once and never goes back
  // (restoring it at runtime aborts the AppKit process, 2026-12-14), and the caption the app
  // draws instead (`ui/window-caption.tsx`) is drawn in every skin, not only the classic ones.
  // A phone draws none of it.
  const framed = () => props.layout !== "phone";
  // The float is positioned against this view, the whole window. The caption's
  // trailing slot is only the space beside the title, so mounting the line
  // there puts it on the right and cuts it to the bar. Classic skins keep it
  // in the bar, as a control.
  const islandInCaption = () => framed() && classic(skin());
  const win = useDesktopFrame();
  const chatCaption = signal<(() => JSX.Element) | undefined>(undefined);
  const start = workspaceLocation();
  const page = signal<Page>(
    start.page === "settings" || start.page === "onboard" ? "chat" : start.page,
  );
  const conversation = signal(start.conversation);
  const captain = signal("");
  const mobileOpen = signal(Boolean(start.conversation));
  const collapsed = signal(false);
  const settings = signal<SettingsSection | undefined>(
    start.page === "settings"
      ? start.update
        ? "Update"
        : "Agents"
      : undefined,
  );
  // Classic chat uses one sidebar instead of a rail plus a separate chat
  // list: the project tree stays the classic windows' own. Keep the tablet
  // drawer and other pages' tablet navigation.
  const explorer = () =>
    framed() &&
    classic(skin()) &&
    (props.layout === "desktop" ||
      ((page() === "chat" || page() === "captain") && !settings()));
  const sidebar = () => props.layout === "desktop" || explorer();
  const narrowTree = () => explorer() && windowSize().width < sizes.wideListAt;
  const narrowCollapsed = signal(true);
  /** A tablet's group list folded away, so the conversation takes the width. */
  const listFolded = signal(false);
  const listHidden = () =>
    props.layout === "tablet" && !explorer() && listFolded();
  // The button that folds the list and the one that brings it back are two views: the one pressed
  // is gone once the list changes, so the other takes the focus, as the desktop toggle does.
  let focusListToggle = false;
  function toggleList() {
    focusListToggle = true;
    listFolded.set(!listFolded());
  }
  function attachListToggle(node: ViewRef | null) {
    if (!node || !focusListToggle) return;
    focusListToggle = false;
    node.focus();
  }
  const desktopRail = () =>
    sidebar() && (narrowTree() ? narrowCollapsed() : collapsed());
  const toggleSidebar = () =>
    (narrowTree() ? narrowCollapsed : collapsed).set(!desktopRail());
  const narrowChat = () =>
    props.layout === "desktop" &&
    desktopRail() &&
    props.chatWidth === "standard";
  effect(() => {
    desktopSidebarCollapsed.set(props.layout === "desktop" && desktopRail());
  });
  const conversationWidth = () => chatColumnCap(props.chatWidth, narrowChat());
  const routineId = signal("");
  const task = signal("");
  const phone = () => props.layout === "phone";
  // On a phone a page pushed in (a conversation over the chat list, a task, Settings) comes in
  // over the page it opened from and goes back off it: both are drawn while it moves. A page of
  // More or Routines, which takes the place of the one before, fades in from the trailing edge,
  // and the one before, coming back, from the leading edge. Tab changes and the larger layouts
  // change at once, as before.
  const pane = passing();
  function step(from: MotionFrom) {
    if (phone()) void pane.play(fadeIn(from, motion.pageIn), true);
  }
  /**
   * On a desktop or a tablet the page, the chat or the task taking the place of another fades
   * in where it lands (`motion.pageSwap`); the one before is gone at once, so nothing of it
   * plays out and nothing waits for it. The first one to show is simply there.
   */
  let swappedFor: string | undefined;
  function swapIn(of: string) {
    if (phone() || of === swappedFor) return;
    const first = swappedFor === undefined;
    swappedFor = of;
    if (!first) void pane.play(fade(1, motion.pageSwap), true);
  }
  const chatPush = pushed();
  const taskPush = pushed();
  const settingsPush = pushed();
  /** The task going back off the page it opened from, drawn while it goes. */
  let leavingTask = "";
  /** The pages that draw a task beside its own list (`TaskWorkspace`): a task opened there stays in
   * it, and the page does the moving itself. */
  const ownTasks = () => page() === "tasks" || page() === "projects";
  /** A task changed in the layer it opened in: it comes in over the page under it, or another
   * takes its place. On a page that owns its tasks the page itself does the same. */
  const taskLayer = () => phone() && !ownTasks();
  const taskBackStack: string[] = [];
  /** The chat to return to after the task and any related tasks are closed. */
  const taskChat = signal("");
  /** Whether the inbox's own list is on the page: every layout but a desktop sidebar that is
   * expanded, whose section keeps the rows in view wherever the page has gone. A tablet keeps
   * that list beside the open task, so it counts too. */
  const inboxOnPage = () => props.layout !== "desktop" || collapsed();
  /** The tasks page in place of the page that is up. The page is set here rather than by
   * `navigate`, which closes the open task and clears the inbox trail first. */
  function showTasksPage() {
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
  function openOnTaskPage(id: string) {
    if (!id) return;
    if (features.tasks() && props.layout === "tablet") {
      settings.set(undefined);
      settingsPush.settle();
      chatPush.settle();
      page.set("pending");
      mobileOpen.set(false);
      link("pending");
    } else if (features.tasks()) showTasksPage();
    openTask(id);
  }
  /** A transcript link uses the task list's page on every layout, including tablet. */
  function openChatTask(id: string) {
    if (!features.tasks() || host.state().missing[`tasks.${id}`]) {
      showToast({ title: uiText("taskUnavailable"), tone: "red" });
      return;
    }
    const from = conversation();
    showTasksPage();
    openTask(id);
    taskChat.set(from);
  }
  function openTask(id: string) {
    taskChat.set("");
    // A task opened while the inbox page is up goes to the task page, whatever opened it (one of
    // its rows, the palette, a banner): the page the task list uses, not a layer over the inbox.
    // A tablet is the exception: the list stays beside the task.
    if (
      id &&
      page() === "pending" &&
      features.tasks() &&
      props.layout !== "tablet"
    )
      showTasksPage();
    if (!id || !(inboxTrail() ?? []).includes(id)) inboxTrail.set(null);
    taskBackStack.length = 0;
    const was = task();
    task.set(id);
    if (!id || !taskLayer()) taskPush.settle();
    else if (!was) void taskPush.enter();
    else if (was !== id) taskPush.swap("end");
  }
  function openRelatedTask(id: string) {
    if (!(inboxTrail() ?? []).includes(id)) inboxTrail.set(null);
    if (id === task()) return;
    if (task()) taskBackStack.push(task());
    task.set(id);
    if (taskLayer()) taskPush.swap("end");
  }
  function closeTask() {
    const was = task();
    const next = taskBackStack.pop() ?? "";
    if (!next && taskChat()) {
      open(taskChat());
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
    if (!taskLayer()) return;
    if (next) taskPush.swap("start");
    else if (was) {
      leavingTask = was;
      void taskPush.leave();
    }
  }
  /** The page that owned the open task is left (a project's page): no task stays open after it,
   * and none of the related ones under it is gone back to. */
  function leaveTasks() {
    openTask("");
  }
  /** On a phone, the conversation comes in over the chat list or goes back off it. */
  let leavingChat = "";
  function showConversation(shown: boolean) {
    if (!shown) leavingChat = conversation();
    if (phone() && shown !== mobileOpen())
      void (shown ? chatPush.enter() : chatPush.leave());
    mobileOpen.set(shown);
  }
  const newGroup = signal(false);
  /** Which scene the dialog opens on: a group chat. A chat no longer opens this dialog. */
  const newGroupScene = signal<ChatListKind>("group");
  /** The project a group chat is made in from its page; nothing from the sidebar. */
  const newGroupProject = signal<string | undefined>(undefined);
  /** A direct chat waiting on the agent list (or the machine list) before it can pick someone. */
  const pendingDirect = signal<{ projectId?: string } | undefined>(undefined);
  /** No agent on this machine: the creator, and the chat opens once the agent exists. */
  const chatCreator = signal<
    { machineId?: string; projectId?: string } | undefined
  >(undefined);
  const startingChat = signal(false);
  function directInput(projectId?: string) {
    const project = projectId
      ? host.projects().find((entry) => entry.id === projectId)
      : undefined;
    const primaryId = host
      .list<MachineView>("machines")
      .find((one) => one.kind === "primary")?.id;
    const known = (name: string) =>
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
      primaryId,
      agentsKnown: known("agents"),
      machinesKnown,
    });
  }
  function beginDirect(agentId: string, projectId?: string) {
    if (startingChat()) return;
    if (host.state().ops.length > 0 && !host.can("conversations.create")) {
      showToast({ title: uiText("groupsReadOnly"), tone: "red" });
      return;
    }
    startingChat.set(true);
    void finishDirect(agentId, projectId);
  }
  async function finishDirect(agentId: string, projectId?: string) {
    try {
      const created = await host.call<ConversationResults["create"]>(
        "conversations",
        "create",
        directChatArgs(agentId, projectId),
      );
      rememberChatAgent(agentId);
      setChatListTab("chat");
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
  function openDirectChat(projectId?: string) {
    if (startingChat() || chatCreator()) return;
    const plan = directInput(projectId);
    if (plan.kind === "wait") {
      pendingDirect.set({ projectId });
      return;
    }
    pendingDirect.set(undefined);
    if (plan.kind === "need-agent") {
      chatCreator.set({ machineId: plan.machineId, projectId });
      return;
    }
    beginDirect(plan.agentId, projectId);
  }
  // A click that landed before the agent list arrived tries again once it has.
  effect(() => {
    const pending = pendingDirect();
    if (!pending) return;
    host.state();
    host.people();
    const plan = directInput(pending.projectId);
    if (plan.kind === "wait") return;
    const projectId = pending.projectId;
    untracked(() => {
      pendingDirect.set(undefined);
      if (plan.kind === "need-agent")
        chatCreator.set({ machineId: plan.machineId, projectId });
      else beginDirect(plan.agentId, projectId);
    });
  });
  function beginNew(scene: ChatListKind, projectId?: string) {
    // A chat skips the wizard: one member, the default agent, and straight into the conversation.
    if (scene === "chat") {
      openDirectChat(projectId);
      return;
    }
    newGroupScene.set("group");
    newGroupProject.set(projectId);
    newGroup.set(true);
  }
  /** The template gallery, open on a template id ("" for none in particular). */
  const templateGallery = signal<string | undefined>(undefined);
  // A template link (`eta://template?id=…`, `?template=…`) opens the gallery on it.
  effect(() => {
    const id = requestedTemplate();
    if (!id) return;
    requestedTemplate.set(undefined);
    // An agent is made in Settings › Agents now: a link gets out of Settings first.
    const section = settings();
    if (section) closeSettings(section);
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
  /** What the palette runs: the pages, the pending list, the settings, and a new group. */
  const paletteCommands = (): PaletteCommand[] => {
    const out: PaletteCommand[] = [];
    // A phone has the pending list on its own tab, and the page is already showing there.
    if (!phone() && page() !== "pending")
      out.push({
        id: "page:pending",
        label: uiText("pending"),
        icon: "bell",
        run: () => navigate("pending"),
      });
    for (const [target, name, icon] of sectionsOf(features))
      out.push({
        id: `page:${target}`,
        label: text(name),
        icon,
        run: () => navigate(target),
      });
    out.push({
      id: "settings",
      label: text("settings"),
      icon: "settings",
      run: () => showSettings(),
    });
    out.push({
      id: "new-group",
      label: text("newGroup"),
      icon: "plus",
      run: () => beginNew("chat"),
    });
    out.push({
      id: "new-group-chat",
      label: text("newGroupChat"),
      icon: "plus",
      run: () => beginNew("group"),
    });
    return out;
  };
  const setup = signal(start.page === "onboard");
  let checkedSetup = false;
  const models = useModels();
  const phoneTabs = () => phone() && !keyboardShown();
  const waitingForHost = () =>
    phone() &&
    start.page === "chat" &&
    host.state().status === "open" &&
    Boolean(host.section("providers", "config")) &&
    Boolean(host.state().targets.agents) &&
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
  follow(() => (host.can("machines.rename") ? "machines" : undefined));
  follow(() => (features.pending() ? "inbox" : undefined));
  follow(() => (features.tasks() ? "tasks" : undefined));
  follow(() => (features.captain() ? "captain" : undefined));
  follow(() => (features.models() ? "providers" : undefined));
  follow(() => (host.can("llm.refresh") ? "llm" : undefined));
  follow(() => (host.can("sshHosts.add") ? "sshHosts" : undefined));
  follow(() => (features.plugins() ? "plugins" : undefined));
  if (platform.os === "web")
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
        conversation.set(next.conversation);
        showConversation(Boolean(next.conversation));
      }),
    );
  // The system back key on Android: what closes next comes from backAction, which reads the
  // layers in the order a user sees them. The web and desktop builds never register it, so their
  // behavior is unchanged.
  if (platform.os === "android")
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
  // The groups opened before this one, newest last: archiving the open group goes back to them.
  const previous: string[] = [];
  function open(id: string) {
    openTask("");
    page.set("chat");
    if (narrowTree()) narrowCollapsed.set(true);
    if (conversation() && conversation() !== id) previous.push(conversation());
    conversation.set(id);
    showConversation(true);
    link("chat", id);
  }
  function back() {
    showConversation(false);
    link("chat");
  }
  /** The section Settings goes back off the page under it with. */
  let leavingSettings: SettingsSection = "Agents";
  function showSettings(section: SettingsSection = "Agents") {
    if (phone() && !settings()) void settingsPush.enter();
    settings.set(section);
    link("settings");
  }
  /** Settings closes the way its own close does, off the page under it. */
  function closeSettings(section: SettingsSection) {
    leavingSettings = section;
    settings.set(undefined);
    if (phone() && page() === "chat" && !conversation()) {
      navigate("more");
    } else {
      link(page(), page() === "chat" ? conversation() : undefined);
    }
    if (phone()) void settingsPush.leave();
  }
  /** The chat of an agent just made from a template: a group of its own, opened. */
  async function chatWith(agent: AgentView) {
    const id = await openAgentChat(host, agent);
    if (id) open(id);
  }
  let openingCaptain = false;
  /** Why Captain's conversation did not open: shown in its pane, with Retry. */
  const captainProblem = signal<unknown>(undefined);
  async function openCaptain() {
    if (openingCaptain || captain() || !host.can("captain.direct")) return;
    openingCaptain = true;
    captainProblem.set(undefined);
    try {
      const result = await host.call<CaptainResults["direct"]>(
        "captain",
        "direct",
        {},
      );
      captain.set(result.conversationId);
    } catch (problem) {
      captainProblem.set(problem ?? new Error("failed"));
    } finally {
      openingCaptain = false;
    }
  }
  function navigate(next: Page) {
    openTask("");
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
  function showRoutine(id?: string) {
    routineId.set(id ?? "");
    navigate("routines");
    step("end");
  }
  const activeId = () => (page() === "captain" ? captain() : conversation());
  function leaveUnavailableChat() {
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
  function leaveArchived(id: string) {
    if (conversation() !== id) return;
    const live = (other: string) =>
      host
        .conversations()
        .some(
          (item) =>
            item.id === other && item.kind === "group" && !item.archived,
        );
    let back: string | undefined;
    while (back === undefined && previous.length) {
      const other = previous.pop()!;
      if (other !== id && live(other)) back = other;
    }
    if (back && !phone()) {
      open(back);
      return;
    }
    conversation.set("");
    if (!phone()) link("chat");
  }
  /** The conversation drawn: the open one, or on a phone the one going back off the list. */
  const shownChat = () =>
    page() === "chat" && phone() && !mobileOpen() && chatPush.leaving()
      ? leavingChat
      : activeId();
  const conversationVisible = () =>
    Boolean(shownChat()) &&
    (page() === "captain" || !phone() || mobileOpen() || chatPush.leaving());
  effect(() => {
    const providers = host.section<ProvidersView>("providers", "config");
    if (
      !checkedSetup &&
      providers &&
      host.state().targets.agents &&
      host.state().status === "open"
    ) {
      checkedSetup = true;
      if (
        start.page === "chat" &&
        !phone() &&
        !host.people().length &&
        !host.conversations().some((item) => item.kind === "group")
      )
        setup.set(true);
    }
    const all = host.conversations();
    if (
      conversation() &&
      host.state().targets.conversations &&
      !all.some((item) => item.id === conversation())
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
      if (phone()) showConversation(false);
      if (!settings() && page() === "chat") link("chat", next?.id || undefined);
    }
    if (!phone() && !conversation()) {
      const first = all.find(
        (item) =>
          item.kind === "group" &&
          !item.archived &&
          !host.state().missing[`conversations.${item.id}`],
      );
      if (first) conversation.set(first.id);
    }
    if (
      host.state().status === "open" &&
      (page() === "captain" ||
        !all.some((item) => item.kind === "group" && !item.archived)) &&
      !captain()
    )
      untracked(() => {
        void openCaptain();
      });
  });
  /** The open conversation, Captain's, or the empty page. */
  const chat = () => (
    <If
      when={conversationVisible()}
      else={
        <If
          when={page() === "chat" && !phone() && captain()}
          else={
            <ConversationEmpty
              captain={page() === "captain"}
              captainProblem={captainProblem()}
              onRetryCaptain={() => void openCaptain()}
              onCreate={() => beginNew(chatListTab())}
              onExpandList={listHidden() ? toggleList : undefined}
              attachExpandList={attachListToggle}
            />
          }
        >
          <Conversation
            id={captain()}
            caption={explorer() ? chatCaption : undefined}
            layout={props.layout}
            captain
            onExpandList={listHidden() ? toggleList : undefined}
            attachExpandList={attachListToggle}
            onPending={() => navigate("pending")}
            onTask={openTask}
            onAccessLost={leaveUnavailableChat}
            onRelatedTask={openRelatedTask}
            contentWidth={conversationWidth()}
            alignComposer={narrowChat()}
            rail={props.chatRail}
            taskId={task()}
            onCloseTask={closeTask}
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
            captain={page() === "captain"}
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
            onBack={phone() && page() === "chat" ? back : undefined}
          />
        )}
      </Each>
    </If>
  );
  const status = () => (
    <Island
      phone={phone()}
      conversations={() => host.conversations()}
      inbox={() => host.list<InboxItemView>("inbox", "items")}
      onOpenConversation={open}
      onOpenTask={openTask}
      onOpenInbox={() => navigate("pending")}
    />
  );
  const workspace = () => {
    swapIn(`${page()}|${conversation()}|${task()}`);
    return (
      <FocusAreas.Provider value={areas}>
        <View style={{ ...grow, ...(framed() ? windowEdge(skin(), c()) : {}) }}>
          <If when={framed()}>
            <WindowCaption
              workspace
              win={win}
              title={windowTitle()}
              // The expanded sidebar already draws the portrait and the name.
              wordmark={classic(skin()) || !sidebar() || desktopRail()}
              collapsed={desktopRail()}
              onToggleSidebar={explorer() ? toggleSidebar : undefined}
              createLabel={text(
                chatListTab() === "group" ? "newGroupChat" : "newGroup",
              )}
              onCreate={explorer() ? () => beginNew(chatListTab()) : undefined}
              onSearch={() => palette.set(true)}
              onAppearance={() => showSettings("Appearance")}
            >
              <If when={chatCaption()}>{(render) => render()()}</If>
              <If when={islandInCaption()}>{status()}</If>
            </WindowCaption>
          </If>
          <If
            when={
              host.disconnected() &&
              (!phone() ||
                (!(page() === "captain" && captain()) &&
                  !(page() === "chat" && mobileOpen() && conversation())))
            }
          >
            <ReconnectingBanner phone={phone()} onConnect={props.onConnect} />
          </If>
          <View style={{ ...row, ...grow, alignItems: "stretch" }}>
            <If when={sidebar()}>
              <DesktopSidebar
                page={desktopRail() && settings() ? "settings" : page()}
                onNavigate={navigate}
                // A group reads as current only while its conversation is open.
                selected={
                  page() === "chat" && !settings() ? conversation() : ""
                }
                onConversation={open}
                onCreate={() => beginNew(chatListTab())}
                onArchived={leaveArchived}
                onPalette={() => palette.set(true)}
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
                  ((page() === "chat" &&
                    (props.layout === "tablet" ||
                      (phone() && (!mobileOpen() || chatPush.under())))) ||
                    (page() === "captain" && props.layout === "tablet")) &&
                  !sidebar() &&
                  !listHidden()
                }
              >
                <ChatList
                  width={
                    windowSize().width < sizes.wideListAt
                      ? narrowListWidth
                      : sizes.tabletList
                  }
                  layout={props.layout}
                  selected={conversation()}
                  onConversation={open}
                  onCreate={() => beginNew(chatListTab())}
                  onArchived={leaveArchived}
                  onPalette={() => palette.set(true)}
                  onFold={props.layout === "tablet" ? toggleList : undefined}
                  attachFold={attachListToggle}
                />
              </If>
              <If
                when={
                  (page() === "chat" &&
                    (!phone() || mobileOpen() || chatPush.leaving())) ||
                  page() === "captain"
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
              <If when={page() === "pr"}>
                <PullRequests layout={props.layout} phone={phone()} />
              </If>
              <If when={page() === "projects"}>
                <Projects
                  layout={props.layout}
                  taskId={task()}
                  onOpenConversation={open}
                  onNewGroup={(projectId) => beginNew("chat", projectId)}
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
              <If when={page() === "routines"}>
                <Routines
                  onCaptain={() => navigate("captain")}
                  initialId={routineId()}
                  layout={props.layout}
                  onBack={
                    phone()
                      ? () => {
                          navigate("pending");
                          step("start");
                        }
                      : undefined
                  }
                />
              </If>
              <If when={page() === "plugins"}>
                <Plugins
                  layout={props.layout}
                  onSettings={() => showSettings("Plugins")}
                  onBack={
                    phone()
                      ? () => {
                          navigate("more");
                          step("start");
                        }
                      : undefined
                  }
                />
              </If>
              <If when={page() === "pending"}>
                <View style={{ ...row, ...grow, alignItems: "stretch" }}>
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
                      listInSidebar={props.layout === "desktop" && !collapsed()}
                      onTask={openOnTaskPage}
                      onRoutines={showRoutine}
                      onConversation={open}
                    />
                  </View>
                  <If
                    when={
                      props.layout === "tablet" && !!task() && features.tasks()
                    }
                  >
                    <TaskDetail
                      id={task()}
                      layout="tablet"
                      onClose={closeTask}
                      onTask={openRelatedTask}
                    />
                  </If>
                </View>
              </If>
              <If when={page() === "more"}>
                <More
                  layout={props.layout}
                  onNavigate={(next) => {
                    navigate(next);
                    step("end");
                  }}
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
                    top:
                      props.layout === "tablet" && framed()
                        ? captionHeight(skin())
                        : 0,
                    bottom: phoneTabs() ? sizes.phoneNav : 0,
                  }}
                >
                  <Settings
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
          <If when={newGroup()}>
            <NewGroup
              layout={props.layout}
              scene={newGroupScene()}
              projectId={newGroupProject()}
              onOpen={open}
              onClose={() => {
                newGroup.set(false);
                newGroupProject.set(undefined);
              }}
            />
          </If>
          <If when={chatCreator()}>
            {(pending) => (
              <AgentEditor
                phone={phone()}
                tablet={props.layout === "tablet"}
                machineId={pending().machineId}
                onClose={() => chatCreator.set(undefined)}
                onCreated={(agent) => {
                  const projectId = chatCreator()?.projectId;
                  chatCreator.set(undefined);
                  beginDirect(agent.id, projectId);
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
              onModelServices={() => {
                templateGallery.set(undefined);
                showSettings("Model services");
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
          <If when={!islandInCaption()}>{status()}</If>
          <If when={framed() ? win : undefined}>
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
            groups={() =>
              host.conversations().map((one) => ({
                id: one.id,
                name: one.name,
                unread: one.archived ? 0 : one.unread,
              }))
            }
            tasks={() => host.tasks()}
            commands={paletteCommands}
            onGroup={open}
            onTask={openTask}
          />
        </View>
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

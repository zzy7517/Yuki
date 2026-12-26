import {
  coordinationMachines,
  projectChatLocation,
} from "../../services/project-chats";
import { SessionMenu } from "./native-actions";
import { retryAction, type ConversationAccess } from "./conversation-policy";
import type {
  BoardTaskDetail,
  CaptainOperationView,
  GlobalLeaderView,
  InteractionView,
  MessageView,
  NativeChildView,
  ProjectView,
  WorkspaceTarget,
} from "@yuki/client-contracts";
import type { JSX, ViewRef } from "nsh";
import type { PendingTaskRun } from "../tasks/task-detail-state";
import type { Layout } from "../../components";
import type { PanelTab } from "./conversation-panel";
import { computed, effect, signal, View, windowSize } from "nsh";
import { useDesktopPanel } from "../../app/desktop-panel";
import { bindZenRightPanel, useZenLayout } from "../../app/zen-layout";
import { paneWidth } from "../../app/pane-width";
import {
  Button,
  colors,
  dialogWidth,
  focusRing,
  grow,
  Header,
  Icon,
  Label,
  Modal,
  PaneHandle,
  row,
} from "../../components";
import { AgentFace } from "../../components/agent-face";
import { Banner } from "../../ui/banner";
import { hint } from "../../ui/button";
import { canHover } from "../../components/menu";
import { hoverFade } from "../../components/motion";
import { dotSize, StatusDot } from "../../components/status-dot";
import { showToast } from "../../components/toast";
import {
  avatar,
  control,
  icon,
  layer,
  opacity,
  radius,
  shadow,
  space,
  weight,
} from "../../components/tokens";
import { uiText, useText } from "../../i18n";
import { RailButton } from "../../navigation/rail-controls";
import { Notice } from "./chat-notice";
import { CenterAddMenu } from "./center-add-menu";
import { CenterTabBar } from "./center-tab-bar";
import { CenterTabBody } from "./center-tab-body";
import { chatTabs, MAIN_TAB_ID } from "./center-tabs-state";
import {
  countScopedArtifacts,
  type OpenArtifactInput,
} from "../../services/artifacts";
import {
  ChatFiles,
  leaderDirectories,
  LeaderFiles,
  WorkspaceDock,
} from "./workspace-dock";
import {
  createWorkspaceLinks,
  inWorkspace,
  type OpenReference,
} from "./workspace-links";
import {
  createReviewDraft,
  type WorkspaceReviewDraft,
} from "./workspace-review-draft";
import { conversationProjects, projectsOf } from "../../services/bindings";
import { hasProjectChats } from "../../services/project-chats";
import { useFeatures } from "../../services/features";
import { follow, useHost } from "../../services/host";
import { useSshHosts } from "../../services/ssh-hosts";
import { MachineLinkNote, machineLinkOf } from "../../components/machine-link";
import { isActiveRunStatus } from "@yuki/client-contracts";
import { flashQuestion } from "./question-card";
import { Question, PendingStrip, pendingStripHeight } from "./approvals";
import { CardKeys, type CardRef } from "./card-keys";
import { Composer, type AddressableAgent } from "./composer";
import { ReadOnlySubagentsBar } from "./composer-session-details";
import { PhoneConversationInfo, PhoneSession } from "./conversation-info";
import {
  ConversationPanel,
  panelAttention,
  panelWaitingCount,
  waitingProposals,
} from "./conversation-panel";
import { ConversationTimeline } from "./conversation-timeline";
import type { TaskRoleContext } from "./task-role";
import { createConversationState } from "./conversation-state";
import { InsertMessage } from "./insert-message";
import { InviteAgents, StewardMenu } from "./members";
import { QuestionDialog } from "./pending";
import { HomeLeaderUnsupported } from "./leader-unsupported";
import { ResetProjectDialog, resetRefusalText } from "./reset-project-dialog";
import {
  conversationQuestions,
  questionRowIndex,
  questionSource,
} from "./question-row";
import { RemoveMember } from "./remove-member";
import { MemberInspect } from "./run/member-inspect";
import { RunPanel } from "./run/run-panel";
import {
  projectRecipients,
  isProjectChat,
  leaderOf,
} from "../../services/conversation-kind";
import { leaderRefusal } from "../../services/leader-refusal";

/** The toast that says a late insert went in, as wide as the app's toasts. */
const lateInsertWidth = 356;

function FollowTask(props: { id: string }) {
  follow(() => `tasks.${props.id}`);
  return null;
}

const phoneLeaderMaxWidth = "40%";

/**
 * The agent a message that names nobody goes to, at the head of a project's historical topic:
 * the project's configured agent. Not a menu: it is changed in the project's settings, which a
 * press opens where the page has the way there.
 */
function LeaderSeat(props: {
  phone: boolean;
  id: string | null;
  onChange?: () => void;
}) {
  const host = useHost();
  const c = colors();
  const hovered = signal(false);
  const name = () =>
    props.id
      ? (host.agentDisplay(props.id)?.name ?? uiText("taskDeletedAgent"))
      : uiText("projectAgent");
  return (
    <View
      role={props.onChange ? "button" : undefined}
      accessibilityLabel={`${uiText("projectAgent")}: ${name()}`}
      accessibilityState={{ disabled: !props.onChange }}
      tooltip={hint(
        uiText(props.onChange ? "projectAgentInSettings" : "projectAgent"),
        c,
      )}
      onMouseEnter={() => hovered.set(!!props.onChange && canHover)}
      onMouseLeave={() => hovered.set(false)}
      hoverStyle={
        props.onChange && canHover
          ? { borderColor: c().border, backgroundColor: c().selectedSoft }
          : undefined
      }
      focusVisibleStyle={props.onChange ? focusRing(c()) : undefined}
      onPress={props.onChange}
      style={{
        ...row,
        height: props.phone ? control.touch : control.sm,
        gap: space[4],
        paddingHorizontal: space[8],
        borderWidth: 1,
        borderRadius: radius.md,
        borderColor: hovered() ? c().border : "transparent",
        backgroundColor: hovered() ? c().selectedSoft : "transparent",
        maxWidth: props.phone ? phoneLeaderMaxWidth : undefined,
        flexShrink: props.phone ? 0 : 1,
        minWidth: 0,
        cursor: props.onChange ? "pointer" : "default",
        ...hoverFade(),
      }}
    >
      <If when={props.id}>
        {(id) => <AgentFace id={id()} size={avatar.sm} />}
      </If>
      <Label
        variant="small"
        tone={hovered() ? "ink" : "muted"}
        lines={1}
        style={{ flexShrink: 1 }}
      >
        {name()}
      </Label>
      <If when={props.id && !props.phone}>
        <Label variant="caption" tone="muted" lines={1}>
          {uiText("projectAgent")}
        </Label>
      </If>
    </View>
  );
}

export function Conversation(props: {
  id: string;
  layout: Layout;
  access?: ConversationAccess;
  taskRunStarts?: ReadonlyMap<string, number>;
  pendingTaskRun?: PendingTaskRun | undefined;
  focusComposer?: boolean;
  taskHeader?: () => JSX.Element;
  contextTitle?: string;
  contextHeader?: () => JSX.Element;
  /** Embedded inside a central temporary-session tab: hides outer page Header. */
  embedded?: boolean;
  /** Working directory path shown in an embedded temporary-session strip. */
  embeddedDirectory?: string | undefined;
  /** Parent-provided central tab bar, body, and active-tab predicate (e.g. from TaskChatLayout). */
  centerTabBar?: () => JSX.Element;
  centerTabBody?: (
    onArtifactDraftPrompt?: (text: string) => void,
  ) => JSX.Element;
  hasTaskTabs?: () => boolean;
  centerActive?: () => boolean;
  reviewDraft?: WorkspaceReviewDraft | undefined;
  /** A parent-owned workspace can disable links without falling back to the chat dock. */
  fileOpener?: () => OpenReference | undefined;
  /** Direct center-tab opener for file references mentioned in chat replies. */
  fileOpenerInCenter?: () => OpenReference | undefined;
  /** Opens a runtime-native subagent in a read-only central tab (e.g. from TaskChatLayout). */
  onOpenSubagent?:
    | ((child: NativeChildView, sessionId: string) => void)
    | undefined;
  /** Opens a persistent artifact in a central tab (delegated from parent task/layout when present). */
  onOpenArtifact?: ((input: OpenArtifactInput) => void) | undefined;
  questionRuns?: readonly { sessionId: string | null }[];
  captain?: boolean;
  phoneStatus?: (() => JSX.Element) | undefined;
  onBack?: () => void;
  /** A tablet's group list is folded away: the button that brings it back, before the title. */
  onExpandList?: () => void;
  attachExpandList?: (node: ViewRef | null) => void;
  onNeedConversation?: ((id: string) => void) | undefined;
  onNeedChannels?: (() => void) | undefined;
  onTask: (id: string) => void;
  /** Opens the global Tasks overview page from the Leader panel. */
  onOpenTasksOverview?: (() => void) | undefined;
  /** A task linked in the transcript opens on the board, independently of the panel. */
  onTaskPage?: (id: string) => void;
  onRelatedTask: (id: string) => void;
  onReadDraft?: () => void;
  onAccessLost: () => void;
  /** Opens the Pending page, from Captain's approvals strip on a phone. */
  onPending?: () => void;
  contentWidth?: number;
  alignComposer?: boolean;
  rail?: boolean;
  taskId?: string;
  taskModel?: string | undefined;
  onCloseTask: () => void;
  /** Opens a project's settings: where its Leader and its folders are changed. */
  onManageProject?: ((projectId: string) => void) | undefined;
}) {
  const host = useHost();
  const features = useFeatures();
  const text = useText();
  const c = colors();
  const desktopPanel = useDesktopPanel();
  const zen = useZenLayout();
  const panel = signal<PanelTab>("NeedsYou");
  const drawer = signal(false);
  const workspace = signal(false);
  const canBrowse = () =>
    !props.fileOpener && !props.captain && host.can("taskWorkspace.save");
  const browsing = () =>
    !globalHome() && canBrowse() && workspace() && props.layout !== "desktop";
  const chatFiles = () =>
    !globalHome() && canBrowse() && props.layout === "desktop";
  function showFiles() {
    if (props.layout === "desktop" || globalHome()) {
      panel.set("Files");
      if (props.layout === "desktop")
        zen.revealRightPanel((open) => desktopPanel.set(open));
      else drawer.set(true);
      return;
    }
    workspace.set(true);
  }
  const links = createWorkspaceLinks(canBrowse, showFiles);
  const chosenDirectory = signal("");
  // Ordinary chats with a browsable workspace also get a central tab controller for files & terminals.
  const ownCenter = chatTabs(host, props.id);
  const reviewDraft =
    props.reviewDraft ??
    (!props.access && !props.embedded
      ? createReviewDraft(host, () => {
          ownCenter.select(MAIN_TAB_ID);
          if (props.layout !== "desktop") drawer.set(false);
        })
      : undefined);
  const ownCenterEnabled = () =>
    !props.centerTabBar &&
    !props.embedded &&
    (canBrowse() || host.can("artifacts.list"));
  const openArtifact = (): ((input: OpenArtifactInput) => void) | undefined => {
    if (props.onOpenArtifact) return props.onOpenArtifact;
    if (ownCenterEnabled() && host.can("artifacts.list")) {
      return (input) => {
        ownCenter.openArtifact(input);
        if (props.layout !== "desktop") {
          drawer.set(false);
          workspace.set(false);
        }
      };
    }
    return undefined;
  };
  const invite = signal(false);
  const removing = signal<string | undefined>(undefined);
  const member = signal<{ id: string; session: string }>();
  const memberSteps = signal("");
  const widgetDraft = signal<
    { conversationId: string; text: string } | undefined
  >(undefined);
  const quote = signal<{ conversationId: string; text: string } | undefined>(
    undefined,
  );
  const {
    target,
    info,
    summary,
    draftSummary,
    isDraft,
    members,
    leaderId,
    historical,
    busy,
    timeline,
    outbox,
    messages,
    indexed,
    ownNewest,
    deliveryRows,
    atEnd,
    history,
    detached,
    restore,
    shownTimeline,
    hasOlder,
    paging,
    forgetOlder,
    runningReplies,
    capabilities,
    archived,
  } = createConversationState(props);
  const clearingContext = signal(false);
  const model = signal("");
  /** This chat is the global Leader's door, as the host has it (this version's host). */
  const door = () =>
    host.section<GlobalLeaderView | null>("conversations", "globalLeader")
      ?.conversationId === props.id;
  const globalHome = () =>
    door() && host.can("conversations.ensureGlobalLeader");
  const taskProject = () =>
    props.access?.kind === "task" &&
    project()?.kind === "project" &&
    host.can("conversations.switchTaskAgent")
      ? project()
      : undefined;
  const agentPicker = () => {
    if (taskProject()) return "task";
    if (!capabilities().chooseAgent) return undefined;
    if (props.access?.kind === "temp") return "temp";
    if (directAgent())
      return host.can("conversations.switchProjectAgent")
        ? "project"
        : undefined;
    if (door())
      return host.can("conversations.switchGlobalLeader")
        ? "leader"
        : undefined;
    return hasProjectChats(host) || !messages().length ? "chat" : undefined;
  };
  const directAgent = () =>
    props.access
      ? undefined
      : (info() ?? summary() ?? draftSummary())?.directAgentId;
  const title = () =>
    props.contextTitle ??
    (globalHome() ? uiText("globalLeader") : undefined) ??
    info()?.name ??
    summary()?.name ??
    draftSummary()?.name ??
    (props.captain ? "Captain" : "Chat");
  const group = () => capabilities().group;
  const project = () =>
    host
      .projects()
      .find(
        (item) =>
          item.id ===
          (info()?.projectId ??
            summary()?.projectId ??
            draftSummary()?.projectId),
      );
  /** Every project the group works in, in its order: the one it says, or all of them. */
  const projects = () =>
    conversationProjects(
      info() ??
        summary() ??
        draftSummary() ?? { projectId: "", projectIds: [] },
      host.projects(),
    );
  /** A project's chat whose project lists no directory: nothing can be sent there yet. */
  const noFolder = () => {
    const one = project();
    return (
      projectChat() &&
      !historical() &&
      one?.directories !== undefined &&
      one.directories.length === 0
    );
  };
  const projectChat = () =>
    !props.access &&
    isProjectChat(
      info() ?? summary() ?? draftSummary() ?? { projectId: "" },
      new Map(host.projects().map((one) => [one.id, one])),
    );
  const choices = leaderDirectories(props.id, globalHome);
  // The picker and the header must agree even when the drawer is closed.
  const bindings = computed(() => {
    const bound: { target: WorkspaceTarget; path?: string | undefined }[] = [];
    if (!ownCenterEnabled()) return bound;
    if (globalHome()) {
      for (const [directoryId, entry] of choices()) {
        bound.push({
          target: { conversationId: entry.conversationId, directoryId },
          path: entry.path,
        });
      }
    } else {
      const chat = info() ?? summary();
      if (!chat) return bound;
      const projects = host.projects();
      if (chat.directoryIds) {
        const dirs = projects.flatMap((p) => p.directories ?? []);
        for (const directoryId of chat.directoryIds)
          bound.push({
            target: { conversationId: props.id, directoryId },
            path: dirs.find((dir) => dir.id === directoryId)?.path,
          });
      } else {
        for (const projectId of projectsOf(chat))
          bound.push({
            target: { conversationId: props.id, projectId },
            path: projects.find((p) => p.id === projectId)?.path,
          });
      }
    }
    const current =
      bound.find(
        ({ target }) =>
          (target.directoryId ?? target.projectId) === chosenDirectory(),
      ) ?? bound.find(({ target }) => target.conversationId === props.id);
    return current
      ? [current, ...bound.filter((entry) => entry !== current)]
      : bound;
  });
  const ownCenterTarget = () => bindings()[0]?.target;
  const centerShowingOther = () =>
    (props.centerActive?.() ?? false) ||
    (ownCenterEnabled() && ownCenter.activeId() !== MAIN_TAB_ID);
  const ownOpenFileInCenter = (): OpenReference | undefined => {
    if (!ownCenterTarget() || !links.open()) return undefined;
    return (file) => {
      const entries = bindings();
      const roots = entries.map(
        ({ target, path }) => ownCenter.knownRootPath(target) ?? path,
      );
      const match = inWorkspace(file, roots);
      const entry = match && entries[match.index];
      if (!entry || !match) {
        showToast({ title: uiText("workspaceBadPath"), tone: "red" });
        return;
      }
      ownCenter.openFile({
        target: entry.target,
        path: match.path,
        rootPath: roots[match.index],
        line: file.line,
        mode: "file",
      });
    };
  };
  const centerFiles = () =>
    ownCenterEnabled()
      ? {
          ...ownCenter.actions,
          reviewDraft: reviewDraft?.forTarget,
          openFile: (input: Parameters<typeof ownCenter.openFile>[0]) => {
            ownCenter.openFile(input);
            if (props.layout !== "desktop") {
              workspace.set(false);
              drawer.set(false);
            }
          },
          openChanges: (input: Parameters<typeof ownCenter.openChanges>[0]) => {
            ownCenter.openChanges(input);
            if (props.layout !== "desktop") {
              workspace.set(false);
              drawer.set(false);
            }
          },
        }
      : undefined;
  const isMain = () => (info()?.isMain ?? summary()?.isMain) === true;
  const taskContext = computed((): TaskRoleContext | undefined => {
    if (!props.access || props.access.kind === "temp") return undefined;
    const taskProject = project();
    const globalLeader = host.section<GlobalLeaderView | null>(
      "conversations",
      "globalLeader",
    );
    const leaderIds = [globalLeader?.agentId].filter(
      (id): id is string => typeof id === "string" && id.length > 0,
    );
    return {
      isTask: true,
      executorId:
        members()[0]?.agentId ??
        info()?.stewardId ??
        summary()?.stewardId ??
        null,
      leaderIds: [...new Set(leaderIds)],
    };
  });
  /** Every agent that can be named here (a project's chat on this host): those on the project's
   * machine, each with the other topic of the project it works in just now, if it does. */
  const addressable = computed((): AddressableAgent[] | undefined => {
    const one = project();
    if (!one || !hasProjectChats(host) || !capabilities().group)
      return undefined;
    return projectRecipients(host, one, props.id);
  });
  // The requests between agents a timeline row may be about, kept current while the chat is open.
  follow(() => (host.can("collaboration.list") ? "collaboration" : undefined));
  const approvals = () =>
    host
      .list<CaptainOperationView>("captain", "operations")
      .filter((op) => op.requiresApproval && op.status === "pending");
  let reveal: ((replyId: string | null) => void) | undefined;
  const questions = computed(() =>
    conversationQuestions(host.pending(), props.id, props.questionRuns),
  );
  const asking = () => questions().strip;
  /** The question whose dialog is open, when the strip had nowhere else to go. */
  const questionId = signal("");
  /** The first question waiting; the first proposal waiting: a card of the first of them takes
   * the window's keys, one card at most. */
  const firstAsk = () => questions().first;
  const firstProposal = () => waitingProposals(host, props.id)[0];
  const hasArtifacts = () =>
    !globalHome() && !props.captain && host.can("artifacts.list");
  const panelWaiting = () =>
    panelWaitingCount(host, props.id, {
      global: globalHome(),
      captain: props.captain,
      pendingEnabled: features.pending(),
    });
  const hasPanel = () =>
    capabilities().panel &&
    (props.layout === "phone"
      ? !props.captain
      : globalHome() ||
        Boolean(props.captain) ||
        chatFiles() ||
        hasArtifacts() ||
        panelWaiting() > 0);
  /** A desktop's panel, which draws the waiting cards itself when open and active. */
  const panelColumn = () =>
    !browsing() && hasPanel() && props.layout === "desktop";
  const panelOpen = () =>
    panelColumn() && desktopPanel.open() && !zen.zenMode();
  if (!props.embedded && !props.taskHeader) {
    bindZenRightPanel({
      available: () => panelColumn(),
      open: () => desktopPanel.open(),
      reveal: () => desktopPanel.set(true),
    });
  }
  /** True only when the docked desktop panel actually renders `panel-waiting` for this chat. */
  const panelHandlesWaiting = () =>
    panelOpen() && !(globalHome() && host.can("inbox.review"));
  const collapsedChatArtifactCount = computed(() =>
    hasArtifacts() && !panelOpen() && !drawer()
      ? countScopedArtifacts(host, { conversationId: props.id })
      : 0,
  );
  const panelToggleLabel = () => {
    if (panelOpen()) return uiText("hidePanel");
    const count = collapsedChatArtifactCount();
    if (count <= 0) return uiText("showPanel");
    return uiText(
      count === 1 ? "showPanelWithArtifact" : "showPanelWithArtifacts",
      { count },
    );
  };
  function togglePanel() {
    zen.toggleRightPanel(desktopPanel.open(), (open) => desktopPanel.set(open));
  }
  // The transcript's card takes the keys, except where the open panel draws that card itself:
  // then the panel's does.
  const keysTaker = (card: CardRef) =>
    !centerShowingOther() &&
    !panelHandlesWaiting() &&
    (card.kind === "question"
      ? card.id === firstAsk()?.id
      : !firstAsk() && card.id === firstProposal()?.id);
  const question = () => asking().find((entry) => entry.id === questionId());
  // The board list does not carry a task's runs, so the tasks that could have asked (running, in
  // this conversation) are followed while the strip shows their question and matched by session.
  const askingTasks = (item: InteractionView) =>
    host
      .tasks()
      .filter(
        (task) =>
          task.conversationId === item.conversationId &&
          isActiveRunStatus(task.runStatus),
      );
  const questionSourceOf = (item: InteractionView) =>
    questionSource(
      item,
      indexed().rows,
      askingTasks(item).flatMap((task) => {
        const detail = host.section<BoardTaskDetail>(
          `tasks.${task.id}`,
          "task",
        );
        return detail ? [{ id: task.id, runs: detail.runs }] : [];
      }),
    );
  // The rows on screen, once the transcript says; until then a loaded reply counts as on screen,
  // so the strip does not flash up while the transcript opens.
  const visibleRows = signal<ReadonlySet<string> | undefined>(undefined);
  const onScreen = (item: InteractionView) => {
    if (item.replyId === null) return false;
    const seen = visibleRows();
    return seen
      ? seen.has(item.replyId)
      : questionRowIndex(indexed().rows, item.replyId) !== undefined;
  };
  // The strip shows one question: the oldest one waiting that is not on screen.
  const offScreen = () => asking().find((item) => !onScreen(item));
  // A question no loaded row carries may come from a task: its tasks are followed to find out.
  const stripTasks = () => {
    const item = offScreen();
    return item && questionRowIndex(indexed().rows, item.replyId) === undefined
      ? askingTasks(item)
      : [];
  };
  const inserting = signal<
    { message: MessageView; recipients: string[] } | undefined
  >(undefined);
  const lateInsert = signal(false);
  // The late-insert toast goes by itself, as a toast does.
  effect(() => {
    if (!lateInsert()) return;
    const timer = setTimeout(() => lateInsert.set(false), 6000);
    return () => clearTimeout(timer);
  });
  const phone = () => props.layout === "phone";
  const offline = () => phone() && host.disconnected();
  // The conversation's machine, where its agents work: said over the transcript while the link
  // to it is down, as the work there goes on all the same.
  const sshHosts = useSshHosts();
  const link = () =>
    machineLinkOf(
      sshHosts(),
      coordinationMachines(host, project())
        ? (host.agent(project()?.leaderAgentId)?.machineId ?? undefined)
        : project()?.machineId,
    );
  const noCachedMessages = () => offline() && !messages().length;
  function openTask(id: string) {
    workspace.set(false);
    // The task list is where a task opens. The side panel does not keep a
    // second copy of it.
    if (props.onTaskPage) {
      props.onTaskPage(id);
      return;
    }
    if (!capabilities().panel) {
      props.onTask(id);
      return;
    }
    props.onTask(id);
    if (props.layout === "desktop")
      zen.revealRightPanel((open) => desktopPanel.set(open));
    else if (!phone()) drawer.set(true);
  }
  /** Jump straight to a question, even when the reply is many pages back. */
  async function jumpTo(item: InteractionView) {
    const loaded = () => questionRowIndex(indexed().rows, item.replyId);
    if (item.replyId && loaded() === undefined && (hasOlder() || detached()))
      await history("around", item.replyId);
    if (loaded() !== undefined) {
      reveal?.(item.replyId);
      flashQuestion(item.id);
      return;
    }
    const source = questionSourceOf(item);
    if (source?.kind === "task") {
      // The task chat shows the question above its composer.
      openTask(source.taskId);
      flashQuestion(item.id);
      return;
    }
    // Nowhere to take the user (no loaded reply, no task matched yet): it is answered right here.
    questionId.set(item.id);
  }
  /**
   * Re-run from a user message: truncate what came after it and start the model again (optionally
   * with new wording once the composer has it).
   */
  function rewindFrom(message: MessageView, text?: string) {
    if (
      !capabilities().edit ||
      message.author !== "user" ||
      message.kind !== "message"
    )
      return;
    forgetOlder();
    void host.action(() =>
      host.call("conversations", "rewind", {
        conversationId: props.id,
        messageId: message.id,
        ...(text !== undefined ? { text } : {}),
      }),
    );
  }
  const visiblePendingRun = computed(() => {
    const run = props.pendingTaskRun;
    if (!run) return undefined;
    if (messages().some((message) => message.data.taskRunId === run.runId))
      return undefined;
    return run;
  });
  /** Retry the last failed turn in place. Editing and older hosts use rewind only in ordinary chats. */
  function retryFor(reply: MessageView) {
    if (reply.status !== "failed") return;
    const action = retryAction(reply, {
      conversationId: props.id,
      byId: indexed().byId,
      latestId: indexed().rows.at(-1)?.id,
      running: runningReplies() || Boolean(visiblePendingRun()),
      capabilities: capabilities(),
    });
    if (!action) return;
    if (action.kind === "rewind") return () => rewindFrom(action.source);
    return () =>
      void host.action(() =>
        host.call("conversations", "retry", {
          conversationId: props.id,
          messageId: action.messageId,
        }),
      );
  }
  /** Put a user message in the composer to edit, then send as a rewind of that row. */
  function editMessage(message: MessageView) {
    if (
      !capabilities().edit ||
      message.author !== "user" ||
      message.kind !== "message"
    )
      return;
    outbox.rewinding.set(message.id);
    outbox.editing.set({
      id: message.id,
      text: message.text,
      attachments: [],
      blocks: Array.isArray(message.data.blocks)
        ? (message.data.blocks as [number, number][])
        : undefined,
      mentions: message.mentions,
    });
  }
  const canResetContext = () => capabilities().reset;
  /**
   * The topics a clearing would reach besides this one, when the host asks for that to be
   * agreed to first (`shared_context_confirm`): the dialog is open while this has them.
   */
  const resetAsk = signal<string[] | undefined>(undefined);
  /** Why the host refused the clearing for the project: said in the dialog that asked. */
  const resetFailure = signal("");
  /** Every agent whose context a clearing reaches: those that took part here (the host clears each of theirs across the project). */
  const resetAgents = () => {
    const agent = directAgent();
    if (agent) return [agent];
    const tookPart = members().map((member) => member.agentId);
    return tookPart.length ? tookPart : leaderId() ? [leaderId()!] : [];
  };
  /** The draft box holds just the `/clear` or `/new` that asked: it goes once the context is cleared. */
  const slashToClear = () => {
    const words: string[] = [];
    const walk = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      const one = node as { type?: string; text?: string; content?: unknown };
      if (one.type === "text") words.push(one.text ?? "");
      if (Array.isArray(one.content)) one.content.forEach(walk);
    };
    walk(outbox.doc());
    return /^\/(clear|new)$/i.test(words.join("").trim());
  };
  async function resetContextNow(
    scope: "project" | undefined = undefined,
  ): Promise<boolean> {
    if (clearingContext() || archived()) return false;
    if (runningReplies()) {
      showToast({
        title: uiText("resetContextBusyToast"),
        tone: "warning",
      });
      return false;
    }
    clearingContext.set(true);
    try {
      await host.call("conversations", "resetContext", {
        conversationId: props.id,
        ...(scope ? { scope } : {}),
      });
      showToast({ title: uiText("contextClearedToast") });
      // The box held just the `/clear` or `/new` that asked, and all of the project was agreed to: it goes.
      if (scope === "project" && slashToClear()) outbox.clear();
      resetAsk.set(undefined);
      return true;
    } catch (problem) {
      // The context is shared with the project's other topics: the host names them, and the
      // person says yes to all of them before it is done.
      const refused = leaderRefusal(problem);
      if (refused?.code === "shared_context_confirm") {
        resetFailure.set("");
        resetAsk.set(refused.conversations);
        return false;
      }
      // A clearing for the project, refused while its question is open: said there, where the
      // person can read it and try again.
      if (scope === "project" && resetAsk()) {
        resetFailure.set(resetRefusalText(problem, host.names));
        return false;
      }
      showToast({
        title: uiText("resetContextFailed"),
        body: resetRefusalText(problem, host.names),
        tone: "red",
      });
      return false;
    } finally {
      clearingContext.set(false);
    }
  }
  function closeDrawer() {
    drawer.set(false);
    member.set(undefined);
    props.onCloseTask();
  }
  function Panel() {
    return (
      <ConversationPanel
        id={props.id}
        layout={props.layout}
        captain={props.captain}
        taskId={props.taskId}
        drawer={props.layout !== "desktop" && drawer()}
        global={globalHome()}
        chatFiles={chatFiles()}
        files={() =>
          globalHome() ? (
            <LeaderFiles
              id={props.id}
              choices={choices}
              layout={props.layout}
              pending={links.pending}
              chosen={chosenDirectory}
              available={canBrowse()}
              center={centerFiles()}
            />
          ) : (
            <ChatFiles
              chosen={chosenDirectory}
              layout={props.layout}
              pending={links.pending}
              owner={{ conversationId: props.id }}
              byDirectory={!!(info() ?? summary())?.directoryIds}
              center={centerFiles()}
              ids={
                (info() ?? summary())?.directoryIds ??
                projectsOf(
                  info() ?? summary() ?? { projectId: "", projectIds: [] },
                )
              }
            />
          )
        }
        inspect={
          phone() && globalHome() ? (
            <PhoneSession
              members={members()}
              leaderId={leaderId()}
              onInspect={member.set}
            />
          ) : undefined
        }
        tab={panel}
        model={model}
        info={info()}
        members={members()}
        group={group()}
        leaderId={leaderId()}
        isMain={isMain()}
        onManageProject={props.onManageProject}
        memberSteps={memberSteps()}
        onToggleSteps={(session) =>
          memberSteps.set(memberSteps() === session ? "" : session)
        }
        onInvite={() => invite.set(true)}
        onRemove={removing.set}
        onTask={(id) => {
          drawer.set(false);
          openTask(id);
        }}
        onNeedConversation={(id) => {
          drawer.set(false);
          props.onNeedConversation?.(id);
        }}
        onNeedChannels={() => {
          drawer.set(false);
          props.onNeedChannels?.();
        }}
        onOpenOverview={
          props.onOpenTasksOverview
            ? () => {
                drawer.set(false);
                props.onOpenTasksOverview?.();
              }
            : undefined
        }
        onRelatedTask={props.onRelatedTask}
        onCloseTask={props.onCloseTask}
        onCloseDrawer={() => drawer.set(false)}
        onOpenArtifact={openArtifact()}
      />
    );
  }
  const tools = () => (
    <>
      {/* Older hosts keep the steward in the header. */}
      <If when={!hasProjectChats(host) && group()}>
        <StewardMenu
          appearance="seat"
          conversationId={props.id}
          members={members()}
          current={leaderId()}
        />
      </If>
      <If
        when={
          !historical() &&
          group() &&
          projectChat() &&
          !capabilities().chooseAgent
        }
      >
        <LeaderSeat
          phone={phone()}
          id={leaderId()}
          onChange={
            props.onManageProject && project()
              ? () => props.onManageProject?.(project()!.id)
              : undefined
          }
        />
      </If>
      {/* The faces of a chat of several (an older host's groups): this host's version names
          the recipient in the seat, and who took part is in the panel. */}
      <If when={!hasProjectChats(host) && !phone() && members().length > 1}>
        <View style={{ ...row, gap: space[8], marginLeft: space[4] }}>
          <Each of={members()} key={(entry) => entry.agentId}>
            {(entry) => <AgentFace id={entry().agentId} size={avatar.sm} />}
          </Each>
        </View>
      </If>
      <If when={!phone()}>
        <View style={{ flex: 1 }} />
      </If>
      <If when={canBrowse() && props.layout !== "desktop"}>
        <Button
          label={uiText("workspacePanel")}
          tooltip={uiText("workspacePanel")}
          icon="folder"
          iconOnly
          iconTestID="chat-workspace-toggle"
          expanded={globalHome() ? panel() === "Files" && drawer() : browsing()}
          tone="ghost"
          labelTone="muted"
          size={phone() ? control.touch : control.md}
          iconSize={icon.md}
          onPress={() => (browsing() ? workspace.set(false) : showFiles())}
        />
      </If>
      <If when={canResetContext()}>
        <Button
          label={uiText("clearContextAction")}
          tooltip={phone() ? undefined : uiText("clearContextTooltip")}
          icon="refresh"
          iconOnly
          tone="ghost"
          labelTone="muted"
          hoverTone="ink"
          size={phone() ? control.touch : control.md}
          iconSize={icon.md}
          busy={clearingContext()}
          disabled={clearingContext() || archived()}
          onPress={() => void resetContextNow()}
        />
      </If>
      <If
        when={
          group() &&
          !props.captain &&
          !archived() &&
          host.can("sessions.exportVoyage") &&
          members().some((m) => !!m.sessionId)
        }
      >
        <SessionMenu kind="exportVoyage" members={members()} phone={phone()} />
      </If>
      <If when={hasPanel()}>
        <View testID="panel-header-toggle">
          <If
            when={props.layout === "desktop"}
            else={
              <Button
                label={
                  phone()
                    ? uiText("conversationInfo")
                    : collapsedChatArtifactCount() > 0
                      ? uiText("panelWithArtifacts", {
                          count: collapsedChatArtifactCount(),
                        })
                      : uiText("panel")
                }
                accessibilityLabel={
                  phone()
                    ? uiText("conversationInfo")
                    : collapsedChatArtifactCount() > 0
                      ? panelToggleLabel()
                      : uiText("panel")
                }
                tooltip={
                  !phone() && collapsedChatArtifactCount() > 0
                    ? panelToggleLabel()
                    : undefined
                }
                icon={phone() ? "info" : "sidebar"}
                iconOnly={phone()}
                tone={phone() ? "ghost" : "plain"}
                size={phone() ? control.touch : undefined}
                iconSize={phone() ? icon.md : undefined}
                labelVariant="caption"
                style={{ gap: space[4] }}
                onPress={() => drawer.set(true)}
              />
            }
          >
            <Button
              label={
                !panelOpen() && collapsedChatArtifactCount() > 0
                  ? String(collapsedChatArtifactCount())
                  : uiText(panelOpen() ? "hidePanel" : "showPanel")
              }
              accessibilityLabel={panelToggleLabel()}
              tooltip={panelToggleLabel()}
              expanded={panelOpen()}
              icon="sidebar"
              iconOnly={panelOpen() || collapsedChatArtifactCount() === 0}
              tone="ghost"
              labelTone={
                !panelOpen() && collapsedChatArtifactCount() > 0
                  ? "mutedInk"
                  : "muted"
              }
              hoverTone="ink"
              labelVariant="caption"
              size={control.md}
              iconSize={icon.md}
              onPress={() => togglePanel()}
            />
          </If>
          <If
            when={
              props.layout === "tablet" &&
              panelAttention(
                host,
                props.id,
                directAgent() && isMain() ? project()?.id : undefined,
              )
            }
          >
            <View
              testID="panel-attention"
              style={{
                position: "absolute",
                top: -3,
                right: -3,
                width: dotSize,
                height: dotSize,
                borderRadius: radius.pill,
                backgroundColor: c().blue,
              }}
            />
          </If>
        </View>
      </If>
    </>
  );
  return (
    <CardKeys.Provider value={keysTaker}>
      <View style={{ ...row, ...grow, alignItems: "stretch" }}>
        <View style={{ ...grow, backgroundColor: c().canvas }}>
          {props.taskHeader?.()}
          <If when={!props.embedded && !props.taskHeader}>
            <Header
              title={title()}
              layout={props.layout}
              onBack={props.onBack}
              inset={
                phone() ? (props.captain ? space[16] : undefined) : space[12]
              }
              end={phone() && !props.captain ? space[4] : undefined}
              compact={phone() && !props.captain}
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
              <If when={phone() && props.captain}>
                <Label variant="caption" tone="muted">
                  {uiText(
                    host.captain()?.status === "working" ? "working" : "idle",
                  )}
                </Label>
              </If>
              {tools()}
              <If when={ownCenterEnabled() && canBrowse()}>
                <CenterAddMenu
                  controller={ownCenter}
                  target={ownCenterTarget}
                  rootPath={() => {
                    const entry = bindings()[0];
                    return (
                      entry &&
                      (ownCenter.knownRootPath(entry.target) ?? entry.path)
                    );
                  }}
                />
              </If>
            </Header>
          </If>
          <If when={props.embedded}>
            <View
              testID="temp-session-bar"
              style={{
                ...row,
                alignItems: "center",
                gap: space[8],
                paddingHorizontal: space[12],
                paddingVertical: space[8],
                borderBottomWidth: 1,
                borderColor: c().border,
                flexShrink: 0,
              }}
            >
              <Label
                variant="caption"
                mono={Boolean(props.embeddedDirectory)}
                tone="muted"
                lines={1}
                style={{ flex: 1, minWidth: 0 }}
              >
                {props.embeddedDirectory || uiText("centerFreeChatHint")}
              </Label>
            </View>
          </If>
          {props.phoneStatus?.()}
          {props.contextHeader?.()}
          {props.centerTabBar?.()}
          <If when={ownCenterEnabled()}>
            <CenterTabBar
              controller={ownCenter}
              mainLabel={title()}
              mainAgentId={leaderId()}
              phone={phone()}
            />
          </If>
          {props.centerTabBody?.((draftText) =>
            widgetDraft.set({ conversationId: props.id, text: draftText }),
          )}
          <If when={ownCenterEnabled()}>
            <CenterTabBody
              controller={ownCenter}
              onOpenFile={links.open}
              onOpenFileInCenter={ownOpenFileInCenter}
              conversationId={props.id}
              taskId={props.taskId}
              workspaceTarget={ownCenterTarget}
              onArtifactDraftPrompt={(draftText) =>
                widgetDraft.set({ conversationId: props.id, text: draftText })
              }
            />
          </If>
          <View
            style={{
              ...grow,
              minHeight: 0,
              display: centerShowingOther() ? "none" : undefined,
            }}
          >
            <If when={phone() && props.captain && approvals().length}>
              <View
                role="button"
                accessibilityLabel={uiText("reviewProposals")}
                onPress={() => props.onPending?.()}
                style={{
                  ...row,
                  height: control.touch,
                  flexShrink: 0,
                  gap: space[8],
                  paddingLeft: space[16],
                  paddingRight: space[12],
                  backgroundColor: c().selected,
                  borderBottomWidth: 1,
                  borderColor: c().border,
                  cursor: "pointer",
                }}
              >
                <StatusDot color={c().warning} />
                <Label variant="small" lines={1} style={{ flex: 1 }}>
                  {approvals().length === 1
                    ? uiText("proposalWaitingForApproval")
                    : uiText("proposalsWaitingForApproval", {
                        count: approvals().length,
                      })}
                </Label>
                <Label variant="small" weight={weight.strong}>
                  {uiText("reviewProposals")}
                </Label>
                <View style={{ opacity: opacity.disabled }}>
                  <Icon name="right" size={icon.md} />
                </View>
              </View>
            </If>
            <If when={offline()}>
              <Banner
                tone="warning"
                text={uiText("connectionLostReconnectingWhatYouSee")}
              />
            </If>
            <If when={link()}>
              {(one) => <MachineLinkNote link={one()} what="talk" />}
            </If>
            {/* The home's Leader cannot be one: said here, and another is chosen here. */}
            <If when={globalHome()}>
              <HomeLeaderUnsupported phone={phone()} />
            </If>
            {/* What the project lacks before a word can be sent: a folder. */}
            <If when={noFolder() ? project() : undefined}>
              {(one) => (
                <Notice phone={phone()} testID="project-notice-folder">
                  <View
                    style={{
                      flex: phone() ? undefined : 1,
                      minWidth: 0,
                      gap: space[4],
                    }}
                  >
                    <Label variant="small" weight={weight.strong} lines={2}>
                      {uiText("noFolderTitle")}
                    </Label>
                    <Label variant="caption" lines={2}>
                      {uiText("noFolderBody")}
                    </Label>
                  </View>
                  <If when={props.onManageProject}>
                    <Button
                      label={uiText("linkFolder")}
                      icon="folder"
                      tone="plain"
                      size={phone() ? control.touch : control.sm}
                      onPress={() => props.onManageProject?.(one().id)}
                    />
                  </If>
                </Notice>
              )}
            </If>
            <View
              style={{
                ...grow,
                width: "100%",
                maxWidth: props.contentWidth,
                alignSelf: "center",
              }}
            >
              {/* The strip's room stays while questions wait, so the transcript
              does not move when the strip comes and goes with scrolling. Not when the
              open panel draws `panel-waiting` itself with the question's options. */}
              <If when={!phone() && asking().length && !panelHandlesWaiting()}>
                <View
                  style={{
                    height: pendingStripHeight + space[8],
                    paddingHorizontal: space[16],
                    paddingTop: space[8],
                  }}
                >
                  <If when={offScreen()}>
                    {(item) => (
                      <PendingStrip
                        item={item()}
                        more={asking().length - 1}
                        onJump={(entry) => void jumpTo(entry)}
                      />
                    )}
                  </If>
                  <Each of={stripTasks()} key={(task) => task.id}>
                    {(task) => <FollowTask id={task().id} />}
                  </Each>
                </View>
              </If>
              {/* The message area takes all the room between the header and the
              composer, whatever it holds (loading, empty, an error or a few
              rows), so the composer stays at the bottom by layout. */}
              <View testID="conversation-messages" style={grow}>
                <ConversationTimeline
                  globalLeader={globalHome()}
                  onOpenFile={
                    (props.fileOpenerInCenter ?? ownOpenFileInCenter)() ??
                    (props.fileOpener ?? links.open)()
                  }
                  onOpenFileInCenter={(
                    props.fileOpenerInCenter ?? ownOpenFileInCenter
                  )()}
                  directory={
                    directAgent() && !coordinationMachines(host, project())
                      ? projectChatLocation(project())
                      : undefined
                  }
                  revealer={(fn) => {
                    reveal = fn;
                  }}
                  onAtEnd={atEnd.set}
                  onVisibleRows={visibleRows.set}
                  onAccessLost={props.onAccessLost}
                  title={title()}
                  projectNames={
                    host.missing("projects")
                      ? undefined
                      : projects()
                          .filter((one) => one.kind !== "agent_home")
                          .map((one) => one.name)
                  }
                  accessible={
                    !host.missing(target()) &&
                    Boolean(summary() || info() || isDraft() || props.access)
                  }
                  onReadDraft={props.onReadDraft}
                  rows={indexed().rows}
                  taskRunStarts={props.taskRunStarts}
                  pendingTaskRun={visiblePendingRun()}
                  additions={indexed().additions}
                  processInserts={indexed().processInserts}
                  processProgress={indexed().processProgress}
                  foldedTo={indexed().foldedTo}
                  taskContext={taskContext()}
                  deliveries={deliveryRows()}
                  sendingId={ownNewest()}
                  recipients={indexed().recipients}
                  members={members()}
                  onMember={(agentId) => {
                    const named = members().find((m) => m.agentId === agentId);
                    if (named)
                      member.set({
                        id: agentId,
                        session: named.sessionId ?? "",
                      });
                  }}
                  target={target()}
                  loaded={Boolean(shownTimeline())}
                  live={Boolean(timeline())}
                  detached={detached()}
                  onLatest={forgetOlder}
                  onPageNewer={() => void history("after")}
                  locate={(id) => history("around", id)}
                  restore={restore()}
                  onRestored={() => restore.set(undefined)}
                  noCachedMessages={noCachedMessages()}
                  hasMessages={messages().length > 0}
                  hasOlder={hasOlder()}
                  paging={paging()}
                  phone={phone()}
                  compact={props.layout === "tablet" || props.alignComposer}
                  captain={props.captain}
                  rail={props.rail}
                  onPending={props.onPending}
                  onPageOlder={() => history()}
                  writable={capabilities().writable}
                  onInsert={(message) => {
                    lateInsert.set(false);
                    inserting.set({
                      message,
                      recipients: indexed().recipients.get(message.id) ?? [],
                    });
                  }}
                  insertingId={inserting()?.message.id}
                  onInsertClose={() => inserting.set(undefined)}
                  insertPanel={() => (
                    <If when={inserting()}>
                      {(entry) => (
                        <InsertMessage
                          message={entry().message}
                          initialRecipients={entry().recipients}
                          recipients={() =>
                            indexed().recipients.get(entry().message.id) ?? []
                          }
                          phone={phone()}
                          onLate={() => lateInsert.set(true)}
                          onClose={() => inserting.set(undefined)}
                        />
                      )}
                    </If>
                  )}
                  onTask={props.onTaskPage ?? openTask}
                  onWidgetDraft={(conversationId, text) =>
                    widgetDraft.set({ conversationId, text })
                  }
                  onOpenArtifact={openArtifact()}
                  onQuote={(conversationId, text) =>
                    quote.set({ conversationId, text })
                  }
                  retryFor={retryFor}
                  onEditMessage={capabilities().edit ? editMessage : undefined}
                  searchActive={
                    !centerShowingOther() &&
                    (!props.embedded || !!props.focusComposer)
                  }
                  answering={
                    // This host says who answers; an older host's chat of one is read by its member.
                    hasProjectChats(host) && !historical()
                      ? (leaderId() ?? undefined)
                      : undefined
                  }
                />
              </View>
              <If when={lateInsert()}>
                {/* A toast over the end of the transcript, just above the composer. */}
                <View style={{ height: 0, zIndex: layer.sticky }}>
                  <View
                    role="button"
                    accessibilityLabel={uiText("dismiss")}
                    onPress={() => lateInsert.set(false)}
                    style={{
                      ...row,
                      position: "absolute",
                      bottom: 12,
                      right: 16,
                      left: phone() ? 16 : undefined,
                      width: phone() ? undefined : lateInsertWidth,
                      gap: space[8],
                      paddingVertical: space[12],
                      paddingHorizontal: space[16],
                      borderWidth: 1,
                      borderColor: c().border,
                      borderRadius: radius.lg,
                      backgroundColor: c().canvas,
                      boxShadow: shadow().float,
                      cursor: "pointer",
                    }}
                  >
                    <Label variant="small" style={{ flex: 1 }}>
                      {uiText("insertEnded")}
                    </Label>
                  </View>
                </View>
              </If>
              <If when={questions().standalone.length}>
                <View style={{ gap: space[8], flexShrink: 0 }}>
                  <Each of={questions().standalone} key={(entry) => entry.id}>
                    {(entry) => <Question item={entry()} />}
                  </Each>
                </View>
              </If>
              <If when={historical()}>
                <View
                  style={{
                    paddingVertical: space[12],
                    paddingHorizontal: space[16],
                    borderTopWidth: 1,
                    borderColor: c().border,
                  }}
                >
                  <Label variant="small" tone="muted">
                    {uiText("projectHistoryHint")}
                  </Label>
                </View>
              </If>
              <If when={capabilities().compose}>
                <Composer
                  onOpenSubagent={
                    props.onOpenSubagent ??
                    (ownCenterEnabled()
                      ? (child, sessionId) =>
                          ownCenter.openSubagent({
                            sessionId,
                            childKey: child.id,
                            name: child.name,
                            conversationId: props.id,
                          })
                      : undefined)
                  }
                  draft={outbox}
                  reviewDraft={reviewDraft}
                  hasTaskTabs={
                    props.hasTaskTabs ??
                    (() => ownCenterEnabled() && ownCenter.tabs().length > 0)
                  }
                  active={
                    !centerShowingOther() &&
                    (!props.embedded || !!props.focusComposer)
                  }
                  autoFocus={props.focusComposer}
                  deferFocus={!!firstAsk() || !!firstProposal()}
                  agentPicker={agentPicker()}
                  showContext={props.access?.kind !== "temp"}
                  workspaceMachineId={
                    props.access?.kind === "temp"
                      ? props.access.machineId ||
                        project()?.machineId ||
                        host.primaryId()
                      : undefined
                  }
                  modelOverride={props.taskModel ?? summary()?.modelOverride}
                  taskProject={taskProject()}
                  id={props.id}
                  name={title()}
                  members={members()}
                  leader={leaderId()}
                  group={group()}
                  type={info()?.type ?? summary()?.type}
                  addressable={addressable()}
                  missingDirectory={
                    hasProjectChats(host) &&
                    projectChat() &&
                    project()?.directories?.length === 0
                  }
                  busy={busy()}
                  commandsEnabled={capabilities().commands}
                  directoryId={(info() ?? summary())?.directoryIds?.[0]}
                  projectId={
                    project()?.kind === "agent_home" ? undefined : project()?.id
                  }
                  blocked={
                    archived()
                      ? "archived"
                      : (info() || summary()) &&
                          !members().length &&
                          // A project's chat on this host has no members to add: anyone on its
                          // machine can be named, without having taken part.
                          !hasProjectChats(host)
                        ? "empty"
                        : undefined
                  }
                  onResolveBlock={() => {
                    if (archived())
                      void host.action(() =>
                        host.optimistic(props.id, { archived: false }, () =>
                          host.call("conversations", "update", {
                            conversationId: props.id,
                            archived: false,
                          }),
                        ),
                      );
                    else invite.set(true);
                  }}
                  writing={runningReplies()}
                  phone={phone()}
                  tablet={props.layout === "tablet"}
                  alignWithContent={props.alignComposer}
                  held={timeline()?.held ?? []}
                  kind={
                    info()?.kind ??
                    summary()?.kind ??
                    (props.captain ? "captain" : "group")
                  }
                  widgetDraft={widgetDraft()}
                  quote={quote()}
                  onResetContext={
                    canResetContext() ? resetContextNow : undefined
                  }
                  onRewind={
                    capabilities().rewrite
                      ? (messageId, text) => {
                          const message = indexed().rows.find(
                            (row) => row.id === messageId,
                          );
                          if (message) rewindFrom(message, text);
                          else {
                            forgetOlder();
                            void host.action(() =>
                              host.call("conversations", "rewind", {
                                conversationId: props.id,
                                messageId,
                                text,
                              }),
                            );
                          }
                        }
                      : undefined
                  }
                />
              </If>
              <If when={!capabilities().compose}>
                <ReadOnlySubagentsBar
                  sessionId={() =>
                    members().find((member) => member.sessionId)?.sessionId ??
                    props.questionRuns?.findLast((run) => run.sessionId)
                      ?.sessionId ??
                    undefined
                  }
                  phone={phone()}
                  onOpenSubagent={
                    props.onOpenSubagent ??
                    (ownCenterEnabled()
                      ? (child, sessionId) =>
                          ownCenter.openSubagent({
                            sessionId,
                            childKey: child.id,
                            name: child.name,
                            conversationId: props.id,
                          })
                      : undefined)
                  }
                />
              </If>
            </View>
          </View>
        </View>
        <If when={browsing()}>
          <WorkspaceDock
            chosen={chosenDirectory}
            layout={props.layout}
            pending={links.pending}
            owner={{ conversationId: props.id }}
            byDirectory={!!(info() ?? summary())?.directoryIds}
            center={centerFiles()}
            ids={
              (info() ?? summary())?.directoryIds ??
              projectsOf(
                info() ?? summary() ?? { projectId: "", projectIds: [] },
              )
            }
            close={() => workspace.set(false)}
          />
        </If>
        <If when={panelOpen()}>
          <View
            style={{
              width: paneWidth("panel"),
              borderLeftWidth: 1,
              borderColor: c().border,
              flexShrink: 0,
            }}
          >
            <Panel />
            <PaneHandle pane="panel" />
          </View>
        </If>
        <If
          when={
            drawer() && !invite() && props.layout !== "desktop" && hasPanel()
          }
        >
          <Modal
            title={phone() ? uiText("conversationInfo") : uiText("panel")}
            width={dialogWidth.sm}
            side={!phone()}
            hideHeader
            sheet={phone()}
            overPhoneNavigation
            height={phone() ? Math.max(0, windowSize().height - 104) : "100%"}
            phone={phone()}
            onClose={closeDrawer}
          >
            <If when={phone() && !globalHome()} else={<Panel />}>
              <PhoneConversationInfo
                id={props.id}
                name={title()}
                projects={projects()
                  .filter((one) => one.kind !== "agent_home")
                  .map((one) => one.name)}
                members={members()}
                info={info()}
                leaderId={leaderId()}
                onClose={closeDrawer}
                onManageProject={
                  props.onManageProject && projectChat() && project()
                    ? () => props.onManageProject?.(project()!.id)
                    : undefined
                }
                onInspect={member.set}
                onTask={(id) => {
                  drawer.set(false);
                  props.onTask(id);
                }}
              />
            </If>
          </Modal>
        </If>
        <If when={question()}>
          {(item) => (
            <>
              {/* Its task may still be found while the dialog is open: it then offers to go there. */}
              <Each of={askingTasks(item())} key={(task) => task.id}>
                {(task) => <FollowTask id={task().id} />}
              </Each>
              <QuestionDialog
                item={item()}
                phone={phone()}
                onClose={() => questionId.set("")}
                onSource={
                  questionSourceOf(item())
                    ? () => {
                        questionId.set("");
                        void jumpTo(item());
                      }
                    : undefined
                }
              />
            </>
          )}
        </If>
        <If when={resetAsk() ? { topics: resetAsk()! } : undefined}>
          {(ask) => (
            <ResetProjectDialog
              direct={!!directAgent()}
              agents={resetAgents()}
              topics={ask().topics}
              phone={phone()}
              busy={clearingContext()}
              error={resetFailure()}
              onConfirm={() => void resetContextNow("project")}
              onClose={() => {
                resetAsk.set(undefined);
                resetFailure.set("");
              }}
            />
          )}
        </If>
        <If when={removing() && info() ? removing() : undefined}>
          {(agentId) => (
            <RemoveMember
              info={info()!}
              members={members()}
              agentId={agentId()}
              phone={phone()}
              onClose={() => removing.set(undefined)}
            />
          )}
        </If>
        <If when={invite()}>
          <InviteAgents
            conversationId={props.id}
            members={members()}
            layout={props.layout}
            onClose={() => invite.set(false)}
          />
        </If>
        <If when={member()}>
          <RunPanel
            title={uiText("inspectRun")}
            phone={phone()}
            onClose={() => member.set(undefined)}
          >
            <MemberInspect
              session={member()!.session}
              agentId={member()!.id}
              phone={phone()}
              hideContext={props.access?.kind === "temp"}
              reply={messages().findLast(
                (message) =>
                  message.author === "agent" &&
                  message.agentId === member()!.id,
              )}
              onClose={() => member.set(undefined)}
            />
          </RunPanel>
        </If>
      </View>
    </CardKeys.Provider>
  );
}

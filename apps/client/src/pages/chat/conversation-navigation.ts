import { LeaderInbox as useLeaderInbox } from "../../services/needs-you";
import { computed, effect, signal, type Signal } from "nsh";
import { type PanelTab, panelWaitingCount } from "./conversation-panel";
import { useDesktopPanel } from "../../app/desktop-panel";
import { bindZenRightPanel, useZenLayout } from "../../app/zen-layout";
import { uiText } from "../../i18n";
import { countScopedArtifacts } from "../../services/artifacts";
import { useFeatures } from "../../services/features";
import type { ConversationSession } from "./conversation-session";

/** Coordinates mutually exclusive desktop panel, compact drawer and workspace views. */
export interface ConversationNavigation {
  panel: Signal<PanelTab>;
  drawer: Signal<boolean>;
  workspace: Signal<boolean>;
  canBrowse: () => boolean;
  browsing: () => boolean;
  chatFiles: () => boolean;
  showFiles: () => void;
  hasPanel: () => boolean;
  panelOpen: () => boolean;
  panelHandlesWaiting: () => boolean;
  collapsedChatArtifactCount: () => number;
  panelToggleLabel: () => string;
  togglePanel: () => void;
  openTask: (id: string) => void;
}

export function createConversationNavigation(
  session: ConversationSession,
): ConversationNavigation {
  const {
    props,
    host,
    globalHome,
    phone,
    state: { capabilities },
  } = session;
  const features = useFeatures();
  const desktopPanel = useDesktopPanel();
  const zen = useZenLayout();
  const panel = signal<PanelTab>("NeedsYou");
  const drawer = signal(false);
  const inbox = useLeaderInbox();
  effect(() => {
    if (
      inbox?.requested() === true &&
      globalHome() &&
      props.covered !== true &&
      !props.embedded &&
      !props.taskSession
    ) {
      inbox.requested.set(false);
      panel.set("NeedsYou");
      if (props.layout === "desktop") {
        zen.revealRightPanel((open) => {
          desktopPanel.set(open);
        });
      } else {
        drawer.set(true);
      }
    }
  });
  const workspace = signal(false);
  const canBrowse = (): boolean =>
    !props.fileOpener &&
    props.captain !== true &&
    host.can("taskWorkspace.save");
  const browsing = (): boolean =>
    !globalHome() && canBrowse() && workspace() && props.layout !== "desktop";
  const chatFiles = (): boolean =>
    !globalHome() && canBrowse() && props.layout === "desktop";
  function showFiles(): void {
    if (props.layout === "desktop" || globalHome()) {
      panel.set("Files");
      if (props.layout === "desktop") {
        zen.revealRightPanel((open) => {
          desktopPanel.set(open);
        });
      } else {
        drawer.set(true);
      }
      return;
    }
    workspace.set(true);
  }
  const hasArtifacts = (): boolean =>
    !globalHome() && props.captain !== true && host.can("artifacts.list");
  const panelWaiting = (): number =>
    panelWaitingCount(host, props.id, {
      global: globalHome(),
      captain: props.captain,
      pendingEnabled: features.pending(),
    });
  const hasPanel = (): boolean =>
    capabilities().panel &&
    (props.layout === "phone"
      ? props.captain !== true || panelWaiting() > 0
      : globalHome() ||
        Boolean(props.captain) ||
        chatFiles() ||
        hasArtifacts() ||
        panelWaiting() > 0);
  /** A desktop's panel, which draws the waiting cards itself when open and active. */
  const panelColumn = (): boolean =>
    !browsing() && hasPanel() && props.layout === "desktop";
  const panelOpen = (): boolean =>
    panelColumn() && desktopPanel.open() && !zen.zenMode();
  if (!props.embedded && !props.taskSession) {
    bindZenRightPanel({
      available: () => panelColumn(),
      open: () => desktopPanel.open(),
      reveal: () => {
        desktopPanel.set(true);
      },
    });
  }
  /** True only when the docked desktop panel actually renders `panel-waiting` for this chat. */
  const panelHandlesWaiting = (): boolean =>
    panelOpen() && !(globalHome() && host.can("inbox.review"));
  const collapsedChatArtifactCount = computed(() =>
    hasArtifacts() && !panelOpen() && !drawer()
      ? countScopedArtifacts(host, { conversationId: props.id })
      : 0,
  );
  const panelToggleLabel = (): string => {
    if (panelOpen()) {
      return uiText("hidePanel");
    }
    const count = collapsedChatArtifactCount();
    if (count <= 0) {
      return uiText("showPanel");
    }
    return uiText(
      count === 1 ? "showPanelWithArtifact" : "showPanelWithArtifacts",
      { count },
    );
  };
  function togglePanel(): void {
    zen.toggleRightPanel(desktopPanel.open(), (open) => {
      desktopPanel.set(open);
    });
  }
  function openTask(id: string): void {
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
    if (props.layout === "desktop") {
      zen.revealRightPanel((open) => {
        desktopPanel.set(open);
      });
    } else if (!phone()) {
      drawer.set(true);
    }
  }
  return {
    panel,
    drawer,
    workspace,
    canBrowse,
    browsing,
    chatFiles,
    showFiles,
    hasPanel,
    panelOpen,
    panelHandlesWaiting,
    collapsedChatArtifactCount,
    panelToggleLabel,
    togglePanel,
    openTask,
  };
}

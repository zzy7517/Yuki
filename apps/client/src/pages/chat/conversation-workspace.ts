import type { NativeChildView, WorkspaceTarget } from "@yuki/client-contracts";
import { computed, signal, type Signal } from "nsh";
import {
  chatTabs,
  MAIN_TAB_ID,
  type CenterOpenActions,
} from "./center-tabs-state";
import { leaderDirectories } from "./workspace-dock";
import {
  createWorkspaceLinks,
  inWorkspace,
  showBadWorkspacePath,
  type OpenReference,
} from "./workspace-links";
import {
  createReviewDraft,
  type WorkspaceReviewDraft,
} from "./workspace-review-draft";
import { projectsOf } from "../../services/bindings";
import type { ConversationSession } from "./conversation-session";
import type { ConversationNavigation } from "./conversation-navigation";

type OpenArtifact = ConversationSession["props"]["onOpenArtifact"];
type OpenSubagent = (child: NativeChildView, sessionId: string) => void;

export interface ConversationWorkspace {
  links: ReturnType<typeof createWorkspaceLinks>;
  chosenDirectory: Signal<string>;
  choices: ReturnType<typeof leaderDirectories>;
  ownCenter: ReturnType<typeof chatTabs>;
  reviewDraft: WorkspaceReviewDraft | undefined;
  ownCenterEnabled: () => boolean;
  openSubagent: () => OpenSubagent | undefined;
  openArtifact: () => OpenArtifact;
  ownCenterTarget: () => WorkspaceTarget | undefined;
  ownCenterRoot: () => string | undefined;
  centerShowingOther: () => boolean;
  chatActive: () => boolean;
  ownOpenFileInCenter: () => OpenReference | undefined;
  centerFiles: () => CenterOpenActions | undefined;
  byDirectory: () => boolean;
  directoryIds: () => string[];
}

/** Task sessions delegate to the enclosing workspace. Ordinary chats own their central tabs. */
export function createConversationWorkspace(
  session: ConversationSession,
  navigation: ConversationNavigation,
): ConversationWorkspace {
  const {
    host,
    props,
    globalHome,
    state: { info, summary },
  } = session;
  const { canBrowse, showFiles, drawer, workspace } = navigation;
  function closeCompactWorkspace(): void {
    if (props.layout !== "desktop") {
      drawer.set(false);
      workspace.set(false);
    }
  }
  const links = createWorkspaceLinks(canBrowse, showFiles);
  const chosenDirectory = signal("");
  // Ordinary chats with a browsable workspace also get a central tab controller for files & terminals.
  const ownCenter = chatTabs(host, props.id);
  const reviewDraft =
    props.center?.reviewDraft ??
    (!props.access && !props.embedded
      ? createReviewDraft(host, () => {
          ownCenter.select(MAIN_TAB_ID);
          if (props.layout !== "desktop") {
            drawer.set(false);
          }
        })
      : undefined);
  const ownCenterEnabled = (): boolean =>
    !props.center &&
    !props.embedded &&
    (canBrowse() || host.can("artifacts.list"));
  const openSubagent = (): OpenSubagent | undefined => {
    if (props.center) {
      return props.center.openSubagent;
    }
    if (!ownCenterEnabled()) {
      return undefined;
    }
    return (child, sessionId) => {
      ownCenter.openSubagent({
        sessionId,
        childKey: child.id,
        name: child.name,
        conversationId: props.id,
      });
    };
  };
  const openArtifact = (): OpenArtifact => {
    if (props.onOpenArtifact) {
      return props.onOpenArtifact;
    }
    if (ownCenterEnabled() && host.can("artifacts.list")) {
      return (input) => {
        ownCenter.openArtifact(input);
        closeCompactWorkspace();
      };
    }
    return undefined;
  };
  const choices = leaderDirectories(props.id, globalHome);
  // The picker and the header must agree even when the drawer is closed.
  const bindings = computed(() => {
    const bound: { target: WorkspaceTarget; path?: string | undefined }[] = [];
    if (!ownCenterEnabled()) {
      return bound;
    }
    if (globalHome()) {
      for (const [directoryId, entry] of choices()) {
        bound.push({
          target: { conversationId: entry.conversationId, directoryId },
          path: entry.path,
        });
      }
    } else {
      const chat = info() ?? summary();
      if (!chat) {
        return bound;
      }
      const availableProjects = host.projects();
      if (chat.directoryIds) {
        const dirs = availableProjects.flatMap((p) => p.directories ?? []);
        for (const directoryId of chat.directoryIds) {
          bound.push({
            target: { conversationId: props.id, directoryId },
            path: dirs.find((dir) => dir.id === directoryId)?.path,
          });
        }
      } else {
        for (const projectId of projectsOf(chat)) {
          bound.push({
            target: { conversationId: props.id, projectId },
            path: availableProjects.find((p) => p.id === projectId)?.path,
          });
        }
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
  const ownCenterTarget = (): WorkspaceTarget | undefined =>
    bindings().at(0)?.target;
  function ownCenterRoot(): string | undefined {
    const first = bindings().at(0);
    return first
      ? (ownCenter.knownRootPath(first.target) ?? first.path)
      : undefined;
  }
  const centerShowingOther = (): boolean =>
    (props.center?.active() ?? false) ||
    (ownCenterEnabled() && ownCenter.activeId() !== MAIN_TAB_ID);
  const chatActive = (): boolean =>
    !centerShowingOther() && (!props.embedded || props.focusComposer === true);
  const ownOpenFileInCenter = (): OpenReference | undefined => {
    if (!ownCenterTarget() || !links.open()) {
      return undefined;
    }
    return (file) => {
      const entries = bindings();
      const roots = entries.map(
        ({ target, path }) => ownCenter.knownRootPath(target) ?? path,
      );
      const match = inWorkspace(file, roots);
      const entry = match && entries.at(match.index);
      if (!match || !entry) {
        showBadWorkspacePath();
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
  function centerFiles(): CenterOpenActions | undefined {
    if (!ownCenterEnabled()) {
      return undefined;
    }
    return {
      ...ownCenter.actions,
      reviewDraft: reviewDraft
        ? (target) => reviewDraft.forTarget(target)
        : undefined,
      openFile(input) {
        ownCenter.openFile(input);
        closeCompactWorkspace();
      },
      openChanges(input) {
        ownCenter.openChanges(input);
        closeCompactWorkspace();
      },
    };
  }
  const byDirectory = (): boolean =>
    Boolean((info() ?? summary())?.directoryIds);
  function directoryIds(): string[] {
    const chat = info() ?? summary();
    return (
      chat?.directoryIds ??
      projectsOf(chat ?? { projectId: "", projectIds: [] })
    );
  }
  return {
    links,
    chosenDirectory,
    choices,
    ownCenter,
    reviewDraft,
    ownCenterEnabled,
    openSubagent,
    openArtifact,
    ownCenterTarget,
    ownCenterRoot,
    centerShowingOther,
    chatActive,
    ownOpenFileInCenter,
    centerFiles,
    byDirectory,
    directoryIds,
  };
}

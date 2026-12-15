/*
 * What the workspace's panel keeps for as long as it is open, and what it asks of the host as it
 * is looked at (`taskWorkspace.*`): the status, read as the panel comes up and again as the
 * refresh button and a commit ask; the workspace's files, the first time the Files tab is shown;
 * and the file opened over the list — its diff where git lists it as changed, else its words.
 * Nothing is followed: a workspace changes under other hands (the task's runs), so what is shown
 * is what was last asked for.
 */
import type {
  WorkspaceDiffView,
  WorkspaceFileView,
  WorkspaceStatusView,
} from "@eta/client-contracts";
import { computed, effect, signal, untracked } from "nsh";
import { showToast } from "../../components/toast";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { commitFailure, notGit, opensOnDiff } from "./workspace-policy";
import { filterFiles } from "./workspace-tree";

/** The two lists the panel keeps: the files that changed, and every file. */
export const workspaceTabs = [
  { value: "changes", label: "workspaceChangesTab" },
  { value: "files", label: "workspaceFilesTab" },
] as const;
export type WorkspaceTab = (typeof workspaceTabs)[number]["value"];

export type WorkspaceState = ReturnType<typeof createWorkspaceState>;

export function createWorkspaceState(props: {
  taskId: string;
  /** Which of a task's workspaces, where it has more than one; absent is the first. */
  projectId?: string | undefined;
}) {
  const host = useHost();
  const tab = signal<WorkspaceTab>("changes");
  /** The file opened over the list, and what the host said of it. */
  const opened = signal<{ path: string; from: string | null } | undefined>(
    undefined,
  );
  const diff = signal<WorkspaceDiffView | undefined>(undefined);
  const file = signal<WorkspaceFileView | undefined>(undefined);
  const status = signal<WorkspaceStatusView | undefined>(undefined);
  /** Why the last reading of the status, of the files, of an opened file, did not go. */
  const failure = signal<unknown>(undefined);
  const filesFailure = signal<unknown>(undefined);
  const openedFailure = signal<unknown>(undefined);
  const reading = signal(false);
  /** The workspace's files, once the Files tab has asked for them. */
  const files = signal<string[] | undefined>(undefined);
  const query = signal("");
  const words = signal("");
  const committing = signal(false);
  const notice = signal("");
  /** Which read is the latest: an older answer that arrives late is dropped. */
  let turn = 0;
  let openedTurn = 0;
  let filesAsked = false;
  const named = () =>
    props.projectId === undefined ? {} : { projectId: props.projectId };
  const changes = () => status()?.changes ?? [];
  /** The workspace is a plain folder: no changes and no commit, and its files all the same. */
  const plain = () => notGit(status());
  /** The files of the Files tab that match what was typed. */
  const shown = computed(() => filterFiles(files() ?? [], query()));
  /** Whether one of the two lists is on, and not a file opened over it. */
  const listShown = () => opened() === undefined;

  /** The status of the workspace: whether it is a repository, its branch, and what changed. */
  async function read(): Promise<void> {
    const mine = ++turn;
    reading.set(true);
    try {
      const answer = await host.call<WorkspaceStatusView>(
        "taskWorkspace",
        "status",
        { taskId: props.taskId, ...named() },
      );
      if (mine !== turn) return;
      status.set(answer);
      failure.set(undefined);
    } catch (problem) {
      if (mine !== turn) return;
      failure.set(problem);
    } finally {
      if (mine === turn) reading.set(false);
    }
  }

  /** The workspace's files; the first look at the Files tab asks, and so does a retry. */
  async function readFiles(): Promise<void> {
    filesAsked = true;
    try {
      const answer = await host.call("taskWorkspace", "tree", {
        taskId: props.taskId,
        ...named(),
      });
      files.set(answer.files);
      filesFailure.set(undefined);
    } catch (problem) {
      filesFailure.set(problem);
    }
  }

  /** One file opened: its diff where the status lists it, else its words. */
  async function open(path: string, from: string | null): Promise<void> {
    const mine = ++openedTurn;
    opened.set({ path, from });
    diff.set(undefined);
    file.set(undefined);
    openedFailure.set(undefined);
    const listed = opensOnDiff(status(), path);
    try {
      const answer = listed
        ? await host.call<WorkspaceDiffView>("taskWorkspace", "diff", {
            taskId: props.taskId,
            path,
            ...(from === null ? {} : { from }),
            ...named(),
          })
        : await host.call<WorkspaceFileView>("taskWorkspace", "file", {
            taskId: props.taskId,
            path,
            ...named(),
          });
      if (mine !== openedTurn) return;
      if (listed) diff.set(answer as WorkspaceDiffView);
      else file.set(answer as WorkspaceFileView);
    } catch (problem) {
      if (mine !== openedTurn) return;
      openedFailure.set(problem);
    }
  }

  /** What the refresh button asks: the status again, and the files where they were asked for. */
  function refresh(): void {
    void read();
    if (filesAsked) void readFiles();
  }

  /** Commit everything with the words written, then read the workspace again. */
  async function commit(): Promise<void> {
    const message = words().trim();
    if (message === "" || committing()) return;
    committing.set(true);
    notice.set("");
    try {
      const made = await host.call("taskWorkspace", "commit", {
        taskId: props.taskId,
        message,
        ...named(),
      });
      words.set("");
      showToast({ title: uiText("workspaceCommitted", { hash: made.commit }) });
      await read();
    } catch (problem) {
      notice.set(commitFailure(problem));
    } finally {
      committing.set(false);
    }
  }

  // Read once as the panel comes up (the refresh button and a commit are what ask again), and
  // the Files tab asks for the files the first time it is shown.
  effect(() => void untracked(read));
  effect(() => {
    if (tab() === "files" && !filesAsked) void untracked(readFiles);
  });

  return {
    tab,
    opened,
    diff,
    file,
    status,
    failure,
    filesFailure,
    openedFailure,
    reading,
    files,
    query,
    words,
    committing,
    notice,
    changes,
    plain,
    shown,
    listShown,
    read,
    readFiles,
    refresh,
    open,
    commit,
  };
}

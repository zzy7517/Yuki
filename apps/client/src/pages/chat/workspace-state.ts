import type {
  WorkspaceTarget,
  WorkspaceDiffView,
  WorkspaceFileView,
  WorkspaceStatusView,
} from "@eta/client-contracts";
import { cleanup, computed, effect, signal, untracked } from "nsh";
import { showToast } from "../../components/toast";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { commitFailure, notGit, opensOnDiff } from "./workspace-policy";
import { filterFiles } from "./workspace-tree";

export const workspaceTabs = [
  { value: "changes", label: "workspaceChangesTab" },
  { value: "files", label: "workspaceFilesTab" },
] as const;
export type WorkspaceTab = (typeof workspaceTabs)[number]["value"];
export type WorkspaceState = ReturnType<typeof createWorkspaceState>;

// Deliberately memory-only. A switch of chat, file, project, or layout can unmount the panel.
// Keep the original version with each draft, even if reopening finds different bytes.
type Draft = { base: WorkspaceFileView; text: string };
const sessions = new WeakMap<object, Map<string, Map<string, Draft>>>();
export function content(file: WorkspaceFileView) {
  return file.lines.join("\n") + (file.edit?.finalNewline ? "\n" : "");
}

export function createWorkspaceState(target: WorkspaceTarget) {
  const host = useHost();
  const address = host.address()?.origin;
  const session = sessions.get(host) ?? new Map<string, Map<string, Draft>>();
  sessions.set(host, session);
  const tab = signal<WorkspaceTab>("changes");
  const opened = signal<{ path: string; from: string | null } | undefined>(
    undefined,
  );
  const diff = signal<WorkspaceDiffView | undefined>(undefined);
  const file = signal<WorkspaceFileView | undefined>(undefined);
  const status = signal<WorkspaceStatusView | undefined>(undefined);
  const failure = signal<unknown>(undefined);
  const filesFailure = signal<unknown>(undefined);
  const openedFailure = signal<unknown>(undefined);
  const reading = signal(false);
  const files = signal<string[] | undefined>(undefined);
  const partial = signal(false);
  const offsets = { files: 0, changes: 0 };
  const changeFolders = signal(new Map<string, boolean>());
  const folders = signal(new Map<string, boolean>());
  const searching = signal(new Map<string, boolean>());
  const expansion = () =>
    tab() === "changes" ? changeFolders : query().trim() ? searching : folders;
  const expanded = (path: string) =>
    expansion()().get(path) ??
    (tab() === "changes" ||
      query().trim() !== "" ||
      (files()?.length ?? 0) < 100);
  function toggle(path: string, open: boolean) {
    expansion().update((map) => new Map(map).set(path, open));
  }
  const query = signal("");
  effect(() => {
    query();
    offsets.files = 0;
    searching.set(new Map());
  });
  const words = signal("");
  const committing = signal(false);
  const notice = signal("");
  const saving = signal(false);
  const text = signal("");
  const issue = signal<unknown>(undefined);
  const disk = signal<WorkspaceFileView | undefined>(undefined);
  const drafts = signal<string[]>([]);
  const line = signal(1);
  const change = signal(0);
  const wrap = signal(false);
  const split = signal(false);
  const original = computed(() =>
    file()?.edit ? content(file()!) : undefined,
  );
  const dirty = () => original() !== undefined && original() !== text();
  let turn = 0,
    openedTurn = 0,
    treeTurn = 0;
  let filesAsked = false;
  let alive = true;
  cleanup(() => {
    alive = false;
    ++turn;
    ++openedTurn;
    ++treeTurn;
  });
  const changes = () => status()?.changes ?? [];
  const plain = () => notGit(status());
  const shown = computed(() => filterFiles(files() ?? [], query()));
  const listShown = () => opened() === undefined;
  const scope = () => JSON.stringify([address, target, status()?.path]);
  const cache = () => session.get(scope());
  function update(value: string) {
    text.set(value);
    const base = file();
    if (!base?.edit) return;
    const entries = cache() ?? new Map<string, Draft>();
    if (dirty()) entries.set(base.path, { base, text: value });
    else entries.delete(base.path);
    if (entries.size) session.set(scope(), entries);
    else session.delete(scope());
    drafts.set([...entries.keys()]);
  }

  async function read() {
    const mine = ++turn;
    reading.set(true);
    try {
      const answer = await host.call("taskWorkspace", "status", target);
      if (mine !== turn) return;
      if (!Array.isArray(answer?.changes))
        throw new Error(uiText("workspaceFailed"));
      if (status() && status()?.path !== answer.path) {
        back();
        files.set(undefined);
        ++treeTurn;
        if (filesAsked) void readFiles();
      }
      status.set(answer);
      drafts.set([...(cache()?.keys() ?? [])]);
      failure.set(undefined);
    } catch (problem) {
      if (mine === turn) failure.set(problem);
    } finally {
      if (mine === turn) reading.set(false);
    }
  }

  async function readFiles() {
    filesAsked = true;
    const mine = ++treeTurn;
    try {
      const answer = await host.call("taskWorkspace", "tree", target);
      if (mine !== treeTurn) return;
      files.set(answer.files);
      partial.set(answer.truncated);
      filesFailure.set(undefined);
    } catch (problem) {
      if (mine === treeTurn) filesFailure.set(problem);
    }
  }

  function back() {
    ++openedTurn;
    opened.set(undefined);
    diff.set(undefined);
    file.set(undefined);
    openedFailure.set(undefined);
    issue.set(undefined);
    disk.set(undefined);
  }

  async function showDiff(path: string, from: string | null) {
    back();
    const mine = openedTurn;
    opened.set({ path, from });
    try {
      const answer = await host.call("taskWorkspace", "diff", {
        ...target,
        path,
        ...(from ? { from } : {}),
      });
      if (mine === openedTurn) diff.set(answer);
    } catch (problem) {
      if (mine === openedTurn) openedFailure.set(problem);
    }
  }

  function open(path: string, from: string | null) {
    change.set(0);
    return opensOnDiff(status(), path)
      ? showDiff(
          path,
          from ?? changes().find((c) => c.path === path)?.from ?? null,
        )
      : edit(path, 1);
  }

  async function edit(path: string, at: number) {
    back();
    const mine = openedTurn;
    line.set(at);
    opened.set({
      path,
      from: changes().find((c) => c.path === path)?.from ?? null,
    });
    const draft = cache()?.get(path);
    if (draft) {
      text.set(draft.text);
      file.set(draft.base);
    }
    try {
      const answer = await host.call("taskWorkspace", "file", {
        ...target,
        path,
      });
      if (mine !== openedTurn) return;
      if (draft) {
        if (answer.edit?.version !== draft.base.edit?.version) {
          disk.set(answer);
          issue.set(uiText("workspaceChanged"));
        }
        return;
      }
      text.set(content(answer));
      file.set(answer);
    } catch (problem) {
      if (mine === openedTurn) (draft ? issue : openedFailure).set(problem);
    }
  }

  async function reload() {
    const current = file();
    if (!current || saving()) return;
    const mine = ++openedTurn;
    const before = text();
    try {
      const latest = await host.call("taskWorkspace", "file", {
        ...target,
        path: current.path,
      });
      if (mine !== openedTurn || before !== text()) return;
      if (!latest.edit) {
        disk.set(latest);
        issue.set(uiText("workspaceCannotReload"));
        return;
      }
      file.set(latest);
      update(content(latest));
      disk.set(undefined);
      issue.set(undefined);
    } catch (problem) {
      if (mine === openedTurn) issue.set(problem);
    }
  }

  async function save() {
    const current = file();
    if (!current?.edit || saving() || !dirty() || !alive) return;
    const { path } = current;
    const mine = ++openedTurn;
    const sent = text();
    const entries = cache();
    const pending = entries?.get(path);
    saving.set(true);
    issue.set(undefined);
    try {
      const answer = await host.call("taskWorkspace", "save", {
        ...target,
        path,
        version: current.edit.version,
        text: sent,
      });
      if (!answer.edit) throw new Error(uiText("workspaceReadOnly"));
      // Never erase newer edits, including those made after this panel was remounted.
      if (entries && entries.get(path) === pending) entries.delete(path);
      if (!alive) return;
      if (mine === openedTurn) {
        file.set(answer);
        update(text());
        disk.set(undefined);
      }
      await read();
      if (filesAsked) void readFiles();
      if (mine === openedTurn && !dirty() && opensOnDiff(status(), path))
        await showDiff(
          path,
          changes().find((c) => c.path === path)?.from ?? null,
        );
    } catch (problem) {
      if (mine !== openedTurn) return;
      issue.set(problem);
      try {
        const latest = await host.call("taskWorkspace", "file", {
          ...target,
          path,
        });
        if (mine === openedTurn) disk.set(latest);
      } catch {
        /* the draft and the original failure stay visible while disconnected */
      }
    } finally {
      saving.set(false);
    }
  }

  async function refresh() {
    const mine = openedTurn;
    const readingStatus = read();
    if (filesAsked) void readFiles();
    await readingStatus;
    const at = opened();
    if (at && mine === openedTurn && !saving() && !failure()) {
      if (file()) void edit(at.path, line());
      else void showDiff(at.path, at.from);
    }
  }

  async function commit() {
    const message = words().trim();
    if (!target.taskId || !message || committing()) return;
    committing.set(true);
    notice.set("");
    try {
      const made = await host.call("taskWorkspace", "commit", {
        taskId: target.taskId,
        message,
        ...(target.directoryId ? { directoryId: target.directoryId } : {}),
        ...(target.projectId ? { projectId: target.projectId } : {}),
      });
      if (!alive) return;
      words.set("");
      showToast({ title: uiText("workspaceCommitted", { hash: made.commit }) });
      await read();
    } catch (problem) {
      notice.set(commitFailure(problem));
    } finally {
      committing.set(false);
    }
  }

  effect(() => void untracked(read));
  effect(() => {
    if (tab() === "files" && !filesAsked) void untracked(readFiles);
  });
  return {
    offsets,
    expanded,
    toggle,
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
    partial,
    edit,
    back,
    save,
    dirty,
    text,
    update,
    drafts,
    saving,
    issue,
    disk,
    line,
    change,
    wrap,
    split,
    reload,
    showDiff,
  };
}

import {
  executorOf,
  workspaceImageMime,
  workspaceMatches,
  WORKSPACE_MATCH_LIMIT,
  type BoardTaskDetail,
  type ConversationInfo,
  type ConversationResults,
  type MemberView,
  type MessageView,
  type TranscriptSection,
  type WorkspaceTarget,
  type WorkspaceDiffView,
  type WorkspaceChangeView,
  type WorkspaceFileView,
  type WorkspaceMatch,
  type WorkspaceSearch,
  type WorkspaceSearchResult,
  type TaskWorkspacePullRequestResult,
  type WorkspacePullRequestView,
  type WorkspaceStatusView,
} from "@yuki/client-contracts";
import {
  charCount,
  MAX_MESSAGE_CHARS,
} from "@yuki/client-contracts/composer-draft";
import {
  cleanup,
  computed,
  effect,
  lifecycle,
  signal,
  type Signal,
  untracked,
} from "nsh";
import { showToast } from "../../components/toast";
import { uiText } from "../../i18n";
import { getLru, mapOf, setLru } from "../../services/bounded-lru";
import { useHost } from "../../services/host";
import { hasArtifactDrafts } from "../../services/artifacts";
import { hostIdentity } from "../../services/host-storage-key";
import { codeOf, commitFailure, notGit, opensOnDiff } from "./workspace-policy";
import {
  annotationSendErrorText,
  compatibleSelectionSides,
  defaultAnchorInDiff,
  formatDiffAnnotation,
  isSelectionStale,
  resolveDiffSelection,
  resolveTaskAnnotationAccess,
  type DiffLinePointer,
  type DiffSelection,
  type TaskAnnotationAccess,
} from "./workspace-annotation";
import { workspaceRequests } from "./workspace-requests";
import { allChanges, filterFiles, workspaceTargetKey } from "./workspace-tree";

export { workspaceTargetKey };

export type WorkspaceRepo = { target: WorkspaceTarget; label: string };

/** One changed file, with the checkout it was read from. */
export type ListedChange = WorkspaceChangeView & {
  committed?: string;
  repo: string;
  target: WorkspaceTarget;
};

export const workspaceTabs = [
  { value: "files", label: "workspaceFilesTab" },
  { value: "changes", label: "workspaceChangesTab" },
] as const;
export type WorkspaceTab = (typeof workspaceTabs)[number]["value"];
export type WorkspacePanelTab = WorkspaceTab | "checks" | "artifacts";
export type WorkspaceState = ReturnType<typeof createWorkspaceState>;
export type CodeLocation = Pick<WorkspaceMatch, "path" | "line" | "column"> & {
  editing?: boolean;
};
export type CodeVisit = CodeLocation & { checkout: string };

// Deliberately memory-only. A switch of chat, file, project, or layout can unmount the panel.
// Keep the original version with each draft, even if reopening finds different bytes.
type Review = { items: ListedChange[]; index: number };
type Draft = { base: WorkspaceFileView; text: string };
export interface WorkspaceAnnotationDraft {
  originView: WorkspaceDiffView;
  originRepo: string;
  start: DiffLinePointer;
  end: DiffLinePointer;
  selection: DiffSelection;
  feedback: string;
  customPreview: string | null;
  previewNeedsUpdate: boolean;
  attempt?: { text: string; conversationId: string; id: string } | undefined;
}
function hasAnnotationContent(draft: WorkspaceAnnotationDraft): boolean {
  return (
    draft.feedback.trim() !== "" || (draft.customPreview ?? "").trim() !== ""
  );
}

const sessions = new WeakMap<object, Map<string, Map<string, Draft>>>();
const annotations = new WeakMap<
  object,
  {
    drafts: Map<string, WorkspaceAnnotationDraft>;
    empty: Set<string>;
    version: Signal<number>;
  }
>();
const EMPTY_SELECTIONS_MAX = 24;
const draftFlags = new WeakMap<object, Signal<boolean>>();
const draftVersions = new WeakMap<object, Signal<number>>();

function draftVersionOf(host: object): Signal<number> {
  let version = draftVersions.get(host);
  if (!version) {
    version = signal(0);
    draftVersions.set(host, version);
  }
  return version;
}

function touchDrafts(host: object): void {
  draftFlags.get(host)?.set(anyDrafts(host));
  draftVersionOf(host).update((n) => n + 1);
}

export function hasWorkspaceDrafts(host: object): boolean {
  let flag = draftFlags.get(host);
  if (!flag) {
    flag = signal(anyDrafts(host));
    draftFlags.set(host, flag);
  }
  return flag() || hasArtifactDrafts(host);
}

function anyDrafts(host: object): boolean {
  for (const files of sessions.get(host)?.values() ?? []) {
    if (files.size > 0) {
      return true;
    }
  }
  const store = annotations.get(host);
  return store !== undefined && store.drafts.size > store.empty.size;
}

export function content(file: WorkspaceFileView): string {
  return file.lines.join("\n") + (file.edit?.finalNewline === true ? "\n" : "");
}

export type WorkspacePlaceKind = "diff" | "diff-split" | "file";

/*
 * What the panel last read, so opening a file or a diff it read before paints in the frame the
 * reader clicks in: the rows are drawn from here first, and the host is still asked, so a change
 * on disk replaces them at once. A reading is kept under everything that decides what it reads —
 * the host, the checkout and its resolved directory, the path, the committed snapshot and what it
 * is compared against — so a hit is the same file and never another; saving, or reading again,
 * drops only the entries for that checkout. Deliberately memory-only, bounded: the rows of a few
 * files, not a session's whole reading.
 */
type Reading = {
  checkout: string;
  path: string;
  diff?: WorkspaceDiffView;
  file?: WorkspaceFileView;
};
type PlaceEntry = {
  checkout: string;
  path: string;
  row: number;
};
const READINGS_MAX = 24;
// Remote comparison refreshes include a network `git fetch` of up to 60 s on the host.
const FETCH_REMOTE_TIMEOUT_MS = 90_000;

/**
 * Whether an answer is the one already drawn, row for row: the host sends a fresh value each
 * time, and drawing it again would rebuild every row on screen to say what was said before.
 */
function sameDiff(
  a: WorkspaceDiffView | undefined,
  b: WorkspaceDiffView,
): boolean {
  if (!a || a.path !== b.path || a.from !== b.from || a.change !== b.change) {
    return false;
  }
  if (a.binary !== b.binary || a.truncated !== b.truncated) {
    return false;
  }
  if (a.plus !== b.plus || a.minus !== b.minus) {
    return false;
  }
  if (a.hunks.length !== b.hunks.length) {
    return false;
  }
  for (let h = 0; h < a.hunks.length; h++) {
    const one = a.hunks[h];
    const other = b.hunks[h];
    if (
      !one ||
      !other ||
      one.oldStart !== other.oldStart ||
      one.newStart !== other.newStart ||
      one.oldLines !== other.oldLines ||
      one.newLines !== other.newLines ||
      one.heading !== other.heading ||
      one.lines.length !== other.lines.length
    ) {
      return false;
    }
    for (let i = 0; i < one.lines.length; i++) {
      const line = one.lines.at(i);
      const pair = other.lines.at(i);
      if (
        !line ||
        !pair ||
        line.kind !== pair.kind ||
        line.text !== pair.text
      ) {
        return false;
      }
    }
  }
  return true;
}

/** The same, of a file's words. */
function sameFile(
  a: WorkspaceFileView | undefined,
  b: WorkspaceFileView,
): boolean {
  if (
    !a ||
    a.path !== b.path ||
    a.kind !== b.kind ||
    a.image !== b.image ||
    a.truncated !== b.truncated
  ) {
    return false;
  }
  if ((a.edit?.version ?? "") !== (b.edit?.version ?? "")) {
    return false;
  }
  if ((a.edit?.finalNewline ?? false) !== (b.edit?.finalNewline ?? false)) {
    return false;
  }
  if (Boolean(a.edit) !== Boolean(b.edit)) {
    return false;
  }
  if (a.lines.length !== b.lines.length) {
    return false;
  }
  for (let i = 0; i < a.lines.length; i++) {
    if (a.lines[i] !== b.lines[i]) return false;
  }
  return true;
}

function sameStringList(
  a: readonly string[] | undefined,
  b: readonly string[],
): boolean {
  if (!a || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

export interface WorkspaceTreeSnapshot {
  files: string[];
  truncated: boolean;
  /** Resolved checkout root path when read, to discard stale snapshots if a binding moves. */
  path?: string | undefined;
}

interface WorkspaceTreeViewState {
  folders: Map<string, boolean>;
  path?: string | undefined;
}

const readings = new WeakMap<object, Map<string, Reading>>();
/** Where the reader's eyes were in each view: the row at the top of its list. */
const places = new WeakMap<object, Map<string, PlaceEntry>>();
/** Last status, tree and folder-expansion snapshots per (host, origin, target) so switching tasks paints immediately. */
const statusCache = new WeakMap<object, Map<string, WorkspaceStatusView>>();
const treeCache = new WeakMap<object, Map<string, WorkspaceTreeSnapshot>>();
const treeViewCache = new WeakMap<
  object,
  Map<string, WorkspaceTreeViewState>
>();
const SNAPSHOT_CACHE_MAX = 32;
/** Last non-blocking PR lookup per (host, origin, target, branch). */
const prSignals = new WeakMap<
  object,
  Signal<Map<string, TaskWorkspacePullRequestResult>>
>();
const prAskedByHost = new WeakMap<
  object,
  Map<string, { branch: string; at: number }>
>();
const observedBranchesByHost = new WeakMap<
  object,
  Signal<Map<string, string | null>>
>();
const PR_CACHE_MAX = 32;
const PR_CLIENT_COOLDOWN_MS = 30_000;
const PR_OPEN_DEBOUNCE_MS = 150;
const PREFETCH_CONCURRENCY = 2;
const AUTO_REFRESH_DEBOUNCE_MS = 200;

function prCacheKey(
  address: string | undefined,
  target: WorkspaceTarget,
  branch: string,
): string {
  return JSON.stringify([address ?? "", workspaceTargetKey(target), branch]);
}

function prTargetScopeKey(
  address: string | undefined,
  target: WorkspaceTarget,
): string {
  return JSON.stringify([address ?? "", workspaceTargetKey(target)]);
}

function prSignalOf(
  host: object,
): Signal<Map<string, TaskWorkspacePullRequestResult>> {
  let sig = prSignals.get(host);
  if (!sig) {
    sig = signal<Map<string, TaskWorkspacePullRequestResult>>(new Map());
    prSignals.set(host, sig);
  }
  return sig;
}

function prAskedOf(host: object): Map<string, { branch: string; at: number }> {
  let map = prAskedByHost.get(host);
  if (!map) {
    map = new Map();
    prAskedByHost.set(host, map);
  }
  return map;
}

function observedBranchSignalOf(
  host: object,
): Signal<Map<string, string | null>> {
  let sig = observedBranchesByHost.get(host);
  if (!sig) {
    sig = signal<Map<string, string | null>>(new Map());
    observedBranchesByHost.set(host, sig);
  }
  return sig;
}

function recordObservedBranch(
  host: object,
  address: string | undefined,
  target: WorkspaceTarget,
  branch: string | null | undefined,
): void {
  const key = prTargetScopeKey(address, target);
  const trimmed = branch?.trim() ?? "";
  const clean = trimmed.length > 0 ? trimmed : null;
  observedBranchSignalOf(host).update((map) => {
    if (map.has(key) && map.get(key) === clean) {
      return map;
    }
    const next = new Map(map);
    setLru(next, key, clean, SNAPSHOT_CACHE_MAX);
    return next;
  });
}

function clearObservedBranch(
  host: object,
  address: string | undefined,
  target: WorkspaceTarget,
): void {
  const key = prTargetScopeKey(address, target);
  observedBranchSignalOf(host).update((map) => {
    if (!map.has(key)) {
      return map;
    }
    const next = new Map(map);
    next.delete(key);
    return next;
  });
}

function setSharedPullRequestEntry(
  host: object,
  key: string,
  value: TaskWorkspacePullRequestResult,
): void {
  prSignalOf(host).update((map) => {
    if (map.get(key) === value) {
      return map;
    }
    const next = new Map(map);
    setLru(next, key, value, PR_CACHE_MAX);
    return next;
  });
}

/** Shared non-blocking PR lookup reused by both WorkspacePanel and the composer status strip. */
async function readSharedPullRequest(
  host: ReturnType<typeof useHost>,
  address: string | undefined,
  checkout: { target: WorkspaceTarget; branch: string | null | undefined },
  currentBranch: () => string | undefined,
  isAlive: () => boolean,
  prOptions?: { refresh?: boolean },
): Promise<void> {
  const { target, branch } = checkout;
  const scopeKey = prTargetScopeKey(address, target);
  const cleanBranch = branch?.trim() ?? "";
  if (
    !isAlive() ||
    cleanBranch.length === 0 ||
    !host.can("taskWorkspace.pullRequest")
  ) {
    return;
  }
  const prAsked = prAskedOf(host);
  const key = prCacheKey(address, target, cleanBranch);
  if (prOptions?.refresh !== true) {
    const last = prAsked.get(scopeKey);
    if (
      last !== undefined &&
      last.branch === cleanBranch &&
      Date.now() - last.at < PR_CLIENT_COOLDOWN_MS
    ) {
      return;
    }
  }
  const request = { branch: cleanBranch, at: Date.now() };
  prAsked.set(scopeKey, request);
  try {
    const answer = await host.call("taskWorkspace", "pullRequest", {
      ...target,
      branch: cleanBranch,
      ...(prOptions?.refresh === true ? { refresh: true } : {}),
    });
    if (
      !isAlive() ||
      prAsked.get(scopeKey) !== request ||
      currentBranch() !== cleanBranch
    ) {
      return;
    }
    setSharedPullRequestEntry(host, key, answer);
  } catch {
    if (!isAlive() || prAsked.get(scopeKey) !== request) {
      return;
    }
    setSharedPullRequestEntry(host, key, { pullRequest: null });
  }
}

/**
 * Subscribe to the shared read-only PR state for a task workspace without duplicating `gh` RPCs.
 * Shares cache, cooldown, and observed branch switches with `WorkspacePanel`, and refreshes once
 * when `refreshKey` changes after mount (e.g. when a run finishes while the right panel is closed).
 */
export function useWorkspacePullRequest(
  host: ReturnType<typeof useHost>,
  target: () => WorkspaceTarget | undefined,
  fallbackBranch: () => string | null | undefined,
  refreshKey?: () => string | number | undefined,
): () => WorkspacePullRequestView | null {
  let alive = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancelTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  cleanup(() => {
    alive = false;
    cancelTimer();
  });
  const pullRequests = prSignalOf(host);
  const observedBranches = observedBranchSignalOf(host);
  const effectiveBranch = (): string | undefined => {
    const current = target();
    if (current === undefined) {
      return undefined;
    }
    const address = hostIdentity(host.address());
    const scopeKey = prTargetScopeKey(address, current);
    const map = observedBranches();
    if (map.has(scopeKey)) {
      return map.get(scopeKey) ?? undefined;
    }
    const fallback = fallbackBranch()?.trim() ?? "";
    return fallback.length > 0 ? fallback : undefined;
  };
  let lastRefreshKey: string | number | null = null;
  let seenRefreshKey = false;
  effect(() => {
    cancelTimer();
    const current = target();
    const branch = effectiveBranch();
    const nextRefreshKey = refreshKey?.() ?? null;
    const shouldRefresh =
      seenRefreshKey &&
      nextRefreshKey !== null &&
      nextRefreshKey !== lastRefreshKey;
    if (nextRefreshKey !== null) {
      lastRefreshKey = nextRefreshKey;
      seenRefreshKey = true;
    }
    if (
      current === undefined ||
      branch === undefined ||
      !host.can("taskWorkspace.pullRequest")
    ) {
      return;
    }
    const address = hostIdentity(host.address());
    const run = (): void => {
      timer = null;
      untracked(() => {
        void readSharedPullRequest(
          host,
          address,
          { target: current, branch },
          (): string | undefined => {
            const latestTarget = target();
            return latestTarget !== undefined &&
              workspaceTargetKey(latestTarget) === workspaceTargetKey(current)
              ? effectiveBranch()
              : undefined;
          },
          () => alive,
          shouldRefresh ? { refresh: true } : undefined,
        );
      });
    };
    if (shouldRefresh) {
      run();
    } else {
      timer = setTimeout(run, PR_OPEN_DEBOUNCE_MS);
    }
  });
  return (): WorkspacePullRequestView | null => {
    const current = target();
    const branch = effectiveBranch();
    if (
      current === undefined ||
      branch === undefined ||
      !host.can("taskWorkspace.pullRequest")
    ) {
      return null;
    }
    const address = hostIdentity(host.address());
    return (
      pullRequests().get(prCacheKey(address, current, branch))?.pullRequest ??
      null
    );
  };
}

type WorkspaceMutation = { targetKey: string; seq: number; source: symbol };
const mutationSignals = new WeakMap<object, Signal<WorkspaceMutation>>();

export function workspaceMutationSignal(
  host: object,
): Signal<WorkspaceMutation> {
  let sig = mutationSignals.get(host);
  if (!sig) {
    sig = signal<WorkspaceMutation>({
      targetKey: "",
      seq: 0,
      source: Symbol("init"),
    });
    mutationSignals.set(host, sig);
  }
  return sig;
}

export function notifyWorkspaceMutated(
  host: object,
  target: WorkspaceTarget,
  source: symbol,
): number {
  const sig = workspaceMutationSignal(host);
  const next = untracked(sig).seq + 1;
  sig.set({ targetKey: workspaceTargetKey(target), seq: next, source });
  return next;
}

function timelineActivitySignature(
  messages: readonly MessageView[] | undefined,
): string {
  if (!messages || messages.length === 0) {
    return "";
  }
  let completedReplies = 0;
  let completedTools = 0;
  let lastAgent = "";
  for (const row of messages) {
    if (row.author !== "agent") {
      continue;
    }
    lastAgent = `${row.id}:${row.status}`;
    if (
      row.status === "done" ||
      row.status === "failed" ||
      row.status === "stopped"
    ) {
      completedReplies += 1;
    }
    const activity = (row.data as { activity?: unknown } | undefined)?.activity;
    if (Array.isArray(activity)) {
      for (const item of activity) {
        const st =
          item && typeof item === "object"
            ? (item as { status?: unknown }).status
            : undefined;
        if (st === "completed" || st === "failed") {
          completedTools += 1;
        }
      }
    }
  }
  return `${completedReplies}:${completedTools}:${lastAgent}`;
}

function liveSessionToolSignature(
  host: ReturnType<typeof useHost>,
  conversationId: string | undefined,
): string {
  if (conversationId === undefined || conversationId === "") {
    return "";
  }
  const members = host.section<MemberView[]>(
    `conversations.${conversationId}`,
    "members",
  );
  if (!members || members.length === 0) {
    return "";
  }
  let toolResults = 0;
  let lastToolId = "";
  for (const member of members) {
    if (member.sessionId === null || member.sessionId === "") {
      continue;
    }
    const rows = host.section<TranscriptSection>(
      `sessions.${member.sessionId}`,
      "transcript",
    )?.messages;
    if (!rows) {
      continue;
    }
    for (const row of rows) {
      if (row.message.role === "toolResult") {
        toolResults += 1;
        lastToolId = row.entryId;
      }
    }
  }
  return `${toolResults}:${lastToolId}`;
}

/**
 * Reactive signature that changes whenever an agent turn or tool step (including live mid-run
 * tool results) finishes on the task or conversation owning `target`, so open workspace panels
 * and diff tabs refresh automatically.
 */
export function workspaceActivitySignature(
  host: ReturnType<typeof useHost>,
  target: WorkspaceTarget,
): string {
  if (target.taskId !== undefined && target.taskId !== "") {
    const detail = host.section<BoardTaskDetail>(
      `tasks.${target.taskId}`,
      "task",
    );
    const summary = host.tasks().find((one) => one.id === target.taskId);
    const runs = detail?.runs;
    const lastRun = runs?.at(-1);
    const runPart = `${runs?.length ?? 0}:${lastRun?.id ?? ""}:${lastRun?.status ?? ""}:${summary?.runId ?? ""}:${summary?.runStatus ?? ""}`;
    const execChatId = detail?.executionConversationId;
    const timeline =
      execChatId !== undefined && execChatId !== ""
        ? host.section<{ messages?: readonly MessageView[] }>(
            `conversations.${execChatId}`,
            "timeline",
          )
        : undefined;
    return `${runPart}|${timelineActivitySignature(timeline?.messages)}|${liveSessionToolSignature(host, execChatId)}`;
  }
  if (target.conversationId !== undefined && target.conversationId !== "") {
    const timeline = host.section<{ messages?: readonly MessageView[] }>(
      `conversations.${target.conversationId}`,
      "timeline",
    );
    return `${timelineActivitySignature(timeline?.messages)}|${liveSessionToolSignature(host, target.conversationId)}`;
  }
  return "";
}

function workspaceSnapshotKey(
  address: string | undefined,
  target: WorkspaceTarget,
): string {
  return JSON.stringify([address ?? "", workspaceTargetKey(target)]);
}

export function getWorkspaceStatusSnapshot(
  host: object,
  address: string | undefined,
  target: WorkspaceTarget,
): WorkspaceStatusView | undefined {
  const map = statusCache.get(host);
  return map ? getLru(map, workspaceSnapshotKey(address, target)) : undefined;
}

export function setWorkspaceStatusSnapshot(
  host: object,
  address: string | undefined,
  target: WorkspaceTarget,
  view: WorkspaceStatusView,
): void {
  setLru(
    mapOf(statusCache, host),
    workspaceSnapshotKey(address, target),
    view,
    SNAPSHOT_CACHE_MAX,
  );
  recordObservedBranch(
    host,
    address,
    target,
    view.isGit === false ? null : view.branch,
  );
}

export function clearWorkspaceStatusSnapshot(
  host: object,
  address: string | undefined,
  target: WorkspaceTarget,
): void {
  statusCache.get(host)?.delete(workspaceSnapshotKey(address, target));
  clearObservedBranch(host, address, target);
}

export function getWorkspaceTreeSnapshot(
  host: object,
  address: string | undefined,
  target: WorkspaceTarget,
): WorkspaceTreeSnapshot | undefined {
  const map = treeCache.get(host);
  return map ? getLru(map, workspaceSnapshotKey(address, target)) : undefined;
}

export function setWorkspaceTreeSnapshot(
  host: object,
  address: string | undefined,
  target: WorkspaceTarget,
  snapshot: WorkspaceTreeSnapshot,
): void {
  setLru(
    mapOf(treeCache, host),
    workspaceSnapshotKey(address, target),
    snapshot,
    SNAPSHOT_CACHE_MAX,
  );
}

export function clearWorkspaceTreeSnapshot(
  host: object,
  address: string | undefined,
  target: WorkspaceTarget,
): void {
  treeCache.get(host)?.delete(workspaceSnapshotKey(address, target));
}

function clearWorkspaceTreeView(
  host: object,
  address: string | undefined,
  target: WorkspaceTarget,
): void {
  treeViewCache.get(host)?.delete(workspaceSnapshotKey(address, target));
}

function readingCheckoutKey(
  address: string | undefined,
  target: WorkspaceTarget,
  dir: string,
): string {
  return JSON.stringify([address, workspaceTargetKey(target), dir]);
}

function readingEntryKey(
  checkout: string,
  path: string,
  committed: string | null,
  from: string | null,
): string {
  return JSON.stringify([checkout, path, committed, from]);
}

export function getCachedWorkspaceDiff(
  host: object,
  address: string | undefined,
  target: WorkspaceTarget,
  rootPath: string | undefined,
  path: string,
  committed: string | null,
  from: string | null,
): WorkspaceDiffView | undefined {
  const map = readings.get(host);
  if (!map) {
    return undefined;
  }
  const checkout = readingCheckoutKey(address, target, rootPath ?? "");
  return getLru(map, readingEntryKey(checkout, path, committed, from))?.diff;
}

export function rememberWorkspaceDiff(
  host: object,
  address: string | undefined,
  target: WorkspaceTarget,
  rootPath: string | undefined,
  path: string,
  committed: string | null,
  from: string | null,
  view: WorkspaceDiffView,
): void {
  const readCache = mapOf(readings, host);
  const checkout = readingCheckoutKey(address, target, rootPath ?? "");
  const key = readingEntryKey(checkout, path, committed, from);
  const existing = readCache.get(key);
  setLru(
    readCache,
    key,
    { ...existing, checkout, path, diff: view },
    READINGS_MAX,
  );
}

const sameTarget = (a: WorkspaceTarget, b: WorkspaceTarget): boolean =>
  workspaceTargetKey(a) === workspaceTargetKey(b);

export function createWorkspaceState(
  defaultTarget: WorkspaceTarget,
  repos: readonly WorkspaceRepo[] = [],
  options: {
    stayInEditorOnSave?: boolean;
    skipInitialRead?: boolean;
    initialRootPath?: string | undefined;
    history?: Signal<CodeVisit[]>;
    openLocation?: (location: CodeLocation) => void;
  } = {},
) {
  const host = useHost();
  const address = hostIdentity(host.address());
  /** The checkout a file or a diff is read from. The files tab always uses `defaultTarget`. */
  const openedTarget = signal(defaultTarget);
  const scopeRepos =
    repos.length > 1 ? repos : [{ target: defaultTarget, label: "" }];
  const seededAnswers = scopeRepos.map((repo) => ({
    repo,
    answer: getWorkspaceStatusSnapshot(host, address, repo.target),
    problem: undefined as unknown,
  }));
  const hasSeededStatus = seededAnswers.some((one) => one.answer !== undefined);
  const seededDefault =
    seededAnswers.find((one) => sameTarget(one.repo.target, defaultTarget))
      ?.answer ?? seededAnswers[0]?.answer;
  const checkouts = signal<
    {
      repo: WorkspaceRepo;
      answer: WorkspaceStatusView | undefined;
      problem: unknown;
    }[]
  >(hasSeededStatus ? seededAnswers : []);
  const sections = computed(() =>
    checkouts().map(({ repo, answer }) => {
      const committed = answer?.comparison?.committed;
      const files = (
        rows: WorkspaceChangeView[],
        snapshot?: string,
      ): ListedChange[] =>
        rows.map((change) => ({
          ...change,
          repo: repo.label,
          target: repo.target,
          ...(snapshot !== undefined && snapshot !== ""
            ? { committed: snapshot }
            : {}),
        }));
      return {
        repo,
        answer,
        working: files(answer?.changes ?? []),
        committed: files(committed?.changes ?? [], committed?.snapshot),
      };
    }),
  );
  const activeStatus = (): WorkspaceStatusView | undefined =>
    checkouts().find((one) => sameTarget(one.repo.target, openedTarget()))
      ?.answer;
  const review = signal<Review | undefined>();
  const gitless = signal(
    hasSeededStatus &&
      seededAnswers.every((one) => one.answer?.isGit === false),
  );
  const many = (): boolean => repos.length > 1;
  const session = sessions.get(host) ?? new Map<string, Map<string, Draft>>();
  sessions.set(host, session);
  const tab = signal<WorkspacePanelTab>("files");
  type Opened = { path: string; from: string | null } & (
    | { mode: "diff"; committed?: string; line?: never }
    | { mode: "preview" | "edit"; line?: number; committed?: never }
  );
  const opened = signal<Opened | undefined>();
  /** Counts what was opened, a file or a diff. A file's view is made anew for each, and kept
   * from its preview into its editor: starting to edit opens nothing. */
  const visit = signal(0);
  const diff = signal<WorkspaceDiffView | undefined>();
  const file = signal<WorkspaceFileView | undefined>();
  const status = signal<WorkspaceStatusView | undefined>(seededDefault);
  const failure = signal<unknown>();
  const filesFailure = signal<unknown>();
  const openedFailure = signal<unknown>();
  const reading = signal(false);
  const fetchingTarget = signal<WorkspaceTarget | undefined>();
  const fetching = (target: WorkspaceTarget): boolean => {
    const active = fetchingTarget();
    return active !== undefined && sameTarget(active, target);
  };
  const instanceId = Symbol("workspace-state");
  const defaultSnapshotKey = workspaceSnapshotKey(address, defaultTarget);
  const expectedTreePath = seededDefault?.path ?? options.initialRootPath;
  const rawSeededTree = getWorkspaceTreeSnapshot(host, address, defaultTarget);
  const seededTree =
    rawSeededTree &&
    (expectedTreePath === undefined ||
      expectedTreePath === "" ||
      rawSeededTree.path === undefined ||
      rawSeededTree.path === "" ||
      rawSeededTree.path === expectedTreePath)
      ? rawSeededTree
      : undefined;
  const rawSavedTreeView = ((): WorkspaceTreeViewState | undefined => {
    const map = treeViewCache.get(host);
    return map ? getLru(map, defaultSnapshotKey) : undefined;
  })();
  const savedTreeView =
    rawSavedTreeView &&
    (expectedTreePath === undefined ||
      expectedTreePath === "" ||
      rawSavedTreeView.path === undefined ||
      rawSavedTreeView.path === "" ||
      rawSavedTreeView.path === expectedTreePath)
      ? rawSavedTreeView
      : undefined;
  const files = signal<string[] | undefined>(seededTree?.files);
  const partial = signal(seededTree?.truncated ?? false);
  const offsets = { files: 0, changes: 0 };
  const changeFolders = signal(new Map<string, boolean>());
  const folders = signal(new Map<string, boolean>(savedTreeView?.folders));
  const searching = signal(new Map<string, boolean>());
  const query = signal("");
  function persistTreeFolders(): void {
    if (options.skipInitialRead === true) {
      return;
    }
    const path = untracked(status)?.path ?? options.initialRootPath;
    setLru(
      mapOf(treeViewCache, host),
      defaultSnapshotKey,
      {
        folders: new Map(untracked(folders)),
        ...(path !== undefined && path !== "" ? { path } : {}),
      },
      SNAPSHOT_CACHE_MAX,
    );
  }
  const offset = (kind: WorkspaceTab): number => offsets[kind];
  const setOffset = (kind: WorkspaceTab, y: number): void => {
    offsets[kind] = y;
  };
  const expansion = (): Signal<Map<string, boolean>> =>
    tab() === "changes" ? changeFolders : query().trim() ? searching : folders;
  const expanded = (path: string): boolean =>
    expansion()().get(path) ??
    (tab() === "changes" ||
      query().trim() !== "" ||
      (files()?.length ?? 0) < 100);
  function toggle(path: string, isOpen: boolean): void {
    const targetMap = expansion();
    targetMap.update((map) => new Map(map).set(path, isOpen));
    if (targetMap === folders) {
      persistTreeFolders();
    }
  }
  let seenQuery = "";
  const changesFilter = signal(allChanges);
  const pullRequests = prSignalOf(host);
  const branchOf = (target: WorkspaceTarget): string | undefined =>
    checkouts()
      .find((one) => sameTarget(one.repo.target, target))
      ?.answer?.branch?.trim();
  const pullRequest = (
    target: WorkspaceTarget = defaultTarget,
  ): WorkspacePullRequestView | null => {
    const branch = branchOf(target);
    if (
      branch === undefined ||
      branch === "" ||
      !host.can("taskWorkspace.pullRequest")
    ) {
      return null;
    }
    return (
      pullRequests().get(prCacheKey(address, target, branch))?.pullRequest ??
      null
    );
  };
  const prAsked = prAskedOf(host);
  effect(() => {
    const nextQuery = query();
    if (nextQuery === seenQuery) {
      return;
    }
    seenQuery = nextQuery;
    offsets.files = 0;
    searching.set(new Map());
  });
  const words = signal("");
  const committing = signal(false);
  const notice = signal("");
  const saving = signal(false);
  const text = signal("");
  const issue = signal<unknown>();
  const disk = signal<WorkspaceFileView | undefined>();
  const draftVersion = draftVersionOf(host);
  const change = signal(0);
  const wrap = signal(false);
  const split = signal(false);
  const original = computed(() =>
    file()?.edit ? content(file()!) : undefined,
  );
  const dirty = (): boolean =>
    original() !== undefined && original() !== text();
  const requests = workspaceRequests();
  let filesAsked = false;
  let alive = true;
  const isAlive = (): boolean => alive;
  cleanup(() => {
    alive = false;
    requests.invalidateAll();
  });
  const changes = computed(() => sections().flatMap((one) => one.working));
  const working = (path: string): WorkspaceChangeView | undefined =>
    activeStatus()?.changes.find((c) => c.path === path);
  const plain = (): boolean => notGit(activeStatus() ?? status());
  const shown = computed(() => filterFiles(files() ?? [], query()));
  const listShown = (): boolean => opened() === undefined;
  const resolvedPath = (): string | undefined =>
    activeStatus()?.path ??
    (sameTarget(openedTarget(), defaultTarget)
      ? options.initialRootPath
      : undefined);
  /** The checkout on disk: host, requested target, and resolved checkout path. */
  const checkoutOf = (checkout: WorkspaceTarget, dir: string): string =>
    readingCheckoutKey(address, checkout, dir);
  const checkoutKey = (): string =>
    checkoutOf(openedTarget(), resolvedPath() ?? "");
  const cache = (): Map<string, Draft> | undefined =>
    session.get(checkoutKey());
  const canSearch = (): boolean =>
    host.can("taskWorkspace.search") && host.can("taskWorkspace.file");
  const searchScope = computed((): string =>
    JSON.stringify([
      checkoutKey(),
      activeStatus()?.branch,
      hostIdentity(host.address()),
      canSearch(),
    ]),
  );
  async function search(
    request: WorkspaceSearch,
  ): Promise<WorkspaceSearchResult> {
    // A local declaration needs no round trip, including when it only exists in a draft.
    const current = file();
    if (request.mode === "definition" && current?.kind === "text") {
      const local = workspaceMatches(current.path, text().split("\n"), request);
      if (local.length > 0) {
        return {
          matches: local.slice(0, WORKSPACE_MATCH_LIMIT),
          truncated: current.truncated || local.length > WORKSPACE_MATCH_LIMIT,
        };
      }
    }
    const checkout = checkoutKey();
    const result = await host.call("taskWorkspace", "search", {
      ...openedTarget(),
      ...request,
    });
    // Drafts stay on this device. Replace hits on the saved version with the lines the reader sees.
    const pending = session.get(checkout);
    if (!pending || pending.size === 0) {
      return result;
    }
    const matches: WorkspaceMatch[] = [];
    for (const [path, draft] of pending) {
      matches.push(...workspaceMatches(path, draft.text.split("\n"), request));
      if (matches.length > WORKSPACE_MATCH_LIMIT) {
        break;
      }
    }
    matches.push(...result.matches.filter((hit) => !pending.has(hit.path)));
    return {
      matches: matches.slice(0, WORKSPACE_MATCH_LIMIT),
      truncated: result.truncated || matches.length > WORKSPACE_MATCH_LIMIT,
    };
  }
  const history = options.history ?? signal<CodeVisit[]>([]);
  const position = signal<CodeLocation>();
  let caret: CodeLocation | null = null;
  const cursor = (): CodeLocation | null => caret;
  function trackCaret(line: number, column: number): void {
    const current = opened();
    if (current) {
      caret = { path: current.path, line, column };
    }
  }
  function rememberLocation(origin = caret): void {
    if (
      !origin ||
      origin.path !== opened()?.path ||
      file()?.kind !== "text" ||
      !canSearch()
    ) {
      return;
    }
    const point = {
      ...origin,
      editing: opened()?.mode === "edit",
      checkout: checkoutKey(),
    };
    history.update((visits) => [...visits.slice(-59), point]);
  }
  const previousLocation = (): CodeVisit | undefined =>
    history().findLast((entry) => entry.checkout === checkoutKey());
  // Keep a mounted editor (and its undo stack) for a jump within an already open file.
  function reveal(location: CodeLocation): void {
    caret = location;
    position.set({ ...location });
    if (location.editing === true) {
      startEditing();
    }
  }
  function goTo(location: CodeLocation): void {
    if (location.path === file()?.path) {
      reveal(location);
    } else if (options.openLocation) {
      options.openLocation(location);
    } else {
      void edit(
        location.path,
        location.line,
        location.editing !== true,
        location.column,
      );
    }
  }
  function goBack(): void {
    const last = previousLocation();
    if (!last) {
      return;
    }
    history.update((visits) => visits.filter((entry) => entry !== last));
    goTo(last);
  }
  const drafts = computed(() => {
    draftVersion();
    return [...(cache()?.keys() ?? [])];
  });
  const readCache = mapOf(readings, host);
  const readPlaces = mapOf(places, host);
  /** The file exactly: from which checkout, which path, and against which snapshot. */
  const keyOf = readingEntryKey;
  const openedKey = (kind: WorkspacePlaceKind = "file"): string => {
    const at = opened();
    if (!at) {
      return "";
    }
    const base =
      kind === "file"
        ? keyOf(checkoutKey(), at.path, null, null)
        : keyOf(checkoutKey(), at.path, at.committed ?? null, at.from ?? null);
    return JSON.stringify([base, kind]);
  };
  /** The file an answer was read for: what the panel draws before it asks again. */
  function remember(key: string, currentReading: Reading): void {
    setLru(readCache, key, currentReading, READINGS_MAX);
  }
  /** A file whose bytes changed under its reading: only entries in this checkout are dropped. */
  function forget(path: string, checkout = checkoutKey()): void {
    for (const [key, entry] of readCache) {
      if (entry.checkout === checkout && entry.path === path) {
        readCache.delete(key);
      }
    }
  }
  /** Drop cached readings and positions for one checkout (after a commit or directory switch). */
  function forgetCheckout(checkout: string): void {
    for (const [key, entry] of readCache) {
      if (entry.checkout === checkout) {
        readCache.delete(key);
      }
    }
    for (const [key, entry] of readPlaces) {
      if (entry.checkout === checkout) {
        readPlaces.delete(key);
      }
    }
  }
  /** Drop only one cached field (`diff` or `file`) when a fresh read fails. */
  function dropReading(key: string, field: "diff" | "file"): void {
    const existing = readCache.get(key);
    if (!existing) {
      return;
    }
    if (field === "diff") {
      if (existing.file) {
        readCache.set(key, {
          checkout: existing.checkout,
          path: existing.path,
          file: existing.file,
        });
      } else {
        readCache.delete(key);
      }
    } else if (existing.diff) {
      readCache.set(key, {
        checkout: existing.checkout,
        path: existing.path,
        diff: existing.diff,
      });
    } else {
      readCache.delete(key);
    }
  }
  /** The row at the top of the file or diff that is open: where its reader's eyes are. */
  const place = (kind: WorkspacePlaceKind = "file"): number | undefined =>
    getLru(readPlaces, openedKey(kind))?.row;
  function rememberPlace(row: number, kind: WorkspacePlaceKind = "file"): void {
    const at = opened();
    const key = openedKey(kind);
    if (!at || !key || readPlaces.get(key)?.row === row) {
      return;
    }
    setLru(
      readPlaces,
      key,
      { checkout: checkoutKey(), path: at.path, row },
      READINGS_MAX,
    );
  }
  function update(value: string): void {
    text.set(value);
    const base = file();
    if (!base?.edit) {
      return;
    }
    const entries = cache() ?? new Map<string, Draft>();
    if (dirty()) {
      entries.set(base.path, { base, text: value });
    } else {
      entries.delete(base.path);
    }
    if (entries.size > 0) {
      session.set(checkoutKey(), entries);
    } else {
      session.delete(checkoutKey());
    }
    touchDrafts(host);
  }

  /** Only a status response applied to this workspace returns its request number. */
  async function read(
    request?:
      | { target: WorkspaceTarget; fetch?: true }
      | { target: WorkspaceTarget; branch: string },
  ): Promise<number | undefined> {
    const requestId = requests.status.begin();
    const isFetch = Boolean(request && "fetch" in request && request.fetch);
    reading.set(true);
    if (isFetch && request) {
      fetchingTarget.set(request.target);
    }
    try {
      type CheckoutRow = {
        repo: WorkspaceRepo;
        answer: WorkspaceStatusView | undefined;
        problem: unknown;
      };
      type ReadStep =
        | { skipped: true; fallback: CheckoutRow }
        | { skipped: false; entry: CheckoutRow };
      const steps = await Promise.all(
        scopeRepos.map(async (repo, index): Promise<ReadStep> => {
          // A selection or fetch belongs to one checkout. Preserve the other
          // snapshots, including their individual network failures.
          const previous = checkouts().at(index);
          if (request && previous && !sameTarget(request.target, repo.target)) {
            return { skipped: true, fallback: previous };
          }
          try {
            const answer =
              request && "branch" in request
                ? await host.call("taskWorkspace", "setComparison", {
                    ...repo.target,
                    ...(request.branch ? { branch: request.branch } : {}),
                  })
                : await host.call(
                    "taskWorkspace",
                    "status",
                    {
                      ...repo.target,
                      ...(isFetch ? { refreshRemote: true } : {}),
                    },
                    isFetch
                      ? { timeoutMs: FETCH_REMOTE_TIMEOUT_MS }
                      : undefined,
                  );
            if (!Array.isArray(answer.changes)) {
              throw new Error(uiText("workspaceFailed"));
            }
            return {
              skipped: false,
              entry: { repo, answer, problem: undefined as unknown },
            };
          } catch (problem) {
            const kept = checkouts()[index] ?? previous;
            if (isFetch && kept?.answer) {
              return {
                skipped: false,
                entry: {
                  repo,
                  answer: {
                    ...kept.answer,
                    ...(kept.answer.comparison
                      ? {
                          comparison: {
                            ...kept.answer.comparison,
                            freshness: "failed" as const,
                          },
                        }
                      : {}),
                  },
                  problem: undefined as unknown,
                },
              };
            }
            return {
              skipped: false,
              entry: { repo, answer: undefined, problem },
            };
          }
        }),
      );
      if (!requests.status.isCurrent(requestId)) {
        return undefined;
      }
      const latest = checkouts();
      const answers = steps.map((step, index) =>
        step.skipped ? (latest[index] ?? step.fallback) : step.entry,
      );
      for (const row of answers) {
        if (row.answer) {
          setWorkspaceStatusSnapshot(
            host,
            address,
            row.repo.target,
            row.answer,
          );
        } else if (codeOf(row.problem) === "no_workspace") {
          clearWorkspaceStatusSnapshot(host, address, row.repo.target);
          clearWorkspaceTreeSnapshot(host, address, row.repo.target);
          clearWorkspaceTreeView(host, address, row.repo.target);
        }
      }
      checkouts.set(answers);
      const selected =
        answers.find((row) => sameTarget(row.repo.target, defaultTarget)) ??
        answers.at(0);
      if (!selected?.answer) {
        if (selected?.problem !== undefined) {
          failure.set(selected.problem);
        }
        if (codeOf(selected?.problem) === "no_workspace") {
          files.set(undefined);
          partial.set(false);
          requests.tree.invalidate();
        }
        if (!answers.some((row) => row.answer)) {
          status.set(undefined);
          return requestId;
        }
        // Keep other checkouts available without redirecting commits to them.
        // Do not fabricate `isGit: false`: the selected repo failed to read, so whether it is a
        // git repository is unknown (and must not display "Not a Git repository").
        status.set({
          path: "",
          branch: null,
          changes: [],
          plus: 0,
          minus: 0,
          truncated: false,
        });
        gitless.set(false);
        return requestId;
      }
      const previousPath = status()?.path;
      const pathChanged =
        previousPath !== undefined && previousPath !== selected.answer.path;
      const cachedTree = treeCache
        .get(host)
        ?.get(workspaceSnapshotKey(address, defaultTarget));
      const staleCachedTreePath =
        cachedTree?.path !== undefined &&
        cachedTree.path !== "" &&
        cachedTree.path !== selected.answer.path;
      const cachedTreeView = treeViewCache
        .get(host)
        ?.get(workspaceSnapshotKey(address, defaultTarget));
      const staleTreeViewPath =
        cachedTreeView?.path !== undefined &&
        cachedTreeView.path !== "" &&
        cachedTreeView.path !== selected.answer.path;
      if (pathChanged) {
        forgetCheckout(checkoutOf(defaultTarget, previousPath));
        back();
      }
      if (pathChanged || staleCachedTreePath || staleTreeViewPath) {
        clearWorkspaceTreeView(host, address, defaultTarget);
        folders.set(new Map());
        offsets.files = 0;
      }
      if (pathChanged || staleCachedTreePath) {
        clearWorkspaceTreeSnapshot(host, address, defaultTarget);
        files.set(undefined);
        partial.set(false);
        requests.tree.invalidate();
      }
      status.set(selected.answer);
      failure.set(undefined);
      gitless.set(
        answers.some((row) => row.answer) &&
          answers.every((row) => row.answer?.isGit === false),
      );
      if ((pathChanged || staleCachedTreePath) && filesAsked) {
        void readFiles();
      }
      if (request && "branch" in request) {
        notifyWorkspaceMutated(host, request.target, instanceId);
      }
      return requestId;
    } finally {
      if (requests.status.isCurrent(requestId)) {
        reading.set(false);
        fetchingTarget.set(undefined);
      }
    }
  }

  async function fetchRemote(target: WorkspaceTarget): Promise<void> {
    const done = await read({ target, fetch: true });
    if (done === undefined) {
      return;
    }
    if (filesAsked && sameTarget(target, defaultTarget)) {
      void readFiles();
    }
    const row = checkouts().find((one) => sameTarget(one.repo.target, target));
    const answer = row?.answer;
    const branch = answer?.branch;
    if (
      answer?.isGit !== false &&
      typeof branch === "string" &&
      branch !== ""
    ) {
      void readPullRequest(target, branch, { refresh: true });
    }
    notifyWorkspaceMutated(host, target, instanceId);
  }

  /** Non-blocking, cached PR/MR lookup for one checkout; degrades silently on any failure. */
  async function readPullRequest(
    target: WorkspaceTarget,
    branch: string | null | undefined,
    prOptions?: { refresh?: boolean },
  ): Promise<void> {
    await readSharedPullRequest(
      host,
      address,
      { target, branch },
      (): string | undefined => branchOf(target),
      isAlive,
      prOptions,
    );
  }

  function refreshPullRequests(force = false): void {
    if (!alive || !host.can("taskWorkspace.pullRequest")) {
      return;
    }
    for (const row of checkouts()) {
      if (
        row.answer?.isGit === false ||
        row.answer?.branch === undefined ||
        row.answer.branch === null ||
        row.answer.branch === ""
      ) {
        prAsked.delete(prTargetScopeKey(address, row.repo.target));
        continue;
      }
      void readPullRequest(row.repo.target, row.answer.branch, {
        refresh: force,
      });
    }
  }

  async function readFiles(): Promise<void> {
    filesAsked = true;
    const requestId = requests.tree.begin();
    try {
      const answer = await host.call("taskWorkspace", "tree", defaultTarget);
      if (!requests.tree.isCurrent(requestId)) {
        return;
      }
      const path = status()?.path ?? options.initialRootPath;
      setWorkspaceTreeSnapshot(host, address, defaultTarget, {
        files: answer.files,
        truncated: answer.truncated,
        ...(path !== undefined && path !== "" ? { path } : {}),
      });
      if (!sameStringList(untracked(files), answer.files)) {
        files.set(answer.files);
      }
      if (untracked(partial) !== answer.truncated) {
        partial.set(answer.truncated);
      }
      filesFailure.set(undefined);
    } catch (problem) {
      if (!requests.tree.isCurrent(requestId)) {
        return;
      }
      if (codeOf(problem) === "no_workspace") {
        clearWorkspaceTreeSnapshot(host, address, defaultTarget);
        clearWorkspaceTreeView(host, address, defaultTarget);
        files.set(undefined);
        partial.set(false);
      }
      filesFailure.set(problem);
    }
  }

  function back(): void {
    clearOpened();
    openedTarget.set(defaultTarget);
  }

  function clearOpened(): number {
    caret = null;
    position.set(undefined);
    const requestId = requests.opened.begin();
    review.set(undefined);
    opened.set(undefined);
    diff.set(undefined);
    file.set(undefined);
    openedFailure.set(undefined);
    issue.set(undefined);
    disk.set(undefined);
    return requestId;
  }

  async function showDiff(
    path: string,
    from: string | null,
    committed?: string,
    group?: Review,
  ): Promise<number | undefined> {
    const requestId = clearOpened();
    visit.update((count) => count + 1);
    review.set(group);
    opened.set({
      mode: "diff",
      path,
      from,
      ...(committed !== undefined && committed !== "" ? { committed } : {}),
    });
    const checkout = checkoutKey();
    const key = keyOf(checkout, path, committed ?? null, from);
    // What this file's diff was when it was last read is on screen in this frame; the answer
    // still comes, and replaces it if the file changed under it.
    const known = getLru(readCache, key)?.diff;
    if (known) {
      diff.set(known);
    }
    try {
      const answer = await host.call("taskWorkspace", "diff", {
        ...openedTarget(),
        path,
        ...(committed !== undefined && committed !== "" ? { committed } : {}),
        ...(from !== null && from !== "" ? { from } : {}),
      });
      if (!requests.opened.isCurrent(requestId)) {
        return undefined;
      }
      remember(key, { ...readCache.get(key), checkout, path, diff: answer });
      // The rows on screen are this answer already: keep the ones drawn, and their place.
      if (!sameDiff(known, answer)) {
        diff.set(answer);
      }
      return requestId;
    } catch (problem) {
      if (!requests.opened.isCurrent(requestId)) {
        return undefined;
      }
      if (known) {
        dropReading(key, "diff");
        diff.set(undefined);
      }
      openedFailure.set(problem);
      return undefined;
    }
  }

  async function open(
    path: string,
    from: string | null,
  ): Promise<number | undefined> {
    openedTarget.set(defaultTarget);
    change.set(0);
    const preview = Boolean(workspaceImageMime(path));
    if (preview || !opensOnDiff(status(), path)) {
      await edit(path, undefined, preview);
      return undefined;
    }
    const request = await showDiff(path, from ?? working(path)?.from ?? null);
    return request;
  }

  function openReference(path: string, at?: number): void {
    openedTarget.set(defaultTarget);
    change.set(0);
    void edit(path, at, true);
  }

  async function openChange(
    item: ListedChange,
    group?: Review,
  ): Promise<number | undefined> {
    openedTarget.set(item.target);
    change.set(0);
    const request = await showDiff(item.path, item.from, item.committed, group);
    return request;
  }

  async function edit(
    path: string,
    at?: number,
    preview = false,
    column?: number,
  ): Promise<void> {
    const requestId = clearOpened();
    visit.update((count) => count + 1);
    const from = working(path)?.from ?? null;
    // References open on numbered lines unless there is already a draft.
    caret = { path, line: at ?? 1, column: column ?? 0 };
    if (column !== undefined) {
      position.set(caret);
    }
    opened.set({
      path,
      from,
      line: at,
      mode: preview && cache()?.has(path) !== true ? "preview" : "edit",
    });
    await readFile(path, requestId);
  }

  // A refresh of the same file revalidates the mounted editor. Reopening it would reset
  // the reader's selection, focus and undo stack even when the file is unchanged.
  async function readFile(path: string, requestId: number): Promise<void> {
    const checkout = checkoutKey();
    const key = keyOf(checkout, path, null, null);
    const initialDraft = cache()?.get(path);
    const mounted = file();
    const known = mounted ?? initialDraft?.base ?? getLru(readCache, key)?.file;
    const initialText = mounted
      ? text()
      : (initialDraft?.text ?? (known && content(known)));
    if (!mounted && known && initialText !== undefined) {
      // The words of the last reading, drawn at once: the editor opens on them, and the
      // answer below replaces them only if the file changed and the reader has not typed yet.
      text.set(initialText);
      file.set(known);
    }
    try {
      const answer = await host.call("taskWorkspace", "file", {
        ...openedTarget(),
        path,
        ...(workspaceImageMime(path) && !initialDraft ? { image: true } : {}),
      });
      if (!requests.opened.isCurrent(requestId)) {
        return;
      }
      if (answer.path !== path) {
        throw new Error("Unexpected workspace file");
      }
      // Keep large image payloads only for the lifetime of this open file.
      if (answer.image) {
        dropReading(key, "file");
      } else {
        remember(key, { ...readCache.get(key), checkout, path, file: answer });
      }
      const liveDraft = initialDraft ?? cache()?.get(path);
      const userEdited =
        liveDraft !== undefined ||
        (initialText !== undefined && text() !== initialText);
      if (userEdited) {
        const base = liveDraft?.base ?? known;
        if (answer.edit?.version !== base?.edit?.version) {
          disk.set(answer);
          issue.set(uiText("workspaceChanged"));
        }
        return;
      }
      if (sameFile(known, answer)) {
        return;
      }
      text.set(content(answer));
      file.set(answer);
    } catch (problem) {
      if (!requests.opened.isCurrent(requestId)) {
        return;
      }
      const hasDraft =
        initialDraft !== undefined || cache()?.has(path) === true;
      if (hasDraft) {
        issue.set(problem);
        return;
      }
      if (known) {
        dropReading(key, "file");
        file.set(undefined);
      }
      openedFailure.set(problem);
    }
  }

  function startEditing(): void {
    const at = opened();
    if (at?.mode === "preview") {
      opened.set({ ...at, mode: "edit" });
    }
  }

  async function reload(): Promise<void> {
    const current = file();
    if (!current || saving()) {
      return;
    }
    const requestId = requests.opened.begin();
    const before = text();
    try {
      const latest = await host.call("taskWorkspace", "file", {
        ...openedTarget(),
        path: current.path,
      });
      if (!requests.opened.isCurrent(requestId) || before !== text()) {
        return;
      }
      if (!latest.edit) {
        disk.set(latest);
        issue.set(uiText("workspaceCannotReload"));
        return;
      }
      const checkout = checkoutKey();
      forget(current.path, checkout);
      remember(keyOf(checkout, current.path, null, null), {
        checkout,
        path: current.path,
        file: latest,
      });
      file.set(latest);
      update(content(latest));
      disk.set(undefined);
      issue.set(undefined);
    } catch (problem) {
      if (requests.opened.isCurrent(requestId)) {
        issue.set(problem);
      }
    }
  }

  async function save(): Promise<void> {
    const current = file();
    if (!current?.edit || saving() || !dirty() || !alive) {
      return;
    }
    const { path } = current;
    const requestId = requests.opened.begin();
    const sent = text();
    const savedScope = checkoutKey();
    const entries = session.get(savedScope);
    const pending = entries?.get(path);
    saving.set(true);
    issue.set(undefined);
    try {
      const savedTarget = openedTarget();
      const answer = await host.call("taskWorkspace", "save", {
        ...savedTarget,
        path,
        version: current.edit.version,
        text: sent,
      });
      if (!answer.edit) {
        throw new Error(uiText("workspaceReadOnly"));
      }
      // What was read before the write is not what is on disk now.
      forget(path, checkoutKey());
      clearWorkspaceTreeSnapshot(host, address, savedTarget);
      if (sameTarget(savedTarget, defaultTarget)) {
        requests.tree.invalidate();
      }
      // Never erase newer edits, including those made after this panel was remounted.
      if (entries && entries.get(path) === pending) {
        entries.delete(path);
        if (entries.size === 0) {
          session.delete(savedScope);
        }
        touchDrafts(host);
      }
      if (!isAlive()) {
        return;
      }
      if (requests.opened.isCurrent(requestId)) {
        file.set(answer);
        update(text());
        disk.set(undefined);
      }
      await read();
      if (!isAlive()) {
        return;
      }
      if (filesAsked && sameTarget(savedTarget, defaultTarget)) {
        void readFiles();
      }
      notifyWorkspaceMutated(host, savedTarget, instanceId);
      if (
        options.stayInEditorOnSave !== true &&
        requests.opened.isCurrent(requestId) &&
        !dirty() &&
        working(path)
      ) {
        await showDiff(path, working(path)?.from ?? null);
      }
    } catch (problem) {
      if (!requests.opened.isCurrent(requestId)) {
        return;
      }
      issue.set(problem);
      try {
        const latest = await host.call("taskWorkspace", "file", {
          ...openedTarget(),
          path,
        });
        if (requests.opened.isCurrent(requestId)) {
          disk.set(latest);
        }
      } catch {
        /* the draft and the original failure stay visible while disconnected */
      }
    } finally {
      saving.set(false);
    }
  }

  async function refresh(refreshOptions?: {
    includeFiles?: boolean;
    refreshPr?: boolean;
  }): Promise<void> {
    const requestId = requests.opened.current();
    if (refreshOptions?.refreshPr === true) {
      for (const row of checkouts()) {
        prAsked.delete(prTargetScopeKey(address, row.repo.target));
      }
    }
    const readingStatus = read();
    const shouldRefreshFiles =
      refreshOptions?.includeFiles === true ||
      (options.skipInitialRead !== true &&
        refreshOptions?.includeFiles !== false);
    if (shouldRefreshFiles) {
      if (filesAsked) {
        void readFiles();
      } else {
        clearWorkspaceTreeSnapshot(host, address, defaultTarget);
        files.set(undefined);
        partial.set(false);
        requests.tree.invalidate();
      }
    }
    await readingStatus;
    if (tab() === "changes") {
      refreshPullRequests(Boolean(refreshOptions?.refreshPr));
    }
    const at = opened();
    if (
      at &&
      requests.opened.isCurrent(requestId) &&
      !saving() &&
      !dirty() &&
      !failure()
    ) {
      if (at.mode !== "diff") {
        if (file()?.kind === "text" && issue() === undefined) {
          void readFile(at.path, requests.opened.begin());
        } else {
          void edit(
            at.path,
            position()?.line ?? at.line,
            at.mode === "preview",
            position()?.column,
          );
        }
      } else {
        const committed =
          at.committed !== undefined && at.committed !== ""
            ? (activeStatus()?.comparison?.committed?.snapshot ?? at.committed)
            : undefined;
        void showDiff(at.path, at.from, committed);
      }
    }
  }

  async function commit(): Promise<void> {
    const message = words().trim();
    if (
      defaultTarget.taskId === undefined ||
      defaultTarget.taskId === "" ||
      !message ||
      committing()
    ) {
      return;
    }
    committing.set(true);
    notice.set("");
    try {
      const made = await host.call("taskWorkspace", "commit", {
        taskId: defaultTarget.taskId,
        message,
        ...(defaultTarget.directoryId !== undefined &&
        defaultTarget.directoryId !== ""
          ? { directoryId: defaultTarget.directoryId }
          : {}),
        ...(defaultTarget.projectId !== undefined &&
        defaultTarget.projectId !== ""
          ? { projectId: defaultTarget.projectId }
          : {}),
      });
      if (!alive) {
        clearWorkspaceStatusSnapshot(host, address, defaultTarget);
        clearWorkspaceTreeSnapshot(host, address, defaultTarget);
        return;
      }
      words.set("");
      // HEAD moved: drop cached diffs, tree snapshot and places for this checkout only.
      clearWorkspaceStatusSnapshot(host, address, defaultTarget);
      clearWorkspaceTreeSnapshot(host, address, defaultTarget);
      requests.tree.invalidate();
      if (!filesAsked) {
        files.set(undefined);
        partial.set(false);
      }
      forgetCheckout(checkoutOf(defaultTarget, status()?.path ?? ""));
      forgetCheckout(checkoutOf(defaultTarget, ""));
      showToast({ title: uiText("workspaceCommitted", { hash: made.commit }) });
      await read();
      if (!isAlive()) {
        return;
      }
      if (filesAsked) {
        void readFiles();
      }
      notifyWorkspaceMutated(host, defaultTarget, instanceId);
    } catch (problem) {
      notice.set(commitFailure(problem));
    } finally {
      committing.set(false);
    }
  }

  const taskId = defaultTarget.taskId;
  const canAnnotateDiff = (): boolean => Boolean(taskId);
  const store = annotations.get(host) ?? {
    drafts: new Map<string, WorkspaceAnnotationDraft>(),
    empty: new Set<string>(),
    version: signal(0),
  };
  annotations.set(host, store);
  const { drafts: annotationStore, empty, version: annotationVersion } = store;
  const extendingRange = signal(false);
  const sendingAnnotation = signal(false);
  const annotationError = signal("");
  const annotationFocus = signal(0);
  const annotationDelivery = signal<"steer" | "queue">("steer");

  const activeRepo = (): string => {
    if (!many()) {
      return "";
    }
    return (
      checkouts().find((one) => sameTarget(one.repo.target, openedTarget()))
        ?.repo.label ??
      repos.find((one) => sameTarget(one.target, openedTarget()))?.label ??
      ""
    );
  };

  const annotationKey = (): string => {
    const at = opened();
    if (taskId === undefined || taskId === "" || at?.mode !== "diff") {
      return "";
    }
    return JSON.stringify([
      address,
      taskId,
      workspaceTargetKey(openedTarget()),
      Boolean(at.committed),
      at.path,
    ]);
  };

  effect(() => {
    annotationKey();
    extendingRange.set(false);
    annotationError.set("");
  });

  function changeAnnotation(
    key: string,
    entry?: WorkspaceAnnotationDraft,
  ): void {
    empty.delete(key);
    if (entry) {
      annotationStore.set(key, entry);
      // Only empty selections compete for space. Never discard unsent text.
      if (!hasAnnotationContent(entry)) {
        empty.add(key);
      }
      if (empty.size > EMPTY_SELECTIONS_MAX) {
        const oldest = empty.values().next().value;
        if (oldest !== undefined) {
          empty.delete(oldest);
          annotationStore.delete(oldest);
        }
      }
    } else {
      annotationStore.delete(key);
    }
    draftFlags.get(host)?.set(anyDrafts(host));
    annotationVersion.update((n) => n + 1);
  }

  const annotation = computed((): WorkspaceAnnotationDraft | undefined => {
    annotationVersion();
    const key = annotationKey();
    return key ? annotationStore.get(key) : undefined;
  });

  const annotationAccess = computed((): TaskAnnotationAccess => {
    if (taskId === undefined || taskId === "") {
      return { writable: false, reason: "no_worker" };
    }
    const detail = host.section<BoardTaskDetail>(`tasks.${taskId}`, "task");
    const fallback = host.tasks().find((one) => one.id === taskId);
    const currentTask = detail ?? fallback;
    if (!currentTask) {
      return host.state().missing[`tasks.${taskId}`]
        ? { writable: false, reason: "no_worker" }
        : { writable: false, reason: "loading" };
    }
    const agentId = executorOf(currentTask);
    const agent =
      agentId !== null && agentId !== "" ? host.agent(agentId) : undefined;
    const execChatId =
      detail?.executionConversationId ??
      (fallback && "executionConversationId" in fallback
        ? (fallback as BoardTaskDetail).executionConversationId
        : undefined);
    const convTarget =
      execChatId !== undefined && execChatId !== ""
        ? `conversations.${execChatId}`
        : "";
    const convInfo = convTarget
      ? host.section<ConversationInfo>(convTarget, "info")
      : undefined;
    const convSummary =
      execChatId !== undefined && execChatId !== ""
        ? host.conversation(execChatId)
        : undefined;
    const convMembers = convTarget
      ? (host.section<MemberView[]>(convTarget, "members") ??
        convSummary?.participants)
      : undefined;
    return resolveTaskAnnotationAccess({
      task: {
        id: currentTask.id,
        status: currentTask.status,
        archivedAt: currentTask.archivedAt,
        executionConversationId: execChatId,
        hasChildren:
          Boolean(detail?.children?.length) ||
          Boolean(currentTask.subtasks && currentTask.subtasks.total > 0),
        runsWithChildren: currentTask.runsWithChildren,
      },
      executor: agent ? { id: agent.id, name: agent.name } : undefined,
      conversationArchived: Boolean(
        convInfo?.archived ?? convSummary?.archived,
      ),
      members: convMembers,
      connected: host.state().status === "open",
    });
  });

  const annotationStale = computed((): boolean => {
    const current = annotation();
    if (!current) {
      return false;
    }
    return isSelectionStale(
      current.selection,
      diff(),
      activeStatus(),
      opened()?.committed,
      openedFailure() !== undefined,
    );
  });

  const annotationFormatted = computed(() => {
    const current = annotation();
    if (!current) {
      return;
    }
    return formatDiffAnnotation({
      view: current.originView,
      repo: current.originRepo,
      selection: current.selection,
      feedback: current.feedback,
    });
  });

  const annotationPreview = computed((): string => {
    const current = annotation();
    if (!current) {
      return "";
    }
    return current.customPreview ?? annotationFormatted()?.message ?? "";
  });

  const annotationTooLong = computed((): boolean => {
    const value = annotationPreview();
    return (
      value.length > MAX_MESSAGE_CHARS && charCount(value) > MAX_MESSAGE_CHARS
    );
  });

  const canSendAnnotation = computed((): boolean => {
    const current = annotation();
    const access = annotationAccess();
    if (!current || !access.writable || sendingAnnotation()) {
      return false;
    }
    if (
      annotationStale() ||
      current.previewNeedsUpdate ||
      annotationTooLong()
    ) {
      return false;
    }
    return hasAnnotationContent(current) && annotationPreview().trim() !== "";
  });

  function pickDiffLine(pointer: DiffLinePointer): void {
    const currentView = diff();
    const key = annotationKey();
    if (!currentView || !key || sendingAnnotation()) {
      return;
    }
    const existing = annotationStore.get(key);
    const canExtend =
      extendingRange() &&
      existing !== undefined &&
      existing.start.hunk === pointer.hunk &&
      compatibleSelectionSides(existing.start.side, pointer.side);
    const nextStart = canExtend ? existing.start : pointer;
    const nextEnd = pointer;
    extendingRange.set(false);
    const nextSelection = resolveDiffSelection(
      currentView,
      nextStart,
      nextEnd,
      activeStatus(),
      opened()?.committed,
    );
    if (!nextSelection) {
      return;
    }
    const hadCustom = existing !== undefined && existing.customPreview !== null;
    changeAnnotation(key, {
      originView: currentView,
      originRepo: activeRepo(),
      start: nextStart,
      end: nextEnd,
      selection: nextSelection,
      feedback: existing?.feedback ?? "",
      customPreview: existing?.customPreview ?? null,
      previewNeedsUpdate: hadCustom,
      attempt: existing?.attempt,
    });
    annotationError.set("");
    if (!existing) {
      annotationFocus.update((n) => n + 1);
    }
  }

  function annotateCurrent(stopIndex: number, isSplit: boolean): void {
    if (sendingAnnotation()) {
      return;
    }
    if (annotation() && !annotationStale()) {
      annotationFocus.update((n) => n + 1);
      return;
    }
    const currentView = diff();
    if (!currentView) {
      return;
    }
    const pointer = defaultAnchorInDiff(currentView, stopIndex, isSplit);
    if (pointer) {
      pickDiffLine(pointer);
      annotationFocus.update((n) => n + 1);
    }
  }

  function setAnnotationFeedback(value: string): void {
    const key = annotationKey();
    const existing = key ? annotationStore.get(key) : undefined;
    if (!key || !existing || sendingAnnotation()) {
      return;
    }
    changeAnnotation(key, {
      ...existing,
      feedback: value,
    });
    annotationError.set("");
  }

  function setAnnotationPreview(value: string): void {
    const key = annotationKey();
    const existing = key ? annotationStore.get(key) : undefined;
    if (!key || !existing || sendingAnnotation()) {
      return;
    }
    changeAnnotation(key, {
      ...existing,
      customPreview: value,
      previewNeedsUpdate: false,
    });
    annotationError.set("");
  }

  function resetAnnotationPreview(): void {
    const key = annotationKey();
    const existing = key ? annotationStore.get(key) : undefined;
    if (!key || !existing || sendingAnnotation()) {
      return;
    }
    changeAnnotation(key, {
      ...existing,
      customPreview: null,
      previewNeedsUpdate: false,
    });
    annotationError.set("");
  }

  function cancelAnnotation(): void {
    if (sendingAnnotation()) {
      return;
    }
    const key = annotationKey();
    if (key) {
      changeAnnotation(key);
    }
    extendingRange.set(false);
    annotationError.set("");
  }

  function currentAnnotationRead(read: {
    status: number | undefined;
    opened: number | undefined;
  }): boolean {
    return (
      alive &&
      requests.opened.isCurrent(read.opened) &&
      requests.status.isCurrent(read.status)
    );
  }

  function currentAnnotationRecipient(
    key: string,
    current: WorkspaceAnnotationDraft,
    access: Extract<TaskAnnotationAccess, { writable: true }>,
  ) {
    if (
      annotationKey() !== key ||
      annotationStore.get(key) !== current ||
      annotationStale()
    ) {
      return;
    }
    const recipient = annotationAccess();
    if (
      !recipient.writable ||
      recipient.conversationId !== access.conversationId ||
      recipient.executorId !== access.executorId
    ) {
      return;
    }
    return recipient;
  }

  async function sendAnnotation(): Promise<void> {
    if (
      !canSendAnnotation() ||
      !alive ||
      taskId === undefined ||
      taskId === ""
    ) {
      return;
    }
    const key = annotationKey();
    const current = key ? annotationStore.get(key) : undefined;
    const access = annotationAccess();
    if (!key || !current || !access.writable || access.taskId !== taskId) {
      return;
    }
    const sentText = annotationPreview();
    if (sentText.trim() === "") {
      return;
    }
    const at = opened();
    if (!at) {
      return;
    }
    const attempt =
      current.attempt?.text === sentText &&
      current.attempt.conversationId === access.conversationId
        ? current.attempt
        : {
            text: sentText,
            conversationId: access.conversationId,
            id: crypto.randomUUID(),
          };
    sendingAnnotation.set(true);
    annotationError.set("");
    try {
      // Another client can change the checkout or reassign the task while either request is in flight.
      const openedAt = requests.opened.current();
      const statusRequest = await read({ target: openedTarget() });
      if (!currentAnnotationRead({ status: statusRequest, opened: openedAt })) {
        return;
      }
      const fresh = activeStatus();
      if (!fresh) {
        annotationError.set(uiText("workspaceFailed"));
        return;
      }
      const committed =
        at.committed !== undefined && at.committed !== ""
          ? (fresh.comparison?.committed?.snapshot ?? at.committed)
          : undefined;
      const diffRequest = await showDiff(at.path, at.from, committed, review());
      if (
        !currentAnnotationRead({ status: statusRequest, opened: diffRequest })
      ) {
        return;
      }
      const recipient = currentAnnotationRecipient(key, current, access);
      if (!recipient) {
        return;
      }
      const sent = { ...current, attempt };
      changeAnnotation(key, sent);
      await host.call<ConversationResults["send"]>("conversations", "send", {
        conversationId: recipient.conversationId,
        expectedAgentId: recipient.executorId,
        clientId: attempt.id,
        text: sentText,
        mode:
          recipient.workerBusy && annotationDelivery() === "queue"
            ? "queue"
            : "steer",
      });
      if (annotationStore.get(key) !== sent) {
        return;
      }
      changeAnnotation(key);
      if (!isAlive()) {
        return;
      }
      extendingRange.set(false);
      annotationError.set("");
      showToast({
        title: access.executorName
          ? uiText("workspaceCommentSent", { name: access.executorName })
          : uiText("workspaceCommentSentGeneric"),
      });
    } catch (problem) {
      if (alive) {
        annotationError.set(annotationSendErrorText(problem, host.names));
      }
    } finally {
      sendingAnnotation.set(false);
    }
  }

  function discardDraft(path = file()?.path): void {
    if (path === undefined || path === "") {
      return;
    }
    const entries = cache();
    if (entries) {
      entries.delete(path);
      if (entries.size === 0) {
        session.delete(checkoutKey());
      }
      touchDrafts(host);
    }
    const base = file();
    if (base?.path === path && base.edit) {
      text.set(content(base));
    }
    issue.set(undefined);
    disk.set(undefined);
  }

  let prefetchInFlight = 0;
  const prefetching = new Set<string>();

  /** Best-effort warm-up of one diff into `readCache` on hover or keyboard focus. */
  function prefetchDiff(item: ListedChange): void {
    if (!alive || prefetchInFlight >= PREFETCH_CONCURRENCY) {
      return;
    }
    const repoPath =
      checkouts().find((one) => sameTarget(one.repo.target, item.target))
        ?.answer?.path ??
      status()?.path ??
      options.initialRootPath ??
      "";
    const checkout = checkoutOf(item.target, repoPath);
    const key = keyOf(checkout, item.path, item.committed ?? null, item.from);
    if (readCache.get(key)?.diff || prefetching.has(key)) {
      return;
    }
    prefetching.add(key);
    prefetchInFlight += 1;
    void host
      .call("taskWorkspace", "diff", {
        ...item.target,
        path: item.path,
        ...(item.committed !== undefined && item.committed !== ""
          ? { committed: item.committed }
          : {}),
        ...(item.from !== null && item.from !== "" ? { from: item.from } : {}),
      })
      .then((answer) => {
        if (!alive) {
          return;
        }
        remember(key, {
          ...readCache.get(key),
          checkout,
          path: item.path,
          diff: answer,
        });
      })
      .catch(() => undefined)
      .finally(() => {
        prefetching.delete(key);
        prefetchInFlight = Math.max(0, prefetchInFlight - 1);
      });
  }

  /** Best-effort warm-up of one text file into `readCache` on hover or keyboard focus. */
  function prefetchFile(path: string): void {
    if (
      !alive ||
      prefetchInFlight >= PREFETCH_CONCURRENCY ||
      workspaceImageMime(path)
    ) {
      return;
    }
    const checkout = checkoutOf(
      defaultTarget,
      status()?.path ?? options.initialRootPath ?? "",
    );
    const key = keyOf(checkout, path, null, null);
    if (readCache.get(key)?.file || prefetching.has(key)) {
      return;
    }
    prefetching.add(key);
    prefetchInFlight += 1;
    void host
      .call("taskWorkspace", "file", {
        ...defaultTarget,
        path,
      })
      .then((answer) => {
        if (!alive || answer.path !== path || answer.image) {
          return;
        }
        remember(key, {
          ...readCache.get(key),
          checkout,
          path,
          file: answer,
        });
      })
      .catch(() => undefined)
      .finally(() => {
        prefetching.delete(key);
        prefetchInFlight = Math.max(0, prefetchInFlight - 1);
      });
  }

  let autoTimer: ReturnType<typeof setTimeout> | undefined;
  const cancelAutoRefresh = (): void => {
    if (autoTimer !== undefined) {
      clearTimeout(autoTimer);
      autoTimer = undefined;
    }
  };
  cleanup(cancelAutoRefresh);

  function scheduleAutoRefresh(autoOptions?: { immediate?: boolean }): void {
    if (!alive || host.state().status !== "open") {
      return;
    }
    if (fetchingTarget() !== undefined || committing() || saving()) {
      return;
    }
    cancelAutoRefresh();
    const run = (): void => {
      autoTimer = undefined;
      if (!alive || host.state().status !== "open") {
        return;
      }
      if (fetchingTarget() !== undefined || committing() || saving()) {
        return;
      }
      void refresh();
    };
    if (autoOptions?.immediate === true) {
      run();
    } else {
      autoTimer = setTimeout(run, AUTO_REFRESH_DEBOUNCE_MS);
    }
  }

  if (options.skipInitialRead !== true) {
    effect(() => void untracked(read));
    effect(() => {
      if (tab() === "files" && status() !== undefined && !filesAsked) {
        void untracked(readFiles);
      }
    });
    // Lazily query PR status in the background when the Changes tab is open, without blocking status/tree.
    effect(() => {
      if (tab() !== "changes") {
        return;
      }
      const rows = checkouts();
      if (rows.length === 0) {
        return;
      }
      untracked(() => {
        refreshPullRequests(false);
      });
    });
    // Auto-refresh when the app returns to foreground.
    let wasActive = untracked(lifecycle) === "active";
    effect(() => {
      const now = lifecycle() === "active";
      if (now && !wasActive) {
        untracked(() => {
          scheduleAutoRefresh();
        });
      }
      wasActive = now;
    });
    // Auto-refresh when reconnecting to the host.
    let wasOpen = untracked(() => host.state().status === "open");
    effect(() => {
      const nowOpen = host.state().status === "open";
      if (nowOpen && !wasOpen) {
        untracked(() => {
          scheduleAutoRefresh();
        });
      }
      wasOpen = nowOpen;
    });
    // Auto-refresh when an agent run or tool step finishes on this task or chat.
    let lastActivity: string | undefined;
    effect(() => {
      const sig = workspaceActivitySignature(host, defaultTarget);
      if (lastActivity === undefined) {
        lastActivity = sig;
        return;
      }
      if (sig === lastActivity) {
        return;
      }
      lastActivity = sig;
      untracked(() => {
        scheduleAutoRefresh();
      });
    });
    // Auto-refresh when another workspace view (e.g. central file tab) saves or mutates this repo.
    const mutationSig = workspaceMutationSignal(host);
    const scopeKeys = new Set(
      scopeRepos.map((repo) => workspaceTargetKey(repo.target)),
    );
    let lastMutationSeq = untracked(mutationSig).seq;
    effect(() => {
      const event = mutationSig();
      if (event.seq === lastMutationSeq) {
        return;
      }
      lastMutationSeq = event.seq;
      if (event.source === instanceId) {
        return;
      }
      if (!scopeKeys.has(event.targetKey)) {
        return;
      }
      untracked(() => {
        scheduleAutoRefresh({ immediate: true });
      });
    });
  }
  return {
    instanceId,
    discardDraft,
    prefetchDiff,
    prefetchFile,
    sections,
    activeStatus,
    openedTarget,
    canSearch,
    searchScope,
    search,
    position,
    trackCaret,
    rememberLocation,
    previousLocation,
    cursor,
    reveal,
    goTo,
    goBack,
    review,
    offset,
    setOffset,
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
    fetching,
    files,
    query,
    changesFilter,
    pullRequest,
    words,
    committing,
    notice,
    changes,
    plain,
    shown,
    listShown,
    read,
    fetchRemote,
    readFiles,
    refresh,
    open,
    openReference,
    openChange,
    many,
    gitless,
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
    change,
    wrap,
    split,
    startEditing,
    reload,
    showDiff,
    visit,
    place,
    rememberPlace,
    canAnnotateDiff,
    annotation,
    annotationAccess,
    annotationStale,
    annotationFormatted,
    annotationPreview,
    annotationTooLong,
    canSendAnnotation,
    extendingRange,
    sendingAnnotation,
    annotationError,
    annotationFocus,
    annotationDelivery,
    pickDiffLine,
    annotateCurrent,
    setAnnotationFeedback,
    setAnnotationPreview,
    resetAnnotationPreview,
    cancelAnnotation,
    sendAnnotation,
  };
}

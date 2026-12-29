/**
 * Central workspace tab strip state: pure tab operations (dedupe, neighbor selection, path
 * formatting) plus a per-host, per-scope in-memory store so switching tasks or chats never
 * leaks open tabs across scopes.
 */
import {
  reviewSourceLabel,
  type ArtifactKind,
  type BrowserBackendMode,
  type BrowserNodeKind,
  type BrowserProfileView,
  type BrowserTabState,
  type ConversationSummary,
  type WorkspaceBrowserInfo,
  type WorkspaceSessionInfo,
  type WorkspaceTarget,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { batch, signal, type Signal } from "nsh";
import { uiText } from "../../i18n";
import type { OpenArtifactInput } from "../../services/artifacts";
import type { useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";
import { logProblem } from "../../services/problem-text";
import { browserTabDisplayTitle } from "./browser-session";
import type { CodeVisit } from "./workspace-state";
import type { WorkspaceReviewDraft } from "./workspace-review-draft";
import type { ChangesReview } from "./workspace-review-guide";
import { createPullReview, type PullReview } from "./workspace-pr-review";
import {
  baseName,
  type ChangeFilter,
  workspaceTargetKey as targetKey,
} from "./workspace-tree";

export const MAIN_TAB_ID = "main";

export interface CenterFileTab {
  kind: "file";
  id: string;
  target: WorkspaceTarget;
  path: string;
  rootPath?: string | undefined;
  line?: number | undefined;
  column?: number | undefined;
  editing?: boolean | undefined;
  /** Whether the tab opened on the file's Git diff or on the file's contents. */
  mode?: "file" | "diff" | undefined;
  from?: string | null | undefined;
  committed?: string | undefined;
  /** Bumped when re-opening the same file at a cited line or switching mode without remounting. */
  jumpSeq: number;
}

interface WorkspaceComparison {
  pullRequests?: never;
  committed?: string | undefined;
  baseline?: string | undefined;
  rootPath?: string | undefined;
  repoLabel?: string | undefined;
  /** The visible subset when this group was last opened from the workspace. */
  filter?: ChangeFilter | undefined;
}

type OpenChangesInput =
  | (WorkspaceComparison & { target: WorkspaceTarget; guided?: boolean })
  | { target: WorkspaceTarget; pullRequests: readonly string[] };

interface ChangesTab {
  kind: "changes";
  id: string;
  target: WorkspaceTarget;
}

/** A provider snapshot has no local checkout or branch comparison. */
export interface PullChangesTab extends ChangesTab {
  pullRequests: PullReview;
  review: Signal<ChangesReview>;
}

export interface WorkspaceChangesTab extends ChangesTab, WorkspaceComparison {
  review?: Signal<ChangesReview> | undefined;
  refreshSeq: number;
}

export type CenterChangesTab = WorkspaceChangesTab | PullChangesTab;

export interface CenterTerminalTab {
  kind: "terminal";
  id: string;
  target: WorkspaceTarget;
  terminalId: string;
  rootPath?: string | undefined;
  number: number;
}

export interface CenterBrowserTab {
  kind: "browser";
  id: string;
  target: WorkspaceTarget;
  browserId: string;
  nodeId: string;
  nodeKind: BrowserNodeKind;
  nodeLabel: string;
  mode: BrowserBackendMode;
  profile: BrowserProfileView;
  initialState: BrowserTabState;
  number: number;
}

export interface WorkspaceDraft {
  session: WorkspaceSessionInfo;
  accepted: boolean;
}

export interface CenterSessionTab {
  nameSource?: WorkspaceSessionInfo["nameSource"];
  draft?: WorkspaceDraft;
  kind: "session";
  id: string;
  conversationId: string;
  taskId: string;
  directoryId: string;
  machineId: string;
  name: string;
  number: number;
}

export interface CenterSubagentTab {
  kind: "subagent";
  id: string;
  sessionId: string;
  childKey: string;
  name: string;
  taskId?: string | undefined;
  conversationId?: string | undefined;
  number: number;
}

export interface CenterArtifactTab {
  kind: "artifact";
  id: string;
  artifactId: string;
  /** Currently viewed version; undefined tracks latest. */
  version?: number | undefined;
  mode: "preview" | "source" | "diff";
  diffFromVersion?: number | undefined;
  title: string;
  artifactKind?: ArtifactKind | undefined;
  jumpSeq: number;
}

export interface CenterSwarmWorkerTab {
  kind: "swarmWorker";
  id: string;
  taskId: string;
  conversationId: string;
  memberName: string;
}

export type CenterTab =
  | CenterFileTab
  | CenterChangesTab
  | CenterTerminalTab
  | CenterBrowserTab
  | CenterSessionTab
  | CenterSubagentTab
  | CenterArtifactTab
  | CenterSwarmWorkerTab;

type OpenFileInput = Omit<CenterFileTab, "kind" | "id" | "jumpSeq">;

export interface CenterOpenActions {
  reviewDraft?: WorkspaceReviewDraft["forTarget"] | undefined;
  openFile: (input: OpenFileInput) => void;
  openChanges: (input: OpenChangesInput) => void;
  openArtifact?: ((input: OpenArtifactInput) => void) | undefined;
  refreshActive: (target: WorkspaceTarget) => void;
  refreshTarget?: (target: WorkspaceTarget) => void;
  onRootPath?: ((target: WorkspaceTarget, path: string) => void) | undefined;
}

export interface CenterTabsStoreRecord {
  tabs: Signal<CenterTab[]>;
  activeId: Signal<string>;
  banner: Signal<string>;
  terminalActions: Map<string, "closing" | "reopening" | "closeAfterReopen">;
  terminalNumbers: Map<string, number>;
  everTerminals: number;
  browserActions: Map<string, "closing" | "reopening" | "closeAfterReopen">;
  browserNumbers: Map<string, number>;
  everBrowsers: number;
  browserStates: Map<string, Signal<BrowserTabState | undefined>>;
  sessionNumbers: Map<string, number>;
  everSessions: number;
  subagentNumbers: Map<string, number>;
  everSubagents: number;
  rootPaths: Map<string, string>;
  codeHistory: Signal<CodeVisit[]>;
}

const stores = new WeakMap<object, Map<string, CenterTabsStoreRecord>>();

export { targetKey };

export function fileTabId(target: WorkspaceTarget, path: string): string {
  return `file:${targetKey(target)}:${path}`;
}

export function changesTabId(
  target: WorkspaceTarget,
  committed: boolean,
): string {
  return `changes:${targetKey(target)}:${committed ? "committed" : "working"}`;
}

export function terminalTabId(terminalId: string): string {
  return `terminal:${terminalId}`;
}

export function browserTabId(browserId: string): string {
  return `browser:${browserId}`;
}

export function sessionTabId(conversationId: string): string {
  return `session:${conversationId}`;
}

export function subagentTabId(sessionId: string, childKey: string): string {
  return `subagent:${JSON.stringify([sessionId, childKey])}`;
}

export function artifactTabId(artifactId: string): string {
  return `artifact:${artifactId}`;
}

export function swarmWorkerTabId(conversationId: string): string {
  return `swarmWorker:${conversationId}`;
}

/** Full display path for the file tab's header bar. */
export function joinDisplayPath(
  rootPath: string | undefined,
  relPath: string,
): string {
  if (rootPath === undefined || rootPath === "") {
    return relPath;
  }
  const cleanRoot = rootPath.replace(/[\\/]+$/u, "");
  const cleanRel = relPath.replace(/^[\\/]+/u, "");
  return cleanRoot ? `${cleanRoot}/${cleanRel}` : cleanRel;
}

/** Pick the tab to activate after closing `closingId`: right neighbor, else left neighbor, else main. */
export function neighborTabId(
  tabs: readonly CenterTab[],
  closingId: string,
): string {
  const index = tabs.findIndex((one) => one.id === closingId);
  if (index === -1) {
    return MAIN_TAB_ID;
  }
  return tabs[index + 1]?.id ?? tabs[index - 1]?.id ?? MAIN_TAB_ID;
}

/** Label for a file tab, disambiguating when another open file tab shares the same basename. */
export function fileTabLabel(
  tab: CenterFileTab,
  allTabs: readonly CenterTab[],
): string {
  const short = baseName(tab.path);
  const duplicate = allTabs.some(
    (other) =>
      other.kind === "file" &&
      other.id !== tab.id &&
      baseName(other.path) === short,
  );
  return duplicate ? tab.path : short;
}

/** Label for a changes-review tab, disambiguating by repo when several are open. */
export function changesTabLabel(
  tab: CenterChangesTab,
  allTabs: readonly CenterTab[],
): string {
  if (tab.pullRequests) {
    const { urls } = tab.pullRequests;
    const sameSize = allTabs.some(
      (other) =>
        other.kind === "changes" &&
        other.id !== tab.id &&
        other.pullRequests?.urls.length === urls.length,
    );
    return urls.length === 1 || sameSize
      ? urls.map((url) => reviewSourceLabel(url)).join(" + ")
      : uiText("reviewPrCount", { count: urls.length });
  }
  const base = uiText(
    tab.committed !== undefined && tab.committed !== ""
      ? "workspaceBranchChanges"
      : "workspaceWorking",
  );
  const duplicate = allTabs.some(
    (other) =>
      other.kind === "changes" &&
      !other.pullRequests &&
      other.id !== tab.id &&
      Boolean(other.committed) === Boolean(tab.committed),
  );
  return duplicate && tab.repoLabel !== undefined && tab.repoLabel !== ""
    ? `${tab.repoLabel} · ${base}`
    : base;
}

/** Label for a browser tab pill using its latest live state when available. */
export function browserTabLabel(
  tab: CenterBrowserTab,
  liveState?: BrowserTabState,
): string {
  return browserTabDisplayTitle(liveState ?? tab.initialState, tab.number);
}

/** Label for a read-only subagent tab, appending an ordinal suffix when names collide. */
export function subagentTabLabel(
  tab: CenterSubagentTab,
  allTabs: readonly CenterTab[],
  nameOf?: (item: CenterSubagentTab) => string,
): string {
  const resolve = (item: CenterSubagentTab): string =>
    (nameOf ? nameOf(item) : item.name).trim() || item.childKey;
  const label = resolve(tab);
  const same = allTabs.filter(
    (other): other is CenterSubagentTab =>
      other.kind === "subagent" && resolve(other) === label,
  );
  if (same.length <= 1) {
    return label;
  }
  const pos = same.findIndex((other) => other.id === tab.id);
  return uiText("centerSubagentDisambiguated", {
    name: label,
    index: pos >= 0 ? pos + 1 : tab.number,
  });
}

/** Label for an artifact tab, keeping the title readable and falling back to its ID. */
export function artifactTabLabel(
  tab: CenterArtifactTab,
  liveTitle?: string | undefined,
): string {
  const title = (liveTitle ?? tab.title).trim();
  return title || tab.artifactId;
}

/** Pure upsert for opening a file tab: deduplicates by canonical (target, path). */
export function upsertFileTab(
  tabs: readonly CenterTab[],
  input: OpenFileInput,
): { tabs: CenterTab[]; activeId: string; existed: boolean } {
  const id = fileTabId(input.target, input.path);
  const existing = tabs.find((one) => one.id === id);
  if (existing && existing.kind === "file") {
    const updated: CenterFileTab = {
      ...existing,
      ...(input.rootPath !== undefined && input.rootPath !== ""
        ? { rootPath: input.rootPath }
        : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.from !== undefined ? { from: input.from } : {}),
      ...(input.committed !== undefined
        ? { committed: input.committed }
        : input.mode === "diff"
          ? { committed: undefined }
          : {}),
      ...(input.line !== undefined || input.mode !== undefined
        ? {
            line: input.line,
            column: input.column,
            editing: input.editing,
            jumpSeq: existing.jumpSeq + 1,
          }
        : {}),
    };
    return {
      tabs: tabs.map((one) => (one.id === id ? updated : one)),
      activeId: id,
      existed: true,
    };
  }
  const next: CenterFileTab = {
    kind: "file",
    id,
    target: input.target,
    path: input.path,
    ...(input.rootPath !== undefined && input.rootPath !== ""
      ? { rootPath: input.rootPath }
      : {}),
    ...(input.line !== undefined ? { line: input.line } : {}),
    ...(input.column !== undefined
      ? { column: input.column, editing: input.editing }
      : {}),
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
    ...(input.from !== undefined ? { from: input.from } : {}),
    ...(input.committed !== undefined ? { committed: input.committed } : {}),
    jumpSeq: 1,
  };
  return { tabs: [...tabs, next], activeId: id, existed: false };
}

/** Linked reviews resume by selection. Only local comparisons follow the checkout. */
export function upsertChangesTab(
  tabs: readonly CenterTab[],
  input: OpenChangesInput,
): { tabs: CenterTab[]; activeId: string; existed: boolean } {
  if (input.pullRequests) {
    const id = `changes:${targetKey(input.target)}:prs:${JSON.stringify(input.pullRequests.toSorted())}`;
    if (tabs.some((tab) => tab.id === id)) {
      return { tabs: [...tabs], activeId: id, existed: true };
    }
    const tab: CenterChangesTab = {
      kind: "changes",
      id,
      target: input.target,
      pullRequests: createPullReview(input.pullRequests),
      review: signal<ChangesReview>({ phase: "pending" }),
    };
    return { tabs: [...tabs, tab], activeId: id, existed: false };
  }
  const id = changesTabId(input.target, Boolean(input.committed));
  const existing = tabs.find((one) => one.id === id);
  // Resume the mounted list at its scroll position. Workspace events still refresh the diff.
  if (
    input.guided === true &&
    existing?.kind === "changes" &&
    !existing.pullRequests &&
    existing.review &&
    existing.committed === input.committed &&
    existing.rootPath === input.rootPath
  ) {
    return { tabs: [...tabs], activeId: id, existed: true };
  }
  const review =
    input.guided === true
      ? signal<ChangesReview>({ phase: "pending" })
      : undefined;
  if (existing?.kind === "changes" && !existing.pullRequests) {
    const updated: CenterChangesTab = {
      ...existing,
      committed: input.committed,
      baseline: input.baseline,
      filter: input.filter,
      review,
      ...(input.rootPath !== undefined && input.rootPath !== ""
        ? { rootPath: input.rootPath }
        : {}),
      ...(input.repoLabel !== undefined ? { repoLabel: input.repoLabel } : {}),
      refreshSeq: existing.refreshSeq + 1,
    };
    return {
      tabs: tabs.map((one) => (one.id === id ? updated : one)),
      activeId: id,
      existed: true,
    };
  }
  const next: CenterChangesTab = {
    kind: "changes",
    id,
    target: input.target,
    ...(review ? { review } : {}),
    filter: input.filter,
    ...(input.committed !== undefined && input.committed !== ""
      ? { committed: input.committed }
      : {}),
    ...(input.baseline !== undefined && input.baseline !== ""
      ? { baseline: input.baseline }
      : {}),
    ...(input.rootPath !== undefined && input.rootPath !== ""
      ? { rootPath: input.rootPath }
      : {}),
    ...(input.repoLabel !== undefined && input.repoLabel !== ""
      ? { repoLabel: input.repoLabel }
      : {}),
    refreshSeq: 1,
  };
  return { tabs: [...tabs, next], activeId: id, existed: false };
}

/** Pure upsert for opening or focusing a terminal tab by `terminalId`. */
export function upsertTerminalTab(
  tabs: readonly CenterTab[],
  input: {
    target: WorkspaceTarget;
    terminalId: string;
    rootPath?: string | undefined;
    number: number;
  },
): { tabs: CenterTab[]; activeId: string; existed: boolean } {
  const id = terminalTabId(input.terminalId);
  const existing = tabs.find((one) => one.id === id);
  if (existing && existing.kind === "terminal") {
    const updated =
      input.rootPath !== undefined &&
      input.rootPath !== "" &&
      (existing.rootPath === undefined || existing.rootPath === "")
        ? { ...existing, rootPath: input.rootPath }
        : existing;
    return {
      tabs: tabs.map((one) => (one.id === id ? updated : one)),
      activeId: id,
      existed: true,
    };
  }
  const next: CenterTerminalTab = {
    kind: "terminal",
    id,
    target: input.target,
    terminalId: input.terminalId,
    ...(input.rootPath !== undefined && input.rootPath !== ""
      ? { rootPath: input.rootPath }
      : {}),
    number: input.number,
  };
  return { tabs: [...tabs, next], activeId: id, existed: false };
}

function browserStateOf(info: WorkspaceBrowserInfo): BrowserTabState {
  const base = {
    browserId: info.browserId,
    url: info.url,
    title: info.title,
    loading: info.loading,
    canGoBack: info.canGoBack,
    canGoForward: info.canGoForward,
    consoleErrorCount: info.consoleErrorCount,
    viewport: info.viewport,
    viewerCount: info.viewerCount,
    updatedAt: info.updatedAt,
  };
  if (info.control === "secretTaint") {
    return { ...base, control: "secretTaint", secretTaint: true };
  }
  if (info.control === "agent") {
    return {
      ...base,
      control: "agent",
      secretTaint: false,
      ...(info.activeAgentLabel !== undefined
        ? { activeAgentLabel: info.activeAgentLabel }
        : {}),
    };
  }
  return { ...base, control: info.control, secretTaint: false };
}

/** Pure upsert for opening or focusing an embedded browser tab by `browserId`. */
export function upsertBrowserTab(
  tabs: readonly CenterTab[],
  input: {
    target: WorkspaceTarget;
    browser: WorkspaceBrowserInfo;
    number: number;
  },
): { tabs: CenterTab[]; activeId: string; existed: boolean } {
  const id = browserTabId(input.browser.browserId);
  const existing = tabs.find((one) => one.id === id);
  if (existing && existing.kind === "browser") {
    return { tabs: [...tabs], activeId: id, existed: true };
  }
  const next: CenterBrowserTab = {
    kind: "browser",
    id,
    target: input.target,
    browserId: input.browser.browserId,
    nodeId: input.browser.nodeId,
    nodeKind: input.browser.nodeKind,
    nodeLabel: input.browser.nodeLabel,
    mode: input.browser.mode,
    profile: input.browser.profile,
    initialState: browserStateOf(input.browser),
    number: input.number,
  };
  return { tabs: [...tabs, next], activeId: id, existed: false };
}

export interface CenterSessionInput {
  conversationId: string;
  taskId: string;
  directoryId: string;
  machineId?: string | undefined;
  name: string;
  nameSource?: WorkspaceSessionInfo["nameSource"];
  draft?: boolean | undefined;
  agentId?: string | null | undefined;
  createdAt?: number | undefined;
  updatedAt?: number | undefined;
}

/** Pure upsert for opening or focusing a task free-chat tab by `conversationId`. */
export function upsertSessionTab(
  tabs: readonly CenterTab[],
  input: CenterSessionInput & { number: number },
): { tabs: CenterTab[]; activeId: string; existed: boolean } {
  const id = sessionTabId(input.conversationId);
  const existing = tabs.find((one) => one.id === id);
  if (existing && existing.kind === "session") {
    return { tabs: [...tabs], activeId: id, existed: true };
  }
  const machineId = input.machineId ?? "";
  const sessionInfo: WorkspaceSessionInfo = {
    conversationId: input.conversationId,
    taskId: input.taskId,
    directoryId: input.directoryId,
    machineId,
    name: input.name,
    agentId: input.agentId ?? null,
    createdAt: input.createdAt ?? 0,
    updatedAt: input.updatedAt ?? 0,
    ...(input.nameSource === undefined ? {} : { nameSource: input.nameSource }),
    ...(input.draft === true ? { draft: true as const } : {}),
  };
  const next: CenterSessionTab = {
    kind: "session",
    ...(input.draft === true
      ? { draft: { session: sessionInfo, accepted: false } }
      : {}),
    id,
    conversationId: input.conversationId,
    taskId: input.taskId,
    directoryId: input.directoryId,
    machineId,
    name: input.name,
    nameSource: input.nameSource,
    number: input.number,
  };
  return { tabs: [...tabs, next], activeId: id, existed: false };
}

/** Pure upsert for opening or focusing a read-only subagent tab by `(sessionId, childKey)`. */
export function upsertSubagentTab(
  tabs: readonly CenterTab[],
  input: {
    sessionId: string;
    childKey: string;
    name: string;
    taskId?: string | undefined;
    conversationId?: string | undefined;
    number: number;
  },
): { tabs: CenterTab[]; activeId: string; existed: boolean } {
  const id = subagentTabId(input.sessionId, input.childKey);
  const existing = tabs.find((one) => one.id === id);
  if (existing && existing.kind === "subagent") {
    const nextName = input.name.trim() || existing.name;
    if (nextName === existing.name) {
      return { tabs: [...tabs], activeId: id, existed: true };
    }
    const updated: CenterSubagentTab = { ...existing, name: nextName };
    return {
      tabs: tabs.map((one) => (one.id === id ? updated : one)),
      activeId: id,
      existed: true,
    };
  }
  const next: CenterSubagentTab = {
    kind: "subagent",
    id,
    sessionId: input.sessionId,
    childKey: input.childKey,
    name: input.name.trim() || input.childKey,
    ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input.conversationId === undefined
      ? {}
      : { conversationId: input.conversationId }),
    number: input.number,
  };
  return { tabs: [...tabs, next], activeId: id, existed: false };
}

/** Pure upsert for opening or focusing an artifact tab by `artifactId`. */
export function upsertArtifactTab(
  tabs: readonly CenterTab[],
  input: OpenArtifactInput,
): { tabs: CenterTab[]; activeId: string; existed: boolean } {
  const id = artifactTabId(input.artifactId);
  const existing = tabs.find((one) => one.id === id);
  if (existing && existing.kind === "artifact") {
    const updated: CenterArtifactTab = {
      ...existing,
      ...(input.title !== undefined && input.title !== ""
        ? { title: input.title }
        : {}),
      ...(input.kind ? { artifactKind: input.kind } : {}),
      ...("version" in input ? { version: input.version } : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.diffFromVersion !== undefined
        ? { diffFromVersion: input.diffFromVersion }
        : {}),
      jumpSeq: existing.jumpSeq + 1,
    };
    return {
      tabs: tabs.map((one) => (one.id === id ? updated : one)),
      activeId: id,
      existed: true,
    };
  }
  const next: CenterArtifactTab = {
    kind: "artifact",
    id,
    artifactId: input.artifactId,
    ...(input.version !== undefined ? { version: input.version } : {}),
    mode: input.mode ?? "preview",
    ...(input.diffFromVersion !== undefined
      ? { diffFromVersion: input.diffFromVersion }
      : {}),
    title: (input.title?.trim() ?? "") || input.artifactId,
    ...(input.kind ? { artifactKind: input.kind } : {}),
    jumpSeq: 1,
  };
  return { tabs: [...tabs, next], activeId: id, existed: false };
}

/** Pure upsert for opening or focusing a Swarm worker conversation tab inside a task. */
export function upsertSwarmWorkerTab(
  tabs: readonly CenterTab[],
  input: {
    taskId: string;
    conversationId: string;
    memberName: string;
  },
): { tabs: CenterTab[]; activeId: string; existed: boolean } {
  const id = swarmWorkerTabId(input.conversationId);
  const trimmedName = input.memberName.trim();
  const existing = tabs.find((one) => one.id === id);
  if (existing && existing.kind === "swarmWorker") {
    const nextName = trimmedName || existing.memberName;
    if (nextName === existing.memberName && existing.taskId === input.taskId) {
      return { tabs: [...tabs], activeId: id, existed: true };
    }
    const updated: CenterSwarmWorkerTab = {
      ...existing,
      taskId: input.taskId,
      memberName: nextName,
    };
    return {
      tabs: tabs.map((one) => (one.id === id ? updated : one)),
      activeId: id,
      existed: true,
    };
  }
  const next: CenterSwarmWorkerTab = {
    kind: "swarmWorker",
    id,
    taskId: input.taskId,
    conversationId: input.conversationId,
    memberName: trimmedName || input.conversationId,
  };
  return { tabs: [...tabs, next], activeId: id, existed: false };
}

/** Remove one tab (never main) and compute the next active tab id. */
export function closeCenterTab(
  tabs: readonly CenterTab[],
  activeId: string,
  closingId: string,
): { tabs: CenterTab[]; activeId: string } {
  if (closingId === MAIN_TAB_ID) {
    return { tabs: [...tabs], activeId };
  }
  const nextActive =
    activeId === closingId ? neighborTabId(tabs, closingId) : activeId;
  return {
    tabs: tabs.filter((one) => one.id !== closingId),
    activeId: nextActive,
  };
}

/** Fetch or create the per-host, per-scope record so switching tasks keeps tabs isolated. */
export function getCenterTabsRecord(
  host: object,
  scopeKey: string,
): CenterTabsStoreRecord {
  let hostMap = stores.get(host);
  if (!hostMap) {
    hostMap = new Map();
    stores.set(host, hostMap);
  }
  let record = hostMap.get(scopeKey);
  if (!record) {
    record = {
      tabs: signal<CenterTab[]>([]),
      activeId: signal<string>(MAIN_TAB_ID),
      banner: signal(""),
      terminalActions: new Map(),
      terminalNumbers: new Map(),
      everTerminals: 0,
      browserActions: new Map(),
      browserNumbers: new Map(),
      everBrowsers: 0,
      browserStates: new Map(),
      sessionNumbers: new Map(),
      everSessions: 0,
      subagentNumbers: new Map(),
      everSubagents: 0,
      rootPaths: new Map(),
      codeHistory: signal<CodeVisit[]>([]),
    };
    hostMap.set(scopeKey, record);
  }
  return record;
}

export function numberForTerminal(
  record: CenterTabsStoreRecord,
  terminalId: string,
): number {
  const existing = record.terminalNumbers.get(terminalId);
  if (existing !== undefined) {
    return existing;
  }
  record.everTerminals += 1;
  record.terminalNumbers.set(terminalId, record.everTerminals);
  return record.everTerminals;
}

export function numberForBrowser(
  record: CenterTabsStoreRecord,
  browserId: string,
): number {
  const existing = record.browserNumbers.get(browserId);
  if (existing !== undefined) {
    return existing;
  }
  record.everBrowsers += 1;
  record.browserNumbers.set(browserId, record.everBrowsers);
  return record.everBrowsers;
}

export function numberForSession(
  record: CenterTabsStoreRecord,
  conversationId: string,
): number {
  const existing = record.sessionNumbers.get(conversationId);
  if (existing !== undefined) {
    return existing;
  }
  record.everSessions += 1;
  record.sessionNumbers.set(conversationId, record.everSessions);
  return record.everSessions;
}

export function numberForSubagent(
  record: CenterTabsStoreRecord,
  sessionId: string,
  childKey: string,
): number {
  const key = subagentTabId(sessionId, childKey);
  const existing = record.subagentNumbers.get(key);
  if (existing !== undefined) {
    return existing;
  }
  record.everSubagents += 1;
  record.subagentNumbers.set(key, record.everSubagents);
  return record.everSubagents;
}

export interface CenterTabRuntimeHooks {
  rememberLocation: Map<string, () => void>;
  refreshFile: Map<string, () => void>;
  isFileDirty: Map<string, () => boolean>;
  discardFileDraft: Map<string, () => void>;
  hasArtifactDraft: Map<string, () => boolean>;
  discardArtifactDraft: Map<string, () => void>;
  terminalEnded: Map<string, () => boolean>;
  browserClosed: Map<string, () => boolean>;
}

export function createCenterTabsController(
  host: Pick<ReturnType<typeof useHost>, "call">,
  scopeKey: string,
) {
  const record = getCenterTabsRecord(host, scopeKey);
  const hooks: CenterTabRuntimeHooks = {
    rememberLocation: new Map(),
    refreshFile: new Map(),
    isFileDirty: new Map(),
    discardFileDraft: new Map(),
    hasArtifactDraft: new Map(),
    discardArtifactDraft: new Map(),
    terminalEnded: new Map(),
    browserClosed: new Map(),
  };

  function rememberRootPath(
    target: WorkspaceTarget,
    path: string | undefined,
  ): void {
    if (path === undefined || path === "") {
      return;
    }
    const key = targetKey(target);
    record.rootPaths.set(key, path);
    // Backfill rootPath onto any open tabs for this target that opened before status arrived.
    const current = record.tabs();
    let changed = false;
    const hasChanged = (): boolean => changed;
    const updated = current.map((tab) => {
      if (
        (tab.kind === "file" ||
          (tab.kind === "changes" && !tab.pullRequests) ||
          tab.kind === "terminal") &&
        targetKey(tab.target) === key &&
        tab.rootPath !== path
      ) {
        changed = true;
        return { ...tab, rootPath: path };
      }
      return tab;
    });
    if (hasChanged()) {
      record.tabs.set(updated);
    }
  }

  function knownRootPath(target: WorkspaceTarget): string | undefined {
    return record.rootPaths.get(targetKey(target));
  }

  function openFile(
    input: OpenFileInput,
    source: "workspace" | "editor" = "workspace",
  ): string {
    // A workspace search supplies an exact position. Editors already own their jumps and Back.
    if (source === "workspace" && input.column !== undefined) {
      const current = record.tabs().find((tab) => tab.id === record.activeId());
      if (
        current?.kind === "file" &&
        targetKey(current.target) === targetKey(input.target)
      ) {
        hooks.rememberLocation.get(current.id)?.();
      }
    }
    const rootPath = input.rootPath ?? knownRootPath(input.target);
    if (rootPath !== undefined && rootPath !== "") {
      record.rootPaths.set(targetKey(input.target), rootPath);
    }
    const next = upsertFileTab(record.tabs(), { ...input, rootPath });
    // An existing editor must see its tab as active when it reveals and focuses the new position.
    batch(() => {
      record.tabs.set(next.tabs);
      record.activeId.set(next.activeId);
    });
    return next.activeId;
  }

  function openChanges(input: OpenChangesInput): string {
    if (!input.pullRequests) {
      const rootPath = input.rootPath ?? knownRootPath(input.target);
      if (rootPath !== undefined && rootPath !== "") {
        record.rootPaths.set(targetKey(input.target), rootPath);
      }
      input = { ...input, rootPath };
    }
    const next = upsertChangesTab(record.tabs(), input);
    record.tabs.set(next.tabs);
    record.activeId.set(next.activeId);
    return next.activeId;
  }

  function openTerminal(
    input: {
      target: WorkspaceTarget;
      terminalId: string;
      rootPath?: string | undefined;
    },
    replacing?: string,
  ): string {
    const rootPath = input.rootPath ?? knownRootPath(input.target);
    if (rootPath !== undefined && rootPath !== "") {
      record.rootPaths.set(targetKey(input.target), rootPath);
    }
    const number = numberForTerminal(record, input.terminalId);
    const next = upsertTerminalTab(record.tabs(), {
      ...input,
      rootPath,
      number,
    });
    record.tabs.set(
      replacing !== undefined && replacing !== ""
        ? next.tabs.filter((one) => one.id !== replacing)
        : next.tabs,
    );
    if (
      replacing === undefined ||
      replacing === "" ||
      record.activeId() === replacing
    ) {
      record.activeId.set(next.activeId);
    }
    return next.activeId;
  }

  // Operations outlive a tab view when the user switches tasks. Keep the
  // guard in the same per-binding record as the tabs, keyed by the PTY.
  async function closeTerminal(tab: CenterTerminalTab): Promise<void> {
    const pending = record.terminalActions.get(tab.id);
    if (pending === "reopening") {
      record.terminalActions.set(tab.id, "closeAfterReopen");
      return;
    }
    if (pending) {
      return;
    }
    record.banner.set("");
    if (hooks.terminalEnded.get(tab.id)?.() === true) {
      remove(tab.id);
      return;
    }
    record.terminalActions.set(tab.id, "closing");
    try {
      await host.call("taskWorkspace", "terminalClose", {
        ...tab.target,
        terminalId: tab.terminalId,
      });
      remove(tab.id);
    } catch (error) {
      logProblem(error);
      record.banner.set(
        uiText("centerTerminalCloseFailed", { index: tab.number }),
      );
    } finally {
      record.terminalActions.delete(tab.id);
    }
  }

  function browserState(tabId: string): BrowserTabState | undefined {
    return record.browserStates.get(tabId)?.();
  }

  function setBrowserState(tabId: string, state: BrowserTabState): void {
    const existing = record.browserStates.get(tabId);
    if (existing) {
      existing.set(state);
      return;
    }
    if (record.tabs().some((one) => one.id === tabId)) {
      record.browserStates.set(
        tabId,
        signal<BrowserTabState | undefined>(state),
      );
    }
  }

  function openBrowser(
    input: {
      target: WorkspaceTarget;
      browser: WorkspaceBrowserInfo;
    },
    replacing?: string,
  ): string {
    const number = numberForBrowser(record, input.browser.browserId);
    const next = upsertBrowserTab(record.tabs(), {
      target: input.target,
      browser: input.browser,
      number,
    });
    const initial = browserStateOf(input.browser);
    const existingState = record.browserStates.get(next.activeId);
    if (existingState) {
      existingState.set(initial);
    } else {
      record.browserStates.set(
        next.activeId,
        signal<BrowserTabState | undefined>(initial),
      );
    }
    if (
      replacing !== undefined &&
      replacing !== "" &&
      replacing !== next.activeId
    ) {
      record.browserStates.delete(replacing);
    }
    record.tabs.set(
      replacing !== undefined && replacing !== ""
        ? next.tabs.filter((one) => one.id !== replacing)
        : next.tabs,
    );
    if (
      replacing === undefined ||
      replacing === "" ||
      record.activeId() === replacing
    ) {
      record.activeId.set(next.activeId);
    }
    return next.activeId;
  }

  async function closeBrowser(tab: CenterBrowserTab): Promise<void> {
    const pending = record.browserActions.get(tab.id);
    if (pending === "reopening") {
      record.browserActions.set(tab.id, "closeAfterReopen");
      return;
    }
    if (pending) {
      return;
    }
    record.banner.set("");
    if (hooks.browserClosed.get(tab.id)?.() === true) {
      remove(tab.id);
      return;
    }
    record.browserActions.set(tab.id, "closing");
    try {
      await host.call("taskWorkspace", "browserClose", {
        ...tab.target,
        browserId: tab.browserId,
      });
      remove(tab.id);
    } catch (error) {
      const code = error instanceof WireError ? error.problem?.code : undefined;
      if (code === "unknown_browser") {
        remove(tab.id);
        return;
      }
      logProblem(error);
      record.banner.set(
        uiText("centerBrowserCloseFailed", { index: tab.number }),
      );
    } finally {
      record.browserActions.delete(tab.id);
    }
  }

  function openSession(info: CenterSessionInput): string {
    const number = numberForSession(record, info.conversationId);
    const next = upsertSessionTab(record.tabs(), { ...info, number });
    // An in-memory editor mounts synchronously and reads its initial focus once.
    record.activeId.set(next.activeId);
    record.tabs.set(next.tabs);
    return next.activeId;
  }

  function openSubagent(input: {
    sessionId: string;
    childKey: string;
    name: string;
    taskId?: string | undefined;
    conversationId?: string | undefined;
  }): string {
    const number = numberForSubagent(record, input.sessionId, input.childKey);
    const next = upsertSubagentTab(record.tabs(), { ...input, number });
    record.tabs.set(next.tabs);
    record.activeId.set(next.activeId);
    return next.activeId;
  }

  function openArtifact(input: OpenArtifactInput): string {
    const next = upsertArtifactTab(record.tabs(), input);
    record.tabs.set(next.tabs);
    record.activeId.set(next.activeId);
    return next.activeId;
  }

  function openSwarmWorker(input: {
    taskId: string;
    conversationId: string;
    memberName: string;
  }): string {
    const next = upsertSwarmWorkerTab(record.tabs(), input);
    // Match `openSession`: set activeId before tabs so a newly mounted editor reads active focus once.
    record.activeId.set(next.activeId);
    record.tabs.set(next.tabs);
    return next.activeId;
  }

  function select(id: string): void {
    if (id === MAIN_TAB_ID || record.tabs().some((one) => one.id === id)) {
      record.activeId.set(id);
    }
  }

  function remove(id: string): void {
    record.browserStates.delete(id);
    const next = closeCenterTab(record.tabs(), record.activeId(), id);
    record.tabs.set(next.tabs);
    record.activeId.set(next.activeId);
  }

  return {
    record,
    banner: record.banner,
    tabs: record.tabs,
    activeId: record.activeId,
    hooks,
    rememberRootPath,
    knownRootPath,
    openFile,
    openChanges,
    openTerminal,
    closeTerminal,
    openBrowser,
    closeBrowser,
    browserState,
    setBrowserState,
    openSession,
    openSubagent,
    openArtifact,
    openSwarmWorker,
    select,
    remove,
    actions: {
      openFile,
      openChanges,
      openArtifact,
      refreshActive(target): void {
        const tab = record.tabs().find((item) => item.id === record.activeId());
        if (
          (tab?.kind === "file" || tab?.kind === "changes") &&
          targetKey(tab.target) === targetKey(target)
        ) {
          hooks.refreshFile.get(tab.id)?.();
        }
      },
      refreshTarget(target): void {
        const wanted = targetKey(target);
        for (const tab of record.tabs()) {
          if (
            (tab.kind === "file" || tab.kind === "changes") &&
            targetKey(tab.target) === wanted
          ) {
            hooks.refreshFile.get(tab.id)?.();
          }
        }
      },
      onRootPath: rememberRootPath,
    } satisfies CenterOpenActions,
  };
}

export type CenterTabsController = ReturnType<
  typeof createCenterTabsController
>;

type TabHost = Pick<ReturnType<typeof useHost>, "call" | "address">;

function taskScope(host: TabHost, taskId: string): string {
  return JSON.stringify([hostIdentity(host.address()), "task", taskId]);
}

function chatScope(host: TabHost, conversationId: string): string {
  return JSON.stringify([hostIdentity(host.address()), "chat", conversationId]);
}

/** Shared central-tab controller for a task so jumps from any surface focus the same tab. */
export function taskTabs(host: TabHost, taskId: string): CenterTabsController {
  return createCenterTabsController(host, taskScope(host, taskId));
}

/** Shared central-tab controller for a standalone chat so jumps from any surface focus the same tab. */
export function chatTabs(
  host: TabHost,
  conversationId: string,
): CenterTabsController {
  return createCenterTabsController(host, chatScope(host, conversationId));
}

/** Build a `CenterSessionInput` directly from a `ConversationSummary` bound to a task workspace. */
export function sessionInputFromConversation(
  chat: ConversationSummary,
  machineId?: string | undefined,
): CenterSessionInput | undefined {
  const wt = chat.workspaceTask;
  if (!wt) {
    return undefined;
  }
  return {
    conversationId: chat.id,
    taskId: wt.taskId,
    directoryId: wt.directoryId,
    machineId,
    name: chat.name,
    nameSource: chat.nameSource,
    agentId: chat.stewardId ?? chat.leaderId ?? undefined,
  };
}

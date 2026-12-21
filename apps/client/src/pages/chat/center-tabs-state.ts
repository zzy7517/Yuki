/**
 * Central workspace tab strip state: pure tab operations (dedupe, neighbor selection, path
 * formatting) plus a per-host, per-scope in-memory store so switching tasks or chats never
 * leaks open tabs across scopes.
 */
import type {
  WorkspaceSessionInfo,
  WorkspaceTarget,
} from "@eta/client-contracts";
import { signal, type Signal } from "nsh";
import { baseName } from "./workspace-tree";

export const MAIN_TAB_ID = "main";

export interface CenterFileTab {
  kind: "file";
  id: string;
  target: WorkspaceTarget;
  path: string;
  rootPath?: string | undefined;
  line?: number | undefined;
  /** Whether the tab opened on the file's Git diff or on the file's contents. */
  mode?: "file" | "diff" | undefined;
  from?: string | null | undefined;
  committed?: string | undefined;
  /** Bumped when re-opening the same file at a cited line or switching mode without remounting. */
  jumpSeq: number;
}

export interface CenterTerminalTab {
  kind: "terminal";
  id: string;
  target: WorkspaceTarget;
  terminalId: string;
  rootPath?: string | undefined;
  number: number;
}

export interface CenterSessionTab {
  kind: "session";
  id: string;
  conversationId: string;
  taskId: string;
  directoryId: string;
  machineId: string;
  name: string;
  number: number;
}

export type CenterTab = CenterFileTab | CenterTerminalTab | CenterSessionTab;

export interface CenterOpenActions {
  openFile: (input: {
    target: WorkspaceTarget;
    path: string;
    rootPath?: string | undefined;
    line?: number | undefined;
    mode?: "file" | "diff" | undefined;
    from?: string | null | undefined;
    committed?: string | undefined;
  }) => void;
  openTerminal: (input: {
    target: WorkspaceTarget;
    terminalId: string;
    rootPath?: string | undefined;
  }) => void;
  onRootPath?: ((target: WorkspaceTarget, path: string) => void) | undefined;
}

export interface CenterTabsStoreRecord {
  tabs: Signal<CenterTab[]>;
  activeId: Signal<string>;
  terminalNumbers: Map<string, number>;
  everTerminals: number;
  sessionNumbers: Map<string, number>;
  everSessions: number;
  rootPaths: Map<string, string>;
}

const stores = new WeakMap<object, Map<string, CenterTabsStoreRecord>>();

/** Canonical JSON key for a WorkspaceTarget regardless of property order. */
export function targetKey(target: WorkspaceTarget): string {
  return JSON.stringify([
    target.taskId ?? "",
    target.conversationId ?? "",
    target.directoryId ?? "",
    target.projectId ?? "",
  ]);
}

export function fileTabId(target: WorkspaceTarget, path: string): string {
  return `file:${targetKey(target)}:${path}`;
}

export function terminalTabId(terminalId: string): string {
  return `terminal:${terminalId}`;
}

export function sessionTabId(conversationId: string): string {
  return `session:${conversationId}`;
}

/** Shorten `/Users/<name>/...` or `/home/<name>/...` to `~/...` for terminal tab labels. */
export function abbreviatePath(path: string | undefined): string {
  if (!path) return "";
  const normalized = path.replaceAll("\\", "/");
  const unixHome = /^\/(?:Users|home)\/[^/]+(\/.*)?$/.exec(normalized);
  if (unixHome) return `~${unixHome[1] ?? ""}`;
  return normalized;
}

/** Full display path for the file tab's header bar. */
export function joinDisplayPath(
  rootPath: string | undefined,
  relPath: string,
): string {
  if (!rootPath) return relPath;
  const cleanRoot = rootPath.replace(/[\\/]+$/, "");
  const cleanRel = relPath.replace(/^[\\/]+/, "");
  return cleanRoot ? `${cleanRoot}/${cleanRel}` : cleanRel;
}

/** Pick the tab to activate after closing `closingId`: right neighbor, else left neighbor, else main. */
export function neighborTabId(
  tabs: readonly CenterTab[],
  closingId: string,
): string {
  const index = tabs.findIndex((one) => one.id === closingId);
  if (index < 0) return MAIN_TAB_ID;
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

/** Label for a terminal tab: abbreviated directory path, disambiguated when multiple share a path. */
export function terminalTabLabel(
  tab: CenterTerminalTab,
  allTabs: readonly CenterTab[],
  fallback: string,
): string {
  const short = abbreviatePath(tab.rootPath);
  if (!short) return fallback;
  const samePath = allTabs.filter(
    (other) =>
      other.kind === "terminal" && abbreviatePath(other.rootPath) === short,
  );
  return samePath.length > 1 ? `${short} · ${tab.number}` : short;
}

/** Pure upsert for opening a file tab: deduplicates by canonical (target, path). */
export function upsertFileTab(
  tabs: readonly CenterTab[],
  input: {
    target: WorkspaceTarget;
    path: string;
    rootPath?: string | undefined;
    line?: number | undefined;
    mode?: "file" | "diff" | undefined;
    from?: string | null | undefined;
    committed?: string | undefined;
  },
): { tabs: CenterTab[]; activeId: string; existed: boolean } {
  const id = fileTabId(input.target, input.path);
  const existing = tabs.find((one) => one.id === id);
  if (existing && existing.kind === "file") {
    const modeChanged =
      input.mode !== undefined &&
      (input.mode !== existing.mode ||
        input.committed !== existing.committed ||
        input.from !== existing.from);
    const updated: CenterFileTab = {
      ...existing,
      ...(input.rootPath ? { rootPath: input.rootPath } : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.from !== undefined ? { from: input.from } : {}),
      ...(input.committed !== undefined
        ? { committed: input.committed }
        : input.mode === "diff"
          ? { committed: undefined }
          : {}),
      ...(input.line !== undefined || modeChanged
        ? {
            line: input.line,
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
    ...(input.rootPath ? { rootPath: input.rootPath } : {}),
    ...(input.line !== undefined ? { line: input.line } : {}),
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
    ...(input.from !== undefined ? { from: input.from } : {}),
    ...(input.committed !== undefined ? { committed: input.committed } : {}),
    jumpSeq: 1,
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
      input.rootPath && !existing.rootPath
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
    ...(input.rootPath ? { rootPath: input.rootPath } : {}),
    number: input.number,
  };
  return { tabs: [...tabs, next], activeId: id, existed: false };
}

/** Pure upsert for opening or focusing a temporary session tab by `conversationId`. */
export function upsertSessionTab(
  tabs: readonly CenterTab[],
  input: WorkspaceSessionInfo & { number: number },
): { tabs: CenterTab[]; activeId: string; existed: boolean } {
  const id = sessionTabId(input.conversationId);
  const existing = tabs.find((one) => one.id === id);
  if (existing && existing.kind === "session") {
    return { tabs: [...tabs], activeId: id, existed: true };
  }
  const next: CenterSessionTab = {
    kind: "session",
    id,
    conversationId: input.conversationId,
    taskId: input.taskId,
    directoryId: input.directoryId,
    machineId: input.machineId,
    name: input.name,
    number: input.number,
  };
  return { tabs: [...tabs, next], activeId: id, existed: false };
}

/** Remove one tab (never main) and compute the next active tab id. */
export function closeCenterTab(
  tabs: readonly CenterTab[],
  activeId: string,
  closingId: string,
): { tabs: CenterTab[]; activeId: string } {
  if (closingId === MAIN_TAB_ID) return { tabs: [...tabs], activeId };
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
      terminalNumbers: new Map(),
      everTerminals: 0,
      sessionNumbers: new Map(),
      everSessions: 0,
      rootPaths: new Map(),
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
  if (existing !== undefined) return existing;
  record.everTerminals += 1;
  record.terminalNumbers.set(terminalId, record.everTerminals);
  return record.everTerminals;
}

export function numberForSession(
  record: CenterTabsStoreRecord,
  conversationId: string,
): number {
  const existing = record.sessionNumbers.get(conversationId);
  if (existing !== undefined) return existing;
  record.everSessions += 1;
  record.sessionNumbers.set(conversationId, record.everSessions);
  return record.everSessions;
}

export interface CenterTabRuntimeHooks {
  isFileDirty: Map<string, () => boolean>;
  discardFileDraft: Map<string, () => void>;
  isTerminalRunning: Map<string, () => boolean>;
  replaceTerminalId: Map<string, (nextId: string) => void>;
}

export function createCenterTabsController(host: object, scopeKey: string) {
  const record = getCenterTabsRecord(host, scopeKey);
  const hooks: CenterTabRuntimeHooks = {
    isFileDirty: new Map(),
    discardFileDraft: new Map(),
    isTerminalRunning: new Map(),
    replaceTerminalId: new Map(),
  };

  function rememberRootPath(target: WorkspaceTarget, path: string | undefined) {
    if (!path) return;
    const key = targetKey(target);
    record.rootPaths.set(key, path);
    // Backfill rootPath onto any open tabs for this target that opened before status arrived.
    const current = record.tabs();
    let changed = false;
    const updated = current.map((tab) => {
      if (
        (tab.kind === "file" || tab.kind === "terminal") &&
        targetKey(tab.target) === key &&
        tab.rootPath !== path
      ) {
        changed = true;
        return { ...tab, rootPath: path };
      }
      return tab;
    });
    if (changed) record.tabs.set(updated);
  }

  function knownRootPath(target: WorkspaceTarget): string | undefined {
    return record.rootPaths.get(targetKey(target));
  }

  function openFile(input: {
    target: WorkspaceTarget;
    path: string;
    rootPath?: string | undefined;
    line?: number | undefined;
    mode?: "file" | "diff" | undefined;
    from?: string | null | undefined;
    committed?: string | undefined;
  }) {
    const rootPath = input.rootPath ?? knownRootPath(input.target);
    if (rootPath) record.rootPaths.set(targetKey(input.target), rootPath);
    const next = upsertFileTab(record.tabs(), { ...input, rootPath });
    record.tabs.set(next.tabs);
    record.activeId.set(next.activeId);
    return next.activeId;
  }

  function openTerminal(input: {
    target: WorkspaceTarget;
    terminalId: string;
    rootPath?: string | undefined;
  }) {
    const rootPath = input.rootPath ?? knownRootPath(input.target);
    if (rootPath) record.rootPaths.set(targetKey(input.target), rootPath);
    const number = numberForTerminal(record, input.terminalId);
    const next = upsertTerminalTab(record.tabs(), {
      ...input,
      rootPath,
      number,
    });
    record.tabs.set(next.tabs);
    record.activeId.set(next.activeId);
    return next.activeId;
  }

  function openSession(info: WorkspaceSessionInfo) {
    const number = numberForSession(record, info.conversationId);
    const next = upsertSessionTab(record.tabs(), { ...info, number });
    record.tabs.set(next.tabs);
    record.activeId.set(next.activeId);
    return next.activeId;
  }

  function select(id: string) {
    if (id === MAIN_TAB_ID || record.tabs().some((one) => one.id === id)) {
      record.activeId.set(id);
    }
  }

  function remove(id: string) {
    const next = closeCenterTab(record.tabs(), record.activeId(), id);
    record.tabs.set(next.tabs);
    record.activeId.set(next.activeId);
  }

  return {
    record,
    tabs: record.tabs,
    activeId: record.activeId,
    hooks,
    rememberRootPath,
    knownRootPath,
    openFile,
    openTerminal,
    openSession,
    select,
    remove,
    actions: {
      openFile,
      openTerminal,
      onRootPath: rememberRootPath,
    } satisfies CenterOpenActions,
  };
}

export type CenterTabsController = ReturnType<
  typeof createCenterTabsController
>;

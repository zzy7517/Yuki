/**
 * Top-level `BrowserEngine` orchestrator:
 * - Supports both `managed` (lazy single-process Chromium) and `attach` (loopback Chrome) modes
 * - Multi-context isolation: persistent `"default"` profile + on-demand `"incognito"` and named `{ isolated }` CDP browser contexts
 * - Per-scope & total tab limits with serialized `openTab` and LRU idle eviction
 * - Real adoption of popup tabs (`window.open` / `<a target="_blank">`) so `openedTabIds` always holds usable `tabId`s
 * - Isolated download staging directory via `Browser.setDownloadBehavior`
 * - Idle auto-exit for managed Chromium (0 live tabs) and idle tab reaping
 */

import { randomUUID } from "node:crypto";
import { CdpConnection } from "./cdp";
import { CdpSession } from "./cdp-session";
import { BrowserEngineError } from "./errors";
import { readNumber, readRecord, readString } from "./json-guards";
import {
  ensureIsolatedDownloadDirectory,
  launchManagedChromium,
  type ManagedBrowserProcess,
  probeBrowserEnvironment,
  type ProbeEnvironmentOptions,
  readStagedDownloadChunk,
  removeStagedDownloadFile,
  resolveAttachEndpoint,
  stagedDownloadFilePath,
  statStagedDownloadSize,
} from "./runtime";
import { validateNavigationUrl } from "./security";
import { BrowserTab } from "./tab";
import type {
  BrowserContextSpec,
  BrowserDoctorReport,
  BrowserEngineOptions,
  DownloadChunk,
  DownloadEventState,
  EngineEvent,
  OpenTabOptions,
  RuntimeMode,
  TabInfo,
  Viewport,
} from "./types";

const DEFAULT_MAX_TABS_PER_SCOPE = 5;
const DEFAULT_MAX_TOTAL_TABS = 16;
const DEFAULT_BROWSER_IDLE_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_TAB_IDLE_TIMEOUT_MS = 45 * 60_000;
const DEFAULT_TAB_SWEEP_INTERVAL_MS = 60_000;
const DEFAULT_VIEWPORT: Viewport = { width: 1280, height: 800, dpr: 1 };
const MAX_DOWNLOAD_CHUNK_BYTES = 256 * 1024;

interface IsolatedContextRecord {
  readonly contextKey: string;
  readonly browserContextId: string;
  readonly disposable: boolean;
  refCount: number;
}

interface TrackedDownloadRecord {
  readonly downloadId: string;
  readonly tabId: string;
  readonly filename: string;
  readonly url: string;
  readonly filePath: string | null;
  readonly tainted: boolean;
  state: DownloadEventState;
  receivedBytes: number;
  totalBytes: number;
  completedEmitted: boolean;
}

export class BrowserEngine {
  readonly #mode: RuntimeMode;
  readonly #options: BrowserEngineOptions;
  readonly #maxPerScope: number;
  readonly #maxTotal: number;
  readonly #browserIdleTimeoutMs: number;
  readonly #tabIdleTimeoutMs: number;
  readonly #tabSweepIntervalMs: number;
  readonly #defaultViewport: Viewport;
  readonly #defaultAllowedUploadRoots: readonly string[];
  readonly #now: () => number;

  readonly #tabs = new Map<string, BrowserTab>();
  readonly #tabIdByTargetId = new Map<string, string>();
  readonly #isolatedContexts = new Map<string, IsolatedContextRecord>();
  readonly #contextKeyByTabId = new Map<string, string>();
  readonly #initializingTabIds = new Set<string>();
  readonly #pendingAdoptions = new Set<Promise<void>>();
  readonly #downloads = new Map<string, TrackedDownloadRecord>();

  #downloadPath: string | null = null;
  #managedProcess: ManagedBrowserProcess | null = null;
  #connection: CdpConnection | null = null;
  #startPromise: Promise<CdpConnection> | null = null;
  #stopPromise: Promise<void> | null = null;
  #closePromise: Promise<void> | null = null;
  #openTail: Promise<void> = Promise.resolve();
  #pendingOpens = 0;
  #unsubTargetCreated: (() => void) | null = null;
  #unsubTargetDestroyed: (() => void) | null = null;
  #unsubDownloadBegin: (() => void) | null = null;
  #unsubDownloadProgress: (() => void) | null = null;
  #unsubConnClose: (() => void) | null = null;
  #unsubProcExit: (() => void) | null = null;
  #browserIdleTimer: ReturnType<typeof setTimeout> | null = null;
  #tabSweepTimer: ReturnType<typeof setInterval> | null = null;
  #closed = false;

  public constructor(options: BrowserEngineOptions = {}) {
    this.#options = options;
    this.#mode =
      options.mode ?? (options.attach !== undefined ? "attach" : "managed");
    this.#maxPerScope = Math.max(
      1,
      options.limits?.maxPerScope ?? DEFAULT_MAX_TABS_PER_SCOPE,
    );
    this.#maxTotal = Math.max(
      1,
      options.limits?.maxTotal ?? DEFAULT_MAX_TOTAL_TABS,
    );
    this.#browserIdleTimeoutMs =
      options.idle?.browserIdleTimeoutMs ?? DEFAULT_BROWSER_IDLE_TIMEOUT_MS;
    this.#tabIdleTimeoutMs =
      options.idle?.tabIdleTimeoutMs ?? DEFAULT_TAB_IDLE_TIMEOUT_MS;
    this.#tabSweepIntervalMs =
      options.idle?.tabSweepIntervalMs ?? DEFAULT_TAB_SWEEP_INTERVAL_MS;
    this.#defaultViewport = options.defaultViewport ?? DEFAULT_VIEWPORT;
    this.#defaultAllowedUploadRoots = options.defaultAllowedUploadRoots ?? [];
    this.#now = options.now ?? ((): number => Date.now());
  }

  public mode(): RuntimeMode {
    return this.#mode;
  }

  public isRunning(): boolean {
    return this.#connection !== null && !this.#connection.isClosed();
  }

  public isClosed(): boolean {
    return this.#closed;
  }

  public async probe(
    override?: ProbeEnvironmentOptions,
  ): Promise<BrowserDoctorReport> {
    const report = await probeBrowserEnvironment({
      ...(this.#options.managed?.executablePath !== undefined
        ? { executablePath: this.#options.managed.executablePath }
        : {}),
      ...(this.#options.managed?.dataDir !== undefined
        ? { dataDir: this.#options.managed.dataDir }
        : {}),
      ...(this.#options.managed?.env !== undefined
        ? { env: this.#options.managed.env }
        : {}),
      ...(this.#options.platform !== undefined
        ? { platform: this.#options.platform }
        : {}),
      ...override,
    });
    return report;
  }

  public async start(): Promise<void> {
    this.#assertNotClosed();
    await this.#ensureConnection();
    if (this.#tabs.size === 0 && this.#pendingOpens === 0) {
      this.#armBrowserIdleTimer();
    }
  }

  public async openTab(options: OpenTabOptions = {}): Promise<TabInfo> {
    this.#assertNotClosed();

    const initialUrl =
      options.url !== undefined
        ? validateNavigationUrl(options.url)
        : "about:blank";
    const scope = options.scope ?? "default";
    const contextSpec: BrowserContextSpec = options.context ?? "default";

    this.#pendingOpens += 1;
    this.#clearBrowserIdleTimer();

    // Serialize tab creation so concurrent openTab() calls never bypass tab
    // limits or duplicate named isolated CDP browser contexts.
    const prevOpen = this.#openTail;
    const { promise: nextOpen, resolve: releaseOpen } =
      Promise.withResolvers<void>();
    this.#openTail = nextOpen;

    let tab: BrowserTab | null = null;
    try {
      await prevOpen;
      this.#assertNotClosed();
      const connection = await this.#ensureConnection();
      this.#assertNotClosed();
      await this.#enforceTabLimits(scope);
      this.#assertNotClosed();

      const { contextKey, browserContextId } = await this.#acquireContext(
        connection,
        contextSpec,
      );

      if (this.isClosed()) {
        await this.#releaseContext(contextKey);
        throw new BrowserEngineError(
          "ENGINE_CLOSED",
          "BrowserEngine was closed while opening a tab.",
        );
      }

      let targetId = "";
      try {
        const createParams: Record<string, unknown> = { url: "about:blank" };
        if (browserContextId !== undefined) {
          createParams.browserContextId = browserContextId;
        }
        const created = await connection.send(
          "Target.createTarget",
          createParams,
        );
        const createdId = readString(created, "targetId");
        if (createdId === undefined) {
          throw new BrowserEngineError(
            "CDP_PROTOCOL_ERROR",
            "Target.createTarget did not return a targetId.",
          );
        }
        targetId = createdId;
      } catch (error: unknown) {
        await this.#releaseContext(contextKey);
        throw error;
      }

      if (this.isClosed()) {
        await this.#safeCloseTarget(connection, targetId);
        await this.#releaseContext(contextKey);
        throw new BrowserEngineError(
          "ENGINE_CLOSED",
          "BrowserEngine was closed while creating a tab target.",
        );
      }

      const tabId = `tab_${randomUUID().slice(0, 12)}`;
      tab = await this.#attachAndRegisterTab(connection, {
        tabId,
        targetId,
        scope,
        contextKey,
        viewport: options.viewport ?? this.#defaultViewport,
        allowedUploadRoots:
          options.allowedUploadRoots ?? this.#defaultAllowedUploadRoots,
      });
    } catch (error: unknown) {
      if (tab !== null) {
        this.#initializingTabIds.delete(tab.tabId);
        await this.#closeTabInternal(tab.tabId, "explicit", {
          closeCdpTarget: true,
          emitClosedEvent: false,
        });
      }
      this.#pendingOpens = Math.max(0, this.#pendingOpens - 1);
      releaseOpen();
      if (this.#tabs.size === 0 && this.#pendingOpens === 0) {
        this.#armBrowserIdleTimer();
      }
      throw error;
    }

    // Release open lock after initialize() so subsequent opens cannot evict an uninitialized tab,
    // while keeping this tab protected from eviction until initialUrl finishes loading.
    releaseOpen();

    try {
      if (initialUrl !== "about:blank") {
        await tab.navigate(initialUrl);
      }
      if (this.isClosed() || tab.isDisposed()) {
        throw new BrowserEngineError(
          "ENGINE_CLOSED",
          "BrowserEngine was closed while navigating a new tab.",
        );
      }
    } catch (error: unknown) {
      this.#initializingTabIds.delete(tab.tabId);
      // Do not emit tabClosed because tabOpened was never emitted.
      await this.#closeTabInternal(tab.tabId, "explicit", {
        closeCdpTarget: true,
        emitClosedEvent: false,
      });
      this.#pendingOpens = Math.max(0, this.#pendingOpens - 1);
      if (this.#tabs.size === 0 && this.#pendingOpens === 0) {
        this.#armBrowserIdleTimer();
      }
      throw error;
    }

    this.#initializingTabIds.delete(tab.tabId);
    this.#pendingOpens = Math.max(0, this.#pendingOpens - 1);
    this.#ensureTabSweepTimer();
    const info = tab.info();
    this.#emit({ type: "tabOpened", tab: info, isPopup: false });
    return info;
  }

  public listTabs(scope?: string): readonly TabInfo[] {
    const result: TabInfo[] = [];
    for (const tab of this.#tabs.values()) {
      if (scope === undefined || tab.scope === scope) {
        result.push(tab.info());
      }
    }
    return result;
  }

  public getTab(tabId: string): BrowserTab {
    const tab = this.#tabs.get(tabId);
    if (tab === undefined) {
      throw new BrowserEngineError(
        "TAB_NOT_FOUND",
        `Browser tab "${tabId}" does not exist.`,
        { details: { tabId } },
      );
    }
    return tab;
  }

  public async closeTab(tabId: string): Promise<void> {
    if (!this.#tabs.has(tabId)) {
      throw new BrowserEngineError(
        "TAB_NOT_FOUND",
        `Browser tab "${tabId}" does not exist.`,
        { details: { tabId } },
      );
    }
    await this.#closeTabInternal(tabId, "explicit", {
      closeCdpTarget: true,
      emitClosedEvent: true,
    });
  }

  /**
   * Read one chunk of a completed isolated download, enforcing strict `realpath` containment
   * inside the engine's staging directory. Never accepts arbitrary paths.
   */
  public async readDownloadChunk(
    downloadId: string,
    offset: number,
    maxBytes: number,
    discardOnEof = false,
    options?: {
      readonly expectedTabId?: string;
      readonly actor?: "human" | "agent";
    },
  ): Promise<DownloadChunk> {
    this.#assertNotClosed();
    const record = this.#downloads.get(downloadId);
    if (record === undefined) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        `Download "${downloadId}" is not available to read.`,
        { details: { downloadId } },
      );
    }
    if (
      options?.expectedTabId !== undefined &&
      record.tabId !== options.expectedTabId
    ) {
      throw new BrowserEngineError(
        "TAB_NOT_FOUND",
        `Download "${downloadId}" does not belong to browser tab "${options.expectedTabId}".`,
        { details: { downloadId, tabId: options.expectedTabId } },
      );
    }
    const ownerTab = this.#tabs.get(record.tabId);
    if (
      options?.actor === "agent" &&
      (record.tainted || ownerTab?.secretTaint() === true)
    ) {
      throw new BrowserEngineError(
        "SECRET_TAINT_BLOCKED",
        "Agent cannot read downloads captured while secret taint is active.",
        { details: { downloadId } },
      );
    }
    if (
      record.state !== "completed" ||
      record.filePath === null ||
      this.#downloadPath === null
    ) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        `Download "${downloadId}" is not available to read.`,
        { details: { downloadId } },
      );
    }
    if (!Number.isInteger(offset) || offset < 0) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        "Download read offset must be a non-negative integer.",
      );
    }
    const clampedMax = Math.max(
      1,
      Math.min(MAX_DOWNLOAD_CHUNK_BYTES, Math.floor(maxBytes)),
    );
    const chunk = await readStagedDownloadChunk({
      downloadRoot: this.#downloadPath,
      filePath: record.filePath,
      offset,
      maxBytes: clampedMax,
    });
    if (chunk.eof && discardOnEof) {
      await this.discardDownload(downloadId, { expectedTabId: record.tabId });
    }
    return {
      downloadId,
      dataBase64: chunk.dataBase64,
      totalBytes: chunk.totalBytes,
      eof: chunk.eof,
    };
  }

  /** Delete one staged download file and forget its metadata. */
  public async discardDownload(
    downloadId: string,
    options?: { readonly expectedTabId?: string },
  ): Promise<boolean> {
    const record = this.#downloads.get(downloadId);
    if (record === undefined) {
      return false;
    }
    if (
      options?.expectedTabId !== undefined &&
      record.tabId !== options.expectedTabId
    ) {
      throw new BrowserEngineError(
        "TAB_NOT_FOUND",
        `Download "${downloadId}" does not belong to browser tab "${options.expectedTabId}".`,
        { details: { downloadId, tabId: options.expectedTabId } },
      );
    }
    this.#downloads.delete(downloadId);
    if (record.filePath !== null) {
      await removeStagedDownloadFile(
        record.filePath,
        this.#downloadPath ?? undefined,
      );
    }
    return true;
  }

  /**
   * Manually triggers one idle-tab sweep pass (also runs automatically on `tabSweepIntervalMs`).
   */
  public async sweepIdleTabs(): Promise<readonly string[]> {
    if (this.#tabIdleTimeoutMs <= 0) {
      return [];
    }
    const nowMs = this.#now();
    const reaped: string[] = [];
    // Closing a target yields to viewer, controller and activity updates.
    const candidates = [...this.#tabs.values()];
    for (const tab of candidates) {
      if (
        this.#tabs.get(tab.tabId) === tab &&
        !this.#initializingTabIds.has(tab.tabId) &&
        tab.viewerCount() === 0 &&
        tab.controller() === "idle" &&
        nowMs - tab.lastActivityAt() >= this.#tabIdleTimeoutMs
      ) {
        reaped.push(tab.tabId);
        await this.#closeTabInternal(tab.tabId, "idle_reaped", {
          closeCdpTarget: true,
          emitClosedEvent: true,
        });
      }
    }
    return reaped;
  }

  public async close(): Promise<void> {
    if (this.#closePromise !== null) {
      await this.#closePromise;
      return;
    }
    this.#closed = true;
    this.#closePromise = this.#doClose();
    await this.#closePromise;
  }

  async #doClose(): Promise<void> {
    this.#clearBrowserIdleTimer();
    this.#clearTabSweepTimer();

    // Wait for any in-flight browser startup / openTab critical section / popup adoption
    // so launched processes or targets are never leaked after close().
    if (this.#startPromise !== null) {
      try {
        await this.#startPromise;
      } catch {
        // Ignore startup errors during shutdown
      }
    }
    await this.#openTail;
    await this.#flushPendingAdoptions();

    const tabIds = [...this.#tabs.keys()];
    for (const tabId of tabIds) {
      await this.#closeTabInternal(tabId, "engine_closed", {
        closeCdpTarget: true,
        emitClosedEvent: true,
      });
    }

    await this.#stopRuntime("explicit");
  }

  public async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  async #ensureConnection(): Promise<CdpConnection> {
    while (this.#stopPromise !== null) {
      await this.#stopPromise;
      this.#assertNotClosed();
    }
    if (this.#connection !== null && !this.#connection.isClosed()) {
      return this.#connection;
    }
    if (this.#startPromise !== null) {
      return this.#startPromise;
    }
    const startTask = this.#startRuntime();
    this.#startPromise = startTask;
    try {
      return await startTask;
    } finally {
      if (this.#startPromise === startTask) {
        this.#startPromise = null;
      }
    }
  }

  async #startRuntime(): Promise<CdpConnection> {
    let wsUrl = "";
    if (this.#mode === "attach") {
      if (this.#options.attach === undefined) {
        throw new BrowserEngineError(
          "ATTACH_INVALID_TARGET",
          "Attach mode requires `options.attach.target`.",
        );
      }
      const resolved = await resolveAttachEndpoint(
        this.#options.attach,
        this.#options.fetchImpl,
      );
      wsUrl = resolved.wsUrl;
    } else {
      const launcher = this.#options.launchManaged ?? launchManagedChromium;
      const proc = await launcher(this.#options.managed);
      if (this.#closed) {
        await proc.close();
        throw new BrowserEngineError(
          "ENGINE_CLOSED",
          "BrowserEngine was closed while launching Chromium.",
        );
      }
      this.#managedProcess = proc;
      wsUrl = proc.wsUrl;
    }

    let connection: CdpConnection | null = null;
    try {
      connection = await CdpConnection.connect(wsUrl, {
        ...(this.#options.socketFactory !== undefined
          ? { socketFactory: this.#options.socketFactory }
          : {}),
        ...(this.#options.cdpCommandTimeoutMs !== undefined
          ? { defaultTimeoutMs: this.#options.cdpCommandTimeoutMs }
          : {}),
        ...(this.#options.attach?.connectTimeoutMs !== undefined
          ? { connectTimeoutMs: this.#options.attach.connectTimeoutMs }
          : {}),
      });
    } catch (error: unknown) {
      if (this.#managedProcess !== null) {
        const proc = this.#managedProcess;
        this.#managedProcess = null;
        await proc.close();
      }
      throw error;
    }

    if (this.#closed) {
      connection.close();
      if (this.#managedProcess !== null) {
        const proc = this.#managedProcess;
        this.#managedProcess = null;
        await proc.close();
      }
      throw new BrowserEngineError(
        "ENGINE_CLOSED",
        "BrowserEngine was closed while connecting to CDP.",
      );
    }

    this.#connection = connection;
    const activeProc = this.#managedProcess;
    if (activeProc !== null) {
      this.#unsubProcExit = activeProc.onExit(() => {
        if (!this.#closed && this.#managedProcess === activeProc) {
          void this.#handleUnexpectedRuntimeExit(connection, activeProc);
        }
      });
    }
    this.#bindBrowserEvents(connection, activeProc);

    // Isolate downloads into a dedicated staging directory in managed mode (EMBRACE).
    if (this.#mode === "managed") {
      await this.#configureIsolatedDownloadDirectory(connection);
    }

    try {
      await connection.send("Target.setDiscoverTargets", { discover: true });
    } catch {
      // Some minimal mock CDP servers may not implement setDiscoverTargets
    }

    this.#emit({ type: "browserStarted", mode: this.#mode, wsUrl });
    return connection;
  }

  async #configureIsolatedDownloadDirectory(
    connection: CdpConnection,
  ): Promise<void> {
    try {
      const downloadPath = ensureIsolatedDownloadDirectory(
        this.#options.managed,
      );
      this.#downloadPath = downloadPath;
      await connection.send("Browser.setDownloadBehavior", {
        behavior: "allowAndName",
        downloadPath,
        eventsEnabled: true,
      });
    } catch {
      // Optional on mock CDP servers or Chromium builds without Browser.setDownloadBehavior
    }
  }

  async #safeCloseTarget(
    connection: CdpConnection,
    targetId: string,
  ): Promise<void> {
    try {
      await connection.send("Target.closeTarget", { targetId });
    } catch {
      // Ignore cleanup failures
    }
  }

  #bindBrowserEvents(
    connection: CdpConnection,
    proc: ManagedBrowserProcess | null,
  ): void {
    this.#unsubTargetCreated = connection.onEvent(
      "Target.targetCreated",
      (params) => {
        if (this.#closed) {
          return;
        }
        const info = readRecord(params, "targetInfo");
        if (info === undefined) {
          return;
        }
        const targetType = readString(info, "type");
        const openerId = readString(info, "openerId");
        const newTargetId = readString(info, "targetId");
        if (
          targetType === "page" &&
          openerId !== undefined &&
          newTargetId !== undefined &&
          !this.#tabIdByTargetId.has(newTargetId)
        ) {
          const parentTabId = this.#tabIdByTargetId.get(openerId);
          if (parentTabId !== undefined) {
            const childTabId = `tab_${randomUUID().slice(0, 12)}`;
            this.#tabIdByTargetId.set(newTargetId, childTabId);
            void this.#trackPopupAdoption(
              connection,
              childTabId,
              newTargetId,
              parentTabId,
            );
          }
        }
      },
    );

    this.#unsubTargetDestroyed = connection.onEvent(
      "Target.targetDestroyed",
      (params) => {
        const targetId = readString(params, "targetId");
        if (targetId === undefined) {
          return;
        }
        const tabId = this.#tabIdByTargetId.get(targetId);
        if (tabId !== undefined) {
          void this.#closeTabInternal(tabId, "target_destroyed", {
            closeCdpTarget: false,
            emitClosedEvent: true,
          });
        }
      },
    );

    this.#unsubConnClose = connection.onClose(() => {
      if (!this.#closed && this.#connection === connection) {
        void this.#handleUnexpectedRuntimeExit(connection, proc);
      }
    });

    this.#unsubDownloadBegin = connection.onEvent(
      "Browser.downloadWillBegin",
      (params) => {
        if (this.#closed) {
          return;
        }
        const guid = readString(params, "guid");
        if (guid === undefined || guid.length === 0) {
          return;
        }
        const frameId = readString(params, "frameId");
        const tabId = this.#resolveDownloadTabId(frameId);
        let filePath: string | null = null;
        if (this.#downloadPath !== null) {
          try {
            filePath = stagedDownloadFilePath(this.#downloadPath, guid);
          } catch {
            return;
          }
        }
        if (tabId === undefined) {
          // Fail closed: never attribute an unidentifiable download to another tab/workspace.
          if (filePath !== null) {
            void removeStagedDownloadFile(
              filePath,
              this.#downloadPath ?? undefined,
            );
          }
          return;
        }
        const ownerTab = this.#tabs.get(tabId);
        const rawFilename = readString(params, "suggestedFilename")?.trim();
        const filename =
          rawFilename !== undefined && rawFilename.length > 0
            ? rawFilename
            : "download";
        const url = readString(params, "url") ?? "";
        const record: TrackedDownloadRecord = {
          downloadId: guid,
          tabId,
          filename,
          url,
          filePath,
          tainted: ownerTab?.secretTaint() === true,
          state: "started",
          receivedBytes: 0,
          totalBytes: 0,
          completedEmitted: false,
        };
        this.#downloads.set(guid, record);
        this.#emit({
          type: "download",
          tabId,
          download: {
            downloadId: guid,
            filename,
            url,
            state: "started",
            receivedBytes: 0,
            totalBytes: 0,
          },
        });
      },
    );

    this.#unsubDownloadProgress = connection.onEvent(
      "Browser.downloadProgress",
      (params) => {
        if (this.#closed) {
          return;
        }
        const guid = readString(params, "guid");
        if (guid === undefined) {
          return;
        }
        const record = this.#downloads.get(guid);
        if (record === undefined) {
          return;
        }
        const receivedBytes = readNumber(params, "receivedBytes");
        const totalBytes = readNumber(params, "totalBytes");
        if (receivedBytes !== undefined) {
          record.receivedBytes = Math.max(0, Math.floor(receivedBytes));
        }
        if (totalBytes !== undefined) {
          record.totalBytes = Math.max(0, Math.floor(totalBytes));
        }
        const rawState = readString(params, "state");
        if (rawState === "completed") {
          if (record.state === "completed") {
            return;
          }
          record.state = "completed";
          void this.#finalizeCompletedDownload(record);
        } else if (rawState === "canceled") {
          record.state = "canceled";
          this.#downloads.delete(guid);
          if (record.filePath !== null) {
            void removeStagedDownloadFile(
              record.filePath,
              this.#downloadPath ?? undefined,
            );
          }
          this.#emit({
            type: "download",
            tabId: record.tabId,
            download: {
              downloadId: record.downloadId,
              filename: record.filename,
              url: record.url,
              state: "canceled",
              receivedBytes: record.receivedBytes,
              totalBytes: record.totalBytes,
            },
          });
        }
      },
    );
  }

  #resolveDownloadTabId(frameId: string | undefined): string | undefined {
    if (frameId !== undefined) {
      for (const tab of this.#tabs.values()) {
        if (tab.ownsFrame(frameId)) {
          return tab.tabId;
        }
      }
    }
    // Only fall back when there is unambiguously a single live tab; never cross-attribute across tabs/scopes.
    if (this.#tabs.size === 1) {
      const onlyTab = this.#tabs.values().next().value;
      return onlyTab?.tabId;
    }
    return undefined;
  }

  async #finalizeCompletedDownload(
    record: TrackedDownloadRecord,
  ): Promise<void> {
    if (record.filePath !== null) {
      const size = await statStagedDownloadSize(record.filePath);
      if (size !== null) {
        record.receivedBytes = size;
        if (record.totalBytes <= 0) {
          record.totalBytes = size;
        }
      }
    }
    if (
      this.#closed ||
      this.#downloads.get(record.downloadId) !== record ||
      record.completedEmitted
    ) {
      return;
    }
    record.completedEmitted = true;
    this.#emit({
      type: "download",
      tabId: record.tabId,
      download: {
        downloadId: record.downloadId,
        filename: record.filename,
        url: record.url,
        state: "completed",
        receivedBytes: record.receivedBytes,
        totalBytes: record.totalBytes,
      },
    });
  }

  async #trackPopupAdoption(
    connection: CdpConnection,
    childTabId: string,
    targetId: string,
    parentTabId: string,
  ): Promise<void> {
    const task = this.#adoptPopupTarget(
      connection,
      childTabId,
      targetId,
      parentTabId,
    );
    this.#pendingAdoptions.add(task);
    try {
      await task;
    } finally {
      this.#pendingAdoptions.delete(task);
    }
  }

  async #attachAndRegisterTab(
    connection: CdpConnection,
    params: {
      readonly tabId: string;
      readonly targetId: string;
      readonly scope: string;
      readonly contextKey: string;
      readonly viewport: Viewport;
      readonly allowedUploadRoots: readonly string[];
    },
  ): Promise<BrowserTab> {
    const { tabId, targetId, scope, contextKey, viewport, allowedUploadRoots } =
      params;
    let tab: BrowserTab | null = null;
    try {
      const attached = await connection.send("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      const sessionId = readString(attached, "sessionId");
      if (sessionId === undefined) {
        throw new BrowserEngineError(
          "CDP_PROTOCOL_ERROR",
          "Target.attachToTarget did not return a sessionId.",
        );
      }
      if (this.isClosed() || connection.isClosed()) {
        throw new BrowserEngineError(
          "ENGINE_CLOSED",
          "BrowserEngine was closed while attaching to a tab target.",
        );
      }

      const session = new CdpSession(connection, sessionId);
      tab = new BrowserTab({
        tabId,
        targetId,
        scope,
        contextKey,
        session,
        defaultViewport: viewport,
        allowedUploadRoots,
        ...(this.#options.dialogPolicy !== undefined
          ? { dialogPolicy: this.#options.dialogPolicy }
          : {}),
        ...(this.#options.platform !== undefined
          ? { platform: this.#options.platform }
          : {}),
        now: this.#now,
        onStateChange: (info): void => {
          this.#emit({ type: "tabStateChanged", tab: info });
        },
        onSelectPopup: (popup): void => {
          this.#emit({ type: "selectPopup", tabId, popup });
        },
        flushPendingAdoptions: async (): Promise<void> => {
          await this.#flushPendingAdoptions();
        },
      });

      this.#tabs.set(tabId, tab);
      this.#tabIdByTargetId.set(targetId, tabId);
      this.#contextKeyByTabId.set(tabId, contextKey);
      this.#initializingTabIds.add(tabId);
      await tab.initialize();
      if (this.isClosed() || tab.isDisposed()) {
        throw new BrowserEngineError(
          "ENGINE_CLOSED",
          "BrowserEngine was closed while initializing a tab.",
        );
      }
      return tab;
    } catch (error: unknown) {
      this.#initializingTabIds.delete(tabId);
      if (tab !== null) {
        // Registration transferred the reference to the tab. targetDestroyed
        // may already have closed it while initialize() was pending.
        await this.#closeTabInternal(tabId, "explicit", {
          closeCdpTarget: true,
          emitClosedEvent: false,
        });
      } else {
        if (this.#tabIdByTargetId.get(targetId) === tabId) {
          this.#tabIdByTargetId.delete(targetId);
        }
        if (!connection.isClosed()) {
          await this.#safeCloseTarget(connection, targetId);
        }
        await this.#releaseContext(contextKey);
      }
      throw error;
    }
  }

  async #adoptPopupTarget(
    connection: CdpConnection,
    childTabId: string,
    targetId: string,
    parentTabId: string,
  ): Promise<void> {
    if (this.isClosed() || connection.isClosed()) {
      this.#tabIdByTargetId.delete(targetId);
      return;
    }

    const prevOpen = this.#openTail;
    const { promise: nextOpen, resolve: releaseOpen } =
      Promise.withResolvers<void>();
    this.#openTail = nextOpen;

    let adoptedTab: BrowserTab | null = null;
    try {
      await prevOpen;
      if (this.isClosed() || connection.isClosed()) {
        this.#tabIdByTargetId.delete(targetId);
        return;
      }

      // The opener may itself have been queued for adoption when the event arrived.
      const parentTab = this.#tabs.get(parentTabId);
      if (parentTab === undefined) {
        this.#tabIdByTargetId.delete(targetId);
        await this.#safeCloseTarget(connection, targetId);
        return;
      }
      try {
        await this.#enforceTabLimits(parentTab.scope);
      } catch {
        this.#tabIdByTargetId.delete(targetId);
        await this.#safeCloseTarget(connection, targetId);
        return;
      }

      const parentCtx = this.#isolatedContexts.get(parentTab.contextKey);
      if (parentCtx !== undefined) {
        parentCtx.refCount += 1;
      }

      adoptedTab = await this.#attachAndRegisterTab(connection, {
        tabId: childTabId,
        targetId,
        scope: parentTab.scope,
        contextKey: parentTab.contextKey,
        viewport: this.#defaultViewport,
        allowedUploadRoots: parentTab.allowedUploadRoots(),
      });
      this.#initializingTabIds.delete(childTabId);
    } catch {
      this.#initializingTabIds.delete(childTabId);
      if (this.#tabIdByTargetId.get(targetId) === childTabId) {
        this.#tabIdByTargetId.delete(targetId);
      }
      return;
    } finally {
      releaseOpen();
    }

    if (this.isClosed() || adoptedTab.isDisposed()) {
      await this.#closeTabInternal(childTabId, "engine_closed", {
        closeCdpTarget: true,
        emitClosedEvent: false,
      });
      return;
    }
    this.#tabs.get(parentTabId)?.recordOpenedChildTab(childTabId);
    this.#ensureTabSweepTimer();
    this.#emit({ type: "tabOpened", tab: adoptedTab.info(), isPopup: true });
  }

  async #flushPendingAdoptions(): Promise<void> {
    while (this.#pendingAdoptions.size > 0) {
      await Promise.allSettled(this.#pendingAdoptions);
    }
  }

  async #handleUnexpectedRuntimeExit(
    expectedConnection: CdpConnection,
    expectedProcess: ManagedBrowserProcess | null,
  ): Promise<void> {
    if (this.#closed) {
      return;
    }
    const matchesConnection = this.#connection === expectedConnection;
    const matchesProcess =
      expectedProcess !== null && this.#managedProcess === expectedProcess;
    if (!matchesConnection && !matchesProcess) {
      return;
    }
    const tabIds = [...this.#tabs.keys()];
    for (const tabId of tabIds) {
      await this.#closeTabInternal(tabId, "target_destroyed", {
        closeCdpTarget: false,
        emitClosedEvent: true,
      });
    }
    await this.#stopRuntime("exited");
  }

  async #stopRuntime(
    reason: "explicit" | "idle_timeout" | "exited",
  ): Promise<void> {
    if (this.#stopPromise !== null) {
      await this.#stopPromise;
      return;
    }
    this.#stopPromise = this.#doStopRuntime(reason);
    try {
      await this.#stopPromise;
    } finally {
      this.#stopPromise = null;
    }
  }

  async #doStopRuntime(
    reason: "explicit" | "idle_timeout" | "exited",
  ): Promise<void> {
    this.#clearBrowserIdleTimer();
    this.#clearTabSweepTimer();

    if (this.#unsubTargetCreated !== null) {
      this.#unsubTargetCreated();
      this.#unsubTargetCreated = null;
    }
    if (this.#unsubTargetDestroyed !== null) {
      this.#unsubTargetDestroyed();
      this.#unsubTargetDestroyed = null;
    }
    if (this.#unsubDownloadBegin !== null) {
      this.#unsubDownloadBegin();
      this.#unsubDownloadBegin = null;
    }
    if (this.#unsubDownloadProgress !== null) {
      this.#unsubDownloadProgress();
      this.#unsubDownloadProgress = null;
    }
    if (this.#unsubConnClose !== null) {
      this.#unsubConnClose();
      this.#unsubConnClose = null;
    }
    const stagedDownloads = [...this.#downloads.values()];
    this.#downloads.clear();
    for (const item of stagedDownloads) {
      if (item.filePath !== null) {
        await removeStagedDownloadFile(item.filePath);
      }
    }
    if (this.#unsubProcExit !== null) {
      this.#unsubProcExit();
      this.#unsubProcExit = null;
    }

    const hadRuntime =
      this.#connection !== null || this.#managedProcess !== null;

    if (this.#connection !== null) {
      if (!this.#connection.isClosed()) {
        for (const record of this.#isolatedContexts.values()) {
          try {
            await this.#connection.send("Target.disposeBrowserContext", {
              browserContextId: record.browserContextId,
            });
          } catch {
            // Ignore shutdown races
          }
        }
        // Gracefully close managed Chromium via CDP Browser.close before OS termination
        // so Windows & Linux flush profile DBs cleanly without corrupting SQLite files.
        if (this.#mode === "managed" && reason !== "exited") {
          try {
            await this.#connection.send("Browser.close", undefined, {
              timeoutMs: 1500,
            });
          } catch {
            // Fallback to process termination below
          }
        }
      }
      this.#isolatedContexts.clear();
      this.#connection.close();
      this.#connection = null;
    }

    // Only terminate Chromium in managed mode; NEVER kill an attached user Chrome.
    if (this.#managedProcess !== null) {
      const proc = this.#managedProcess;
      this.#managedProcess = null;
      await proc.close();
    }

    if (hadRuntime) {
      this.#emit({ type: "browserStopped", reason });
    }
  }

  async #createCdpBrowserContext(connection: CdpConnection): Promise<string> {
    const created = await connection.send("Target.createBrowserContext", {
      disposeOnDetach: true,
    });
    const browserContextId = readString(created, "browserContextId");
    if (browserContextId === undefined) {
      throw new BrowserEngineError(
        "CDP_PROTOCOL_ERROR",
        "Target.createBrowserContext did not return browserContextId.",
      );
    }
    return browserContextId;
  }

  async #acquireContext(
    connection: CdpConnection,
    spec: BrowserContextSpec,
  ): Promise<{
    readonly contextKey: string;
    readonly browserContextId: string | undefined;
  }> {
    if (spec === "default") {
      return { contextKey: "default", browserContextId: undefined };
    }
    if (spec === "incognito") {
      const browserContextId = await this.#createCdpBrowserContext(connection);
      const contextKey = `incognito:${browserContextId}`;
      this.#isolatedContexts.set(contextKey, {
        contextKey,
        browserContextId,
        disposable: true,
        refCount: 1,
      });
      return { contextKey, browserContextId };
    }

    const isolatedName = spec.isolated.trim();
    if (isolatedName.length === 0) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        "Isolated browser context name must not be empty.",
      );
    }
    const contextKey = `isolated:${isolatedName}`;
    const existing = this.#isolatedContexts.get(contextKey);
    if (existing !== undefined) {
      existing.refCount += 1;
      return {
        contextKey,
        browserContextId: existing.browserContextId,
      };
    }

    const browserContextId = await this.#createCdpBrowserContext(connection);
    this.#isolatedContexts.set(contextKey, {
      contextKey,
      browserContextId,
      disposable: true,
      refCount: 1,
    });
    return { contextKey, browserContextId };
  }

  async #releaseContext(contextKey: string): Promise<void> {
    const record = this.#isolatedContexts.get(contextKey);
    if (record === undefined) {
      return;
    }
    record.refCount -= 1;
    if (record.refCount > 0 || !record.disposable) {
      return;
    }
    this.#isolatedContexts.delete(contextKey);
    if (this.#connection !== null && !this.#connection.isClosed()) {
      try {
        await this.#connection.send("Target.disposeBrowserContext", {
          browserContextId: record.browserContextId,
        });
      } catch {
        // Ignore already-disposed context
      }
    }
  }

  async #enforceTabLimits(scope: string): Promise<void> {
    const scopeTabs = [...this.#tabs.values()].filter(
      (tab) => tab.scope === scope,
    );
    if (scopeTabs.length >= this.#maxPerScope) {
      const victim = this.#pickEvictionCandidate(scopeTabs);
      if (victim === null) {
        throw new BrowserEngineError(
          "TAB_LIMIT_EXCEEDED",
          `Scope "${scope}" reached max live tab limit (${String(this.#maxPerScope)}) with no idle tab available to evict.`,
          { details: { scope, maxPerScope: this.#maxPerScope } },
        );
      }
      await this.#closeTabInternal(victim.tabId, "lru_evicted", {
        closeCdpTarget: true,
        emitClosedEvent: true,
      });
    }

    if (this.#tabs.size >= this.#maxTotal) {
      const victim = this.#pickEvictionCandidate([...this.#tabs.values()]);
      if (victim === null) {
        throw new BrowserEngineError(
          "TAB_LIMIT_EXCEEDED",
          `Engine reached max total tab limit (${String(this.#maxTotal)}) with no idle tab available to evict.`,
          { details: { maxTotal: this.#maxTotal } },
        );
      }
      await this.#closeTabInternal(victim.tabId, "lru_evicted", {
        closeCdpTarget: true,
        emitClosedEvent: true,
      });
    }
  }

  #pickEvictionCandidate(candidates: readonly BrowserTab[]): BrowserTab | null {
    let oldest: BrowserTab | null = null;
    for (const tab of candidates) {
      if (
        this.#initializingTabIds.has(tab.tabId) ||
        tab.viewerCount() > 0 ||
        tab.controller() !== "idle"
      ) {
        continue;
      }
      if (oldest === null || tab.lastActivityAt() < oldest.lastActivityAt()) {
        oldest = tab;
      }
    }
    return oldest;
  }

  async #closeTabInternal(
    tabId: string,
    reason:
      | "explicit"
      | "idle_reaped"
      | "lru_evicted"
      | "target_destroyed"
      | "engine_closed",
    options: {
      readonly closeCdpTarget: boolean;
      readonly emitClosedEvent: boolean;
    },
  ): Promise<void> {
    const tab = this.#tabs.get(tabId);
    if (tab === undefined) {
      return;
    }
    const lastUrl = tab.info().url;
    const targetId = tab.targetId;
    const contextKey = this.#contextKeyByTabId.get(tabId);

    this.#tabs.delete(tabId);
    this.#tabIdByTargetId.delete(targetId);
    this.#contextKeyByTabId.delete(tabId);
    tab.dispose();

    for (const [downloadId, record] of this.#downloads.entries()) {
      if (record.tabId !== tabId) {
        continue;
      }
      this.#downloads.delete(downloadId);
      if (record.filePath !== null) {
        void removeStagedDownloadFile(
          record.filePath,
          this.#downloadPath ?? undefined,
        );
      }
    }

    if (
      options.closeCdpTarget &&
      this.#connection !== null &&
      !this.#connection.isClosed()
    ) {
      try {
        await this.#connection.send("Target.closeTarget", { targetId });
      } catch {
        // Ignore target-already-closed
      }
    }

    if (contextKey !== undefined) {
      await this.#releaseContext(contextKey);
    }

    if (options.emitClosedEvent) {
      this.#emit({ type: "tabClosed", tabId, reason, lastUrl });
    }

    if (this.#tabs.size === 0 && this.#pendingOpens === 0) {
      this.#clearTabSweepTimer();
      this.#armBrowserIdleTimer();
    }
  }

  #armBrowserIdleTimer(): void {
    this.#clearBrowserIdleTimer();
    if (
      this.#closed ||
      this.#mode !== "managed" ||
      this.#browserIdleTimeoutMs <= 0 ||
      this.#tabs.size > 0 ||
      this.#pendingOpens > 0 ||
      !this.isRunning()
    ) {
      return;
    }
    this.#browserIdleTimer = setTimeout(() => {
      this.#browserIdleTimer = null;
      if (!this.#closed && this.#tabs.size === 0 && this.#pendingOpens === 0) {
        void this.#stopRuntime("idle_timeout");
      }
    }, this.#browserIdleTimeoutMs);
    this.#browserIdleTimer.unref();
  }

  #clearBrowserIdleTimer(): void {
    if (this.#browserIdleTimer !== null) {
      clearTimeout(this.#browserIdleTimer);
      this.#browserIdleTimer = null;
    }
  }

  #ensureTabSweepTimer(): void {
    if (this.#tabSweepTimer !== null || this.#tabIdleTimeoutMs <= 0) {
      return;
    }
    const intervalMs = Math.max(50, this.#tabSweepIntervalMs);
    this.#tabSweepTimer = setInterval(() => {
      void this.sweepIdleTabs();
    }, intervalMs);
    this.#tabSweepTimer.unref();
  }

  #clearTabSweepTimer(): void {
    if (this.#tabSweepTimer !== null) {
      clearInterval(this.#tabSweepTimer);
      this.#tabSweepTimer = null;
    }
  }

  #assertNotClosed(): void {
    if (this.#closed) {
      throw new BrowserEngineError(
        "ENGINE_CLOSED",
        "BrowserEngine has already been closed.",
      );
    }
  }

  #emit(event: EngineEvent): void {
    if (this.#options.onEvent !== undefined) {
      try {
        this.#options.onEvent(event);
      } catch {
        // Isolate caller event listener errors from engine state machine
      }
    }
  }
}

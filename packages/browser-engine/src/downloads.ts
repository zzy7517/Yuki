/** Resolve each download to an owning tab and enforce its access and secret-taint policy. */
import type { CdpConnection } from "./cdp";
import { BrowserEngineError } from "./errors";
import { readNumber, readString } from "./json-guards";
import {
  ensureIsolatedDownloadDirectory,
  readStagedDownloadChunk,
  removeStagedDownloadFile,
  stagedDownloadFilePath,
  statStagedDownloadSize,
} from "./runtime";
import type { BrowserTab } from "./tab";
import type {
  BrowserEngineOptions,
  DownloadChunk,
  DownloadEventState,
  EngineEvent,
} from "./types";

const MAX_DOWNLOAD_CHUNK_BYTES = 256 * 1024;

interface TrackedDownloadRecord {
  readonly downloadId: string;
  readonly tabId: string;
  readonly filename: string;
  readonly url: string;
  readonly filePath: string | null;
  tainted: boolean;
  state: DownloadEventState;
  receivedBytes: number;
  totalBytes: number;
  completedEmitted: boolean;
}

export class BrowserDownloads {
  readonly #tabs: ReadonlyMap<string, BrowserTab>;
  readonly #emit: (event: EngineEvent) => void;
  readonly #closed: () => boolean;
  readonly #downloads = new Map<string, TrackedDownloadRecord>();
  readonly #unattributedFiles = new Map<string, string>();
  #downloadPath: string | null = null;
  #unsubDownloadBegin: (() => void) | null = null;
  #unsubDownloadProgress: (() => void) | null = null;

  constructor(
    tabs: ReadonlyMap<string, BrowserTab>,
    emit: (event: EngineEvent) => void,
    closed: () => boolean,
  ) {
    this.#tabs = tabs;
    this.#emit = emit;
    this.#closed = closed;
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
    if (!Number.isFinite(maxBytes) || maxBytes < 1) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        "Download read maxBytes must be a positive finite number.",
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
    if (
      options?.actor === "agent" &&
      (record.tainted || this.#tabs.get(record.tabId)?.secretTaint() === true)
    ) {
      throw new BrowserEngineError(
        "SECRET_TAINT_BLOCKED",
        "Agent cannot read downloads captured while secret taint is active.",
        { details: { downloadId } },
      );
    }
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

  async configure(
    connection: CdpConnection,
    managed: BrowserEngineOptions["managed"],
  ): Promise<void> {
    try {
      const downloadPath = ensureIsolatedDownloadDirectory(managed);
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

  bind(connection: CdpConnection): void {
    this.#unsubDownloadBegin = connection.onEvent(
      "Browser.downloadWillBegin",
      (params) => {
        if (this.#closed()) {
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
          // Unlink immediately if already staged AND track for deferred cleanup on completion/cancel.
          if (filePath !== null) {
            this.#unattributedFiles.set(guid, filePath);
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
        if (this.#closed()) {
          return;
        }
        const guid = readString(params, "guid");
        if (guid === undefined) {
          return;
        }
        const rawState = readString(params, "state");
        const unattributedPath = this.#unattributedFiles.get(guid);
        if (unattributedPath !== undefined) {
          if (rawState === "completed" || rawState === "canceled") {
            this.#unattributedFiles.delete(guid);
            void removeStagedDownloadFile(
              unattributedPath,
              this.#downloadPath ?? undefined,
            );
          }
          return;
        }
        const record = this.#downloads.get(guid);
        if (record === undefined) {
          return;
        }
        if (this.#tabs.get(record.tabId)?.secretTaint() === true) {
          record.tainted = true;
        }
        const receivedBytes = readNumber(params, "receivedBytes");
        const totalBytes = readNumber(params, "totalBytes");
        if (receivedBytes !== undefined) {
          record.receivedBytes = Math.max(0, Math.floor(receivedBytes));
        }
        if (totalBytes !== undefined) {
          record.totalBytes = Math.max(0, Math.floor(totalBytes));
        }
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
    if (this.#tabs.get(record.tabId)?.secretTaint() === true) {
      record.tainted = true;
    }
    if (record.filePath !== null) {
      const size = await statStagedDownloadSize(record.filePath);
      if (size !== null) {
        record.receivedBytes = size;
        if (record.totalBytes <= 0) {
          record.totalBytes = size;
        }
      }
    }
    if (this.#tabs.get(record.tabId)?.secretTaint() === true) {
      record.tainted = true;
    }
    if (
      this.#closed() ||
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

  forgetTab(tabId: string): void {
    for (const record of this.#downloads.values()) {
      if (record.tabId === tabId) {
        void this.discardDownload(record.downloadId);
      }
    }
  }

  async clear(): Promise<void> {
    this.#unsubDownloadBegin?.();
    this.#unsubDownloadBegin = null;
    this.#unsubDownloadProgress?.();
    this.#unsubDownloadProgress = null;
    const staged = [...this.#downloads.values()];
    this.#downloads.clear();
    const unattributed = [...this.#unattributedFiles.values()];
    this.#unattributedFiles.clear();
    const root = this.#downloadPath;
    this.#downloadPath = null;
    for (const record of staged) {
      if (record.filePath !== null && root !== null) {
        await removeStagedDownloadFile(record.filePath, root);
      }
    }
    for (const filePath of unattributed) {
      if (root !== null) {
        await removeStagedDownloadFile(filePath, root);
      }
    }
  }
}

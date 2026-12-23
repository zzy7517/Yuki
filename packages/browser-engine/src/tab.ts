/**
 * Single-Owner per-tab browser controller (`BrowserTab`).
 * Encapsulates CDP event ingestion (console/network ring buffers, non-blocking
 * JavaScript dialogs), EMBRACE security guardrails (`secretTaint`, URL allowlist,
 * upload `realpath` containment, header redaction), ARIA `@eN` snapshots,
 * structured `result.effects`, and ack-gated Screencast + human input forwarding.
 */

import { buildAriaSnapshot, parseRawAxNodes } from "./aria-snapshot";
import type { CdpSession } from "./cdp-session";
import { BrowserEngineError } from "./errors";
import {
  isRecord,
  readArray,
  readBoolean,
  readNumber,
  readRecord,
  readString,
} from "./json-guards";
import { parseKeyChord } from "./key-map";
import { RingBuffer } from "./ring-buffer";
import { ScreencastController } from "./screencast";
import {
  assertEvaluateSize,
  assertNotSecretTainted,
  clampWaitTimeoutMs,
  stripSensitiveHeaders,
  validateNavigationUrl,
  validateUploadPaths,
} from "./security";
import type {
  ActionActor,
  ActionEffects,
  ActionResult,
  ClickOptions,
  ConsoleEntry,
  ConsoleLevel,
  ConsoleOptions,
  ControllerMode,
  DialogHandledRecord,
  DialogHandlingPolicy,
  ElementTarget,
  EvaluateOptions,
  EvaluateResult,
  FillOptions,
  HumanInputEvent,
  JavaScriptDialogInfo,
  NavigateOptions,
  NavigateResult,
  NetworkEntry,
  NetworkOptions,
  PressOptions,
  ReloadOptions,
  ScreencastAttachOptions,
  ScreencastStats,
  ScreenshotOptions,
  ScreenshotResult,
  ScrollOptions,
  SelectOptions,
  SnapshotOptions,
  SnapshotRefEntry,
  SnapshotResult,
  TabInfo,
  TypeOptions,
  UploadOptions,
  Viewport,
  WaitOptions,
} from "./types";

const MAX_CONSOLE_ENTRIES = 200;
const MAX_NETWORK_ENTRIES = 500;
const MAX_NETWORK_BYTES = 16 * 1024 * 1024;
const MAX_EFFECT_CONSOLE_ERRORS = 5;
const MAX_DIALOG_HISTORY = 100;
const MAX_OPENED_TAB_HISTORY = 100;

interface MutableNetworkRecord {
  readonly requestId: string;
  url: string;
  method: string;
  resourceType?: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  failed?: boolean;
  errorText?: string;
  startedAt: number;
  finishedAt?: number;
  encodedDataLength?: number;
}

export interface BrowserTabInit {
  readonly tabId: string;
  readonly targetId: string;
  readonly scope: string;
  readonly contextKey: string;
  readonly session: CdpSession;
  readonly defaultViewport: Viewport;
  readonly allowedUploadRoots: readonly string[];
  readonly dialogPolicy?: DialogHandlingPolicy;
  readonly now?: () => number;
  readonly onStateChange?: (info: TabInfo) => void;
}

function estimateNetworkEntryBytes(entry: MutableNetworkRecord): number {
  let bytes = entry.url.length + entry.method.length + 128;
  for (const [k, v] of Object.entries(entry.requestHeaders)) {
    bytes += k.length + v.length;
  }
  for (const [k, v] of Object.entries(entry.responseHeaders)) {
    bytes += k.length + v.length;
  }
  if (entry.errorText !== undefined) {
    bytes += entry.errorText.length;
  }
  return bytes;
}

function normalizeConsoleLevel(rawType: string | undefined): ConsoleLevel {
  if (rawType === undefined) {
    return "other";
  }
  switch (rawType) {
    case "log":
      return "log";
    case "info":
      return "info";
    case "warning":
    case "warn":
      return "warn";
    case "error":
    case "assert":
      return "error";
    case "debug":
      return "debug";
    case "trace":
      return "trace";
    default:
      return "other";
  }
}

function formatRemoteObject(arg: Record<string, unknown>): string {
  const description = readString(arg, "description");
  const value = arg.value;
  if (typeof value === "string") {
    return value;
  }
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === null
  ) {
    return String(value);
  }
  if (description !== undefined) {
    return description;
  }
  const type = readString(arg, "type");
  return type ?? "[object]";
}

function normalizeDialogType(
  raw: string | undefined,
): JavaScriptDialogInfo["type"] {
  if (raw === undefined) {
    return "alert";
  }
  switch (raw) {
    case "alert":
      return "alert";
    case "confirm":
      return "confirm";
    case "prompt":
      return "prompt";
    case "beforeunload":
      return "beforeunload";
    default:
      return "alert";
  }
}

function isRefString(text: string): boolean {
  return /^@e\d+$/u.test(text.trim());
}

export class BrowserTab {
  public readonly tabId: string;
  public readonly targetId: string;
  public readonly scope: string;
  public readonly contextKey: string;

  readonly #session: CdpSession;
  readonly #allowedUploadRoots: readonly string[];
  readonly #dialogPolicy: DialogHandlingPolicy | undefined;
  readonly #now: () => number;
  readonly #onStateChange: ((info: TabInfo) => void) | undefined;
  readonly #screencast: ScreencastController;
  readonly #consoleBuffer = new RingBuffer<ConsoleEntry>({
    maxItems: MAX_CONSOLE_ENTRIES,
  });
  readonly #networkBuffer = new RingBuffer<MutableNetworkRecord>({
    maxItems: MAX_NETWORK_ENTRIES,
    maxBytes: MAX_NETWORK_BYTES,
    measureBytes: estimateNetworkEntryBytes,
  });
  readonly #networkById = new Map<string, MutableNetworkRecord>();
  readonly #inFlightRequests = new Set<string>();
  readonly #dialogHistory = new RingBuffer<DialogHandledRecord>({
    maxItems: MAX_DIALOG_HISTORY,
  });
  readonly #openedTabHistory = new RingBuffer<string>({
    maxItems: MAX_OPENED_TAB_HISTORY,
  });
  readonly #refMap = new Map<string, SnapshotRefEntry>();
  readonly #unsubscribers: (() => void)[] = [];

  #url = "about:blank";
  #title = "";
  #loading = false;
  #canGoBack = false;
  #canGoForward = false;
  #controller: ControllerMode = "idle";
  #secretTaint = false;
  #consoleErrorCount = 0;
  #lastLoadError: string | null = null;
  #lastSnapshotLines: readonly string[] | null = null;
  readonly #createdAt: number;
  #lastActivityAt: number;
  #disposed = false;

  public constructor(init: BrowserTabInit) {
    this.tabId = init.tabId;
    this.targetId = init.targetId;
    this.scope = init.scope;
    this.contextKey = init.contextKey;
    this.#session = init.session;
    this.#allowedUploadRoots = [...init.allowedUploadRoots];
    this.#dialogPolicy = init.dialogPolicy;
    this.#now = init.now ?? ((): number => Date.now());
    this.#onStateChange = init.onStateChange;
    this.#createdAt = this.#now();
    this.#lastActivityAt = this.#createdAt;
    this.#screencast = new ScreencastController(this.#session, {
      initialViewport: init.defaultViewport,
      now: this.#now,
    });
  }

  public async initialize(): Promise<void> {
    this.#bindCdpEvents();
    // Enable domains strictly on the main target session only.
    // Cross-origin iframes are never auto-attached with Runtime.enable
    // to avoid exposing CDP fingerprints to anti-bot widgets.
    await this.#session.send("Page.enable");
    await this.#session.send("DOM.enable");
    await this.#session.send("Network.enable");
    await this.#session.send("Log.enable");
    await this.#session.send("Accessibility.enable");
    await this.#session.send("Runtime.enable");

    const viewport = this.#screencast.currentViewport();
    await this.#session.send("Emulation.setDeviceMetricsOverride", {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: viewport.dpr,
      mobile: false,
    });
    await this.#refreshPageMeta();
  }

  public info(): TabInfo {
    return {
      tabId: this.tabId,
      targetId: this.targetId,
      scope: this.scope,
      contextKey: this.contextKey,
      url: this.#url,
      title: this.#title,
      loading: this.#loading,
      canGoBack: this.#canGoBack,
      canGoForward: this.#canGoForward,
      controller: this.#controller,
      secretTaint: this.#secretTaint,
      consoleErrorCount: this.#consoleErrorCount,
      viewerCount: this.#screencast.viewerCount(),
      createdAt: this.#createdAt,
      lastActivityAt: this.#lastActivityAt,
    };
  }

  public controller(): ControllerMode {
    return this.#controller;
  }

  public secretTaint(): boolean {
    return this.#secretTaint;
  }

  public viewerCount(): number {
    return this.#screencast.viewerCount();
  }

  public lastActivityAt(): number {
    return this.#lastActivityAt;
  }

  public isDisposed(): boolean {
    return this.#disposed;
  }

  public setController(mode: ControllerMode): TabInfo {
    this.#controller = mode;
    this.#touch();
    this.#emitState();
    return this.info();
  }

  public setSecretTaint(enabled: boolean): TabInfo {
    this.#secretTaint = enabled;
    this.#touch();
    this.#emitState();
    return this.info();
  }

  public recordOpenedChildTab(childTabId: string): void {
    this.#openedTabHistory.push(childTabId);
  }

  public screencastStats(): ScreencastStats {
    return this.#screencast.stats();
  }

  public async attachScreencast(
    viewerId: string,
    options: ScreencastAttachOptions,
  ): Promise<void> {
    this.#assertOpen();
    this.#touch();
    await this.#screencast.attachViewer(viewerId, options);
    this.#emitState();
  }

  public async updateViewport(
    viewerId: string,
    viewport: Viewport,
  ): Promise<void> {
    this.#assertOpen();
    this.#touch();
    await this.#screencast.updateViewport(viewerId, viewport);
  }

  public async detachScreencast(viewerId: string): Promise<void> {
    await this.#screencast.detachViewer(viewerId);
    if (!this.#disposed) {
      this.#emitState();
    }
  }

  public ackScreencastFrame(viewerId: string, seq: number): void {
    this.#screencast.ackFrame(viewerId, seq);
  }

  public async dispatchHumanInput(event: HumanInputEvent): Promise<void> {
    this.#assertOpen();
    this.#touch();
    switch (event.kind) {
      case "mouse": {
        let type = "mouseReleased";
        if (event.action === "move") {
          type = "mouseMoved";
        } else if (event.action === "down") {
          type = "mousePressed";
        }
        await this.#session.send("Input.dispatchMouseEvent", {
          type,
          x: event.x,
          y: event.y,
          button: event.button ?? (event.action === "move" ? "none" : "left"),
          clickCount: event.clickCount ?? (event.action === "move" ? 0 : 1),
          modifiers: event.modifiers ?? 0,
        });
        return;
      }
      case "wheel": {
        this.#screencast.notifyMotionActivity();
        await this.#session.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: event.x,
          y: event.y,
          deltaX: event.deltaX,
          deltaY: event.deltaY,
          modifiers: event.modifiers ?? 0,
        });
        return;
      }
      case "key": {
        const type = event.action === "down" ? "keyDown" : "keyUp";
        await this.#session.send("Input.dispatchKeyEvent", {
          type,
          key: event.key,
          ...(event.code !== undefined ? { code: event.code } : {}),
          ...(event.text !== undefined ? { text: event.text } : {}),
          ...(event.windowsVirtualKeyCode !== undefined
            ? { windowsVirtualKeyCode: event.windowsVirtualKeyCode }
            : {}),
          modifiers: event.modifiers ?? 0,
        });
        return;
      }
      case "insertText": {
        await this.#session.send("Input.insertText", {
          text: event.text,
        });
      }
    }
  }

  public async navigate(
    rawUrl: string,
    options: NavigateOptions = {},
  ): Promise<NavigateResult> {
    this.#assertOpen();
    this.#assertActorAllowed(options.actor ?? "agent");
    const safeUrl = validateNavigationUrl(rawUrl);

    const result = await this.#runWithEffects(
      options.actor ?? "agent",
      async () => {
        const timeoutMs = clampWaitTimeoutMs(options.timeoutMs ?? 20_000);
        this.#lastLoadError = null;
        this.#loading = true;
        this.#emitState();

        const loadWaiter = this.#waitForLoadEvent(timeoutMs);
        try {
          const navResult = await this.#session.send("Page.navigate", {
            url: safeUrl,
          });
          const errorText = readString(navResult, "errorText");
          if (errorText !== undefined && errorText.length > 0) {
            this.#lastLoadError = errorText;
            loadWaiter.cancel();
          } else {
            await loadWaiter.promise;
          }
        } catch (error: unknown) {
          loadWaiter.cancel();
          throw error;
        } finally {
          this.#loading = false;
        }

        await this.#refreshPageMeta();
        if (this.#url === "about:blank" && safeUrl !== "about:blank") {
          this.#url = safeUrl;
        }
        this.#lastSnapshotLines = null;
        return { url: this.#url, title: this.#title };
      },
    );
    return result;
  }

  public async back(
    options: { readonly actor?: ActionActor } = {},
  ): Promise<NavigateResult> {
    this.#assertOpen();
    this.#assertActorAllowed(options.actor ?? "agent");
    const result = await this.#runWithEffects(
      options.actor ?? "agent",
      async () => {
        const history = await this.#session.send("Page.getNavigationHistory");
        const currentIndex = readNumber(history, "currentIndex") ?? 0;
        const entries = readArray(history, "entries") ?? [];
        if (currentIndex <= 0) {
          await this.#refreshPageMeta();
          return { url: this.#url, title: this.#title };
        }
        const prevEntry = entries[currentIndex - 1];
        const entryId = isRecord(prevEntry)
          ? readNumber(prevEntry, "id")
          : undefined;
        if (entryId !== undefined) {
          const waiter = this.#waitForLoadEvent(10_000);
          try {
            await this.#session.send("Page.navigateToHistoryEntry", {
              entryId,
            });
            await waiter.promise;
          } catch {
            waiter.cancel();
          }
        }
        await this.#refreshPageMeta();
        this.#lastSnapshotLines = null;
        return { url: this.#url, title: this.#title };
      },
    );
    return result;
  }

  public async forward(
    options: { readonly actor?: ActionActor } = {},
  ): Promise<NavigateResult> {
    this.#assertOpen();
    this.#assertActorAllowed(options.actor ?? "agent");
    const result = await this.#runWithEffects(
      options.actor ?? "agent",
      async () => {
        const history = await this.#session.send("Page.getNavigationHistory");
        const currentIndex = readNumber(history, "currentIndex") ?? 0;
        const entries = readArray(history, "entries") ?? [];
        if (currentIndex + 1 >= entries.length) {
          await this.#refreshPageMeta();
          return { url: this.#url, title: this.#title };
        }
        const nextEntry = entries[currentIndex + 1];
        const entryId = isRecord(nextEntry)
          ? readNumber(nextEntry, "id")
          : undefined;
        if (entryId !== undefined) {
          const waiter = this.#waitForLoadEvent(10_000);
          try {
            await this.#session.send("Page.navigateToHistoryEntry", {
              entryId,
            });
            await waiter.promise;
          } catch {
            waiter.cancel();
          }
        }
        await this.#refreshPageMeta();
        this.#lastSnapshotLines = null;
        return { url: this.#url, title: this.#title };
      },
    );
    return result;
  }

  public async reload(options: ReloadOptions = {}): Promise<NavigateResult> {
    this.#assertOpen();
    this.#assertActorAllowed(options.actor ?? "agent");
    const result = await this.#runWithEffects(
      options.actor ?? "agent",
      async () => {
        const timeoutMs = clampWaitTimeoutMs(options.timeoutMs ?? 20_000);
        this.#lastLoadError = null;
        this.#loading = true;
        this.#emitState();

        const waiter = this.#waitForLoadEvent(timeoutMs);
        try {
          await this.#session.send("Page.reload", {
            ignoreCache: options.ignoreCache === true,
          });
          await waiter.promise;
        } catch (error: unknown) {
          waiter.cancel();
          throw error;
        } finally {
          this.#loading = false;
        }
        await this.#refreshPageMeta();
        this.#lastSnapshotLines = null;
        return { url: this.#url, title: this.#title };
      },
    );
    return result;
  }

  public async snapshot(
    options: SnapshotOptions = {},
  ): Promise<SnapshotResult> {
    this.#assertOpen();
    this.#touch();
    await this.#refreshPageMeta();

    let rootBackendNodeId: number | undefined = undefined;
    if (options.selector !== undefined && options.selector.trim().length > 0) {
      rootBackendNodeId = await this.#resolveSelectorBackendNodeId(
        options.selector,
      );
    }

    const axResult = await this.#session.send("Accessibility.getFullAXTree");
    const rawNodes = parseRawAxNodes(readArray(axResult, "nodes") ?? []);
    const built = buildAriaSnapshot(rawNodes, options, {
      ...(rootBackendNodeId !== undefined ? { rootBackendNodeId } : {}),
      previousLines: this.#lastSnapshotLines,
    });

    this.#refMap.clear();
    for (const refEntry of built.refs) {
      this.#refMap.set(refEntry.ref, refEntry);
    }
    this.#lastSnapshotLines = built.lines;

    return {
      url: this.#url,
      title: this.#title,
      yaml: built.yaml,
      refs: built.refs,
      isDelta: built.isDelta,
      changed: built.changed,
      truncated: built.truncated,
      totalRefs: built.totalRefs,
      charCount: built.charCount,
    };
  }

  public async screenshot(
    options: ScreenshotOptions = {},
  ): Promise<ScreenshotResult> {
    this.#assertOpen();
    this.#touch();
    const format = options.format ?? "png";
    const params: Record<string, unknown> = {
      format,
      captureBeyondViewport: options.fullPage === true,
    };
    if (format === "jpeg" && options.quality !== undefined) {
      params.quality = options.quality;
    }
    const result = await this.#session.send("Page.captureScreenshot", params);
    const dataBase64 = readString(result, "data") ?? "";
    const viewport = this.#screencast.currentViewport();
    return {
      format,
      dataBase64,
      width: viewport.width,
      height: viewport.height,
    };
  }

  public console(options: ConsoleOptions = {}): readonly ConsoleEntry[] {
    this.#assertOpen();
    assertNotSecretTainted(this.#secretTaint, "console");
    this.#touch();
    const entries = this.#consoleBuffer.list();
    const filtered =
      options.level !== undefined
        ? entries.filter((entry) => entry.level === options.level)
        : entries;
    if (options.limit === undefined) {
      return filtered;
    }
    const limit = Math.max(0, Math.floor(options.limit));
    return limit === 0 ? [] : filtered.slice(-limit);
  }

  public async network(
    options: NetworkOptions = {},
  ): Promise<readonly NetworkEntry[]> {
    this.#assertOpen();
    if (options.includeBody === true) {
      assertNotSecretTainted(this.#secretTaint, "networkBody");
    }
    this.#touch();
    let entries = this.#networkBuffer.list();
    if (options.urlContains !== undefined && options.urlContains.length > 0) {
      const needle = options.urlContains;
      entries = entries.filter((entry) => entry.url.includes(needle));
    }
    if (options.limit !== undefined) {
      const limit = Math.max(0, Math.floor(options.limit));
      entries = limit === 0 ? [] : entries.slice(-limit);
    }

    const result: NetworkEntry[] = [];
    for (const item of entries) {
      let responseBody: string | undefined = undefined;
      let responseBodyBase64Encoded: boolean | undefined = undefined;
      if (options.includeBody === true && !this.#secretTaint) {
        try {
          const bodyRes = await this.#session.send("Network.getResponseBody", {
            requestId: item.requestId,
          });
          responseBody = readString(bodyRes, "body");
          responseBodyBase64Encoded = readBoolean(bodyRes, "base64Encoded");
        } catch {
          // Body may no longer be cached by Chromium
        }
      }
      result.push({
        requestId: item.requestId,
        url: item.url,
        method: item.method,
        ...(item.resourceType !== undefined
          ? { resourceType: item.resourceType }
          : {}),
        ...(item.status !== undefined ? { status: item.status } : {}),
        ...(item.statusText !== undefined
          ? { statusText: item.statusText }
          : {}),
        ...(item.mimeType !== undefined ? { mimeType: item.mimeType } : {}),
        requestHeaders: stripSensitiveHeaders(item.requestHeaders),
        responseHeaders: stripSensitiveHeaders(item.responseHeaders),
        ...(item.failed !== undefined ? { failed: item.failed } : {}),
        ...(item.errorText !== undefined ? { errorText: item.errorText } : {}),
        startedAt: item.startedAt,
        ...(item.finishedAt !== undefined
          ? { finishedAt: item.finishedAt }
          : {}),
        ...(item.encodedDataLength !== undefined
          ? { encodedDataLength: item.encodedDataLength }
          : {}),
        ...(responseBody !== undefined ? { responseBody } : {}),
        ...(responseBodyBase64Encoded !== undefined
          ? { responseBodyBase64Encoded }
          : {}),
      });
    }
    return result;
  }

  public async networkBody(
    requestId: string,
  ): Promise<{ readonly body: string; readonly base64Encoded: boolean }> {
    this.#assertOpen();
    assertNotSecretTainted(this.#secretTaint, "networkBody");
    this.#touch();
    const res = await this.#session.send("Network.getResponseBody", {
      requestId,
    });
    return {
      body: readString(res, "body") ?? "",
      base64Encoded: readBoolean(res, "base64Encoded") ?? false,
    };
  }

  public async click(
    target: ElementTarget,
    options: ClickOptions = {},
  ): Promise<ActionResult> {
    this.#assertOpen();
    this.#assertActorAllowed(options.actor ?? "agent");
    const result = await this.#runWithEffects(
      options.actor ?? "agent",
      async () => {
        const point = await this.#resolveClickPoint(target);
        const button = options.button ?? "left";
        const clickCount = options.clickCount ?? 1;
        const modifiers = options.modifiers ?? 0;

        await this.#session.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: point.x,
          y: point.y,
          button: "none",
          modifiers,
        });
        await this.#session.send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: point.x,
          y: point.y,
          button,
          clickCount,
          modifiers,
        });
        await this.#session.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: point.x,
          y: point.y,
          button,
          clickCount,
          modifiers,
        });
        await this.#refreshPageMeta();
        return { ok: true as const };
      },
    );
    return result;
  }

  public async fill(
    target: Exclude<ElementTarget, { readonly x: number; readonly y: number }>,
    value: string,
    options: FillOptions = {},
  ): Promise<ActionResult> {
    this.#assertOpen();
    this.#assertActorAllowed(options.actor ?? "agent");
    const result = await this.#runWithEffects(
      options.actor ?? "agent",
      async () => {
        const backendNodeId = await this.#resolveTargetBackendNodeId(target);
        const objectId = await this.#resolveNodeObjectId(backendNodeId);
        const res = await this.#session.send("Runtime.callFunctionOn", {
          objectId,
          arguments: [{ value }],
          returnByValue: true,
          functionDeclaration: `function(val) {
          if (this.disabled) {
            return { ok: false, reason: "element is disabled" };
          }
          if (typeof this.focus === "function") {
            this.focus();
          }
          if (this.isContentEditable) {
            this.textContent = val;
            this.dispatchEvent(new Event("input", { bubbles: true }));
            this.dispatchEvent(new Event("change", { bubbles: true }));
            return { ok: true };
          }
          const proto = this.tagName === "TEXTAREA"
            ? window.HTMLTextAreaElement.prototype
            : window.HTMLInputElement.prototype;
          const desc = Object.getOwnPropertyDescriptor(proto, "value");
          if (desc && typeof desc.set === "function") {
            desc.set.call(this, val);
          } else {
            this.value = val;
          }
          this.dispatchEvent(new Event("input", { bubbles: true }));
          this.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok: true };
        }`,
        });
        const resultObj = readRecord(res, "result");
        const valObj =
          resultObj !== undefined ? readRecord(resultObj, "value") : undefined;
        if (valObj !== undefined && readBoolean(valObj, "ok") === false) {
          const reason = readString(valObj, "reason") ?? "fill failed";
          throw new BrowserEngineError(
            "ACTION_FAILED",
            `Fill failed: ${reason}`,
          );
        }
        await this.#refreshPageMeta();
        return { ok: true as const };
      },
    );
    return result;
  }

  public async type(
    target:
      | Exclude<ElementTarget, { readonly x: number; readonly y: number }>
      | undefined,
    text: string,
    options: TypeOptions = {},
  ): Promise<ActionResult> {
    this.#assertOpen();
    this.#assertActorAllowed(options.actor ?? "agent");
    const result = await this.#runWithEffects(
      options.actor ?? "agent",
      async () => {
        if (target !== undefined) {
          const backendNodeId = await this.#resolveTargetBackendNodeId(target);
          await this.#session.send("DOM.focus", { backendNodeId });
        }
        const delayMs = options.delayMs ?? 0;
        if (delayMs <= 0) {
          await this.#session.send("Input.insertText", { text });
        } else {
          for (const char of text) {
            await this.#session.send("Input.insertText", { text: char });
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, delayMs);
              timer.unref();
            });
          }
        }
        await this.#refreshPageMeta();
        return { ok: true as const };
      },
    );
    return result;
  }

  public async press(
    key: string,
    options: PressOptions = {},
  ): Promise<ActionResult> {
    this.#assertOpen();
    this.#assertActorAllowed(options.actor ?? "agent");
    const result = await this.#runWithEffects(
      options.actor ?? "agent",
      async () => {
        const parsed = parseKeyChord(key, options.modifiers ?? 0);
        const { definition, modifiers } = parsed;
        await this.#session.send("Input.dispatchKeyEvent", {
          type: definition.text !== undefined ? "keyDown" : "rawKeyDown",
          key: definition.key,
          code: definition.code,
          windowsVirtualKeyCode: definition.windowsVirtualKeyCode,
          ...(definition.text !== undefined ? { text: definition.text } : {}),
          modifiers,
        });
        await this.#session.send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: definition.key,
          code: definition.code,
          windowsVirtualKeyCode: definition.windowsVirtualKeyCode,
          modifiers,
        });
        await this.#refreshPageMeta();
        return { ok: true as const };
      },
    );
    return result;
  }

  public async select(
    target: Exclude<ElementTarget, { readonly x: number; readonly y: number }>,
    values: string | readonly string[],
    options: SelectOptions = {},
  ): Promise<ActionResult> {
    this.#assertOpen();
    this.#assertActorAllowed(options.actor ?? "agent");
    const result = await this.#runWithEffects(
      options.actor ?? "agent",
      async () => {
        const wanted = typeof values === "string" ? [values] : [...values];
        const backendNodeId = await this.#resolveTargetBackendNodeId(target);
        const objectId = await this.#resolveNodeObjectId(backendNodeId);
        const res = await this.#session.send("Runtime.callFunctionOn", {
          objectId,
          arguments: [{ value: wanted }],
          returnByValue: true,
          functionDeclaration: `function(wantedValues) {
          if (this.tagName !== "SELECT") {
            return { ok: false, reason: "target is not a <select> element" };
          }
          if (this.disabled) {
            return { ok: false, reason: "select element is disabled" };
          }
          let matched = 0;
          for (const opt of Array.from(this.options)) {
            const match = wantedValues.includes(opt.value) || wantedValues.includes(opt.text.trim());
            opt.selected = match;
            if (match) matched += 1;
          }
          if (matched === 0) {
            return { ok: false, reason: "no matching option found" };
          }
          this.dispatchEvent(new Event("input", { bubbles: true }));
          this.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok: true, matched };
        }`,
        });
        const resultObj = readRecord(res, "result");
        const valObj =
          resultObj !== undefined ? readRecord(resultObj, "value") : undefined;
        if (valObj !== undefined && readBoolean(valObj, "ok") === false) {
          const reason = readString(valObj, "reason") ?? "select failed";
          throw new BrowserEngineError(
            "ACTION_FAILED",
            `Select failed: ${reason}`,
          );
        }
        await this.#refreshPageMeta();
        return { ok: true as const };
      },
    );
    return result;
  }

  public async scroll(options: ScrollOptions = {}): Promise<ActionResult> {
    this.#assertOpen();
    this.#assertActorAllowed(options.actor ?? "agent");
    const result = await this.#runWithEffects(
      options.actor ?? "agent",
      async () => {
        if (options.target !== undefined) {
          const backendNodeId = await this.#resolveTargetBackendNodeId(
            options.target,
          );
          await this.#session.send("DOM.scrollIntoViewIfNeeded", {
            backendNodeId,
          });
        }
        const deltaX = options.deltaX ?? 0;
        const deltaY =
          options.deltaY ?? (options.target === undefined ? 400 : 0);
        if (deltaX !== 0 || deltaY !== 0) {
          const viewport = this.#screencast.currentViewport();
          this.#screencast.notifyMotionActivity();
          await this.#session.send("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            x: options.x ?? Math.round(viewport.width / 2),
            y: options.y ?? Math.round(viewport.height / 2),
            deltaX,
            deltaY,
          });
          if (!this.#secretTaint) {
            // Wait for Chromium's compositor to commit the wheel delta before returning
            // so subsequent click/snapshot calls read post-scroll viewport coordinates.
            try {
              await this.#session.send("Runtime.evaluate", {
                expression:
                  "new Promise(r => { const t = setTimeout(r, 80); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r(); })); })",
                awaitPromise: true,
                returnByValue: true,
              });
            } catch {
              // Ignore when page context is navigating or mocked
            }
          }
        }
        await this.#refreshPageMeta();
        return { ok: true as const };
      },
    );
    return result;
  }

  public async upload(
    target: Exclude<ElementTarget, { readonly x: number; readonly y: number }>,
    paths: readonly string[],
    options: UploadOptions = {},
  ): Promise<ActionResult> {
    this.#assertOpen();
    this.#assertActorAllowed(options.actor ?? "agent");
    const roots = options.allowedRoots ?? this.#allowedUploadRoots;
    // Fail-closed realpath validation BEFORE issuing any CDP command.
    const verifiedPaths = await validateUploadPaths(paths, roots);

    const result = await this.#runWithEffects(
      options.actor ?? "agent",
      async () => {
        const backendNodeId = await this.#resolveTargetBackendNodeId(target);
        await this.#session.send("DOM.setFileInputFiles", {
          backendNodeId,
          files: [...verifiedPaths],
        });
        await this.#refreshPageMeta();
        return { ok: true as const };
      },
    );
    return result;
  }

  public async wait(options: WaitOptions): Promise<ActionResult> {
    this.#assertOpen();
    this.#touch();
    const timeoutMs = clampWaitTimeoutMs(options.timeoutMs);

    const result = await this.#runWithEffects("agent", async () => {
      if (
        options.delayMs !== undefined &&
        options.text === undefined &&
        options.url === undefined &&
        options.selector === undefined &&
        options.networkIdle !== true
      ) {
        const sleepMs = Math.min(Math.max(0, options.delayMs), timeoutMs);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, sleepMs);
          timer.unref();
        });
        await this.#refreshPageMeta();
        return { ok: true as const };
      }

      const deadline = this.#now() + timeoutMs;
      let idleSince: number | null = null;
      const pollIntervalMs = 100;

      for (;;) {
        if (this.#disposed || this.#session.isClosed()) {
          throw new BrowserEngineError(
            "CDP_DISCONNECTED",
            "Tab closed while waiting.",
          );
        }

        const matched = await this.#checkWaitCondition(options, idleSince);
        if (matched.satisfied) {
          await this.#refreshPageMeta();
          return { ok: true as const };
        }
        idleSince = matched.idleSince;

        const remaining = deadline - this.#now();
        if (remaining <= 0) {
          throw new BrowserEngineError(
            "WAIT_TIMEOUT",
            `Wait timed out after ${String(timeoutMs)}ms.`,
            { details: { timeoutMs } },
          );
        }

        await new Promise<void>((resolve) => {
          const timer = setTimeout(
            resolve,
            Math.min(pollIntervalMs, remaining),
          );
          timer.unref();
        });
      }
    });
    return result;
  }

  public async evaluate(
    expression: string,
    options: EvaluateOptions = {},
  ): Promise<EvaluateResult> {
    this.#assertOpen();
    assertNotSecretTainted(this.#secretTaint, "evaluate");
    assertEvaluateSize(expression);

    const result = await this.#runWithEffects("agent", async () => {
      const res = await this.#session.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: options.awaitPromise ?? true,
      });
      const exceptionDetails = readRecord(res, "exceptionDetails");
      const resultObj = readRecord(res, "result");
      const value = resultObj !== undefined ? resultObj.value : undefined;

      if (exceptionDetails !== undefined) {
        const exceptionObj = readRecord(exceptionDetails, "exception");
        const exceptionText =
          (exceptionObj !== undefined
            ? readString(exceptionObj, "description")
            : undefined) ??
          readString(exceptionDetails, "text") ??
          "Evaluation threw an exception";
        return { value: undefined, exception: exceptionText };
      }
      return { value };
    });
    return result;
  }

  public dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#screencast.dispose();
    for (const unsub of this.#unsubscribers) {
      unsub();
    }
    this.#unsubscribers.length = 0;
    this.#session.dispose();
  }

  #bindCdpEvents(): void {
    // Non-blocking JavaScript dialog handler: runs out-of-band via `sendBypass`
    // so alert/confirm/prompt/beforeunload never deadlocks the serialized command queue.
    this.#unsubscribers.push(
      this.#session.onEvent("Page.javascriptDialogOpening", (params) => {
        const type = normalizeDialogType(readString(params, "type"));
        const message = readString(params, "message") ?? "";
        const url = readString(params, "url") ?? this.#url;
        const defaultPrompt = readString(params, "defaultPrompt");

        const info: JavaScriptDialogInfo = {
          type,
          message,
          url,
          ...(defaultPrompt !== undefined ? { defaultPrompt } : {}),
        };

        const decision =
          this.#dialogPolicy?.onDialog !== undefined
            ? this.#dialogPolicy.onDialog(info)
            : { accept: type === "alert" };

        this.#dialogHistory.push({
          type,
          message,
          accepted: decision.accept,
        });

        const handleParams: Record<string, unknown> = {
          accept: decision.accept,
        };
        if (decision.promptText !== undefined) {
          handleParams.promptText = decision.promptText;
        }
        void this.#safeHandleDialog(handleParams);
      }),
    );

    this.#unsubscribers.push(
      this.#session.onEvent("Page.frameNavigated", (params) => {
        const frame = readRecord(params, "frame");
        if (frame === undefined) {
          return;
        }
        // Only track top-level frame URL changes.
        if (readString(frame, "parentId") !== undefined) {
          return;
        }
        const url = readString(frame, "url");
        if (url !== undefined) {
          this.#url = url;
          this.#emitState();
        }
      }),
    );

    this.#unsubscribers.push(
      this.#session.onEvent("Page.loadEventFired", () => {
        this.#loading = false;
        this.#emitState();
      }),
    );

    this.#unsubscribers.push(
      this.#session.onEvent("Runtime.consoleAPICalled", (params) => {
        const level = normalizeConsoleLevel(readString(params, "type"));
        const args = readArray(params, "args") ?? [];
        const parts: string[] = [];
        for (const arg of args) {
          if (isRecord(arg)) {
            parts.push(formatRemoteObject(arg));
          }
        }
        this.#pushConsoleEntry({
          timestamp: this.#now(),
          level,
          text: parts.join(" "),
          source: "console",
        });
      }),
    );

    this.#unsubscribers.push(
      this.#session.onEvent("Runtime.exceptionThrown", (params) => {
        const details = readRecord(params, "exceptionDetails");
        const exception =
          details !== undefined ? readRecord(details, "exception") : undefined;
        const text =
          (exception !== undefined
            ? readString(exception, "description")
            : undefined) ??
          (details !== undefined ? readString(details, "text") : undefined) ??
          "Uncaught exception";
        const url =
          details !== undefined ? readString(details, "url") : undefined;
        const lineNumber =
          details !== undefined ? readNumber(details, "lineNumber") : undefined;
        this.#pushConsoleEntry({
          timestamp: this.#now(),
          level: "error",
          text,
          source: "exception",
          ...(url !== undefined ? { url } : {}),
          ...(lineNumber !== undefined ? { lineNumber } : {}),
        });
      }),
    );

    this.#unsubscribers.push(
      this.#session.onEvent("Log.entryAdded", (params) => {
        const entry = readRecord(params, "entry");
        if (entry === undefined) {
          return;
        }
        const level = normalizeConsoleLevel(readString(entry, "level"));
        const text = readString(entry, "text") ?? "";
        const url = readString(entry, "url");
        const lineNumber = readNumber(entry, "lineNumber");
        this.#pushConsoleEntry({
          timestamp: this.#now(),
          level,
          text,
          source: "log",
          ...(url !== undefined ? { url } : {}),
          ...(lineNumber !== undefined ? { lineNumber } : {}),
        });
      }),
    );

    this.#unsubscribers.push(
      this.#session.onEvent("Network.requestWillBeSent", (params) => {
        const requestId = readString(params, "requestId");
        const request = readRecord(params, "request");
        if (requestId === undefined || request === undefined) {
          return;
        }
        const url = readString(request, "url") ?? "";
        const method = readString(request, "method") ?? "GET";
        const resourceType = readString(params, "type");
        const requestHeaders = stripSensitiveHeaders(
          readRecord(request, "headers"),
        );
        const record: MutableNetworkRecord = {
          requestId,
          url,
          method,
          ...(resourceType !== undefined ? { resourceType } : {}),
          requestHeaders,
          responseHeaders: {},
          startedAt: this.#now(),
        };
        this.#inFlightRequests.add(requestId);
        this.#networkById.set(requestId, record);
        this.#networkBuffer.push(record);
      }),
    );

    this.#unsubscribers.push(
      this.#session.onEvent("Network.requestWillBeSentExtraInfo", (params) => {
        const requestId = readString(params, "requestId");
        if (requestId === undefined) {
          return;
        }
        const existing = this.#networkById.get(requestId);
        if (existing === undefined) {
          return;
        }
        existing.requestHeaders = {
          ...existing.requestHeaders,
          ...stripSensitiveHeaders(readRecord(params, "headers")),
        };
      }),
    );

    this.#unsubscribers.push(
      this.#session.onEvent("Network.responseReceived", (params) => {
        const requestId = readString(params, "requestId");
        const response = readRecord(params, "response");
        if (requestId === undefined || response === undefined) {
          return;
        }
        const existing = this.#networkById.get(requestId);
        if (existing === undefined) {
          return;
        }
        const status = readNumber(response, "status");
        const statusText = readString(response, "statusText");
        const mimeType = readString(response, "mimeType");
        if (status !== undefined) {
          existing.status = status;
        }
        if (statusText !== undefined) {
          existing.statusText = statusText;
        }
        if (mimeType !== undefined) {
          existing.mimeType = mimeType;
        }
        existing.responseHeaders = stripSensitiveHeaders(
          readRecord(response, "headers"),
        );
      }),
    );

    this.#unsubscribers.push(
      this.#session.onEvent("Network.responseReceivedExtraInfo", (params) => {
        const requestId = readString(params, "requestId");
        if (requestId === undefined) {
          return;
        }
        const existing = this.#networkById.get(requestId);
        if (existing === undefined) {
          return;
        }
        existing.responseHeaders = {
          ...existing.responseHeaders,
          ...stripSensitiveHeaders(readRecord(params, "headers")),
        };
      }),
    );

    this.#unsubscribers.push(
      this.#session.onEvent("Network.loadingFinished", (params) => {
        const requestId = readString(params, "requestId");
        if (requestId === undefined) {
          return;
        }
        this.#inFlightRequests.delete(requestId);
        const existing = this.#networkById.get(requestId);
        if (existing !== undefined) {
          existing.finishedAt = this.#now();
          const encoded = readNumber(params, "encodedDataLength");
          if (encoded !== undefined) {
            existing.encodedDataLength = encoded;
          }
        }
      }),
    );

    this.#unsubscribers.push(
      this.#session.onEvent("Network.loadingFailed", (params) => {
        const requestId = readString(params, "requestId");
        if (requestId === undefined) {
          return;
        }
        this.#inFlightRequests.delete(requestId);
        const existing = this.#networkById.get(requestId);
        const errorText = readString(params, "errorText") ?? "Network error";
        if (existing !== undefined) {
          existing.failed = true;
          existing.errorText = errorText;
          existing.finishedAt = this.#now();
        }
      }),
    );
  }

  #pushConsoleEntry(entry: Omit<ConsoleEntry, "seq">): void {
    const seq = this.#consoleBuffer.currentSeq() + 1;
    this.#consoleBuffer.push({ ...entry, seq });
    if (entry.level === "error") {
      this.#consoleErrorCount += 1;
    }
  }

  async #runWithEffects<T extends Record<string, unknown>>(
    actor: ActionActor,
    fn: () => Promise<T>,
  ): Promise<T & { readonly effects: ActionEffects }> {
    this.#touch();
    const prevController = this.#controller;
    if (actor === "agent" && prevController === "idle") {
      this.#controller = "agent";
      this.#emitState();
    }

    const urlBefore = this.#url;
    const consoleSeqBefore = this.#consoleBuffer.currentSeq();
    const dialogSeqBefore = this.#dialogHistory.currentSeq();
    const openedSeqBefore = this.#openedTabHistory.currentSeq();
    this.#lastLoadError = null;

    try {
      const payload = await fn();
      const newConsoleErrors = this.#consoleBuffer
        .since(consoleSeqBefore)
        .filter((entry) => entry.level === "error")
        .slice(0, MAX_EFFECT_CONSOLE_ERRORS)
        .map((entry) => entry.text);
      const dialogsHandled = this.#dialogHistory.since(dialogSeqBefore);
      const openedTabIds = this.#openedTabHistory.since(openedSeqBefore);

      const effects: ActionEffects = {
        urlChanged: this.#url !== urlBefore,
        url: this.#url,
        title: this.#title,
        newConsoleErrors,
        loadError: this.#lastLoadError,
        dialogsHandled,
        openedTabIds,
      };
      return { ...payload, effects };
    } finally {
      if (actor === "agent" && this.#controller === "agent") {
        this.#controller = "idle";
      }
      this.#touch();
      if (!this.#disposed) {
        this.#emitState();
      }
    }
  }

  async #refreshPageMeta(): Promise<void> {
    if (this.#disposed || this.#session.isClosed()) {
      return;
    }
    try {
      const history = await this.#session.send("Page.getNavigationHistory");
      const currentIndex = readNumber(history, "currentIndex") ?? 0;
      const entries = readArray(history, "entries") ?? [];
      this.#canGoBack = currentIndex > 0;
      this.#canGoForward = currentIndex + 1 < entries.length;
      const current = entries[currentIndex];
      if (isRecord(current)) {
        const entryUrl = readString(current, "url");
        const entryTitle = readString(current, "title");
        if (entryUrl !== undefined) {
          this.#url = entryUrl;
        }
        if (entryTitle !== undefined) {
          this.#title = entryTitle;
        }
      }
    } catch {
      // Fall back to existing state if session is mid-navigation
    }
  }

  #waitForLoadEvent(timeoutMs: number): {
    readonly promise: Promise<void>;
    readonly cancel: () => void;
  } {
    let settled = false;
    let unsubLoad: (() => void) | null = null;
    let unsubDom: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (unsubLoad !== null) {
        unsubLoad();
        unsubLoad = null;
      }
      if (unsubDom !== null) {
        unsubDom();
        unsubDom = null;
      }
    };

    let resolveOuter: (() => void) | null = null;
    const promise = new Promise<void>((resolve) => {
      resolveOuter = resolve;
      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve();
      };
      unsubLoad = this.#session.onEvent("Page.loadEventFired", finish);
      unsubDom = this.#session.onEvent("Page.frameStoppedLoading", finish);
      timer = setTimeout(finish, timeoutMs);
      timer.unref();
    });

    return {
      promise,
      cancel(): void {
        if (!settled) {
          settled = true;
          cleanup();
          resolveOuter?.();
        }
      },
    };
  }

  async #safeHandleDialog(
    handleParams: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    try {
      await this.#session.sendBypass(
        "Page.handleJavaScriptDialog",
        handleParams,
      );
    } catch {
      // Ignore dialog-already-closed or disconnect race
    }
  }

  async #resolveClickPoint(
    target: ElementTarget,
  ): Promise<{ readonly x: number; readonly y: number }> {
    if (typeof target === "object" && "x" in target && "y" in target) {
      return { x: target.x, y: target.y };
    }
    const backendNodeId = await this.#resolveTargetBackendNodeId(target);

    // Prefer instant scrollIntoView + getBoundingClientRect() so click coordinates
    // are always exact viewport coordinates (immune to smooth-scroll lag) and
    // actionability (visible + not disabled) is always verified.
    try {
      const objectId = await this.#resolveNodeObjectId(backendNodeId);
      const rectRes = await this.#session.send("Runtime.callFunctionOn", {
        objectId,
        returnByValue: true,
        functionDeclaration: `function() {
          if (this.disabled) {
            return { x: 0, y: 0, width: 0, height: 0, disabled: true };
          }
          if (typeof this.scrollIntoView === "function") {
            this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
          }
          const r = this.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height, disabled: false };
        }`,
      });
      const resultObj = readRecord(rectRes, "result");
      const rect =
        resultObj !== undefined ? readRecord(resultObj, "value") : undefined;
      if (rect !== undefined) {
        if (readBoolean(rect, "disabled") === true) {
          throw new BrowserEngineError(
            "ACTION_FAILED",
            "Target element is disabled and cannot be clicked.",
          );
        }
        const width = readNumber(rect, "width") ?? 0;
        const height = readNumber(rect, "height") ?? 0;
        if (width <= 0 || height <= 0) {
          throw new BrowserEngineError(
            "ACTION_FAILED",
            "Target element is not visible (zero bounding box).",
          );
        }
        return {
          x: readNumber(rect, "x") ?? 0,
          y: readNumber(rect, "y") ?? 0,
        };
      }
    } catch (error: unknown) {
      if (
        error instanceof BrowserEngineError &&
        error.code === "ACTION_FAILED"
      ) {
        throw error;
      }
      // Fall back to DOM.getBoxModel when Runtime.callFunctionOn is unavailable
    }

    try {
      await this.#session.send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
    } catch {
      // Element may already be in view or non-scrollable
    }
    const box = await this.#session.send("DOM.getBoxModel", {
      backendNodeId,
    });
    const model = readRecord(box, "model");
    const quad =
      model !== undefined
        ? (readArray(model, "content") ?? readArray(model, "border"))
        : undefined;
    if (quad !== undefined && quad.length >= 8) {
      const nums = quad.filter((val): val is number => typeof val === "number");
      if (nums.length >= 8) {
        const x =
          ((nums[0] ?? 0) + (nums[2] ?? 0) + (nums[4] ?? 0) + (nums[6] ?? 0)) /
          4;
        const y =
          ((nums[1] ?? 0) + (nums[3] ?? 0) + (nums[5] ?? 0) + (nums[7] ?? 0)) /
          4;
        return { x, y };
      }
    }
    throw new BrowserEngineError(
      "ACTION_FAILED",
      "Could not resolve clickable bounding box for target element.",
    );
  }

  async #resolveTargetBackendNodeId(
    target: Exclude<ElementTarget, { readonly x: number; readonly y: number }>,
  ): Promise<number> {
    if (typeof target === "string") {
      if (isRefString(target)) {
        return this.#lookupRefBackendNodeId(target.trim());
      }
      const nodeId = await this.#resolveSelectorBackendNodeId(target);
      return nodeId;
    }
    if ("ref" in target) {
      return this.#lookupRefBackendNodeId(target.ref.trim());
    }
    const nodeId = await this.#resolveSelectorBackendNodeId(target.selector);
    return nodeId;
  }

  #lookupRefBackendNodeId(ref: string): number {
    const entry = this.#refMap.get(ref);
    if (entry === undefined) {
      throw new BrowserEngineError(
        "REF_NOT_FOUND",
        `Unknown snapshot reference "${ref}". Run snapshot() first to obtain current @eN refs.`,
        { details: { ref } },
      );
    }
    return entry.backendDOMNodeId;
  }

  async #resolveSelectorBackendNodeId(selector: string): Promise<number> {
    const doc = await this.#session.send("DOM.getDocument", { depth: 0 });
    const root = readRecord(doc, "root");
    const rootNodeId =
      root !== undefined ? readNumber(root, "nodeId") : undefined;
    if (rootNodeId === undefined) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        "Failed to resolve document root node.",
      );
    }
    const query = await this.#session.send("DOM.querySelector", {
      nodeId: rootNodeId,
      selector,
    });
    const nodeId = readNumber(query, "nodeId");
    if (nodeId === undefined || nodeId === 0) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        `Element not found for selector "${selector}".`,
        { details: { selector } },
      );
    }
    const desc = await this.#session.send("DOM.describeNode", { nodeId });
    const node = readRecord(desc, "node");
    const backendNodeId =
      node !== undefined ? readNumber(node, "backendNodeId") : undefined;
    if (backendNodeId === undefined) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        `Could not resolve backendNodeId for selector "${selector}".`,
      );
    }
    return backendNodeId;
  }

  async #resolveNodeObjectId(backendNodeId: number): Promise<string> {
    const resolved = await this.#session.send("DOM.resolveNode", {
      backendNodeId,
    });
    const obj = readRecord(resolved, "object");
    const objectId =
      obj !== undefined ? readString(obj, "objectId") : undefined;
    if (objectId === undefined) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        `Target node (${String(backendNodeId)}) is no longer attached to the DOM.`,
      );
    }
    return objectId;
  }

  async #checkWaitCondition(
    options: WaitOptions,
    prevIdleSince: number | null,
  ): Promise<{
    readonly satisfied: boolean;
    readonly idleSince: number | null;
  }> {
    if (options.url !== undefined) {
      await this.#refreshPageMeta();
      if (!this.#url.includes(options.url)) {
        return { satisfied: false, idleSince: null };
      }
    }

    if (options.selector !== undefined) {
      try {
        await this.#resolveSelectorBackendNodeId(options.selector);
      } catch {
        return { satisfied: false, idleSince: null };
      }
    }

    if (options.text !== undefined) {
      const evalRes = await this.#session.send("Runtime.evaluate", {
        expression: `Boolean(document.body && document.body.innerText && document.body.innerText.includes(${JSON.stringify(options.text)}))`,
        returnByValue: true,
      });
      const resultObj = readRecord(evalRes, "result");
      const found =
        resultObj !== undefined ? readBoolean(resultObj, "value") : false;
      if (found !== true) {
        return { satisfied: false, idleSince: null };
      }
    }

    if (options.networkIdle === true) {
      if (this.#inFlightRequests.size > 0) {
        return { satisfied: false, idleSince: null };
      }
      const nowMs = this.#now();
      const idleSince = prevIdleSince ?? nowMs;
      if (nowMs - idleSince < 300) {
        return { satisfied: false, idleSince };
      }
      return { satisfied: true, idleSince };
    }

    return { satisfied: true, idleSince: prevIdleSince };
  }

  #assertOpen(): void {
    if (this.#disposed || this.#session.isClosed()) {
      throw new BrowserEngineError(
        "TAB_NOT_FOUND",
        `Tab "${this.tabId}" is closed.`,
      );
    }
  }

  #assertActorAllowed(actor: ActionActor): void {
    if (actor === "agent" && this.#controller === "human") {
      throw new BrowserEngineError(
        "HUMAN_IN_CONTROL",
        `Tab "${this.tabId}" is currently under human takeover control.`,
      );
    }
  }

  #touch(): void {
    this.#lastActivityAt = this.#now();
  }

  #emitState(): void {
    if (this.#onStateChange !== undefined && !this.#disposed) {
      this.#onStateChange(this.info());
    }
  }
}

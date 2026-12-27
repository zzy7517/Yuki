/**
 * Single-Owner per-tab browser controller (`BrowserTab`).
 * Encapsulates CDP event ingestion (console/network ring buffers, non-blocking
 * JavaScript dialogs), EMBRACE security guardrails (`secretTaint`, URL allowlist,
 * upload `realpath` containment, header redaction), ARIA `@eN` snapshots,
 * structured `result.effects`, and ack-gated Screencast + human input forwarding.
 */

import { randomUUID } from "node:crypto";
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
import {
  hasNonShiftModifier,
  parseKeyChord,
  resolveKeyDefinition,
} from "./key-map";
import { RingBuffer } from "./ring-buffer";
import { ScreencastController } from "./screencast";
import {
  assertEvaluateSize,
  assertNotSecretTainted,
  clampWaitTimeoutMs,
  narrowUploadRoots,
  stripSensitiveHeaders,
  validateNavigationUrl,
  validateUploadPaths,
} from "./security";
import type {
  ActionActor,
  ActionEffects,
  ActionResult,
  ClickOptions,
  ClipboardActionKind,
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
  PlatformKind,
  PressOptions,
  ReloadOptions,
  ScreencastAttachOptions,
  ScreencastStats,
  ScreenshotOptions,
  ScreenshotResult,
  ScrollOptions,
  SelectOptions,
  SelectPopupInfo,
  SelectPopupOption,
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
const MAX_NETWORK_RESOURCE_BYTES = 4 * 1024 * 1024;
const MAX_EFFECT_CONSOLE_ERRORS = 5;
const MAX_DIALOG_HISTORY = 100;
const MAX_OPENED_TAB_HISTORY = 100;

interface StoredConsoleEntry extends ConsoleEntry {
  readonly tainted: boolean;
}

interface StoredDialogRecord extends DialogHandledRecord {
  readonly tainted: boolean;
}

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
  tainted: boolean;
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
  readonly platform?: PlatformKind;
  readonly now?: () => number;
  readonly onStateChange?: (info: TabInfo) => void;
  readonly onSelectPopup?: (popup: SelectPopupInfo) => void;
  readonly flushPendingAdoptions?: () => Promise<void>;
}

interface PendingSelectPopup {
  readonly objectId: string;
  readonly multiple: boolean;
  readonly optionCount: number;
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

function isSameDocumentUrl(a: string, b: string): boolean {
  try {
    const u1 = new URL(a);
    const u2 = new URL(b);
    return (
      u1.origin === u2.origin &&
      u1.pathname === u2.pathname &&
      u1.search === u2.search
    );
  } catch {
    return false;
  }
}

function extractExceptionMessage(
  res: Readonly<Record<string, unknown>>,
): string | null {
  const details = readRecord(res, "exceptionDetails");
  if (details === undefined) {
    return null;
  }
  const exceptionObj = readRecord(details, "exception");
  return (
    (exceptionObj !== undefined
      ? readString(exceptionObj, "description")
      : undefined) ??
    readString(details, "text") ??
    "Script threw an exception"
  );
}

export class BrowserTab {
  public readonly tabId: string;
  public readonly targetId: string;
  public readonly scope: string;
  public readonly contextKey: string;

  readonly #session: CdpSession;
  readonly #allowedUploadRoots: readonly string[];
  readonly #dialogPolicy: DialogHandlingPolicy | undefined;
  readonly #platform: PlatformKind;
  readonly #now: () => number;
  readonly #onStateChange: ((info: TabInfo) => void) | undefined;
  readonly #onSelectPopup: ((popup: SelectPopupInfo) => void) | undefined;
  readonly #flushPendingAdoptions: (() => Promise<void>) | undefined;
  readonly #screencast: ScreencastController;
  #documentRevision = 0;
  readonly #pendingSelectPopups = new Map<string, PendingSelectPopup>();
  readonly #consoleBuffer = new RingBuffer<StoredConsoleEntry>({
    maxItems: MAX_CONSOLE_ENTRIES,
    onEvict: (entry) => {
      if (entry.level === "error" && !entry.tainted)
        this.#consoleErrorCount -= 1;
    },
  });
  readonly #networkById = new Map<string, MutableNetworkRecord>();
  readonly #inFlightRequests = new Set<string>();
  readonly #networkBuffer: RingBuffer<MutableNetworkRecord>;
  readonly #dialogHistory = new RingBuffer<StoredDialogRecord>({
    maxItems: MAX_DIALOG_HISTORY,
  });
  readonly #openedTabHistory = new RingBuffer<string>({
    maxItems: MAX_OPENED_TAB_HISTORY,
  });
  readonly #refMap = new Map<string, SnapshotRefEntry>();
  readonly #frameIds = new Set<string>();
  readonly #unsubscribers: (() => void)[] = [];
  readonly #activeWaitCancels = new Set<() => void>();
  readonly #activeLoadCancels = new Set<() => void>();
  readonly #createdAt: number;

  #actionTail: Promise<void> = Promise.resolve();
  #activeAgentActions = 0;
  #currentActionLoadError: string | null = null;
  #mainFrameId: string | undefined = undefined;
  #url = "about:blank";
  #title = "";
  #loading = false;
  #lifecycleEvents = false;
  #canGoBack = false;
  #canGoForward = false;
  #controller: ControllerMode = "idle";
  #secretTaint = false;
  #consoleErrorCount = 0;
  #lastSnapshotKey: string | null = null;
  #lastSnapshotLines: readonly string[] | null = null;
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
    this.#platform =
      init.platform ??
      (process.platform === "darwin" || process.platform === "win32"
        ? process.platform
        : "linux");
    this.#now = init.now ?? ((): number => Date.now());
    this.#onStateChange = init.onStateChange;
    this.#onSelectPopup = init.onSelectPopup;
    this.#flushPendingAdoptions = init.flushPendingAdoptions;
    this.#createdAt = this.#now();
    this.#lastActivityAt = this.#createdAt;
    this.#screencast = new ScreencastController(this.#session, {
      initialViewport: init.defaultViewport,
      now: this.#now,
    });
    this.#networkBuffer = new RingBuffer<MutableNetworkRecord>({
      maxItems: MAX_NETWORK_ENTRIES,
      maxBytes: MAX_NETWORK_BYTES,
      measureBytes: estimateNetworkEntryBytes,
      onEvict: (evicted): void => {
        if (this.#networkById.get(evicted.requestId) === evicted) {
          this.#networkById.delete(evicted.requestId);
        }
        this.#inFlightRequests.delete(evicted.requestId);
      },
    });
  }

  public async initialize(): Promise<void> {
    this.#bindCdpEvents();
    // Enable domains strictly on the main target session only.
    // Cross-origin iframes are never auto-attached with Runtime.enable
    // to avoid exposing CDP fingerprints to anti-bot widgets.
    await this.#session.send("Page.enable");
    try {
      await this.#session.send("Page.setLifecycleEventsEnabled", {
        enabled: true,
      });
      this.#lifecycleEvents = true;
    } catch {
      // Older targets only provide the unscoped load events.
    }
    await this.#session.send("DOM.enable");
    await this.#session.send("Network.enable", {
      maxTotalBufferSize: MAX_NETWORK_BYTES,
      maxResourceBufferSize: MAX_NETWORK_RESOURCE_BYTES,
    });
    await this.#session.send("Log.enable");
    await this.#session.send("Accessibility.enable");
    await this.#session.send("Runtime.enable");

    try {
      const frameTree = await this.#session.send("Page.getFrameTree");
      const rootTree = readRecord(frameTree, "frameTree");
      if (rootTree !== undefined) {
        const frame = readRecord(rootTree, "frame");
        const frameId =
          frame !== undefined ? readString(frame, "id") : undefined;
        if (frameId !== undefined) {
          this.#mainFrameId = frameId;
        }
        this.#recordFrameTree(rootTree);
      }
    } catch {
      // Optional on minimal mock CDP servers
    }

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

  public mainFrameId(): string | undefined {
    return this.#mainFrameId;
  }

  public ownsFrame(frameId: string): boolean {
    return this.#mainFrameId === frameId || this.#frameIds.has(frameId);
  }

  public allowedUploadRoots(): readonly string[] {
    return [...this.#allowedUploadRoots];
  }

  public currentViewport(): Viewport {
    return this.#screencast.currentViewport();
  }

  public consoleDroppedCount(): number {
    return this.#consoleBuffer.droppedCount();
  }

  public networkDroppedCount(): number {
    return this.#networkBuffer.droppedCount();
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

  public async setViewport(viewport: Viewport): Promise<void> {
    this.#assertOpen();
    this.#touch();
    await this.#screencast.setViewport(viewport);
    if (!this.#disposed) {
      this.#emitState();
    }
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
        if (
          event.action === "down" &&
          (event.button === undefined || event.button === "left")
        ) {
          await this.#maybeEmitSelectPopupAtPoint(event.x, event.y);
        }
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
        const resolved = resolveKeyDefinition(event.key);
        const code = event.code ?? resolved.code;
        const vk =
          event.windowsVirtualKeyCode ??
          (resolved.windowsVirtualKeyCode > 0
            ? resolved.windowsVirtualKeyCode
            : undefined);
        await this.#session.send("Input.dispatchKeyEvent", {
          type,
          key: event.key,
          ...(code.length > 0 ? { code } : {}),
          ...(event.text !== undefined ? { text: event.text } : {}),
          ...(vk !== undefined ? { windowsVirtualKeyCode: vk } : {}),
          modifiers: event.modifiers ?? 0,
        });
        if (
          event.action === "down" &&
          (event.key === " " ||
            event.key === "Spacebar" ||
            event.key === "F4" ||
            (event.key === "ArrowDown" && ((event.modifiers ?? 0) & 1) !== 0))
        ) {
          await this.#maybeEmitSelectPopupForActive();
        }
        return;
      }
      case "insertText": {
        await this.#session.send("Input.insertText", {
          text: event.text,
        });
      }
    }
  }

  /**
   * Apply a human-selected `<select>` popup choice (or dismiss when `selectedIndices === null`),
   * updating the DOM `<select>` value and firing `input` + `change` events.
   */
  public async respondToSelectPopup(
    popupId: string,
    selectedIndices: readonly number[] | null,
  ): Promise<boolean> {
    this.#assertOpen();
    this.#touch();
    const pending = this.#pendingSelectPopups.get(popupId);
    if (pending === undefined) {
      return false;
    }
    this.#pendingSelectPopups.delete(popupId);
    try {
      if (selectedIndices === null) {
        return true;
      }
      const validIndices = selectedIndices.filter(
        (idx) => Number.isInteger(idx) && idx >= 0 && idx < pending.optionCount,
      );
      await this.#session.send("Runtime.callFunctionOn", {
        objectId: pending.objectId,
        arguments: [{ value: validIndices }],
        returnByValue: true,
        functionDeclaration: `function(indices) {
          if (!this || this.tagName !== "SELECT" || this.disabled) return false;
          const opts = Array.from(this.options || []);
          const wanted = new Set(indices);
          if (this.multiple) {
            for (let i = 0; i < opts.length; i += 1) {
              const opt = opts[i];
              if (opt && !opt.disabled && !(opt.parentElement && opt.parentElement.disabled)) {
                opt.selected = wanted.has(i);
              }
            }
          } else {
            const picked = indices.find((i) => {
              const opt = opts[i];
              return opt && !opt.disabled && !(opt.parentElement && opt.parentElement.disabled);
            });
            if (picked === undefined) return false;
            this.selectedIndex = picked;
            for (let i = 0; i < opts.length; i += 1) {
              if (opts[i]) opts[i].selected = i === picked;
            }
          }
          this.dispatchEvent(new Event("input", { bubbles: true }));
          this.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        }`,
      });
      this.#screencast.notifyMotionActivity();
      return true;
    } finally {
      await this.#releaseRemoteObject(pending.objectId);
    }
  }

  /**
   * Perform a human clipboard action (`copy` / `cut` / `paste` / `selectAll`) safely across
   * `<input>`, `<textarea>`, `contentEditable`, and regular document selections while strictly
   * respecting `secretTaint` and `<input type="password">`.
   */
  public async clipboardAction(
    action: ClipboardActionKind,
    text?: string,
  ): Promise<string | undefined> {
    this.#assertOpen();
    this.#touch();
    switch (action) {
      case "paste": {
        if (text !== undefined && text.length > 0) {
          await this.#session.send("Input.insertText", { text });
          this.#screencast.notifyMotionActivity();
        }
        return undefined;
      }
      case "selectAll": {
        const mod = this.#platform === "darwin" ? 4 : 2;
        await this.#session.send("Input.dispatchKeyEvent", {
          type: "keyDown",
          key: "a",
          code: "KeyA",
          windowsVirtualKeyCode: 65,
          commands: ["selectAll"],
          modifiers: mod,
        });
        await this.#session.send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "a",
          code: "KeyA",
          windowsVirtualKeyCode: 65,
          modifiers: mod,
        });
        return undefined;
      }
      case "copy":
      case "cut": {
        if (this.#secretTaint) {
          return undefined;
        }
        const isCut = action === "cut";
        const res = await this.#session.send("Runtime.evaluate", {
          expression: `(() => {
            let active = document.activeElement;
            while (active && active.shadowRoot && active.shadowRoot.activeElement) {
              active = active.shadowRoot.activeElement;
            }
            if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) {
              if (active.tagName === "INPUT" && String(active.type || "").toLowerCase() === "password") {
                return "";
              }
              const val = typeof active.value === "string" ? active.value : "";
              const start = typeof active.selectionStart === "number" ? active.selectionStart : 0;
              const end = typeof active.selectionEnd === "number" ? active.selectionEnd : start;
              const selected = end > start ? val.slice(start, end) : "";
              if (${String(isCut)} && selected.length > 0 && !active.readOnly && !active.disabled) {
                active.value = val.slice(0, start) + val.slice(end);
                try {
                  active.setSelectionRange(start, start);
                } catch {}
                active.dispatchEvent(new Event("input", { bubbles: true }));
                active.dispatchEvent(new Event("change", { bubbles: true }));
              }
              return selected;
            }
            const sel = String(window.getSelection?.()?.toString() ?? "");
            if (${String(isCut)} && sel.length > 0) {
              try {
                document.execCommand?.("cut");
              } catch {}
            }
            return sel;
          })()`,
          returnByValue: true,
        });
        if (isCut) {
          this.#screencast.notifyMotionActivity();
        }
        const resultObj = readRecord(res, "result");
        const val = resultObj !== undefined ? resultObj.value : undefined;
        return typeof val === "string" ? val : "";
      }
      default: {
        const unreachable: never = action;
        return unreachable;
      }
    }
  }

  public async navigate(
    rawUrl: string,
    options: NavigateOptions = {},
  ): Promise<NavigateResult> {
    this.#assertOpen();
    const actor = options.actor ?? "agent";
    this.#assertActorAllowed(actor);
    const safeUrl = validateNavigationUrl(rawUrl);

    const result = await this.#runWithEffects(actor, async () => {
      const timeoutMs = clampWaitTimeoutMs(options.timeoutMs ?? 20_000);
      this.#loading = true;
      this.#emitState();

      const loadWaiter = this.#waitForLoadEvent(
        timeoutMs,
        this.#mainFrameId,
        true,
      );
      try {
        const navResult = await this.#session.send("Page.navigate", {
          url: safeUrl,
        });
        const navFrameId = readString(navResult, "frameId");
        if (navFrameId !== undefined) {
          this.#mainFrameId = navFrameId;
        }
        const errorText = readString(navResult, "errorText");
        const loaderId = readString(navResult, "loaderId");
        loadWaiter.setNavigation(
          navFrameId,
          this.#lifecycleEvents ? loaderId : undefined,
        );
        const isSameDoc =
          loaderId === undefined &&
          safeUrl !== "about:blank" &&
          isSameDocumentUrl(this.#url, safeUrl);

        if (errorText !== undefined && errorText.length > 0) {
          this.#currentActionLoadError = errorText;
          loadWaiter.cancel();
        } else if (isSameDoc) {
          // Same-document #hash navigations do not fire loadEventFired, but when the target URL
          // differs from the current URL Chromium emits Page.navigatedWithinDocument
          // asynchronously. Wait briefly with a local clearable timer so closing the tab
          // never leaves a dangling rejected sleep promise.
          if (this.#url !== safeUrl) {
            await this.#raceWithLocalTimeout(loadWaiter.promise, 500);
          }
          loadWaiter.cancel();
        } else {
          const outcome = await loadWaiter.promise;
          if (outcome.timedOut && this.#currentActionLoadError === null) {
            this.#currentActionLoadError = `Navigation timed out after ${String(timeoutMs)}ms`;
          }
        }
      } catch (error: unknown) {
        loadWaiter.cancel();
        throw error;
      } finally {
        this.#loading = false;
      }

      await this.#refreshPageMeta();
      if (
        this.#currentActionLoadError === null &&
        this.#url === "about:blank" &&
        safeUrl !== "about:blank"
      ) {
        this.#url = safeUrl;
      }
      this.#resetSnapshotAndRefs();
      return { url: this.#url, title: this.#title };
    });
    return result;
  }

  public async back(
    options: { readonly actor?: ActionActor } = {},
  ): Promise<NavigateResult> {
    const result = await this.#navigateHistoryDelta(
      -1,
      options.actor ?? "agent",
    );
    return result;
  }

  public async forward(
    options: { readonly actor?: ActionActor } = {},
  ): Promise<NavigateResult> {
    const result = await this.#navigateHistoryDelta(
      1,
      options.actor ?? "agent",
    );
    return result;
  }

  public async reload(options: ReloadOptions = {}): Promise<NavigateResult> {
    this.#assertOpen();
    const actor = options.actor ?? "agent";
    this.#assertActorAllowed(actor);
    const result = await this.#runWithEffects(actor, async () => {
      const timeoutMs = clampWaitTimeoutMs(options.timeoutMs ?? 20_000);
      this.#loading = true;
      this.#emitState();

      const waiter = this.#waitForLoadEvent(timeoutMs, this.#mainFrameId);
      try {
        await this.#session.send("Page.reload", {
          ignoreCache: options.ignoreCache === true,
        });
        const outcome = await waiter.promise;
        if (outcome.timedOut && this.#currentActionLoadError === null) {
          this.#currentActionLoadError = `Reload timed out after ${String(timeoutMs)}ms`;
        }
      } catch (error: unknown) {
        waiter.cancel();
        throw error;
      } finally {
        this.#loading = false;
      }
      await this.#refreshPageMeta();
      this.#resetSnapshotAndRefs();
      return { url: this.#url, title: this.#title };
    });
    return result;
  }

  public async stop(
    options: { readonly actor?: ActionActor } = {},
  ): Promise<ActionResult> {
    this.#assertOpen();
    const actor = options.actor ?? "agent";
    this.#assertActorAllowed(actor);
    this.#touch();

    const urlBefore = this.#url;
    await this.#session.sendBypass("Page.stopLoading");
    const loadCancels = [...this.#activeLoadCancels];
    this.#activeLoadCancels.clear();
    for (const cancel of loadCancels) {
      cancel();
    }
    this.#loading = false;
    await this.#refreshPageMetaBypass();
    this.#touch();
    if (!this.#disposed) {
      this.#emitState();
    }
    return {
      ok: true,
      effects: {
        urlChanged: this.#url !== urlBefore,
        url: this.#url,
        title: this.#title,
        newConsoleErrors: [],
        loadError: null,
        dialogsHandled: [],
        openedTabIds: [],
      },
    };
  }

  public async snapshot(
    options: SnapshotOptions = {},
  ): Promise<SnapshotResult> {
    this.#assertOpen();
    assertNotSecretTainted(this.#secretTaint, "snapshot");
    this.#touch();
    await this.#refreshPageMeta();
    assertNotSecretTainted(this.#secretTaint, "snapshot");

    const selector =
      options.selector !== undefined && options.selector.trim().length > 0
        ? options.selector.trim()
        : undefined;
    let rootBackendNodeId: number | undefined = undefined;
    if (selector !== undefined) {
      rootBackendNodeId = await this.#resolveSelectorBackendNodeId(selector);
    }

    const snapshotKey = JSON.stringify({
      interactive: options.interactive === true,
      selector: selector ?? null,
    });
    const compatiblePrevious =
      this.#lastSnapshotKey === snapshotKey ? this.#lastSnapshotLines : null;

    const axResult = await this.#session.send("Accessibility.getFullAXTree");
    assertNotSecretTainted(this.#secretTaint, "snapshot");
    const rawNodes = parseRawAxNodes(readArray(axResult, "nodes") ?? []);
    const built = buildAriaSnapshot(rawNodes, options, {
      ...(rootBackendNodeId !== undefined ? { rootBackendNodeId } : {}),
      previousLines: compatiblePrevious,
    });

    this.#refMap.clear();
    for (const refEntry of built.refs) {
      this.#refMap.set(refEntry.ref, refEntry);
    }
    this.#lastSnapshotKey = snapshotKey;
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
    assertNotSecretTainted(this.#secretTaint, "screenshot");
    this.#touch();
    const format = options.format ?? "png";
    const fullPage = options.fullPage === true;
    const params: Record<string, unknown> = {
      format,
      captureBeyondViewport: fullPage,
    };
    if (format === "jpeg" && options.quality !== undefined) {
      params.quality = options.quality;
    }

    const viewport = this.#screencast.currentViewport();
    let width = viewport.width;
    let height = viewport.height;
    if (fullPage) {
      try {
        const metrics = await this.#session.send("Page.getLayoutMetrics");
        const contentSize =
          readRecord(metrics, "cssContentSize") ??
          readRecord(metrics, "contentSize");
        const contentWidth =
          contentSize !== undefined
            ? readNumber(contentSize, "width")
            : undefined;
        const contentHeight =
          contentSize !== undefined
            ? readNumber(contentSize, "height")
            : undefined;
        if (contentWidth !== undefined && contentWidth > 0) {
          width = Math.round(contentWidth);
        }
        if (contentHeight !== undefined && contentHeight > 0) {
          height = Math.round(contentHeight);
        }
      } catch {
        // Keep viewport dimensions if getLayoutMetrics is unavailable
      }
    }

    assertNotSecretTainted(this.#secretTaint, "screenshot");
    const result = await this.#session.send("Page.captureScreenshot", params);
    assertNotSecretTainted(this.#secretTaint, "screenshot");
    const dataBase64 = readString(result, "data") ?? "";
    return {
      format,
      dataBase64,
      width,
      height,
    };
  }

  public console(options: ConsoleOptions = {}): readonly ConsoleEntry[] {
    this.#assertOpen();
    assertNotSecretTainted(this.#secretTaint, "console");
    this.#touch();
    // Never expose entries captured while secretTaint was active.
    const entries = this.#consoleBuffer
      .list()
      .filter((entry) => !entry.tainted)
      .map(
        ({ tainted: _tainted, ...publicEntry }): ConsoleEntry => publicEntry,
      );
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
    assertNotSecretTainted(
      this.#secretTaint,
      options.includeBody === true ? "networkBody" : "network",
    );
    this.#touch();
    // Never expose requests captured while secretTaint was active.
    let entries = this.#networkBuffer.list().filter((entry) => !entry.tainted);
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
      // Never read response bodies for requests captured during secretTaint.
      if (options.includeBody === true && !this.#secretTaint && !item.tainted) {
        try {
          const bodyRes = await this.#session.send("Network.getResponseBody", {
            requestId: item.requestId,
          });
          assertNotSecretTainted(this.#secretTaint, "networkBody");
          responseBody = readString(bodyRes, "body");
          responseBodyBase64Encoded = readBoolean(bodyRes, "base64Encoded");
        } catch (error: unknown) {
          if (
            error instanceof BrowserEngineError &&
            error.code === "SECRET_TAINT_BLOCKED"
          ) {
            throw error;
          }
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
    assertNotSecretTainted(
      this.#secretTaint,
      options.includeBody === true ? "networkBody" : "network",
    );
    return result;
  }

  public async networkBody(
    requestId: string,
  ): Promise<{ readonly body: string; readonly base64Encoded: boolean }> {
    this.#assertOpen();
    assertNotSecretTainted(this.#secretTaint, "networkBody");
    const recorded = this.#networkById.get(requestId);
    if (recorded === undefined) {
      throw new BrowserEngineError(
        "SECRET_TAINT_BLOCKED",
        `Response body for unknown or evicted request "${requestId}" is denied (fail-closed).`,
        { details: { requestId } },
      );
    }
    if (recorded.tainted) {
      throw new BrowserEngineError(
        "SECRET_TAINT_BLOCKED",
        `Response body for request "${requestId}" was captured while secretTaint was active and cannot be read.`,
        { details: { requestId } },
      );
    }
    this.#touch();
    const res = await this.#session.send("Network.getResponseBody", {
      requestId,
    });
    assertNotSecretTainted(this.#secretTaint, "networkBody");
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
    const actor = options.actor ?? "agent";
    this.#assertActorAllowed(actor);
    const result = await this.#runWithEffects(actor, async () => {
      const point = await this.#resolveClickPoint(target);
      const button = options.button ?? "left";
      const clickCount = Math.max(1, Math.floor(options.clickCount ?? 1));
      const modifiers = options.modifiers ?? 0;

      await this.#session.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: point.x,
        y: point.y,
        button: "none",
        modifiers,
      });
      for (let count = 1; count <= clickCount; count += 1) {
        await this.#session.send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: point.x,
          y: point.y,
          button,
          clickCount: count,
          modifiers,
        });
        await this.#session.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: point.x,
          y: point.y,
          button,
          clickCount: count,
          modifiers,
        });
      }
      // Input acknowledgements and navigation history can arrive before the
      // renderer's console events. Round-trip through Runtime once per click.
      try {
        await this.#session.send("Runtime.getIsolateId", undefined, {
          timeoutMs: 1000,
        });
      } catch {
        // Navigation can replace the renderer. Never replay a dispatched click.
      }
      await this.#refreshPageMeta();
      return { ok: true as const };
    });
    return result;
  }

  public async fill(
    target: Exclude<ElementTarget, { readonly x: number; readonly y: number }>,
    value: string,
    options: FillOptions = {},
  ): Promise<ActionResult> {
    this.#assertOpen();
    const actor = options.actor ?? "agent";
    this.#assertActorAllowed(actor);
    const result = await this.#runWithEffects(actor, async () => {
      const backendNodeId = await this.#resolveTargetBackendNodeId(target);
      await this.#callElementFunction(
        backendNodeId,
        [{ value }],
        `function(val) {
          if (this.disabled || this.getAttribute?.("aria-disabled") === "true") {
            return { ok: false, reason: "element is disabled" };
          }
          if (this.readOnly || this.getAttribute?.("aria-readonly") === "true") {
            return { ok: false, reason: "element is read-only" };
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
          if (this.tagName !== "INPUT" && this.tagName !== "TEXTAREA") {
            return { ok: false, reason: "target is not an input, textarea, or contentEditable element" };
          }
          const view = this.ownerDocument?.defaultView ?? window;
          const proto = this.tagName === "TEXTAREA"
            ? view.HTMLTextAreaElement.prototype
            : view.HTMLInputElement.prototype;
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
        "Fill",
      );
      await this.#refreshPageMeta();
      return { ok: true as const };
    });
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
    const actor = options.actor ?? "agent";
    this.#assertActorAllowed(actor);
    const result = await this.#runWithEffects(actor, async () => {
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
          await this.#cancellableSleep(delayMs);
        }
      }
      await this.#refreshPageMeta();
      return { ok: true as const };
    });
    return result;
  }

  public async press(
    key: string,
    options: PressOptions = {},
  ): Promise<ActionResult> {
    this.#assertOpen();
    const actor = options.actor ?? "agent";
    this.#assertActorAllowed(actor);
    const result = await this.#runWithEffects(actor, async () => {
      const parsed = parseKeyChord(key, options.modifiers ?? 0);
      const { definition, modifiers } = parsed;
      const suppressText = hasNonShiftModifier(modifiers);
      const textToEmit = suppressText ? undefined : definition.text;
      await this.#session.send("Input.dispatchKeyEvent", {
        type: textToEmit !== undefined ? "keyDown" : "rawKeyDown",
        key: definition.key,
        code: definition.code,
        windowsVirtualKeyCode: definition.windowsVirtualKeyCode,
        ...(textToEmit !== undefined ? { text: textToEmit } : {}),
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
    });
    return result;
  }

  public async select(
    target: Exclude<ElementTarget, { readonly x: number; readonly y: number }>,
    values: string | readonly string[],
    options: SelectOptions = {},
  ): Promise<ActionResult> {
    this.#assertOpen();
    const actor = options.actor ?? "agent";
    this.#assertActorAllowed(actor);
    const result = await this.#runWithEffects(actor, async () => {
      const wanted = typeof values === "string" ? [values] : [...values];
      const backendNodeId = await this.#resolveTargetBackendNodeId(target);
      await this.#callElementFunction(
        backendNodeId,
        [{ value: wanted }],
        `function(wantedValues) {
          if (this.tagName !== "SELECT") {
            return { ok: false, reason: "target is not a <select> element" };
          }
          if (this.disabled || this.getAttribute?.("aria-disabled") === "true") {
            return { ok: false, reason: "select element is disabled" };
          }
          const opts = Array.from(this.options);
          const matchedFlags = opts.map(
            (opt) => wantedValues.includes(opt.value) || wantedValues.includes(opt.text.trim()),
          );
          const matched = matchedFlags.filter(Boolean).length;
          if (matched === 0) {
            return { ok: false, reason: "no matching option found" };
          }
          for (let i = 0; i < opts.length; i += 1) {
            opts[i].selected = Boolean(matchedFlags[i]);
          }
          this.dispatchEvent(new Event("input", { bubbles: true }));
          this.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok: true, matched };
        }`,
        "Select",
      );
      await this.#refreshPageMeta();
      return { ok: true as const };
    });
    return result;
  }

  public async scroll(options: ScrollOptions = {}): Promise<ActionResult> {
    this.#assertOpen();
    const actor = options.actor ?? "agent";
    this.#assertActorAllowed(actor);
    const result = await this.#runWithEffects(actor, async () => {
      if (options.target !== undefined) {
        const backendNodeId = await this.#resolveTargetBackendNodeId(
          options.target,
        );
        await this.#session.send("DOM.scrollIntoViewIfNeeded", {
          backendNodeId,
        });
      }
      const deltaX = options.deltaX ?? 0;
      const deltaY = options.deltaY ?? (options.target === undefined ? 400 : 0);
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
    });
    return result;
  }

  public async upload(
    target: Exclude<ElementTarget, { readonly x: number; readonly y: number }>,
    paths: readonly string[],
    options: UploadOptions = {},
  ): Promise<ActionResult> {
    this.#assertOpen();
    const actor = options.actor ?? "agent";
    this.#assertActorAllowed(actor);
    const roots =
      options.allowedRoots !== undefined
        ? await narrowUploadRoots(
            this.#allowedUploadRoots,
            options.allowedRoots,
          )
        : this.#allowedUploadRoots;
    // Fail-closed realpath validation BEFORE issuing any CDP command.
    const verifiedPaths = await validateUploadPaths(paths, roots);

    const result = await this.#runWithEffects(actor, async () => {
      const backendNodeId = await this.#resolveTargetBackendNodeId(target);
      await this.#session.send("DOM.setFileInputFiles", {
        backendNodeId,
        files: [...verifiedPaths],
      });
      await this.#refreshPageMeta();
      return { ok: true as const };
    });
    return result;
  }

  public async wait(options: WaitOptions): Promise<ActionResult> {
    this.#assertOpen();
    const actor = options.actor ?? "agent";
    this.#assertActorAllowed(actor);

    const assertWaitSecretTaint = (): void => {
      if (!this.#secretTaint) {
        return;
      }
      if (options.text !== undefined) {
        assertNotSecretTainted(true, "waitText");
      }
      if (options.selector !== undefined || options.url !== undefined) {
        assertNotSecretTainted(true, "wait");
      }
    };
    assertWaitSecretTaint();

    if (
      options.delayMs !== undefined &&
      (!Number.isFinite(options.delayMs) || options.delayMs < 0)
    ) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        `wait() delayMs must be a non-negative finite number, got ${String(options.delayMs)}.`,
      );
    }

    const hasCondition =
      options.text !== undefined ||
      options.url !== undefined ||
      options.selector !== undefined ||
      options.networkIdle === true ||
      options.delayMs !== undefined;
    if (!hasCondition) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        "wait() requires at least one condition (text, url, selector, networkIdle, or delayMs).",
      );
    }

    this.#touch();
    const timeoutMs = clampWaitTimeoutMs(options.timeoutMs);

    const result = await this.#runWithEffects(actor, async () => {
      assertWaitSecretTaint();
      const deadline = this.#now() + timeoutMs;

      if (options.delayMs !== undefined && options.delayMs > 0) {
        const sleepMs = Math.min(options.delayMs, timeoutMs);
        await this.#cancellableSleep(sleepMs);
      }

      const hasPollCondition =
        options.text !== undefined ||
        options.url !== undefined ||
        options.selector !== undefined ||
        options.networkIdle === true;
      if (!hasPollCondition) {
        await this.#refreshPageMeta();
        return { ok: true as const };
      }

      let idleSince: number | null = null;
      const pollIntervalMs = 100;

      for (;;) {
        if (this.#disposed || this.#session.isClosed()) {
          throw new BrowserEngineError(
            "CDP_DISCONNECTED",
            "Tab closed while waiting.",
          );
        }
        this.#assertActorAllowed(actor);
        assertWaitSecretTaint();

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

        await this.#cancellableSleep(Math.min(pollIntervalMs, remaining));
      }
    });
    return result;
  }

  public async evaluate(
    expression: string,
    options: EvaluateOptions = {},
  ): Promise<EvaluateResult> {
    this.#assertOpen();
    const actor = options.actor ?? "agent";
    this.#assertActorAllowed(actor);
    assertNotSecretTainted(this.#secretTaint, "evaluate");
    assertEvaluateSize(expression);

    const result = await this.#runWithEffects(actor, async () => {
      assertNotSecretTainted(this.#secretTaint, "evaluate");
      const res = await this.#session.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: options.awaitPromise ?? true,
      });
      assertNotSecretTainted(this.#secretTaint, "evaluate");
      const exceptionText = extractExceptionMessage(res);
      if (exceptionText !== null) {
        return { value: undefined, exception: exceptionText };
      }
      const resultObj = readRecord(res, "result");
      const value = resultObj !== undefined ? resultObj.value : undefined;
      return { value };
    });
    return result;
  }

  public dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#activeLoadCancels.clear();
    const cancels = [...this.#activeWaitCancels];
    this.#activeWaitCancels.clear();
    for (const cancel of cancels) {
      cancel();
    }
    this.#screencast.dispose();
    for (const unsub of this.#unsubscribers) {
      unsub();
    }
    this.#unsubscribers.length = 0;
    this.#networkById.clear();
    this.#inFlightRequests.clear();
    this.#networkBuffer.clear();
    this.#consoleBuffer.clear();
    this.#refMap.clear();
    this.#clearPendingSelectPopups();
    this.#session.dispose();
  }

  async #navigateHistoryDelta(
    delta: -1 | 1,
    actor: ActionActor,
  ): Promise<NavigateResult> {
    this.#assertOpen();
    this.#assertActorAllowed(actor);
    const result = await this.#runWithEffects(actor, async () => {
      const history = await this.#session.send("Page.getNavigationHistory");
      const currentIndex = readNumber(history, "currentIndex") ?? 0;
      const entries = readArray(history, "entries") ?? [];
      const targetIndex = currentIndex + delta;
      if (targetIndex < 0 || targetIndex >= entries.length) {
        await this.#refreshPageMeta();
        return { url: this.#url, title: this.#title };
      }
      const targetEntry = entries[targetIndex];
      if (!isRecord(targetEntry)) {
        await this.#refreshPageMeta();
        return { url: this.#url, title: this.#title };
      }
      const targetUrl = readString(targetEntry, "url");
      if (targetUrl !== undefined) {
        validateNavigationUrl(targetUrl);
      }
      const entryId = readNumber(targetEntry, "id");
      if (entryId !== undefined) {
        const isSameDoc =
          targetUrl !== undefined && isSameDocumentUrl(this.#url, targetUrl);
        const timeoutMs = isSameDoc ? 1500 : 10_000;
        const waiter = this.#waitForLoadEvent(timeoutMs, this.#mainFrameId);
        try {
          await this.#session.send("Page.navigateToHistoryEntry", { entryId });
          const outcome = await waiter.promise;
          if (
            outcome.timedOut &&
            !isSameDoc &&
            this.#currentActionLoadError === null
          ) {
            this.#currentActionLoadError = `History navigation timed out after ${String(timeoutMs)}ms`;
          }
        } catch (error: unknown) {
          waiter.cancel();
          throw error;
        }
      }
      await this.#refreshPageMeta();
      this.#resetSnapshotAndRefs();
      return { url: this.#url, title: this.#title };
    });
    return result;
  }

  #resetSnapshotAndRefs(): void {
    this.#documentRevision += 1;
    this.#refMap.clear();
    this.#lastSnapshotKey = null;
    this.#lastSnapshotLines = null;
    this.#clearPendingSelectPopups();
  }

  #clearPendingSelectPopups(): void {
    if (this.#pendingSelectPopups.size === 0) {
      return;
    }
    const entries = [...this.#pendingSelectPopups.values()];
    this.#pendingSelectPopups.clear();
    for (const item of entries) {
      void this.#releaseRemoteObject(item.objectId);
    }
  }

  async #maybeEmitSelectPopupAtPoint(x: number, y: number): Promise<void> {
    if (this.#onSelectPopup === undefined || this.#disposed) {
      return;
    }
    const revision = this.#documentRevision;
    try {
      const res = await this.#session.send("Runtime.evaluate", {
        expression: `(() => {
          let el = document.elementFromPoint(${String(x)}, ${String(y)});
          while (el && el.shadowRoot) {
            const inner = el.shadowRoot.elementFromPoint(${String(x)}, ${String(y)});
            if (!inner || inner === el) break;
            el = inner;
          }
          const sel = el && typeof el.closest === "function" ? el.closest("select") : null;
          if (!sel || sel.disabled || (sel.size || 0) > 1) return null;
          return sel;
        })()`,
        returnByValue: false,
      });
      await this.#inspectSelectRemoteResult(res, revision);
    } catch {
      // Ignore probe failures on restricted pages or mock CDP servers without elementFromPoint.
    }
  }

  async #maybeEmitSelectPopupForActive(): Promise<void> {
    if (this.#onSelectPopup === undefined || this.#disposed) {
      return;
    }
    const revision = this.#documentRevision;
    try {
      const res = await this.#session.send("Runtime.evaluate", {
        expression: `(() => {
          let el = document.activeElement;
          while (el && el.shadowRoot && el.shadowRoot.activeElement) {
            el = el.shadowRoot.activeElement;
          }
          if (!el || el.tagName !== "SELECT" || el.disabled || (el.size || 0) > 1) return null;
          return el;
        })()`,
        returnByValue: false,
      });
      await this.#inspectSelectRemoteResult(res, revision);
    } catch {
      // Ignore probe failures.
    }
  }

  async #inspectSelectRemoteResult(
    res: Readonly<Record<string, unknown>>,
    revision: number,
  ): Promise<void> {
    if (this.#onSelectPopup === undefined || this.#disposed) {
      return;
    }
    const resultObj = readRecord(res, "result");
    const objectId =
      resultObj !== undefined ? readString(resultObj, "objectId") : undefined;
    if (objectId === undefined) {
      return;
    }
    let retained = false;
    try {
      if (revision !== this.#documentRevision) {
        return;
      }
      const details = await this.#session.send("Runtime.callFunctionOn", {
        objectId,
        returnByValue: true,
        functionDeclaration: `function() {
          if (!this || this.tagName !== "SELECT" || this.disabled || (this.size || 0) > 1) {
            return null;
          }
          const r = this.getBoundingClientRect();
          const options = Array.from(this.options || []).map((opt, index) => {
            const parent = opt.parentElement;
            const inGroup = parent && parent.tagName === "OPTGROUP";
            return {
              index,
              label: String(opt.label || opt.text || ""),
              disabled: Boolean(opt.disabled || (inGroup && parent.disabled)),
              selected: Boolean(opt.selected),
              ...(inGroup && parent.label ? { groupLabel: String(parent.label) } : {}),
            };
          });
          return {
            bounds: {
              x: Math.round(r.left),
              y: Math.round(r.top),
              width: Math.max(1, Math.round(r.width)),
              height: Math.max(1, Math.round(r.height)),
            },
            multiple: Boolean(this.multiple),
            options,
          };
        }`,
      });
      if (this.isDisposed() || revision !== this.#documentRevision) {
        return;
      }
      const detailObj = readRecord(details, "result");
      const value =
        detailObj !== undefined ? readRecord(detailObj, "value") : undefined;
      if (value === undefined) {
        return;
      }
      const rawBounds = readRecord(value, "bounds");
      const rawOptions = readArray(value, "options");
      if (rawBounds === undefined || rawOptions === undefined) {
        return;
      }
      const bx = readNumber(rawBounds, "x") ?? 0;
      const by = readNumber(rawBounds, "y") ?? 0;
      const bw = readNumber(rawBounds, "width") ?? 160;
      const bh = readNumber(rawBounds, "height") ?? 28;
      const multiple = readBoolean(value, "multiple") === true;
      const options: SelectPopupOption[] = [];
      for (const item of rawOptions) {
        if (!isRecord(item)) {
          continue;
        }
        const index = readNumber(item, "index");
        const label = readString(item, "label");
        if (index === undefined || label === undefined) {
          continue;
        }
        const disabled = readBoolean(item, "disabled");
        const selected = readBoolean(item, "selected");
        const groupLabel = readString(item, "groupLabel");
        options.push({
          index,
          label,
          ...(disabled === true ? { disabled: true } : {}),
          ...(selected === true ? { selected: true } : {}),
          ...(groupLabel !== undefined && groupLabel.length > 0
            ? { groupLabel }
            : {}),
        });
      }
      if (options.length === 0) {
        return;
      }
      this.#clearPendingSelectPopups();
      const popupId = `sel_${randomUUID().slice(0, 12)}`;
      this.#pendingSelectPopups.set(popupId, {
        objectId,
        multiple,
        optionCount: options.length,
      });
      retained = true;
      this.#onSelectPopup({
        popupId,
        bounds: { x: bx, y: by, width: bw, height: bh },
        multiple,
        options,
      });
    } finally {
      if (!retained) {
        await this.#releaseRemoteObject(objectId);
      }
    }
  }

  #recordFrameTree(node: Record<string, unknown>): void {
    const frame = readRecord(node, "frame");
    const frameId = frame !== undefined ? readString(frame, "id") : undefined;
    if (frameId !== undefined) {
      this.#frameIds.add(frameId);
    }
    const children = readArray(node, "childFrames");
    if (children !== undefined) {
      for (const child of children) {
        if (isRecord(child)) {
          this.#recordFrameTree(child);
        }
      }
    }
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

        let decision: {
          readonly accept: boolean;
          readonly promptText?: string;
        } = {
          accept: type === "alert",
        };
        if (this.#dialogPolicy?.onDialog !== undefined) {
          try {
            decision = this.#dialogPolicy.onDialog(info);
          } catch {
            // Fail safe: dismiss dialog rather than permanently deadlocking the tab.
            decision = { accept: false };
          }
        }

        this.#dialogHistory.push({
          type,
          message,
          accepted: decision.accept,
          tainted: this.#secretTaint,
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
      this.#session.onEvent("Page.frameAttached", (params) => {
        const frameId = readString(params, "frameId");
        if (frameId !== undefined) {
          this.#frameIds.add(frameId);
        }
      }),
    );

    this.#unsubscribers.push(
      this.#session.onEvent("Page.frameDetached", (params) => {
        const frameId = readString(params, "frameId");
        if (frameId !== undefined && frameId !== this.#mainFrameId) {
          this.#frameIds.delete(frameId);
        }
      }),
    );

    this.#unsubscribers.push(
      this.#session.onEvent("Page.frameNavigated", (params) => {
        const frame = readRecord(params, "frame");
        if (frame === undefined) {
          return;
        }
        const frameId = readString(frame, "id");
        if (frameId !== undefined) {
          this.#frameIds.add(frameId);
        }
        // Only track top-level frame URL changes.
        if (readString(frame, "parentId") !== undefined) {
          return;
        }
        if (frameId !== undefined) {
          this.#mainFrameId = frameId;
        }
        const url = readString(frame, "url");
        if (url !== undefined) {
          this.#url = url;
          this.#screencast.onNavigation();
          this.#inFlightRequests.clear();
          this.#resetSnapshotAndRefs();
          this.#emitState();
        }
      }),
    );

    this.#unsubscribers.push(
      this.#session.onEvent("Page.navigatedWithinDocument", (params) => {
        const frameId = readString(params, "frameId");
        if (
          this.#mainFrameId !== undefined &&
          frameId !== undefined &&
          frameId !== this.#mainFrameId
        ) {
          return;
        }
        const url = readString(params, "url");
        if (url !== undefined) {
          this.#url = url;
          this.#emitState();
        }
      }),
    );

    this.#unsubscribers.push(
      this.#session.onEvent("Page.loadEventFired", () => {
        if (this.#activeLoadCancels.size > 0) {
          return;
        }
        this.#loading = false;
        this.#emitState();
      }),
    );

    this.#unsubscribers.push(
      this.#session.onEvent("Runtime.consoleAPICalled", (params) => {
        const level = normalizeConsoleLevel(readString(params, "type"));
        const args = readArray(params, "args") ?? [];
        const stack = readRecord(params, "stackTrace");
        const caller = stack && readArray(stack, "callFrames")?.[0];
        const url = isRecord(caller) ? readString(caller, "url") : undefined;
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
          ...(url ? { url } : {}),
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

        const existing = this.#networkById.get(requestId);
        if (existing !== undefined) {
          // HTTP redirect reuses requestId: update in place instead of duplicating.
          existing.url = url;
          existing.method = method;
          if (resourceType !== undefined) {
            existing.resourceType = resourceType;
          }
          existing.requestHeaders = {
            ...existing.requestHeaders,
            ...requestHeaders,
          };
          existing.startedAt = this.#now();
          if (this.#secretTaint) {
            existing.tainted = true;
          }
          this.#inFlightRequests.add(requestId);
          this.#networkBuffer.updateBytes(existing);
          return;
        }

        const record: MutableNetworkRecord = {
          requestId,
          url,
          method,
          ...(resourceType !== undefined ? { resourceType } : {}),
          requestHeaders,
          responseHeaders: {},
          startedAt: this.#now(),
          tainted: this.#secretTaint,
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
        if (this.#secretTaint) {
          existing.tainted = true;
        }
        this.#networkBuffer.updateBytes(existing);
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
        // Merge headers so earlier responseReceivedExtraInfo headers are preserved.
        existing.responseHeaders = {
          ...existing.responseHeaders,
          ...stripSensitiveHeaders(readRecord(response, "headers")),
        };
        if (this.#secretTaint) {
          existing.tainted = true;
        }
        this.#networkBuffer.updateBytes(existing);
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
        if (this.#secretTaint) {
          existing.tainted = true;
        }
        this.#networkBuffer.updateBytes(existing);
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
        const resourceType =
          readString(params, "type") ?? existing?.resourceType;
        if (existing !== undefined) {
          existing.failed = true;
          existing.errorText = errorText;
          existing.finishedAt = this.#now();
          this.#networkBuffer.updateBytes(existing);
        }
        if (
          resourceType === "Document" &&
          this.#currentActionLoadError === null
        ) {
          this.#currentActionLoadError = errorText;
        }
      }),
    );
  }

  #pushConsoleEntry(entry: Omit<ConsoleEntry, "seq">): void {
    const previousCount = this.#consoleErrorCount;
    const seq = this.#consoleBuffer.currentSeq() + 1;
    this.#consoleBuffer.push({
      ...entry,
      seq,
      tainted: this.#secretTaint,
    });
    if (entry.level === "error" && !this.#secretTaint) {
      this.#consoleErrorCount += 1;
    }
    if (previousCount !== this.#consoleErrorCount) this.#emitState();
  }

  async #runWithEffects<T extends Record<string, unknown>>(
    actor: ActionActor,
    fn: () => Promise<T>,
  ): Promise<T & { readonly effects: ActionEffects }> {
    const prev = this.#actionTail;
    const { promise: nextTail, resolve: release } =
      Promise.withResolvers<void>();
    this.#actionTail = nextTail;

    await prev;
    try {
      this.#assertOpen();
      this.#assertActorAllowed(actor);
      this.#touch();
      if (actor === "agent") {
        this.#activeAgentActions += 1;
        if (this.#controller === "idle") {
          this.#controller = "agent";
          this.#emitState();
        }
      }

      const urlBefore = this.#url;
      const consoleSeqBefore = this.#consoleBuffer.currentSeq();
      const dialogSeqBefore = this.#dialogHistory.currentSeq();
      const openedSeqBefore = this.#openedTabHistory.currentSeq();
      this.#currentActionLoadError = null;

      try {
        const payload = await fn();
        if (this.#flushPendingAdoptions !== undefined) {
          await this.#flushPendingAdoptions();
        }
        this.#assertOpen();

        const newConsoleErrors = this.#secretTaint
          ? []
          : this.#consoleBuffer
              .since(consoleSeqBefore)
              .filter((entry) => !entry.tainted && entry.level === "error")
              .slice(0, MAX_EFFECT_CONSOLE_ERRORS)
              .map((entry) => entry.text);

        const dialogsHandled: DialogHandledRecord[] = this.#dialogHistory
          .since(dialogSeqBefore)
          .map((record) => ({
            type: record.type,
            message:
              record.tainted || this.#secretTaint
                ? "[redacted]"
                : record.message,
            accepted: record.accepted,
          }));

        const openedTabIds = this.#openedTabHistory.since(openedSeqBefore);

        const effects: ActionEffects = {
          urlChanged: this.#url !== urlBefore,
          url: this.#url,
          title: this.#title,
          newConsoleErrors,
          loadError: this.#currentActionLoadError,
          dialogsHandled,
          openedTabIds,
        };
        return { ...payload, effects };
      } finally {
        if (actor === "agent") {
          this.#activeAgentActions = Math.max(0, this.#activeAgentActions - 1);
          if (this.#activeAgentActions === 0 && this.#controller === "agent") {
            this.#controller = "idle";
          }
        }
        this.#touch();
        if (!this.#disposed) {
          this.#emitState();
        }
      }
    } finally {
      release();
    }
  }

  async #refreshPageMeta(): Promise<void> {
    if (this.#disposed || this.#session.isClosed()) {
      return;
    }
    try {
      const history = await this.#session.send("Page.getNavigationHistory");
      this.#applyNavigationHistory(history);
    } catch {
      // Fall back to existing state if session is mid-navigation
    }
  }

  async #refreshPageMetaBypass(): Promise<void> {
    if (this.#disposed || this.#session.isClosed()) {
      return;
    }
    try {
      const history = await this.#session.sendBypass(
        "Page.getNavigationHistory",
      );
      this.#applyNavigationHistory(history);
    } catch {
      // Fall back to existing state if session is mid-navigation
    }
  }

  #applyNavigationHistory(history: Readonly<Record<string, unknown>>): void {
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
  }

  #waitForLoadEvent(
    timeoutMs: number,
    initialExpectedFrameId: string | undefined,
    awaitingNavigation = false,
  ): {
    readonly promise: Promise<{
      readonly timedOut: boolean;
      readonly cancelled: boolean;
    }>;
    readonly setNavigation: (
      frameId: string | undefined,
      loaderId: string | undefined,
    ) => void;
    readonly cancel: () => void;
  } {
    let settled = false;
    let expectedFrameId = initialExpectedFrameId;
    let expectedLoaderId: string | undefined = undefined;
    // CDP may deliver load before the Page.navigate reply identifies its loader.
    const earlyLoads = new Map<string | undefined, string | undefined>();
    let unsubLifecycle: (() => void) | null = null;
    let unsubLoad: (() => void) | null = null;
    let unsubStop: (() => void) | null = null;
    let unsubSameDoc: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      unsubLifecycle?.();
      if (unsubLoad !== null) {
        unsubLoad();
        unsubLoad = null;
      }
      if (unsubStop !== null) {
        unsubStop();
        unsubStop = null;
      }
      if (unsubSameDoc !== null) {
        unsubSameDoc();
        unsubSameDoc = null;
      }
      this.#activeWaitCancels.delete(cancelFn);
      this.#activeLoadCancels.delete(cancelFn);
    };

    const { promise, resolve } = Promise.withResolvers<{
      readonly timedOut: boolean;
      readonly cancelled: boolean;
    }>();

    const finish = (timedOut: boolean, cancelled: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({ timedOut, cancelled });
    };

    const cancelFn = (): void => {
      finish(false, true);
    };
    this.#activeWaitCancels.add(cancelFn);
    this.#activeLoadCancels.add(cancelFn);

    const loaded = (frameId?: string, loaderId?: string): void => {
      if (awaitingNavigation) {
        earlyLoads.set(loaderId, frameId);
        return;
      }
      if (
        loaderId === expectedLoaderId &&
        (frameId === undefined || frameId === expectedFrameId)
      ) {
        finish(false, false);
      }
    };
    if (awaitingNavigation && this.#lifecycleEvents) {
      unsubLifecycle = this.#session.onEvent(
        "Page.lifecycleEvent",
        (params) => {
          const loaderId = readString(params, "loaderId");
          if (loaderId !== undefined && params.name === "load") {
            loaded(readString(params, "frameId"), loaderId);
          }
        },
      );
    }
    unsubLoad = this.#session.onEvent("Page.loadEventFired", () => {
      loaded();
    });
    const frameLoaded = (params: Readonly<Record<string, unknown>>): void => {
      const frameId = readString(params, "frameId");
      if (frameId !== undefined && frameId === expectedFrameId) {
        loaded(frameId);
      }
    };
    unsubStop = this.#session.onEvent("Page.frameStoppedLoading", frameLoaded);
    unsubSameDoc = this.#session.onEvent(
      "Page.navigatedWithinDocument",
      frameLoaded,
    );
    timer = setTimeout(() => {
      finish(true, false);
    }, timeoutMs);
    timer.unref();

    return {
      promise,
      setNavigation(frameId, loaderId): void {
        awaitingNavigation = false;
        expectedFrameId = frameId ?? expectedFrameId;
        expectedLoaderId = loaderId;
        if (earlyLoads.has(loaderId)) {
          loaded(earlyLoads.get(loaderId), loaderId);
        }
        earlyLoads.clear();
      },
      cancel: cancelFn,
    };
  }

  async #raceWithLocalTimeout(
    waiterPromise: Promise<unknown>,
    ms: number,
  ): Promise<void> {
    const { promise: timerPromise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, ms);
    timer.unref();
    try {
      await Promise.race([waiterPromise, timerPromise]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #cancellableSleep(ms: number): Promise<void> {
    if (this.#disposed || this.#session.isClosed()) {
      throw new BrowserEngineError(
        "CDP_DISCONNECTED",
        `Tab "${this.tabId}" closed while sleeping.`,
      );
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cancel = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      this.#activeWaitCancels.delete(cancel);
      reject(
        new BrowserEngineError(
          "CDP_DISCONNECTED",
          `Tab "${this.tabId}" closed while waiting.`,
        ),
      );
    };
    this.#activeWaitCancels.add(cancel);
    timer = setTimeout(() => {
      timer = null;
      this.#activeWaitCancels.delete(cancel);
      resolve();
    }, ms);
    timer.unref();
    await promise;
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

  async #releaseRemoteObject(objectId: string): Promise<void> {
    if (this.#disposed || this.#session.isClosed()) {
      return;
    }
    try {
      await this.#session.sendBypass("Runtime.releaseObject", { objectId });
    } catch {
      // Ignore release failures on navigation/disconnect
    }
  }

  async #callElementFunction(
    backendNodeId: number,
    args: readonly Readonly<Record<string, unknown>>[],
    functionDeclaration: string,
    actionLabel: string,
  ): Promise<void> {
    const objectId = await this.#resolveNodeObjectId(backendNodeId);
    try {
      const res = await this.#session.send("Runtime.callFunctionOn", {
        objectId,
        arguments: args,
        returnByValue: true,
        functionDeclaration,
      });
      const exceptionText = extractExceptionMessage(res);
      if (exceptionText !== null) {
        throw new BrowserEngineError(
          "ACTION_FAILED",
          `${actionLabel} failed: ${exceptionText}`,
        );
      }
      const resultObj = readRecord(res, "result");
      const valObj =
        resultObj !== undefined ? readRecord(resultObj, "value") : undefined;
      if (valObj !== undefined && readBoolean(valObj, "ok") === false) {
        const reason =
          readString(valObj, "reason") ?? `${actionLabel.toLowerCase()} failed`;
        throw new BrowserEngineError(
          "ACTION_FAILED",
          `${actionLabel} failed: ${reason}`,
        );
      }
    } finally {
      await this.#releaseRemoteObject(objectId);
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
      try {
        const rectRes = await this.#session.send("Runtime.callFunctionOn", {
          objectId,
          returnByValue: true,
          functionDeclaration: `function() {
            if (this.disabled || this.getAttribute?.("aria-disabled") === "true") {
              return { x: 0, y: 0, width: 0, height: 0, disabled: true, hidden: false };
            }
            const style = window.getComputedStyle(this);
            if (style && (style.visibility === "hidden" || style.display === "none")) {
              return { x: 0, y: 0, width: 0, height: 0, disabled: false, hidden: true };
            }
            if (typeof this.scrollIntoView === "function") {
              this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
            }
            const r = this.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height, disabled: false, hidden: false };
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
          if (readBoolean(rect, "hidden") === true) {
            throw new BrowserEngineError(
              "ACTION_FAILED",
              "Target element is hidden and cannot be clicked.",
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
      } finally {
        await this.#releaseRemoteObject(objectId);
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
      } catch (error: unknown) {
        // Only retry missing elements; propagate syntax / protocol / disconnect errors immediately.
        if (
          error instanceof BrowserEngineError &&
          error.code === "ACTION_FAILED"
        ) {
          return { satisfied: false, idleSince: null };
        }
        throw error;
      }
    }

    if (options.text !== undefined) {
      try {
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
      } catch (error: unknown) {
        // Retry transient execution-context errors mid-navigation.
        if (
          error instanceof BrowserEngineError &&
          error.code === "CDP_PROTOCOL_ERROR"
        ) {
          return { satisfied: false, idleSince: null };
        }
        throw error;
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
    if (actor !== "agent") {
      return;
    }
    if (this.#secretTaint) {
      throw new BrowserEngineError(
        "SECRET_TAINT_BLOCKED",
        `Tab "${this.tabId}" is under secretTaint privacy protection; agent actions are blocked.`,
      );
    }
    if (this.#controller === "human") {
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

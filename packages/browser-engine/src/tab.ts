/**
 * Single-Owner per-tab browser controller (`BrowserTab`).
 * Encapsulates CDP event ingestion (console/network ring buffers, non-blocking
 * JavaScript dialogs), EMBRACE security guardrails (`secretTaint`, URL allowlist,
 * upload `realpath` containment, header redaction), ARIA `@eN` snapshots,
 * structured `result.effects`, and ack-gated Screencast + human input forwarding.
 */

import type { CdpSession } from "./cdp-session";
import { BrowserEngineError } from "./errors";
import { readString } from "./json-guards";
import { RingBuffer } from "./ring-buffer";
import { ScreencastController } from "./screencast";
import type {
  ActionActor,
  ActionEffects,
  ActionResult,
  ClickOptions,
  ClipboardActionKind,
  ConsoleEntry,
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
  SnapshotOptions,
  SnapshotResult,
  TabInfo,
  TypeOptions,
  UploadOptions,
  Viewport,
  WaitOptions,
} from "./types";

import { TabInput } from "./tab-input";
import { TabActions, type TabActionGate } from "./tab-actions";
import {
  TabDiagnostics,
  MAX_NETWORK_BYTES,
  MAX_NETWORK_RESOURCE_BYTES,
} from "./tab-diagnostics";
import { TabNavigation } from "./tab-navigation";

const MAX_DIALOG_HISTORY = 100;
const MAX_OPENED_TAB_HISTORY = 100;

interface StoredDialogRecord extends DialogHandledRecord {
  readonly tainted: boolean;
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
  readonly #flushPendingAdoptions: (() => Promise<void>) | undefined;
  readonly #screencast: ScreencastController;

  readonly #actions: TabActions;
  readonly #input: TabInput;
  readonly #diagnostics: TabDiagnostics;
  readonly #dialogHistory = new RingBuffer<StoredDialogRecord>({
    maxItems: MAX_DIALOG_HISTORY,
  });
  readonly #openedTabHistory = new RingBuffer<string>({
    maxItems: MAX_OPENED_TAB_HISTORY,
  });
  readonly #navigation: TabNavigation;
  readonly #unsubscribers: (() => void)[] = [];
  readonly #createdAt: number;

  #actionTail: Promise<void> = Promise.resolve();
  #activeAgentActions = 0;
  #controller: ControllerMode = "idle";
  #secretTaint = false;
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
    this.#flushPendingAdoptions = init.flushPendingAdoptions;
    this.#createdAt = this.#now();
    this.#lastActivityAt = this.#createdAt;
    this.#screencast = new ScreencastController(this.#session, {
      initialViewport: init.defaultViewport,
      now: this.#now,
    });

    const interaction: TabActionGate = {
      session: this.#session,
      screencast: this.#screencast,
      assertOpen: () => {
        this.#assertOpen();
      },
      touch: () => {
        this.#touch();
      },
      isDisposed: () => this.#disposed,
      secretTaint: () => this.#secretTaint,
      releaseRemoteObject: async (id) => {
        await this.#releaseRemoteObject(id);
      },
      now: this.#now,
      assertActorAllowed: (actor) => {
        this.#assertActorAllowed(actor);
      },
      runWithEffects: async (actor, fn) => {
        const resolved = await this.#runWithEffects(actor, fn);
        return resolved;
      },
    };
    this.#input = new TabInput(interaction, init);
    this.#navigation = new TabNavigation({
      ...interaction,
      tabId: this.tabId,
      emitState: (): void => {
        this.#emitState();
      },
      resetSnapshotAndRefs: (): void => {
        this.#resetSnapshotAndRefs();
      },
      resetNetwork: (): void => {
        this.#diagnostics.resetNavigation();
      },
    });
    this.#diagnostics = new TabDiagnostics({
      ...interaction,
      emitState: (): void => {
        this.#emitState();
      },
      loadFailed: (reason): void => {
        this.#navigation.loadFailed(reason);
      },
    });
    this.#actions = new TabActions({
      ...interaction,
      allowedUploadRoots: this.#allowedUploadRoots,
      refreshPageMeta: async (): Promise<void> => {
        await this.#navigation.refreshPageMeta();
      },
      cancellableSleep: async (ms): Promise<void> => {
        await this.#navigation.cancellableSleep(ms);
      },
      url: (): string => this.#navigation.url,
      title: (): string => this.#navigation.title,
      hasInFlightRequests: (): boolean =>
        this.#diagnostics.hasInFlightRequests(),
    });
  }

  public async initialize(): Promise<void> {
    this.#bindCdpEvents();
    // Enable domains strictly on the main target session only.
    // Cross-origin iframes are never auto-attached with Runtime.enable
    // to avoid exposing CDP fingerprints to anti-bot widgets.
    await this.#navigation.enable();
    await this.#session.send("DOM.enable");
    await this.#session.send("Network.enable", {
      maxTotalBufferSize: MAX_NETWORK_BYTES,
      maxResourceBufferSize: MAX_NETWORK_RESOURCE_BYTES,
    });
    await this.#session.send("Log.enable");
    await this.#session.send("Accessibility.enable");
    await this.#session.send("Runtime.enable");

    await this.#navigation.readFrameTree();

    const viewport = this.#screencast.currentViewport();
    await this.#session.send("Emulation.setDeviceMetricsOverride", {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: viewport.dpr,
      mobile: false,
    });
    await this.#navigation.refreshPageMeta();
  }

  public info(): TabInfo {
    return {
      tabId: this.tabId,
      targetId: this.targetId,
      scope: this.scope,
      contextKey: this.contextKey,
      url: this.#navigation.url,
      title: this.#navigation.title,
      loading: this.#navigation.loading,
      canGoBack: this.#navigation.canGoBack,
      canGoForward: this.#navigation.canGoForward,
      controller: this.#controller,
      secretTaint: this.#secretTaint,
      consoleErrorCount: this.#diagnostics.errorCount(),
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
    return this.#navigation.mainFrameId();
  }
  public ownsFrame(frameId: string): boolean {
    return this.#navigation.ownsFrame(frameId);
  }

  public allowedUploadRoots(): readonly string[] {
    return [...this.#allowedUploadRoots];
  }

  public currentViewport(): Viewport {
    return this.#screencast.currentViewport();
  }

  public consoleDroppedCount(): number {
    return this.#diagnostics.consoleDroppedCount();
  }

  public networkDroppedCount(): number {
    return this.#diagnostics.networkDroppedCount();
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
    await this.#input.dispatchHumanInput(event);
  }

  public async respondToSelectPopup(
    popupId: string,
    selectedIndices: readonly number[] | null,
  ): Promise<boolean> {
    const result = await this.#input.respondToSelectPopup(
      popupId,
      selectedIndices,
    );
    return result;
  }

  public async clipboardAction(
    action: ClipboardActionKind,
    text?: string,
  ): Promise<string | undefined> {
    const result = await this.#input.clipboardAction(action, text);
    return result;
  }

  public async navigate(
    rawUrl: string,
    options: NavigateOptions = {},
  ): Promise<NavigateResult> {
    const result = await this.#navigation.navigate(rawUrl, options);
    return result;
  }

  public async back(
    options: { readonly actor?: ActionActor } = {},
  ): Promise<NavigateResult> {
    const result = await this.#navigation.back(options);
    return result;
  }

  public async forward(
    options: { readonly actor?: ActionActor } = {},
  ): Promise<NavigateResult> {
    const result = await this.#navigation.forward(options);
    return result;
  }

  public async reload(options: ReloadOptions = {}): Promise<NavigateResult> {
    const result = await this.#navigation.reload(options);
    return result;
  }

  public async stop(
    options: { readonly actor?: ActionActor } = {},
  ): Promise<ActionResult> {
    const result = await this.#navigation.stop(options);
    return result;
  }

  public async snapshot(
    options: SnapshotOptions = {},
  ): Promise<SnapshotResult> {
    const result = await this.#actions.snapshot(options);
    return result;
  }

  public async screenshot(
    options: ScreenshotOptions = {},
  ): Promise<ScreenshotResult> {
    const result = await this.#actions.screenshot(options);
    return result;
  }

  public console(options: ConsoleOptions = {}): readonly ConsoleEntry[] {
    return this.#diagnostics.console(options);
  }

  public async network(
    options: NetworkOptions = {},
  ): Promise<readonly NetworkEntry[]> {
    const result = await this.#diagnostics.network(options);
    return result;
  }

  public async networkBody(
    requestId: string,
  ): Promise<{ readonly body: string; readonly base64Encoded: boolean }> {
    const result = await this.#diagnostics.networkBody(requestId);
    return result;
  }

  public async click(
    target: ElementTarget,
    options: ClickOptions = {},
  ): Promise<ActionResult> {
    const result = await this.#actions.click(target, options);
    return result;
  }

  public async fill(
    target: Exclude<ElementTarget, { readonly x: number; readonly y: number }>,
    value: string,
    options: FillOptions = {},
  ): Promise<ActionResult> {
    const result = await this.#actions.fill(target, value, options);
    return result;
  }

  public async type(
    target:
      | Exclude<ElementTarget, { readonly x: number; readonly y: number }>
      | undefined,
    text: string,
    options: TypeOptions = {},
  ): Promise<ActionResult> {
    const result = await this.#actions.type(target, text, options);
    return result;
  }

  public async press(
    key: string,
    options: PressOptions = {},
  ): Promise<ActionResult> {
    const result = await this.#actions.press(key, options);
    return result;
  }

  public async select(
    target: Exclude<ElementTarget, { readonly x: number; readonly y: number }>,
    values: string | readonly string[],
    options: SelectOptions = {},
  ): Promise<ActionResult> {
    const result = await this.#actions.select(target, values, options);
    return result;
  }

  public async scroll(options: ScrollOptions = {}): Promise<ActionResult> {
    const result = await this.#actions.scroll(options);
    return result;
  }

  public async upload(
    target: Exclude<ElementTarget, { readonly x: number; readonly y: number }>,
    paths: readonly string[],
    options: UploadOptions = {},
  ): Promise<ActionResult> {
    const result = await this.#actions.upload(target, paths, options);
    return result;
  }

  public async wait(options: WaitOptions): Promise<ActionResult> {
    const result = await this.#actions.wait(options);
    return result;
  }

  public async evaluate(
    expression: string,
    options: EvaluateOptions = {},
  ): Promise<EvaluateResult> {
    const result = await this.#actions.evaluate(expression, options);
    return result;
  }

  public dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#navigation.dispose();
    this.#screencast.dispose();
    for (const unsub of this.#unsubscribers) {
      unsub();
    }
    this.#unsubscribers.length = 0;
    this.#diagnostics.dispose();
    this.#resetSnapshotAndRefs();
    this.#session.dispose();
  }

  #resetSnapshotAndRefs(): void {
    this.#actions.reset();
    this.#input.reset();
  }

  #bindCdpEvents(): void {
    // Non-blocking JavaScript dialog handler: runs out-of-band via `sendBypass`
    // so alert/confirm/prompt/beforeunload never deadlocks the serialized command queue.
    this.#unsubscribers.push(
      this.#session.onEvent("Page.javascriptDialogOpening", (params) => {
        const type = normalizeDialogType(readString(params, "type"));
        const message = readString(params, "message") ?? "";
        const url = readString(params, "url") ?? this.#navigation.url;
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

    this.#navigation.bind();
    this.#diagnostics.bind();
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

      const urlBefore = this.#navigation.url;
      const consoleSeqBefore = this.#diagnostics.consoleSequence();
      const dialogSeqBefore = this.#dialogHistory.currentSeq();
      const openedSeqBefore = this.#openedTabHistory.currentSeq();
      this.#navigation.resetLoadError();

      try {
        const payload = await fn();
        if (this.#flushPendingAdoptions !== undefined) {
          await this.#flushPendingAdoptions();
        }
        this.#assertOpen();

        const newConsoleErrors =
          this.#diagnostics.errorsSince(consoleSeqBefore);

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
          urlChanged: this.#navigation.url !== urlBefore,
          url: this.#navigation.url,
          title: this.#navigation.title,
          newConsoleErrors,
          loadError: this.#navigation.loadError,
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

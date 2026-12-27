/** Page/frame state, history navigation and cancellable document-load waiters. */
import { BrowserEngineError } from "./errors";
import {
  isRecord,
  readArray,
  readNumber,
  readRecord,
  readString,
} from "./json-guards";
import { clampWaitTimeoutMs, validateNavigationUrl } from "./security";
import type {
  ActionActor,
  ActionResult,
  NavigateOptions,
  NavigateResult,
  ReloadOptions,
} from "./types";

import type { TabActionGate } from "./tab-actions";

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

interface NavigationAccess extends TabActionGate {
  readonly tabId: string;
  emitState(): void;
  resetSnapshotAndRefs(): void;
  resetNetwork(): void;
}

export class TabNavigation {
  readonly #access: NavigationAccess;
  readonly #frameIds = new Set<string>();
  readonly #unsubscribers: (() => void)[] = [];
  readonly #activeWaitCancels = new Set<() => void>();
  readonly #activeLoadCancels = new Set<() => void>();
  #currentActionLoadError: string | null = null;
  #mainFrameId: string | undefined = undefined;
  #url = "about:blank";
  #title = "";
  #loading = false;
  #lifecycleEvents = false;
  #canGoBack = false;
  #canGoForward = false;

  constructor(access: NavigationAccess) {
    this.#access = access;
  }

  get url(): string {
    return this.#url;
  }
  get title(): string {
    return this.#title;
  }
  get loading(): boolean {
    return this.#loading;
  }
  get canGoBack(): boolean {
    return this.#canGoBack;
  }
  get canGoForward(): boolean {
    return this.#canGoForward;
  }
  get loadError(): string | null {
    return this.#currentActionLoadError;
  }

  resetLoadError(): void {
    this.#currentActionLoadError = null;
  }
  loadFailed(reason: string): void {
    this.#currentActionLoadError ??= reason;
  }

  async enable(): Promise<void> {
    await this.#access.session.send("Page.enable");
    try {
      await this.#access.session.send("Page.setLifecycleEventsEnabled", {
        enabled: true,
      });
      this.#lifecycleEvents = true;
    } catch {
      // Older targets only provide the unscoped load events.
    }
  }

  async readFrameTree(): Promise<void> {
    try {
      const frameTree = await this.#access.session.send("Page.getFrameTree");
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
  }

  public mainFrameId(): string | undefined {
    return this.#mainFrameId;
  }

  public ownsFrame(frameId: string): boolean {
    return this.#mainFrameId === frameId || this.#frameIds.has(frameId);
  }

  public async navigate(
    rawUrl: string,
    options: NavigateOptions = {},
  ): Promise<NavigateResult> {
    this.#access.assertOpen();
    const actor = options.actor ?? "agent";
    this.#access.assertActorAllowed(actor);
    const safeUrl = validateNavigationUrl(rawUrl);

    const result = await this.#access.runWithEffects(actor, async () => {
      const timeoutMs = clampWaitTimeoutMs(options.timeoutMs ?? 20_000);
      this.#loading = true;
      this.#access.emitState();

      const loadWaiter = this.#waitForLoadEvent(
        timeoutMs,
        this.#mainFrameId,
        true,
      );
      try {
        const navResult = await this.#access.session.send("Page.navigate", {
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

      await this.refreshPageMeta();
      if (
        this.#currentActionLoadError === null &&
        this.#url === "about:blank" &&
        safeUrl !== "about:blank"
      ) {
        this.#url = safeUrl;
      }
      this.#access.resetSnapshotAndRefs();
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
    this.#access.assertOpen();
    const actor = options.actor ?? "agent";
    this.#access.assertActorAllowed(actor);
    const result = await this.#access.runWithEffects(actor, async () => {
      const timeoutMs = clampWaitTimeoutMs(options.timeoutMs ?? 20_000);
      this.#loading = true;
      this.#access.emitState();

      const waiter = this.#waitForLoadEvent(timeoutMs, this.#mainFrameId);
      try {
        await this.#access.session.send("Page.reload", {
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
      await this.refreshPageMeta();
      this.#access.resetSnapshotAndRefs();
      return { url: this.#url, title: this.#title };
    });
    return result;
  }

  public async stop(
    options: { readonly actor?: ActionActor } = {},
  ): Promise<ActionResult> {
    this.#access.assertOpen();
    const actor = options.actor ?? "agent";
    this.#access.assertActorAllowed(actor);
    this.#access.touch();

    const urlBefore = this.#url;
    await this.#access.session.sendBypass("Page.stopLoading");
    const loadCancels = [...this.#activeLoadCancels];
    this.#activeLoadCancels.clear();
    for (const cancel of loadCancels) {
      cancel();
    }
    this.#loading = false;
    await this.#refreshPageMetaBypass();
    this.#access.touch();
    if (!this.#access.isDisposed()) {
      this.#access.emitState();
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

  async #navigateHistoryDelta(
    delta: -1 | 1,
    actor: ActionActor,
  ): Promise<NavigateResult> {
    this.#access.assertOpen();
    this.#access.assertActorAllowed(actor);
    const result = await this.#access.runWithEffects(actor, async () => {
      const history = await this.#access.session.send(
        "Page.getNavigationHistory",
      );
      const currentIndex = readNumber(history, "currentIndex") ?? 0;
      const entries = readArray(history, "entries") ?? [];
      const targetIndex = currentIndex + delta;
      if (targetIndex < 0 || targetIndex >= entries.length) {
        await this.refreshPageMeta();
        return { url: this.#url, title: this.#title };
      }
      const targetEntry = entries[targetIndex];
      if (!isRecord(targetEntry)) {
        await this.refreshPageMeta();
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
          await this.#access.session.send("Page.navigateToHistoryEntry", {
            entryId,
          });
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
      await this.refreshPageMeta();
      this.#access.resetSnapshotAndRefs();
      return { url: this.#url, title: this.#title };
    });
    return result;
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

  bind(): void {
    this.#unsubscribers.push(
      this.#access.session.onEvent("Page.frameAttached", (params) => {
        const frameId = readString(params, "frameId");
        if (frameId !== undefined) {
          this.#frameIds.add(frameId);
        }
      }),
    );

    this.#unsubscribers.push(
      this.#access.session.onEvent("Page.frameDetached", (params) => {
        const frameId = readString(params, "frameId");
        if (frameId !== undefined && frameId !== this.#mainFrameId) {
          this.#frameIds.delete(frameId);
        }
      }),
    );

    this.#unsubscribers.push(
      this.#access.session.onEvent("Page.frameNavigated", (params) => {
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
          this.#access.screencast.onNavigation();
          this.#access.resetNetwork();
          this.#access.resetSnapshotAndRefs();
          this.#access.emitState();
        }
      }),
    );

    this.#unsubscribers.push(
      this.#access.session.onEvent("Page.navigatedWithinDocument", (params) => {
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
          this.#access.emitState();
        }
      }),
    );

    this.#unsubscribers.push(
      this.#access.session.onEvent("Page.loadEventFired", () => {
        if (this.#activeLoadCancels.size > 0) {
          return;
        }
        this.#loading = false;
        this.#access.emitState();
      }),
    );
  }

  async refreshPageMeta(): Promise<void> {
    if (this.#access.isDisposed() || this.#access.session.isClosed()) {
      return;
    }
    try {
      const history = await this.#access.session.send(
        "Page.getNavigationHistory",
      );
      this.#applyNavigationHistory(history);
    } catch {
      // Fall back to existing state if session is mid-navigation
    }
  }

  async #refreshPageMetaBypass(): Promise<void> {
    if (this.#access.isDisposed() || this.#access.session.isClosed()) {
      return;
    }
    try {
      const history = await this.#access.session.sendBypass(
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
      unsubLifecycle = this.#access.session.onEvent(
        "Page.lifecycleEvent",
        (params) => {
          const loaderId = readString(params, "loaderId");
          if (loaderId !== undefined && params.name === "load") {
            loaded(readString(params, "frameId"), loaderId);
          }
        },
      );
    }
    unsubLoad = this.#access.session.onEvent("Page.loadEventFired", () => {
      loaded();
    });
    const frameLoaded = (params: Readonly<Record<string, unknown>>): void => {
      const frameId = readString(params, "frameId");
      if (frameId !== undefined && frameId === expectedFrameId) {
        loaded(frameId);
      }
    };
    unsubStop = this.#access.session.onEvent(
      "Page.frameStoppedLoading",
      frameLoaded,
    );
    unsubSameDoc = this.#access.session.onEvent(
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

  async cancellableSleep(ms: number): Promise<void> {
    if (this.#access.isDisposed() || this.#access.session.isClosed()) {
      throw new BrowserEngineError(
        "CDP_DISCONNECTED",
        `Tab "${this.#access.tabId}" closed while sleeping.`,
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
          `Tab "${this.#access.tabId}" closed while waiting.`,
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

  dispose(): void {
    this.#activeLoadCancels.clear();
    const cancels = [...this.#activeWaitCancels];
    this.#activeWaitCancels.clear();
    for (const cancel of cancels) {
      cancel();
    }
    for (const unsub of this.#unsubscribers) {
      unsub();
    }
    this.#unsubscribers.length = 0;
  }
}

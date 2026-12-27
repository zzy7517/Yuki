/**
 * Interactive embedded browser tab mounted inside `CenterTabBody`.
 *
 * Invariants:
 * - Waits for `playerReady() && !playerFailed()` before calling `browserAttach` (single attach
 *   with measured viewport, zero initial frame buffering, auto-detach on player failure).
 * - Fresh `viewerId` per attach session; expired in-flight `attach` replies immediately issue a
 *   compensating `browserDetach` so rapid tab switches never leak or kill newer streams.
 * - Serializes all `browserInput` calls (including async `Clipboard.readText()` paste) so
 *   `mouseUp`/`keyUp`/`Enter` never overtake `mouseDown`/`keyDown`/`paste`.
 * - Keeps `<WebView>` mounted across brief reconnect blips (`!host.disconnected()`) while still
 *   re-attaching the stream whenever the underlying socket/Wire reopens.
 */
import {
  BROWSER_DEFAULT_PROFILE,
  BROWSER_DEFAULT_VIEWPORT,
  BROWSER_MAX_FRAME_BYTES,
  browserEventTarget,
  fitsBrowserFrameData,
  isValidBrowserProfileName,
  type BrowserBackendMode,
  type BrowserControlAction,
  type BrowserInputEvent,
  type BrowserNavigateAction,
  type BrowserNodeView,
  type BrowserProfileSpec,
  type BrowserTabState,
  type BrowserViewport,
  type WorkspaceBrowserDialogEvent,
  type WorkspaceBrowserDownloadEvent,
  type WorkspaceBrowserSelectPopupEvent,
} from "@yuki/client-contracts";
import { WireError, type Wire } from "@yuki/client-transport";
import {
  cleanup,
  Clipboard,
  colorScheme,
  computed,
  context,
  effect,
  signal,
  untracked,
  View,
  WebView,
  type WebViewRef,
  type InputRef,
  type JSX,
} from "nsh";

import { EmptyState } from "../../components/empty-state";

import { uiText } from "../../i18n";
import { AttachmentFiles } from "../../services/attachment-files";
import { follow, useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";
import { logProblem } from "../../services/problem-text";
import { FieldDialog, colors, grow, Label, radius, space } from "../../ui";
import {
  BrowserConsoleDialog,
  BrowserDialogBar,
  BrowserDownloadBar,
  BrowserEndedOverlay,
  BrowserSelectPopup,
} from "./browser-overlays";
import { browserPlayerDocument } from "./browser-player-document";
import { rememberBrowserProfile } from "./browser-profiles";
import {
  browserProblem,
  isExternalOpenableUrl,
  isWorkspaceBrowserClosedEvent,
  isWorkspaceBrowserDialogEvent,
  isWorkspaceBrowserDownloadEvent,
  isWorkspaceBrowserFrameEvent,
  isWorkspaceBrowserSelectPopupEvent,
  isWorkspaceBrowserStateEvent,
  normalizeBrowserUrl,
  parseBrowserPlayerMessage,
  sameBrowserViewport,
  type BrowserEnded,
} from "./browser-session";
import { BrowserToolbar } from "./browser-toolbar";
import type {
  CenterBrowserTab,
  CenterTabsController,
} from "./center-tabs-state";

export interface BrowserPlayerDriver {
  mount(options: {
    browserId: string;
    token: string;
    onMessage: (raw: string) => void;
  }): {
    postMessage: (raw: string) => void;
    dispose: () => void;
  };
}

/** Optional test-only driver for headless `nsh test` where `<WebView>` HTML does not execute JS. */
export const BrowserPlayerDriverContext = context<
  BrowserPlayerDriver | undefined
>(undefined);

function randomHexToken(bytes = 16): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function CenterBrowserTabView(props: {
  tab: CenterBrowserTab;
  controller: CenterTabsController;
  active: () => boolean;
}): JSX.Element {
  const host = useHost();
  const attachmentFiles = AttachmentFiles();
  const playerDriver = BrowserPlayerDriverContext();
  const c = colors();
  const { browserId } = props.tab;
  const targetName = browserEventTarget(browserId);
  const bridgeToken = randomHexToken(16);
  const playerHtml = browserPlayerDocument(bridgeToken);

  const addressDraft = signal(props.tab.initialState.url);
  const addressFocused = signal(false);
  const addressError = signal("");
  const problem = signal("");
  const ended = signal<BrowserEnded | undefined>();
  const reopening = signal(false);
  const controlling = signal(false);
  const consoleOpen = signal(false);
  const navigating = signal(false);
  const hasFrame = signal(false);
  const playerReady = signal(false);
  const playerFailed = signal(false);
  const playerAttempt = signal(0);
  const pendingDialog = signal<WorkspaceBrowserDialogEvent | undefined>();
  const dialogPrompt = signal("");
  const pendingSelectPopup = signal<
    WorkspaceBrowserSelectPopupEvent | undefined
  >();
  const multiSelectIndices = signal<readonly number[]>([]);
  const downloads = signal<readonly WorkspaceBrowserDownloadEvent[]>([]);
  const newProfileOpen = signal(false);
  const newProfileDraft = signal("");
  const newProfileError = signal("");
  const openingBrowser = signal(false);
  const readyNodes = signal<readonly BrowserNodeView[]>([]);

  if (
    props.tab.profile.kind === "named" &&
    props.tab.profile.name !== BROWSER_DEFAULT_PROFILE
  ) {
    rememberBrowserProfile(props.tab.profile.name);
  }

  let addressInput: InputRef | undefined;
  let webView: WebViewRef | undefined;
  let playerHandle:
    | { postMessage: (raw: string) => void; dispose: () => void }
    | undefined;
  let disposed = false;
  const isDisposed = (): boolean => disposed;
  let currentViewerId: string | undefined;
  let lastFrameViewerId: string | undefined;
  let attachSeq = 0;
  let lastSeq = 0;
  let maxFrameBytes = BROWSER_MAX_FRAME_BYTES;
  let viewport: BrowserViewport =
    props.tab.initialState.viewport ?? BROWSER_DEFAULT_VIEWPORT;
  let themeSent = "";
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let inputQueue: Promise<void> = Promise.resolve();

  // Single source of truth: prefer fresher `host.section` snapshot, fall back to controller state.
  const sectionState = (): BrowserTabState | undefined =>
    host.section<BrowserTabState>(targetName, "state");
  const tabState = (): BrowserTabState => {
    const live = props.controller.browserState(props.tab.id);
    const sec = sectionState();
    return sec && (!live || sec.updatedAt >= live.updatedAt)
      ? sec
      : (live ?? props.tab.initialState);
  };
  const applyState = (next: BrowserTabState): void => {
    props.controller.setBrowserState(props.tab.id, next);
  };

  effect(() => {
    const state = tabState();
    if (!untracked(addressFocused)) {
      addressDraft.set(state.url);
    }
    const sec = sectionState();
    if (sec) {
      const cur = untracked(() => props.controller.browserState(props.tab.id));
      if (!cur || sec.updatedAt > cur.updatedAt) {
        applyState(sec);
      }
    }
  });

  effect(() => {
    if (!props.active() || ended() || tabState().secretTaint) {
      consoleOpen.set(false);
    }
  });

  const viewOnline = (): boolean => !host.disconnected() && !host.paused();
  const streamOnline = (): boolean => host.state().status === "open";
  const supported = (): boolean => host.can("taskWorkspace.browserAttach");
  const canNavigate = (): boolean =>
    streamOnline() &&
    supported() &&
    host.can("taskWorkspace.browserNavigate") &&
    ended() === undefined;
  const canControl = (): boolean =>
    streamOnline() &&
    supported() &&
    host.can("taskWorkspace.browserControl") &&
    ended() === undefined &&
    !controlling();

  // Discover nodes independently of the player. A failed canvas must not
  // prevent switching nodes. Read the registry without probing every SSH host.
  const canListNodes = computed(
    () =>
      props.active() &&
      streamOnline() &&
      host.can("taskWorkspace.browserOpen") &&
      host.can("taskWorkspace.browserNodes"),
  );
  effect(() => {
    readyNodes.set([]);
    if (!canListNodes()) {
      return;
    }
    host.subscriptionWire();
    let stale = false;
    void untracked(() =>
      host.call("taskWorkspace", "browserNodes", props.tab.target),
    )
      .then(({ nodes }) => {
        if (!stale) {
          readyNodes.set(nodes.filter((node) => node.status === "ready"));
        }
      })
      .catch(() => {
        // A host without discovery still shows the current node.
      });
    cleanup((): void => {
      stale = true;
    });
  });

  const blockingState = () => {
    if (!supported()) {
      return {
        status: "empty" as const,
        title: uiText("browserUnsupported"),
        description: uiText("browserUnsupportedDetail"),
      };
    }
    if (!viewOnline()) {
      return {
        status: "empty" as const,
        title: uiText("browserOffline"),
        description: uiText("browserOfflineDetail"),
      };
    }
    const err = problem();
    if (err) {
      return {
        status: "error" as const,
        title: uiText("browserFailed"),
        description: err,
        retry: (): void => {
          problem.set("");
        },
      };
    }
    return undefined;
  };

  const postToPlayer = (message: object): void => {
    const raw = JSON.stringify({ token: bridgeToken, message });
    if (playerHandle) {
      playerHandle.postMessage(raw);
      return;
    }
    webView?.postMessage(raw);
  };

  function focusPlayer(): void {
    if (
      disposed ||
      !props.active() ||
      !playerReady() ||
      consoleOpen() ||
      newProfileOpen() ||
      pendingDialog() ||
      pendingSelectPopup()
    ) {
      return;
    }
    if (addressFocused()) {
      addressInput?.blur();
    }
    webView?.focus();
    postToPlayer({ kind: "focus" });
  }

  function syncPlayerTheme(): void {
    if (!untracked(playerReady)) {
      return;
    }
    const mode = colorScheme() === "dark" ? "dark" : "light";
    const background = c().canvas;
    const key = `${mode}:${background}`;
    if (key === themeSent) {
      return;
    }
    themeSent = key;
    postToPlayer({ kind: "theme", mode, background });
  }

  function sendDetach(viewerId: string): void {
    if (
      !untracked(streamOnline) ||
      !untracked(() => host.can("taskWorkspace.browserDetach"))
    ) {
      return;
    }
    void host
      .call("taskWorkspace", "browserDetach", {
        ...props.tab.target,
        browserId,
        viewerId,
      })
      .catch(() => {});
  }

  function ackFrame(seq: number, viewerId: string): void {
    if (
      disposed ||
      viewerId !== currentViewerId ||
      !untracked(streamOnline) ||
      !untracked(() => host.can("taskWorkspace.browserFrameAck"))
    ) {
      return;
    }
    void host
      .call("taskWorkspace", "browserFrameAck", {
        ...props.tab.target,
        browserId,
        viewerId,
        seq,
      })
      .catch(() => {});
  }

  function detach(notifyHost: boolean): void {
    const prev = currentViewerId;
    if (prev === undefined || prev === "") {
      return;
    }
    currentViewerId = undefined;
    lastFrameViewerId = undefined;
    attachSeq += 1;
    pendingSelectPopup.set(undefined);
    if (notifyHost) {
      sendDetach(prev);
    }
  }

  function attach(nextViewport?: BrowserViewport): void {
    if (
      disposed ||
      !untracked(streamOnline) ||
      !untracked(supported) ||
      untracked(ended) !== undefined ||
      !untracked(props.active) ||
      !untracked(playerReady) ||
      untracked(playerFailed)
    ) {
      return;
    }
    const isFresh = currentViewerId === undefined;
    const mineViewerId = currentViewerId ?? `viewer-${randomHexToken(8)}`;
    currentViewerId = mineViewerId;
    if (isFresh) {
      lastSeq = 0;
      lastFrameViewerId = undefined;
    }
    viewport = nextViewport ?? viewport;
    const mine = ++attachSeq;
    problem.set("");
    void host
      .call("taskWorkspace", "browserAttach", {
        ...props.tab.target,
        browserId,
        viewerId: mineViewerId,
        viewport,
      })
      .then((reply) => {
        if (disposed || currentViewerId !== mineViewerId) {
          if (reply.browser.open) {
            sendDetach(mineViewerId);
          }
          return;
        }
        if (mine !== attachSeq) {
          return;
        }
        maxFrameBytes = Math.min(BROWSER_MAX_FRAME_BYTES, reply.maxFrameBytes);
        lastSeq = Math.max(lastSeq, reply.lastSeq);
        applyState(reply.browser);
        if (!reply.browser.open) {
          currentViewerId = undefined;
          ended.set({ reason: "gone" });
        }
      })
      .catch((error: unknown) => {
        if (
          disposed ||
          currentViewerId !== mineViewerId ||
          mine !== attachSeq
        ) {
          return;
        }
        currentViewerId = undefined;
        if (
          error instanceof WireError &&
          error.problem?.code === "unknown_browser"
        ) {
          ended.set({ reason: "gone" });
          return;
        }
        logProblem(error);
        problem.set(browserProblem(error));
      });
  }

  // Register wire event listener before subscribing via `follow`.
  effect(() =>
    host.onEvent(targetName, (event) => {
      if (disposed) {
        return;
      }
      if (event.name === "frame") {
        if (!isWorkspaceBrowserFrameEvent(event.data)) {
          return;
        }
        const activeViewer = currentViewerId;
        if (
          event.data.browserId !== browserId ||
          activeViewer === undefined ||
          activeViewer === "" ||
          event.data.viewerId !== activeViewer ||
          !untracked(props.active) ||
          !untracked(playerReady) ||
          event.data.seq <= lastSeq
        ) {
          return;
        }
        lastSeq = event.data.seq;
        if (!fitsBrowserFrameData(event.data.jpegBase64, maxFrameBytes)) {
          ackFrame(event.data.seq, activeViewer);
          return;
        }
        hasFrame.set(true);
        lastFrameViewerId = activeViewer;
        postToPlayer({
          kind: "frame",
          seq: event.data.seq,
          jpegBase64: event.data.jpegBase64,
          width: event.data.width,
          height: event.data.height,
          ...(event.data.cursor !== undefined
            ? { cursor: event.data.cursor }
            : {}),
        });
      } else if (event.name === "state") {
        if (
          isWorkspaceBrowserStateEvent(event.data) &&
          event.data.state.browserId === browserId
        ) {
          applyState(event.data.state);
        }
      } else if (event.name === "dialog") {
        if (
          !isWorkspaceBrowserDialogEvent(event.data) ||
          event.data.browserId !== browserId ||
          event.data.autoHandled === true
        ) {
          return;
        }
        dialogPrompt.set(event.data.defaultPrompt ?? "");
        pendingDialog.set(event.data);
      } else if (event.name === "selectPopup") {
        if (
          !isWorkspaceBrowserSelectPopupEvent(event.data) ||
          event.data.browserId !== browserId
        ) {
          return;
        }
        pendingSelectPopup.set(event.data);
        multiSelectIndices.set(
          event.data.options
            .filter((o) => o.selected === true)
            .map((o) => o.index),
        );
      } else if (event.name === "download") {
        if (
          !isWorkspaceBrowserDownloadEvent(event.data) ||
          event.data.browserId !== browserId
        ) {
          return;
        }
        const incoming = event.data;
        downloads.update((list) => {
          const idx = list.findIndex(
            (i) => i.downloadId === incoming.downloadId,
          );
          return idx >= 0
            ? list.map((item, i) => (i === idx ? incoming : item))
            : [incoming, ...list].slice(0, 6);
        });
      } else if (event.name === "closed") {
        if (
          !isWorkspaceBrowserClosedEvent(event.data) ||
          event.data.browserId !== browserId
        ) {
          return;
        }
        detach(false);
        pendingDialog.set(undefined);
        ended.set({
          reason: event.data.reason,
          ...(event.data.message !== undefined
            ? { message: event.data.message }
            : {}),
        });
      }
    }),
  );

  follow(() => targetName);

  // Attach only once the canvas player is ready and healthy; detach when hidden, offline,
  // failed, or ended, and re-attach automatically if the underlying Wire rotates.
  let focusOnActivation = true;
  let wasWantingStream = false;
  let attachedWire: Wire | undefined;
  effect(() => {
    if (!props.active()) {
      focusOnActivation = true;
    }
    const isOnline = streamOnline();
    const currentWire = host.subscriptionWire();
    const wantStream =
      isOnline &&
      supported() &&
      props.active() &&
      ended() === undefined &&
      playerReady() &&
      !playerFailed() &&
      problem() === "";
    if (wantStream && (!wasWantingStream || attachedWire !== currentWire)) {
      if (wasWantingStream && attachedWire !== currentWire) {
        untracked(() => {
          detach(false);
        });
      }
      attachedWire = currentWire;
      untracked(() => {
        attach();
        if (focusOnActivation && !addressFocused()) {
          focusPlayer();
        }
        focusOnActivation = false;
      });
    } else if (!wantStream && wasWantingStream) {
      attachedWire = undefined;
      untracked(() => {
        detach(isOnline);
      });
    }
    wasWantingStream = wantStream;
  });

  // Track WebView mount lifecycle so startup timeouts run only while a canvas exists.
  let wasPlayerMounted = false;
  let mountedAttempt = -1;
  effect(() => {
    const attempt = playerAttempt();
    const mounted =
      blockingState() === undefined && !playerFailed() && ended() === undefined;
    if (!mounted && wasPlayerMounted) {
      clearTimeout(startupTimer);
      startupTimer = undefined;
      playerHandle?.dispose();
      playerHandle = undefined;
      webView = undefined;
      themeSent = "";
      playerReady.set(false);
      hasFrame.set(false);
      mountedAttempt = -1;
    } else if (mounted) {
      if (playerDriver && (!wasPlayerMounted || mountedAttempt !== attempt)) {
        playerHandle?.dispose();
        playerHandle = playerDriver.mount({
          browserId,
          token: bridgeToken,
          onMessage: (data) => {
            handlePlayerMessage({ data });
          },
        });
      }
      mountedAttempt = attempt;
      if (!untracked(playerReady)) {
        clearTimeout(startupTimer);
        startupTimer = setTimeout(() => {
          startupTimer = undefined;
          if (!disposed && !untracked(playerReady)) {
            playerFailed.set(true);
          }
        }, 10_000);
      }
    }
    wasPlayerMounted = mounted;
  });

  effect(() => {
    if (!playerReady()) {
      return;
    }
    void colorScheme();
    void c().canvas;
    untracked(syncPlayerTheme);
  });

  async function sendNavigation(action: BrowserNavigateAction): Promise<void> {
    if (!canNavigate()) {
      return;
    }
    const viewer = currentViewerId;
    const sameDraft = (): boolean =>
      action.kind === "url" &&
      viewer === currentViewerId &&
      addressDraft() === action.url;
    navigating.set(true);
    addressError.set("");
    problem.set("");
    try {
      const reply = await host.call("taskWorkspace", "browserNavigate", {
        ...props.tab.target,
        browserId,
        action,
      });
      if (disposed) {
        return;
      }
      applyState(reply.state);
      if (sameDraft() && addressFocused()) {
        focusPlayer();
      }
    } catch (error) {
      logProblem(error);
      if (disposed) {
        return;
      }
      if (sameDraft()) {
        addressError.set(browserProblem(error));
      } else if (action.kind !== "url") {
        props.controller.banner.set(browserProblem(error));
      }
    } finally {
      if (!disposed) {
        navigating.set(false);
      }
    }
  }

  function submitAddress(): void {
    if (!canNavigate()) {
      return;
    }
    const normalized = normalizeBrowserUrl(addressDraft());
    if (normalized === null || normalized === "") {
      addressError.set(uiText("browserAddressInvalid"));
      return;
    }
    addressDraft.set(normalized);
    void sendNavigation({ kind: "url", url: normalized });
  }

  async function sendControl(action: BrowserControlAction): Promise<void> {
    if (!canControl()) {
      return;
    }
    const viewer = currentViewerId;
    controlling.set(true);
    try {
      const reply = await host.call("taskWorkspace", "browserControl", {
        ...props.tab.target,
        browserId,
        action,
      });
      if (disposed) {
        return;
      }
      applyState(reply.state);
      if (
        viewer === currentViewerId &&
        action.kind !== "release" &&
        !addressFocused()
      ) {
        focusPlayer();
      }
    } catch (error) {
      logProblem(error);
      props.controller.banner.set(browserProblem(error));
    } finally {
      if (!disposed) {
        controlling.set(false);
      }
    }
  }

  function sendInput(event: BrowserInputEvent): Promise<void> {
    const queued = inputQueue.then(async () => {
      if (
        disposed ||
        !untracked(streamOnline) ||
        !untracked(supported) ||
        untracked(ended) !== undefined ||
        !untracked(() => host.can("taskWorkspace.browserInput"))
      ) {
        return;
      }
      let outbound = event;
      if (
        outbound.kind === "clipboard" &&
        outbound.action === "paste" &&
        (outbound.text === undefined || outbound.text === "")
      ) {
        try {
          if (await Clipboard.hasText()) {
            const text = await Clipboard.readText();
            if (text) {
              outbound = { kind: "clipboard", action: "paste", text };
            }
          }
        } catch {}
      }
      try {
        const result = await host.call("taskWorkspace", "browserInput", {
          ...props.tab.target,
          browserId,
          event: outbound,
        });
        if (
          outbound.kind === "clipboard" &&
          (outbound.action === "copy" || outbound.action === "cut") &&
          typeof result.clipboardText === "string" &&
          result.clipboardText.length > 0
        ) {
          void Clipboard.writeText(result.clipboardText).catch(() => {});
        }
      } catch (error) {
        logProblem(error);
        if (
          !isDisposed() &&
          (event.kind !== "mouse" || event.action === "down")
        ) {
          props.controller.banner.set(browserProblem(error));
        }
      }
    });
    inputQueue = queued.catch(() => {});
    return queued;
  }

  const canOpenBrowser = (): boolean =>
    streamOnline() &&
    !openingBrowser() &&
    host.can("taskWorkspace.browserOpen");

  async function openBrowser(
    profile: BrowserProfileSpec,
    node?: string,
  ): Promise<void> {
    const { tab, controller } = props;
    if (!canOpenBrowser() || node === tab.nodeId) {
      return;
    }
    const origin = hostIdentity(host.address());
    openingBrowser.set(true);
    const state = tabState();
    try {
      const { browser } = await host.call("taskWorkspace", "browserOpen", {
        ...tab.target,
        // A different node chooses its own backend mode.
        ...(node !== undefined && node !== ""
          ? { node }
          : { node: tab.nodeId, mode: tab.mode }),
        profile,
        viewport,
        ...(!state.secretTaint && isExternalOpenableUrl(state.url)
          ? { url: state.url }
          : {}),
      });
      if (hostIdentity(host.address()) !== origin) {
        return;
      }
      if (disposed || !props.active()) {
        if (host.can("taskWorkspace.browserClose")) {
          await host.call("taskWorkspace", "browserClose", {
            ...tab.target,
            browserId: browser.browserId,
          });
        }
        return;
      }
      controller.openBrowser({ target: tab.target, browser });
    } catch (error) {
      logProblem(error);
      if (!disposed && hostIdentity(host.address()) === origin) {
        controller.banner.set(browserProblem(error));
      }
    } finally {
      if (!disposed) {
        openingBrowser.set(false);
      }
    }
  }

  function handlePlayerMessage({ data }: { data: string }): void {
    if (disposed) {
      return;
    }
    const message = parseBrowserPlayerMessage(data, bridgeToken);
    if (!message) {
      return;
    }
    if (message.kind === "ready") {
      clearTimeout(startupTimer);
      startupTimer = undefined;
      viewport = message.viewport;
      playerFailed.set(false);
      playerReady.set(true);
      themeSent = "";
      syncPlayerTheme();
    } else if (message.kind === "ack") {
      if (
        lastFrameViewerId !== undefined &&
        lastFrameViewerId !== "" &&
        lastFrameViewerId === currentViewerId
      ) {
        ackFrame(message.seq, lastFrameViewerId);
      }
    } else if (message.kind === "resize") {
      if (!sameBrowserViewport(viewport, message.viewport)) {
        viewport = message.viewport;
        if (currentViewerId !== undefined && currentViewerId !== "") {
          attach(viewport);
        }
      }
    } else if (message.kind === "input") {
      const release =
        (message.event.kind === "key" || message.event.kind === "mouse") &&
        message.event.action === "up";
      if (
        !release &&
        (!props.active() ||
          currentViewerId === undefined ||
          currentViewerId === "")
      ) {
        return;
      }
      if (message.event.kind === "mouse" && message.event.action === "down") {
        focusPlayer();
      }
      void sendInput(message.event);
    }
  }

  async function resolveReopenNode(): Promise<{
    node?: string;
    mode?: BrowserBackendMode;
  }> {
    if (untracked(ended)?.reason !== "node_disconnected") {
      return { node: props.tab.nodeId, mode: props.tab.mode };
    }
    if (host.can("taskWorkspace.browserNodes")) {
      try {
        const { nodes, defaultNodeId } = await host.call(
          "taskWorkspace",
          "browserNodes",
          { ...props.tab.target, refresh: true },
        );
        const fallback =
          nodes.find(
            (n) => n.nodeId === defaultNodeId && n.status === "ready",
          ) ??
          nodes.find((n) => n.isWorkspaceDefault && n.status === "ready") ??
          nodes.find((n) => n.status === "ready");
        if (fallback) {
          return { node: fallback.nodeId, mode: fallback.defaultMode };
        }
      } catch {}
    }
    return {};
  }

  async function reopen(): Promise<void> {
    const { controller, tab } = props;
    const { browserActions } = controller.record;
    if (browserActions.has(tab.id)) {
      return;
    }
    browserActions.set(tab.id, "reopening");
    reopening.set(true);
    problem.set("");
    const closeRequested = (): boolean =>
      browserActions.get(tab.id) === "closeAfterReopen";
    const lastUrl = tabState().url;
    try {
      const opened = await host.call("taskWorkspace", "browserOpen", {
        ...tab.target,
        ...(await resolveReopenNode()),
        profile: tab.profile,
        viewport,
        ...(isExternalOpenableUrl(lastUrl) ? { url: lastUrl } : {}),
      });
      const id = controller.openBrowser(
        { target: tab.target, browser: opened.browser },
        tab.id,
      );
      if (closeRequested()) {
        const next = controller.tabs().find((one) => one.id === id);
        if (next?.kind === "browser") {
          void controller.closeBrowser(next);
        }
      }
    } catch (error) {
      logProblem(error);
      if (closeRequested()) {
        controller.remove(tab.id);
      } else {
        problem.set(browserProblem(error));
      }
    } finally {
      browserActions.delete(tab.id);
      reopening.set(false);
    }
  }

  props.controller.hooks.browserClosed.set(
    props.tab.id,
    () => ended() !== undefined,
  );
  cleanup(() => {
    detach(true);
    disposed = true;
    clearTimeout(startupTimer);
    playerHandle?.dispose();
    playerHandle = undefined;
    props.controller.hooks.browserClosed.delete(props.tab.id);
  });

  return (
    <View
      testID={`center-browser-view-${props.tab.browserId}`}
      style={{ ...grow, minHeight: 0, backgroundColor: c().canvas }}
    >
      <If
        when={blockingState()}
        else={
          <View style={{ ...grow, minHeight: 0 }}>
            <BrowserToolbar
              tabState={tabState}
              nodeId={props.tab.nodeId}
              nodes={readyNodes}
              nodeKind={props.tab.nodeKind}
              nodeLabel={props.tab.nodeLabel}
              mode={props.tab.mode}
              profile={props.tab.profile}
              addressRef={(ref) => {
                addressInput = ref;
              }}
              canViewConsole={() =>
                streamOnline() &&
                !ended() &&
                host.can("taskWorkspace.browserConsole")
              }
              onViewConsole={() => {
                consoleOpen.set(true);
              }}
              addressDraft={addressDraft}
              addressError={addressError}
              canNavigate={canNavigate}
              canControl={canControl}
              canOpenBrowser={canOpenBrowser}
              navigating={navigating}
              controlling={controlling}
              ended={() => ended() !== undefined}
              onAddressChange={(value) => {
                addressDraft.set(value);
                if (addressError()) {
                  addressError.set("");
                }
              }}
              onAddressFocus={() => {
                addressFocused.set(true);
              }}
              onAddressBlur={() => {
                addressFocused.set(false);
                if (!addressError()) {
                  addressDraft.set(tabState().url);
                }
              }}
              onAddressSubmit={submitAddress}
              onDismissAddressError={() => {
                addressError.set("");
              }}
              onNavigate={(action) => void sendNavigation(action)}
              onControl={(action) => void sendControl(action)}
              onSelectNode={(node) => void openBrowser(props.tab.profile, node)}
              onSelectProfile={(profile) => void openBrowser(profile)}
              onNewProfile={() => {
                newProfileDraft.set("");
                newProfileError.set("");
                newProfileOpen.set(true);
              }}
            />

            <If when={pendingDialog()}>
              {(dialog) => (
                <BrowserDialogBar
                  dialog={dialog()}
                  promptValue={dialogPrompt}
                  onPromptChange={dialogPrompt.set}
                  onRespond={(accept) => {
                    const activeDialog = pendingDialog();
                    if (!activeDialog) {
                      return;
                    }
                    pendingDialog.set(undefined);
                    void sendInput({
                      kind: "dialogResponse",
                      dialogId: activeDialog.dialogId,
                      accept,
                      ...(activeDialog.dialogType === "prompt" && accept
                        ? { promptText: dialogPrompt() }
                        : {}),
                    });
                  }}
                />
              )}
            </If>

            <If when={downloads().length > 0}>
              <BrowserDownloadBar
                downloads={downloads}
                canSave={Boolean(attachmentFiles)}
                savingId={() => attachmentFiles?.busy()}
                onSave={(file) => {
                  if (attachmentFiles) {
                    void attachmentFiles.save(file);
                  }
                }}
                onDismiss={(downloadId) => {
                  downloads.update((list) =>
                    list.filter((item) => item.downloadId !== downloadId),
                  );
                }}
              />
            </If>

            <View
              testID={`center-browser-stage-${props.tab.browserId}`}
              style={{
                ...grow,
                minHeight: 0,
                backgroundColor: c().canvas,
                position: "relative",
              }}
            >
              <If
                when={ended()}
                else={
                  <If
                    when={!playerFailed()}
                    else={
                      <EmptyState
                        size="page"
                        width="narrow"
                        status="error"
                        loading={null}
                        error={{
                          title: uiText("browserFailed"),
                          description: uiText("browserPlayerFailed"),
                          retry: () => {
                            playerFailed.set(false);
                            playerReady.set(false);
                            hasFrame.set(false);
                            themeSent = "";
                            playerAttempt.update((n) => n + 1);
                          },
                        }}
                        empty={{ title: uiText("browserFailed") }}
                      />
                    }
                  >
                    <Each of={[playerAttempt()]} key={(n) => String(n)}>
                      {() => (
                        <WebView
                          testID={`center-browser-player-${props.tab.browserId}`}
                          accessibilityLabel={uiText("browserLabel")}
                          html={playerHtml}
                          incognito
                          scrollable={false}
                          style={{ ...grow, minHeight: 0 }}
                          ref={(node) => {
                            webView = node;
                          }}
                          onMessage={handlePlayerMessage}
                          onError={() => {
                            playerFailed.set(true);
                          }}
                        />
                      )}
                    </Each>
                    <If when={!hasFrame()}>
                      <View
                        testID="browser-waiting-banner"
                        style={{
                          position: "absolute",
                          top: space[12],
                          left: space[12],
                          paddingHorizontal: space[8],
                          paddingVertical: space[4],
                          borderWidth: 1,
                          borderColor: c().border,
                          borderRadius: radius.md,
                          backgroundColor: c().surface,
                        }}
                      >
                        <Label variant="caption" tone="muted">
                          {uiText("browserWaitingFrame")}
                        </Label>
                      </View>
                    </If>
                    <If when={pendingSelectPopup()}>
                      {(popup) => (
                        <BrowserSelectPopup
                          popup={popup}
                          viewport={() => viewport}
                          multiIndices={multiSelectIndices}
                          onToggleMulti={(index) => {
                            multiSelectIndices.update((cur) =>
                              cur.includes(index)
                                ? cur.filter((item) => item !== index)
                                : [...cur, index],
                            );
                          }}
                          onRespond={(selectedIndices) => {
                            const activePopup = pendingSelectPopup();
                            if (!activePopup) {
                              return;
                            }
                            pendingSelectPopup.set(undefined);
                            void sendInput({
                              kind: "selectPopupResponse",
                              popupId: activePopup.popupId,
                              selectedIndices,
                            });
                          }}
                        />
                      )}
                    </If>
                  </If>
                }
              >
                {(end) => (
                  <BrowserEndedOverlay
                    ended={end()}
                    reopening={reopening}
                    onReopen={() => void reopen()}
                    onClose={() =>
                      void props.controller.closeBrowser(props.tab)
                    }
                  />
                )}
              </If>
            </View>
          </View>
        }
      >
        {(blocked) => (
          <EmptyState
            size="page"
            width="narrow"
            status={blocked().status}
            loading={null}
            error={
              blocked().status === "error"
                ? {
                    title: blocked().title,
                    description: blocked().description,
                    retry: blocked().retry,
                  }
                : null
            }
            empty={{
              title: blocked().title,
              description: blocked().description,
            }}
          />
        )}
      </If>

      <If when={consoleOpen()}>
        <BrowserConsoleDialog
          load={() =>
            host.call("taskWorkspace", "browserConsole", {
              ...props.tab.target,
              browserId,
            })
          }
          onClose={() => {
            consoleOpen.set(false);
          }}
        />
      </If>

      <If when={newProfileOpen()}>
        <FieldDialog
          title={uiText("browserProfileNewTitle")}
          label={uiText("browserProfileNameLabel")}
          value={newProfileDraft()}
          phone={false}
          busy={openingBrowser()}
          valid={isValidBrowserProfileName(newProfileDraft().trim())}
          saveLabel={uiText("browserProfileOpenAction")}
          description={
            <Label variant="small" tone="muted">
              {uiText("browserProfileNameHint")}
            </Label>
          }
          error={newProfileError() || undefined}
          onChange={(value) => {
            newProfileDraft.set(value);
            if (newProfileError()) {
              newProfileError.set("");
            }
          }}
          onSave={() => {
            const trimmed = newProfileDraft().trim();
            if (!isValidBrowserProfileName(trimmed)) {
              newProfileError.set(uiText("browserProfileNameInvalid"));
              return;
            }
            rememberBrowserProfile(trimmed);
            newProfileOpen.set(false);
            newProfileDraft.set("");
            newProfileError.set("");
            void openBrowser({ kind: "named", name: trimmed });
          }}
          onClose={() => {
            newProfileOpen.set(false);
          }}
        />
      </If>
    </View>
  );
}

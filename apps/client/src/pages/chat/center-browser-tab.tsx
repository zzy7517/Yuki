/**
 * Interactive embedded browser tab mounted inside `CenterTabBody`.
 *
 * Combines a native `nsh` control bar (navigation, address bar, execution-node badge, human/agent
 * control switch, `secretTaint` privacy toggle, console error badge, external open) with a local
 * sandboxed `<WebView html incognito>` `<canvas>` frame player over an authenticated token bridge.
 *
 * Stream lifecycle invariants:
 * - Zero bandwidth while hidden: `active() === false` immediately calls `taskWorkspace.browserDetach`.
 * - Switching back to `active() === true` (or reconnecting to the host) automatically re-attaches.
 * - Every rendered frame immediately acknowledges its `seq` via `taskWorkspace.browserFrameAck`.
 */
import {
  BROWSER_DEFAULT_VIEWPORT,
  BROWSER_MAX_FRAME_BYTES,
  browserEventTarget,
  fitsBrowserFrameData,
  type BrowserControlAction,
  type BrowserInputEvent,
  type BrowserNavigateAction,
  type BrowserTabState,
  type BrowserViewport,
  type WorkspaceBrowserDialogEvent,
  type WorkspaceBrowserFrameEvent,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-contracts/wire";
import {
  cleanup,
  Clipboard,
  colorScheme,
  effect,
  openUrl,
  signal,
  untracked,
  View,
  WebView,
  type WebViewRef,
} from "nsh";
import {
  Button,
  colors,
  Field,
  grow,
  Icon,
  Label,
  row,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { StatusDot } from "../../components/status-dot";
import { control, icon, radius, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { logProblem } from "../../services/problem-text";
import { Badge, hint, ToggleSwitch } from "../../ui";
import { browserPlayerDocument } from "./browser-player-document";
import {
  browserEndedText,
  browserNodeBadgeText,
  browserProblem,
  isExternalOpenableUrl,
  isWorkspaceBrowserClosedEvent,
  isWorkspaceBrowserDialogEvent,
  isWorkspaceBrowserFrameEvent,
  isWorkspaceBrowserStateEvent,
  normalizeBrowserUrl,
  parseBrowserPlayerMessage,
  safeBrowserCursor,
  sameBrowserViewport,
  type BrowserEnded,
} from "./browser-session";
import type {
  CenterBrowserTab,
  CenterTabsController,
} from "./center-tabs-state";

function randomHexToken(bytes = 16): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Minimum horizontal space kept for the address bar before toolbar items wrap. */
const addressMinWidth = 120;

export function CenterBrowserTabView(props: {
  tab: CenterBrowserTab;
  controller: CenterTabsController;
  active: () => boolean;
}) {
  const host = useHost();
  const c = colors();
  const browserId = props.tab.browserId;
  const viewerId = `viewer-${randomHexToken(8)}`;
  const bridgeToken = randomHexToken(16);
  const playerHtml = browserPlayerDocument(bridgeToken);

  const tabState = signal<BrowserTabState>(props.tab.initialState);
  const addressDraft = signal(props.tab.initialState.url);
  const addressFocused = signal(false);
  const addressError = signal("");
  const problem = signal("");
  const ended = signal<BrowserEnded | undefined>(undefined);
  const reopening = signal(false);
  const controlling = signal(false);
  const navigating = signal(false);
  const hasFrame = signal(false);
  const playerReady = signal(false);
  const playerFailed = signal(false);
  const playerAttempt = signal(0);
  const pendingDialog = signal<WorkspaceBrowserDialogEvent | undefined>(
    undefined,
  );
  const dialogPrompt = signal("");

  let webView: WebViewRef | undefined;
  let disposed = false;
  let attached = false;
  let attachSeq = 0;
  let lastSeq = 0;
  let maxFrameBytes = BROWSER_MAX_FRAME_BYTES;
  let viewport: BrowserViewport =
    props.tab.initialState.viewport ?? BROWSER_DEFAULT_VIEWPORT;
  let attachedViewport: BrowserViewport | undefined;
  let queuedInitialFrame: WorkspaceBrowserFrameEvent | undefined;
  let themeSent = "";
  let startupTimer: ReturnType<typeof setTimeout> | undefined;

  const online = () => host.state().status === "open";
  const supported = () => host.can("taskWorkspace.browserAttach");
  const canNavigate = () =>
    online() &&
    supported() &&
    host.can("taskWorkspace.browserNavigate") &&
    ended() === undefined;
  const canControl = () =>
    online() &&
    supported() &&
    host.can("taskWorkspace.browserControl") &&
    ended() === undefined &&
    !controlling();

  function applyState(next: BrowserTabState) {
    tabState.set(next);
    props.controller.setBrowserState(props.tab.id, next);
    if (!untracked(addressFocused)) {
      addressDraft.set(next.url);
    }
  }

  function postToPlayer(message: object) {
    webView?.postMessage(JSON.stringify({ token: bridgeToken, message }));
  }

  function armPlayerStartup() {
    if (startupTimer !== undefined) clearTimeout(startupTimer);
    startupTimer = setTimeout(() => {
      startupTimer = undefined;
      if (!disposed && !untracked(playerReady)) {
        playerFailed.set(true);
      }
    }, 10_000);
  }

  function syncPlayerTheme() {
    if (!untracked(playerReady)) return;
    const mode = colorScheme() === "dark" ? "dark" : "light";
    const background = c().canvas;
    const key = `${mode}:${background}`;
    if (key === themeSent) return;
    themeSent = key;
    postToPlayer({ kind: "theme", mode, background });
  }

  function ackFrame(seq: number) {
    if (
      disposed ||
      !attached ||
      !untracked(online) ||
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

  function deliverFrameToPlayer(frame: WorkspaceBrowserFrameEvent) {
    if (!untracked(playerReady)) {
      // Hold only the latest frame while the sandboxed canvas boots; ack any superseded slot.
      if (queuedInitialFrame) ackFrame(queuedInitialFrame.seq);
      queuedInitialFrame = frame;
      return;
    }
    hasFrame.set(true);
    const cursor = safeBrowserCursor(frame.cursor);
    postToPlayer({
      kind: "frame",
      seq: frame.seq,
      jpegBase64: frame.jpegBase64,
      width: frame.width,
      height: frame.height,
      ...(cursor !== undefined ? { cursor } : {}),
    });
  }

  function detach(notifyHost: boolean) {
    if (!attached) return;
    attached = false;
    attachSeq += 1;
    queuedInitialFrame = undefined;
    attachedViewport = undefined;
    if (
      notifyHost &&
      untracked(online) &&
      untracked(() => host.can("taskWorkspace.browserDetach"))
    ) {
      void host
        .call("taskWorkspace", "browserDetach", {
          ...props.tab.target,
          browserId,
          viewerId,
        })
        .catch(() => {});
    }
  }

  function attach(nextViewport?: BrowserViewport) {
    if (disposed || !untracked(online) || !untracked(supported)) return;
    if (untracked(ended) !== undefined || !untracked(props.active)) return;
    const freshAttach = !attached;
    const targetViewport = nextViewport ?? viewport;
    viewport = targetViewport;
    const mine = ++attachSeq;
    if (freshAttach) {
      lastSeq = 0;
    }
    attached = true;
    attachedViewport = targetViewport;
    problem.set("");
    void host
      .call("taskWorkspace", "browserAttach", {
        ...props.tab.target,
        browserId,
        viewerId,
        viewport: targetViewport,
      })
      .then((reply) => {
        if (disposed || mine !== attachSeq || !attached) return;
        maxFrameBytes = Math.min(BROWSER_MAX_FRAME_BYTES, reply.maxFrameBytes);
        lastSeq = Math.max(lastSeq, reply.lastSeq);
        applyState(reply.browser);
        if (!reply.browser.open) {
          attached = false;
          ended.set({ reason: "gone" });
        }
      })
      .catch((error: unknown) => {
        if (disposed || mine !== attachSeq) return;
        attached = false;
        attachedViewport = undefined;
        const refused =
          error instanceof WireError ? error.problem?.code : undefined;
        if (refused === "unknown_browser") {
          ended.set({ reason: "gone" });
          return;
        }
        logProblem(error);
        problem.set(browserProblem(error));
      });
  }

  // Register wire event listener before subscribing via `follow` (matches CenterTerminalTabView).
  effect(() => {
    return host.onEvent(browserEventTarget(browserId), (event) => {
      if (disposed) return;
      if (event.name === "frame") {
        if (!isWorkspaceBrowserFrameEvent(event.data)) return;
        if (
          event.data.browserId !== browserId ||
          event.data.viewerId !== viewerId
        ) {
          return;
        }
        if (!attached || !untracked(props.active)) return;
        if (event.data.seq <= lastSeq) return;
        lastSeq = event.data.seq;
        if (!fitsBrowserFrameData(event.data.jpegBase64, maxFrameBytes)) {
          ackFrame(event.data.seq);
          return;
        }
        deliverFrameToPlayer(event.data);
      } else if (event.name === "state") {
        if (!isWorkspaceBrowserStateEvent(event.data)) return;
        if (event.data.state.browserId !== browserId) return;
        applyState(event.data.state);
      } else if (event.name === "dialog") {
        if (!isWorkspaceBrowserDialogEvent(event.data)) return;
        if (event.data.browserId !== browserId || event.data.autoHandled)
          return;
        dialogPrompt.set(event.data.defaultPrompt ?? "");
        pendingDialog.set(event.data);
      } else if (event.name === "closed") {
        if (!isWorkspaceBrowserClosedEvent(event.data)) return;
        if (event.data.browserId !== browserId) return;
        attached = false;
        attachSeq += 1;
        queuedInitialFrame = undefined;
        pendingDialog.set(undefined);
        ended.set({
          reason: event.data.reason,
          ...(event.data.message !== undefined
            ? { message: event.data.message }
            : {}),
        });
      }
    });
  });

  follow(() => browserEventTarget(browserId));

  // Hidden tabs detach immediately to guarantee zero Screencast CPU/bandwidth; active tabs
  // attach automatically on mount, tab switch, and host reconnect.
  let wasWantingStream = false;
  effect(() => {
    const isOnline = online();
    const isSupported = supported();
    const isActive = props.active();
    const isOpen = ended() === undefined;
    const wantStream = isOnline && isSupported && isActive && isOpen;
    if (wantStream && !wasWantingStream) {
      untracked(() => attach());
    } else if (!wantStream && wasWantingStream) {
      untracked(() => detach(isOnline));
    }
    wasWantingStream = wantStream;
  });

  // Track when the WebView canvas itself is mounted so startup timeouts only run while a
  // WebView exists, and remounting after offline/error states cleanly resets handshake state.
  let wasPlayerMounted = false;
  effect(() => {
    const mounted =
      online() && supported() && problem() === "" && !playerFailed();
    if (!mounted && wasPlayerMounted) {
      if (startupTimer !== undefined) {
        clearTimeout(startupTimer);
        startupTimer = undefined;
      }
      webView = undefined;
      themeSent = "";
      playerReady.set(false);
      hasFrame.set(false);
    } else if (mounted && !untracked(playerReady)) {
      untracked(() => armPlayerStartup());
    }
    wasPlayerMounted = mounted;
  });

  // Push palette / light-dark changes into the sandboxed player canvas.
  effect(() => {
    if (!playerReady()) return;
    // Track reactive color scheme and palette background.
    void colorScheme();
    void c().canvas;
    untracked(() => syncPlayerTheme());
  });

  async function sendNavigation(action: BrowserNavigateAction) {
    if (!canNavigate()) return;
    navigating.set(true);
    addressError.set("");
    problem.set("");
    try {
      const reply = await host.call("taskWorkspace", "browserNavigate", {
        ...props.tab.target,
        browserId,
        action,
      });
      if (!disposed) applyState(reply.state);
    } catch (error) {
      logProblem(error);
      if (action.kind === "url") addressError.set(browserProblem(error));
      else props.controller.banner.set(browserProblem(error));
    } finally {
      if (!disposed) navigating.set(false);
    }
  }

  function submitAddress() {
    const normalized = normalizeBrowserUrl(addressDraft());
    if (!normalized) {
      addressError.set(uiText("browserAddressInvalid"));
      return;
    }
    addressDraft.set(normalized);
    void sendNavigation({ kind: "url", url: normalized });
  }

  async function sendControl(action: BrowserControlAction) {
    if (!canControl()) return;
    controlling.set(true);
    try {
      const reply = await host.call("taskWorkspace", "browserControl", {
        ...props.tab.target,
        browserId,
        action,
      });
      if (!disposed) applyState(reply.state);
    } catch (error) {
      logProblem(error);
      props.controller.banner.set(browserProblem(error));
    } finally {
      if (!disposed) controlling.set(false);
    }
  }

  async function sendInput(event: BrowserInputEvent) {
    if (
      disposed ||
      !untracked(online) ||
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
      !outbound.text
    ) {
      try {
        if (await Clipboard.hasText()) {
          const text = await Clipboard.readText();
          if (text) outbound = { kind: "clipboard", action: "paste", text };
        }
      } catch {
        // Proceed without overriding text when clipboard read is unavailable.
      }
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
    }
  }

  function respondToDialog(accept: boolean) {
    const activeDialog = pendingDialog();
    if (!activeDialog) return;
    pendingDialog.set(undefined);
    const promptText =
      activeDialog.dialogType === "prompt" && accept
        ? dialogPrompt()
        : undefined;
    void sendInput({
      kind: "dialogResponse",
      dialogId: activeDialog.dialogId,
      accept,
      ...(promptText !== undefined ? { promptText } : {}),
    });
  }

  function handlePlayerMessage({ data }: { data: string }) {
    if (disposed) return;
    const message = parseBrowserPlayerMessage(data, bridgeToken);
    if (!message) return;
    switch (message.kind) {
      case "ready": {
        if (startupTimer !== undefined) {
          clearTimeout(startupTimer);
          startupTimer = undefined;
        }
        playerFailed.set(false);
        playerReady.set(true);
        themeSent = "";
        syncPlayerTheme();
        viewport = message.viewport;
        if (queuedInitialFrame) {
          const frame = queuedInitialFrame;
          queuedInitialFrame = undefined;
          deliverFrameToPlayer(frame);
        }
        if (
          attached &&
          (!attachedViewport ||
            !sameBrowserViewport(viewport, attachedViewport))
        ) {
          attach(viewport);
        }
        return;
      }
      case "ack": {
        ackFrame(message.seq);
        return;
      }
      case "resize": {
        if (sameBrowserViewport(viewport, message.viewport)) return;
        viewport = message.viewport;
        if (
          attached &&
          untracked(props.active) &&
          untracked(online) &&
          untracked(ended) === undefined
        ) {
          attach(viewport);
        }
        return;
      }
      case "input": {
        void sendInput(message.event);
        return;
      }
    }
  }

  function retryPlayer() {
    playerFailed.set(false);
    playerReady.set(false);
    hasFrame.set(false);
    themeSent = "";
    playerAttempt.update((n) => n + 1);
    if (online() && supported() && props.active() && ended() === undefined) {
      attach();
    }
  }

  async function reopen() {
    const { controller, tab } = props;
    const { browserActions } = controller.record;
    if (browserActions.has(tab.id)) return;
    browserActions.set(tab.id, "reopening");
    reopening.set(true);
    problem.set("");
    const closeRequested = () =>
      browserActions.get(tab.id) === "closeAfterReopen";
    const lastUrl = tabState().url;
    try {
      const opened = await host.call("taskWorkspace", "browserOpen", {
        ...tab.target,
        node: tab.nodeId,
        mode: tab.mode,
        profile: tab.profile,
        viewport,
        ...(isExternalOpenableUrl(lastUrl) ? { url: lastUrl } : {}),
      });
      const id = controller.openBrowser(
        {
          target: tab.target,
          browser: opened.browser,
        },
        tab.id,
      );
      if (closeRequested()) {
        const next = controller.tabs().find((one) => one.id === id);
        if (next?.kind === "browser") void controller.closeBrowser(next);
      }
    } catch (error) {
      logProblem(error);
      if (closeRequested()) controller.remove(tab.id);
      else problem.set(browserProblem(error));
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
    if (startupTimer !== undefined) clearTimeout(startupTimer);
    props.controller.hooks.browserClosed.delete(props.tab.id);
  });

  const nodeBadge = () =>
    browserNodeBadgeText({
      nodeKind: props.tab.nodeKind,
      nodeLabel: props.tab.nodeLabel,
      mode: props.tab.mode,
    });

  const isHumanControlled = () => {
    const ctrl = tabState().control;
    return ctrl === "human" || ctrl === "secretTaint";
  };

  const agentStatusLabel = () => {
    const state = tabState();
    if (state.control !== "agent") return "";
    return state.activeAgentLabel
      ? uiText("browserControlAgentNamed", { name: state.activeAgentLabel })
      : uiText("browserControlAgent");
  };

  const consoleErrorLabel = () => {
    const count = tabState().consoleErrorCount;
    return count === 1
      ? uiText("browserConsoleErrorSingle")
      : uiText("browserConsoleErrors", { count });
  };

  return (
    <View
      testID={`center-browser-view-${props.tab.browserId}`}
      style={{ ...grow, minHeight: 0, backgroundColor: c().canvas }}
    >
      <If
        when={supported()}
        else={
          <EmptyState
            size="page"
            width="narrow"
            status="empty"
            loading={null}
            error={null}
            empty={{
              title: uiText("browserUnsupported"),
              description: uiText("browserUnsupportedDetail"),
            }}
          />
        }
      >
        <If
          when={online()}
          else={
            <EmptyState
              size="page"
              width="narrow"
              status="empty"
              loading={null}
              error={null}
              empty={{
                title: uiText("browserOffline"),
                description: uiText("browserOfflineDetail"),
              }}
            />
          }
        >
          <If
            when={problem()}
            else={
              <View style={{ ...grow, minHeight: 0 }}>
                {/* Row 1: Navigation controls, address input, and open-external action */}
                <View
                  testID="browser-nav-bar"
                  style={{
                    ...row,
                    alignItems: "center",
                    gap: space[4],
                    paddingHorizontal: space[8],
                    paddingVertical: space[4],
                    borderBottomWidth: 1,
                    borderColor: c().border,
                    backgroundColor: c().surface,
                    flexShrink: 0,
                  }}
                >
                  <View testID="browser-back">
                    <Button
                      label={uiText("browserBack")}
                      tooltip={uiText("browserBack")}
                      icon="arrowLeft"
                      iconOnly
                      tone="ghost"
                      size={control.md}
                      disabled={!canNavigate() || !tabState().canGoBack}
                      onPress={() => void sendNavigation({ kind: "back" })}
                    />
                  </View>
                  <View testID="browser-forward">
                    <Button
                      label={uiText("browserForward")}
                      tooltip={uiText("browserForward")}
                      icon="arrowRight"
                      iconOnly
                      tone="ghost"
                      size={control.md}
                      disabled={!canNavigate() || !tabState().canGoForward}
                      onPress={() => void sendNavigation({ kind: "forward" })}
                    />
                  </View>
                  <View testID="browser-reload">
                    <Button
                      label={uiText(
                        tabState().loading ? "browserStop" : "browserReload",
                      )}
                      tooltip={uiText(
                        tabState().loading ? "browserStop" : "browserReload",
                      )}
                      icon={tabState().loading ? "close" : "refresh"}
                      iconOnly
                      tone="ghost"
                      size={control.md}
                      disabled={!canNavigate()}
                      busy={navigating() && !tabState().loading}
                      spinIcon={!tabState().loading}
                      onPress={() =>
                        void sendNavigation(
                          tabState().loading
                            ? { kind: "stop" }
                            : { kind: "reload" },
                        )
                      }
                    />
                  </View>
                  <View
                    testID="browser-address-wrap"
                    style={{
                      flex: 1,
                      minWidth: addressMinWidth,
                    }}
                  >
                    <Field
                      compact
                      label={uiText("browserAddressLabel")}
                      placeholder={uiText("browserAddressPlaceholder")}
                      value={addressDraft()}
                      invalid={addressError() !== ""}
                      onChange={(value) => {
                        addressDraft.set(value);
                        if (addressError()) addressError.set("");
                      }}
                      onFocus={() => addressFocused.set(true)}
                      onBlur={() => {
                        addressFocused.set(false);
                        if (!addressError()) {
                          addressDraft.set(tabState().url);
                        }
                      }}
                      onSubmit={submitAddress}
                    />
                  </View>
                  <View testID="browser-open-external">
                    <Button
                      label={uiText("browserOpenExternal")}
                      tooltip={uiText("browserOpenExternal")}
                      icon="external"
                      iconOnly
                      tone="ghost"
                      size={control.md}
                      disabled={!isExternalOpenableUrl(tabState().url)}
                      onPress={() => {
                        const url = tabState().url;
                        if (isExternalOpenableUrl(url)) void openUrl(url);
                      }}
                    />
                  </View>
                </View>

                {/* Row 2: Execution node badge, HITL control switch, secretTaint toggle, console badge */}
                <View
                  testID="browser-status-bar"
                  style={{
                    ...row,
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: space[8],
                    paddingHorizontal: space[8],
                    paddingVertical: space[4],
                    borderBottomWidth: 1,
                    borderColor: c().border,
                    backgroundColor: c().surface,
                    flexShrink: 0,
                  }}
                >
                  <View
                    style={{
                      ...row,
                      flexWrap: "wrap",
                      alignItems: "center",
                      gap: space[8],
                      minWidth: 0,
                    }}
                  >
                    <View
                      testID="browser-node-badge"
                      style={{
                        ...row,
                        alignItems: "center",
                        gap: space[4],
                        height: control.sm,
                        paddingHorizontal: space[8],
                        borderWidth: 1,
                        borderColor: c().border,
                        borderRadius: radius.pill,
                        backgroundColor: c().canvas,
                      }}
                    >
                      <Icon
                        name={
                          props.tab.nodeKind === "client"
                            ? "monitor"
                            : props.tab.nodeKind === "ssh"
                              ? "hardDrives"
                              : "globe"
                        }
                        size={icon.sm}
                        tone="muted"
                      />
                      <Label variant="caption" tone="mutedInk" lines={1}>
                        {nodeBadge()}
                      </Label>
                    </View>

                    <If when={tabState().control === "agent"}>
                      <View testID="browser-agent-status">
                        <Badge
                          tone="blue"
                          size="caption"
                          leading={<StatusDot running color={c().blue} />}
                          label={agentStatusLabel()}
                        />
                      </View>
                    </If>

                    <If when={tabState().secretTaint}>
                      <View testID="browser-secret-status">
                        <Badge
                          tone="warning"
                          icon="lock"
                          size="caption"
                          label={uiText("browserSecretTaintActive")}
                        />
                      </View>
                    </If>

                    <If when={tabState().control === "human"}>
                      <View testID="browser-human-status">
                        <Badge
                          tone="neutral"
                          size="caption"
                          label={uiText("browserControlHuman")}
                        />
                      </View>
                    </If>

                    <If when={tabState().consoleErrorCount > 0}>
                      <View testID="browser-console-errors">
                        <Badge
                          tone="red"
                          icon="warning"
                          size="caption"
                          label={consoleErrorLabel()}
                        />
                      </View>
                    </If>
                  </View>

                  <View
                    style={{
                      ...row,
                      alignItems: "center",
                      gap: space[8],
                      flexShrink: 0,
                    }}
                  >
                    <View testID="browser-control-toggle">
                      <Button
                        label={uiText(
                          isHumanControlled()
                            ? "browserControlRelease"
                            : "browserControlTakeover",
                        )}
                        tone="plain"
                        selected={isHumanControlled()}
                        size={control.sm}
                        disabled={!canControl()}
                        busy={controlling()}
                        onPress={() =>
                          void sendControl(
                            isHumanControlled()
                              ? { kind: "release" }
                              : { kind: "takeover" },
                          )
                        }
                      />
                    </View>
                    <View
                      tooltip={hint(uiText("browserSecretTaintTooltip"), c)}
                      style={{
                        ...row,
                        alignItems: "center",
                        gap: space[4],
                        flexShrink: 0,
                      }}
                    >
                      <Icon
                        name="lock"
                        size={icon.sm}
                        tone={tabState().secretTaint ? "warningInk" : "muted"}
                      />
                      <Label
                        variant="caption"
                        tone={
                          tabState().secretTaint ? "warningInk" : "mutedInk"
                        }
                      >
                        {uiText("browserSecretTaint")}
                      </Label>
                      <ToggleSwitch
                        compact
                        testID="browser-secret-toggle"
                        label={uiText("browserSecretTaint")}
                        checked={tabState().secretTaint}
                        disabled={!canControl()}
                        onChange={(enabled) =>
                          void sendControl({ kind: "secretTaint", enabled })
                        }
                      />
                    </View>
                  </View>
                </View>

                <If when={addressError() !== ""}>
                  <View
                    role="alert"
                    testID="browser-address-error"
                    style={{
                      ...row,
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: space[8],
                      paddingHorizontal: space[12],
                      paddingVertical: space[4],
                      borderBottomWidth: 1,
                      borderColor: c().border,
                      backgroundColor: c().surface,
                    }}
                  >
                    <Label variant="caption" tone="red" style={{ flex: 1 }}>
                      {addressError()}
                    </Label>
                    <Button
                      label={uiText("dismiss")}
                      icon="close"
                      iconOnly
                      tone="ghost"
                      size={control.sm}
                      onPress={() => addressError.set("")}
                    />
                  </View>
                </If>

                <If when={pendingDialog()}>
                  {(dialog) => (
                    <View
                      role="alert"
                      testID="browser-dialog-bar"
                      style={{
                        ...row,
                        flexWrap: "wrap",
                        alignItems: "center",
                        gap: space[8],
                        paddingHorizontal: space[12],
                        paddingVertical: space[8],
                        borderBottomWidth: 1,
                        borderColor: c().border,
                        backgroundColor: c().surface,
                      }}
                    >
                      <Icon name="info" size={icon.sm} tone="warningInk" />
                      <Label
                        variant="small"
                        style={{ flex: 1, minWidth: addressMinWidth }}
                      >
                        {dialog().message}
                      </Label>
                      <If when={dialog().dialogType === "prompt"}>
                        <View style={{ minWidth: addressMinWidth }}>
                          <Field
                            compact
                            label={uiText("browserDialogPromptPlaceholder")}
                            placeholder={uiText(
                              "browserDialogPromptPlaceholder",
                            )}
                            value={dialogPrompt()}
                            onChange={dialogPrompt.set}
                            onSubmit={() => respondToDialog(true)}
                          />
                        </View>
                      </If>
                      <View style={{ ...row, gap: space[4] }}>
                        <If when={dialog().dialogType !== "alert"}>
                          <Button
                            label={uiText("browserDialogDismiss")}
                            tone="ghost"
                            size={control.sm}
                            onPress={() => respondToDialog(false)}
                          />
                        </If>
                        <Button
                          label={uiText("browserDialogAccept")}
                          tone="plain"
                          size={control.sm}
                          onPress={() => respondToDialog(true)}
                        />
                      </View>
                    </View>
                  )}
                </If>

                {/* Sandboxed canvas screencast player */}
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
                          retry: retryPlayer,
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
                          onError={() => playerFailed.set(true)}
                        />
                      )}
                    </Each>
                    <If when={!hasFrame() && ended() === undefined}>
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
                  </If>
                </View>

                <If when={ended()}>
                  {(end) => (
                    <View
                      testID="browser-ended-bar"
                      style={{
                        ...row,
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: space[8],
                        paddingHorizontal: space[12],
                        paddingVertical: space[8],
                        borderTopWidth: 1,
                        borderColor: c().border,
                      }}
                    >
                      <Label variant="small" tone="muted">
                        {browserEndedText(end())}
                      </Label>
                      <View style={{ ...row, gap: space[8] }}>
                        <Button
                          label={uiText("centerFileCloseTab")}
                          tone="ghost"
                          size={control.md}
                          onPress={() =>
                            void props.controller.closeBrowser(props.tab)
                          }
                        />
                        <Button
                          label={uiText("browserReopen")}
                          tone="plain"
                          size={control.md}
                          busy={reopening()}
                          onPress={() => void reopen()}
                        />
                      </View>
                    </View>
                  )}
                </If>
              </View>
            }
          >
            <EmptyState
              size="page"
              width="narrow"
              status="error"
              loading={null}
              error={{
                title: uiText("browserFailed"),
                description: problem(),
                retry: () => attach(),
              }}
              empty={{ title: uiText("browserFailed") }}
            />
          </If>
        </If>
      </If>
    </View>
  );
}

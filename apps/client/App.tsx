import {
  type Layout,
  Button,
  Fonts,
  grow,
  Label,
  Palette,
  row,
  SafeArea,
  Screen,
  icon,
  space,
} from "./src/ui";
import { palette, Revealed } from "./src/components";
import {
  type HostAddress,
  createHost,
  defaultAddress,
  Host,
} from "./src/services/host";
import { parsePairingOffer } from "@yuki/relay-contract";
import {
  appInfo,
  cleanup,
  colorScheme,
  computed,
  effect,
  mount,
  platform,
  signal,
  Storage,
  UrlScheme,
  View,
  windowSize,
  type JSX,
} from "nsh";
import { Scrollbar } from "nsh/base";
import { createAppearancePreferences } from "./src/app/appearance-preferences";
import { UpgradeOverlay } from "./src/app/upgrade-overlay";
import { Workspace } from "./src/app/workspace";
import { showsWorkspace } from "./src/app/workspace-gate";

import {
  createElementPicker,
  ElementPickerOverlay,
  ElementPicking,
} from "./src/ui/element-picker";
import { PRODUCT } from "./src/product";
import {
  desktopTranslucent,
  windowCaption,
  trafficLightHeight,
  useDesktopFrame,
  useStartupWindowBoundsGuard,
  useWindowBackdrop,
} from "./src/ui/desktop-frame";
import { WindowCaption } from "./src/ui/window-caption";
import { DialogOverlay } from "./src/ui/dialog";
import { NotificationHost } from "./src/components/notifications";
import { settled } from "./src/ui/pending";
import { scrollbarTheme } from "./src/components/scrollbar";

import { createLanguagePreference, LanguageSettings, uiText } from "./src/i18n";
import { hasWorkspaceDrafts } from "./src/pages/chat/workspace-state";
import { hasArtifactDrafts } from "./src/services/artifacts";
import {
  composerReadyToRestart,
  resumeComposerOutbox,
} from "./src/pages/chat/composer-draft";
import { Connection, WorkspaceSkeleton } from "./src/pages/connection";
import { SshPromptDialog } from "./src/pages/settings/ssh/ssh-prompt-dialog";
import { startLocalHost } from "./src/pages/connection/local-host";
import {
  connectionMode,
  localHostFailure,
  type LocalHostFailure,
  shouldShowLoadingSkeleton,
} from "./src/pages/connection/mode";
import {
  requestedTemplate,
  takeTemplateFromPage,
  templateLinkId,
} from "./src/pages/templates/link";
import {
  AttachmentFiles,
  createAttachmentFiles,
} from "./src/services/attachment-files";
import {
  BrowserHostBridge,
  createBrowserHostBridge,
} from "./src/services/browser-host-bridge";

import { shouldPersistHostAddress } from "./src/services/host-storage-key";
import {
  createRelayProfileFromOffer,
  ExpiredPairingError,
} from "./src/services/relay-transport";
import { createPictureMode, PictureModes } from "./src/services/picture-mode";
import {
  createNotificationPreferences,
  NotificationPreferences,
} from "./src/services/notification-preferences";
import { installRandomUUID } from "./src/services/random-uuid";
import { checkForUpdates } from "./src/pages/settings/updates/update";
import { readStored } from "./src/services/stored";

const connectKey = "yuki.host";

/** How long after the host said hello the app looks for an update once: past its own start. */
const updateLookMs = 60_000;

function App(): JSX.Element {
  const host = createHost();
  resumeComposerOutbox(host);
  host.mac.setGuard(
    async () =>
      (await composerReadyToRestart()) &&
      !hasWorkspaceDrafts(host) &&
      !hasArtifactDrafts(host),
  );
  const pictureMode = createPictureMode();
  const notifications = createNotificationPreferences();
  const attachmentFiles = createAttachmentFiles(host);
  const browserHostBridge = createBrowserHostBridge(host);
  const language = createLanguagePreference();
  const elementPicker = createElementPicker();
  const initial = defaultAddress();
  const {
    theme,
    fonts,
    chatWidth,
    chatRail,
    paletteId,
    changeTheme,
    changePalette,
    changeFonts,
    changeChatWidth,
    changeChatRail,
  } = createAppearancePreferences();
  const layout = (): Layout =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";
  const mode = connectionMode(platform.os);
  const localOnlyDesktop = mode === "desktop-local";
  const openedOffer =
    mode === "mobile-pair"
      ? parsePairingOffer(UrlScheme.url() ?? "")
      : undefined;
  requestedTemplate.set(takeTemplateFromPage());
  const userConnecting = signal(false);
  const startingLocal = signal(false);
  const resolvingOffer = signal(false);
  const localStartFailure = signal<LocalHostFailure | undefined>();
  const offerError = signal("");
  const loadingWorkspace = (): boolean =>
    shouldShowLoadingSkeleton({
      userConnecting: userConnecting(),
      startingLocal: startingLocal(),
      resolvingOffer: resolvingOffer(),
      hasLocalStartFailure: Boolean(localStartFailure()),
      hasAddress: Boolean(host.address()),
      failures: host.failures(),
      hasConnected: host.hasConnected(),
    });
  // The workspace's skeleton, once it appeared, stays its least time before the workspace.
  const workspaceSettled = settled(() => !loadingWorkspace());
  let localBootGeneration = 0;
  let offerGeneration = 0;

  function bootLocalHost(): void {
    const revision = ++localBootGeneration;
    host.start(null);
    localStartFailure.set(undefined);
    startingLocal.set(true);
    void (async (): Promise<void> => {
      let storedLocal: HostAddress | undefined;
      try {
        const raw = await readStored(connectKey).catch(() => null);
        if (raw !== null && raw !== "") {
          const parsed = JSON.parse(raw) as HostAddress;
          if (parsed.local === true) {
            storedLocal = parsed;
            host.watchUpgrade(parsed);
          }
        }
      } catch {
        // Corrupted local storage entry must never block launching the bundled host.
      }
      try {
        const resumed = await startLocalHost();
        if (revision !== localBootGeneration) {
          return;
        }
        if (!host.address()) {
          host.start({ ...resumed, local: true });
        }
      } catch (cause) {
        if (revision !== localBootGeneration) {
          return;
        }
        if (storedLocal && host.upgrade()?.state === "running") {
          host.start(storedLocal);
        } else {
          host.watchUpgrade(null);
          localStartFailure.set(localHostFailure(cause));
        }
      } finally {
        if (revision === localBootGeneration) {
          startingLocal.set(false);
        }
      }
    })();
  }

  async function applyPairingOffer(
    offer: NonNullable<ReturnType<typeof parsePairingOffer>>,
  ): Promise<void> {
    const revision = ++offerGeneration;
    userConnecting.set(false);
    resolvingOffer.set(true);
    offerError.set("");
    try {
      const address = await createRelayProfileFromOffer(offer);
      if (revision === offerGeneration) {
        connectInApp(address);
      }
    } catch (error) {
      if (revision === offerGeneration && !host.everConnected()) {
        offerError.set(
          uiText(
            error instanceof ExpiredPairingError
              ? "connectPairingExpired"
              : "connectInvalidCode",
          ),
        );
      }
    } finally {
      if (revision === offerGeneration) {
        resolvingOffer.set(false);
      }
    }
  }

  const applicationVersion = appInfo().version ?? undefined;
  cleanup(() => {
    localBootGeneration++;
    offerGeneration++;
    host.start(null);
  });
  if (initial) {
    host.start(initial);
  } else if (localOnlyDesktop) {
    bootLocalHost();
  } else if (openedOffer) {
    void applyPairingOffer(openedOffer);
  } else if (mode === "mobile-pair") {
    void readStored(connectKey)
      .then((stored) => {
        if (
          stored === null ||
          stored === "" ||
          host.address() ||
          offerGeneration > 0
        ) {
          return;
        }
        const address = JSON.parse(stored) as HostAddress;
        if (address.local !== true) {
          host.start(address);
        }
      })
      .catch(() => {});
  }
  function connect(address: HostAddress): void {
    userConnecting.set(true);
    connectInApp(address);
  }

  function connectInApp(address: HostAddress): void {
    offerError.set("");
    localStartFailure.set(undefined);
    host.start(address);
  }

  if (platform.os !== "web") {
    cleanup(
      UrlScheme.on("open", ({ url }) => {
        const template = templateLinkId(url);
        if (template !== undefined && template !== "") {
          requestedTemplate.set(template);
          return;
        }
        const offer = localOnlyDesktop ? undefined : parsePairingOffer(url);
        if (!offer) return;
        void applyPairingOffer(offer);
      }),
    );
  }
  // One look for an update, a minute after the host said hello, each run of the app: when there
  // is one, the way to Settings carries a mark. Nothing is installed on its own.
  let looked = false;
  effect(() => {
    if (looked || !host.can("upgrade.check")) {
      return;
    }
    looked = true;
    const timer = setTimeout(() => void checkForUpdates(host), updateLookMs);
    return (): void => {
      clearTimeout(timer);
    };
  });
  effect(() => {
    const current = host.address();
    if (
      shouldPersistHostAddress(current, {
        os: platform.os,
        hasConnected: host.hasConnected(),
        pageUrl: UrlScheme.url(),
        secureContext: (globalThis as { isSecureContext?: boolean })
          .isSecureContext,
      })
    ) {
      void Storage.setItem(connectKey, JSON.stringify(current)).catch(() => {});
    }
  });
  const c = computed(() => palette(colorScheme(), paletteId()));
  // The connection and loading screens use the same frame as the workspace.
  const win = useDesktopFrame();
  useStartupWindowBoundsGuard(win);
  const translucent = (): boolean =>
    layout() !== "phone" && desktopTranslucent();
  useWindowBackdrop(win, translucent);
  effect(() => {
    Scrollbar.setTheme(scrollbarTheme(c()));
  });
  return (
    <LanguageSettings.Provider value={language}>
      <ElementPicking.Provider value={elementPicker}>
        <Host.Provider value={host}>
          <PictureModes.Provider value={pictureMode}>
            <NotificationPreferences.Provider value={notifications}>
              <BrowserHostBridge.Provider value={browserHostBridge}>
                <AttachmentFiles.Provider value={attachmentFiles}>
                  <Palette.Provider value={c}>
                    <Fonts.Provider value={fonts}>
                      <Screen.Provider value={layout}>
                        <SafeArea
                          testID="app-safe-area"
                          style={{
                            backgroundColor: translucent()
                              ? "transparent"
                              : c().canvas,
                          }}
                        >
                          {/* A narrow desktop window can use the phone layout,
                            which has no caption to clear the traffic lights. */}
                          <If
                            when={
                              layout() === "phone" &&
                              trafficLightHeight(win) > 0
                            }
                          >
                            <View
                              desktop={{ windowDrag: true }}
                              style={{
                                height: trafficLightHeight(win),
                                flexShrink: 0,
                              }}
                            />
                          </If>
                          <If
                            when={showsWorkspace({
                              connected: host.hasConnected(),
                              everConnected: host.everConnected(),
                              settled: workspaceSettled(),
                            })}
                            else={
                              <View
                                style={{ ...grow, backgroundColor: c().canvas }}
                              >
                                <If
                                  when={
                                    layout() !== "phone"
                                      ? windowCaption(win)
                                      : undefined
                                  }
                                >
                                  {(native) => (
                                    <WindowCaption
                                      win={native()}
                                      title={PRODUCT}
                                    />
                                  )}
                                </If>
                                <If
                                  when={
                                    layout() !== "phone" &&
                                    !windowCaption(win) &&
                                    trafficLightHeight(win) > 0
                                  }
                                >
                                  <View
                                    desktop={{ windowDrag: true }}
                                    style={{
                                      height: trafficLightHeight(win),
                                      flexShrink: 0,
                                    }}
                                  />
                                </If>
                                <If
                                  when={
                                    loadingWorkspace() || !workspaceSettled()
                                  }
                                  else={
                                    <Connection
                                      layout={layout()}
                                      mode={mode}
                                      resuming={startingLocal()}
                                      localFailure={localStartFailure()}
                                      offerError={offerError()}
                                      onRetryLocal={bootLocalHost}
                                      onConnect={connect}
                                    />
                                  }
                                >
                                  <Revealed>
                                    <WorkspaceSkeleton layout={layout()} />
                                  </Revealed>
                                </If>
                              </View>
                            }
                          >
                            <Workspace
                              layout={layout()}
                              theme={theme()}
                              onTheme={changeTheme}
                              paletteId={paletteId()}
                              onPalette={changePalette}
                              chatWidth={chatWidth()}
                              onChatWidth={changeChatWidth}
                              chatRail={chatRail()}
                              onChatRail={changeChatRail}
                              onFonts={changeFonts}
                            />
                          </If>
                          {/* Over whatever is open: the word ssh is waiting for, while an SSH
                          host is being connected from any page. */}
                          <SshPromptDialog phone={layout() === "phone"} />
                        </SafeArea>
                        {/* The update under way, over everything: the host is away for part of it. */}
                        <UpgradeOverlay layout={layout()} />
                        <NotificationHost />
                        <ElementPickerOverlay />
                        {attachmentFiles.writer()}
                      </Screen.Provider>
                    </Fonts.Provider>
                  </Palette.Provider>
                </AttachmentFiles.Provider>
              </BrowserHostBridge.Provider>
            </NotificationPreferences.Provider>
          </PictureModes.Provider>
        </Host.Provider>
      </ElementPicking.Provider>
    </LanguageSettings.Provider>
  );
}

// Before anything the app does: what a page opened over plain http at another address lacks.
installRandomUUID();
mount(() => (
  <DialogOverlay.Provider value={NotificationHost}>
    <App />
  </DialogOverlay.Provider>
));

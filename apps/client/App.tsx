import type { Layout } from "./src/components";
import type { HostAddress } from "./src/services/host";
import { parsePairingOffer } from "@yuki/relay-contract";
import {
  appInfo,
  cleanup,
  colorScheme,
  computed,
  effect,
  mount,
  openUrl,
  platform,
  signal,
  Storage,
  UrlScheme,
  View,
  windowSize,
} from "nsh";
import { Scrollbar } from "nsh/base";
import { createAppearancePreferences } from "./src/app/appearance-preferences";
import { UpgradeOverlay } from "./src/app/upgrade-overlay";
import { Workspace } from "./src/app/workspace";
import { showsWorkspace } from "./src/app/workspace-gate";
import {
  Button,
  Fonts,
  grow,
  Label,
  palette,
  Palette,
  Revealed,
  row,
  SafeArea,
  Screen,
} from "./src/components";
import {
  createElementPicker,
  ElementPickerOverlay,
  ElementPicking,
} from "./src/components/element-picker";
import { PRODUCT } from "./src/product";
import {
  desktopTranslucent,
  windowCaption,
  trafficLightHeight,
  useDesktopFrame,
  useWindowBackdrop,
} from "./src/ui/desktop-frame";
import { WindowCaption } from "./src/ui/window-caption";
import { NotificationHost } from "./src/components/notifications";
import { settled } from "./src/components/pending";
import { scrollbarTheme } from "./src/components/scrollbar";
import { icon, space } from "./src/components/tokens";
import { createLanguagePreference, LanguageSettings, uiText } from "./src/i18n";
import { hasWorkspaceDrafts } from "./src/pages/chat/workspace-state";
import { hasArtifactDrafts } from "./src/services/artifacts";
import {
  composerReadyToRestart,
  resumeComposerOutbox,
} from "./src/pages/chat/composer-draft";
import { Connection, WorkspaceSkeleton } from "./src/pages/connection";
import { SshPromptDialog } from "./src/pages/settings/ssh/ssh-prompt-dialog";
import {
  canStartHost,
  isDesktopPlatform,
  startLocalHost,
} from "./src/pages/connection/local-host";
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
import { createHost, defaultAddress, Host } from "./src/services/host";
import { shouldPersistHostAddress } from "./src/services/host-storage-key";
import { createRelayProfileFromOffer } from "./src/services/relay-transport";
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

function App() {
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
  const openedOffer =
    platform.os === "web"
      ? undefined
      : parsePairingOffer(UrlScheme.url() ?? "");
  const forcedConnect = signal(Boolean(openedOffer));
  requestedTemplate.set(takeTemplateFromPage());
  const userConnecting = signal(false);
  const openingWeb = signal(false);
  const loadingWebWorkspace = () => {
    const page = UrlScheme.url();
    return (
      platform.os === "web" &&
      !!page &&
      !forcedConnect() &&
      !userConnecting() &&
      !host.address()?.relay &&
      host.address()?.origin === new URL(page).origin &&
      host.failures() === 0 &&
      !host.hasConnected()
    );
  };
  // The workspace's skeleton, once it appeared, stays its least time before the workspace.
  const workspaceSettled = settled(() => !loadingWebWorkspace());
  const startingLocal = signal(false);
  const offeredAddress = signal<HostAddress | undefined>(undefined);
  if (openedOffer) {
    void createRelayProfileFromOffer(openedOffer)
      .then((address) => offeredAddress.set(address))
      .catch(() => {});
  }
  const applicationVersion = appInfo().version ?? undefined;
  cleanup(() => host.start(null));
  if (initial) host.start(initial);
  if (!initial)
    void readStored(connectKey)
      .then(async (stored) => {
        if (!stored || host.address() || forcedConnect()) return;
        const address = JSON.parse(stored) as HostAddress;
        if (!address.local) {
          host.start(address);
          return;
        }
        if (!canStartHost) {
          forcedConnect.set(true);
          return;
        }
        startingLocal.set(true);
        host.watchUpgrade(address);
        try {
          const resumed = await startLocalHost();
          if (!host.address() && !forcedConnect())
            host.start({ ...resumed, local: true });
        } catch {
          if (!host.address() && !forcedConnect()) {
            if (host.upgrade()?.state === "running") host.start(address);
            else {
              host.watchUpgrade(null);
              forcedConnect.set(true);
            }
          }
        } finally {
          startingLocal.set(false);
        }
      })
      .catch(() => {});
  function connect(address: HostAddress) {
    if (openingWeb()) return;
    userConnecting.set(true);
    const current = UrlScheme.url();
    if (
      platform.os === "web" &&
      !address.relay &&
      (address.token || (current && address.origin !== new URL(current).origin))
    ) {
      void openWebHost(address);
      return;
    }
    connectInApp(address);
  }

  function connectInApp(address: HostAddress) {
    offeredAddress.set(undefined);
    forcedConnect.set(false);
    host.start(address);
  }

  async function openWebHost(address: HostAddress) {
    openingWeb.set(true);
    try {
      if (!address.token) {
        try {
          await fetch(new URL("/up", address.origin), {
            mode: "no-cors",
            signal: AbortSignal.timeout(3000),
          });
        } catch {
          connectInApp(address);
          return;
        }
      }
      const next = new URL(address.origin);
      if (address.token) next.searchParams.set("token", address.token);
      await host.action(async () => {
        if (!(await openUrl(next.href)).opened)
          throw new Error(uiText("connectCouldNotOpenAddress"));
      });
    } finally {
      openingWeb.set(false);
    }
  }
  if (platform.os !== "web")
    cleanup(
      UrlScheme.on("open", ({ url }) => {
        const template = templateLinkId(url);
        if (template) {
          requestedTemplate.set(template);
          return;
        }
        const offer = parsePairingOffer(url);
        if (!offer) return;
        forcedConnect.set(true);
        void createRelayProfileFromOffer(offer)
          .then((address) => offeredAddress.set(address))
          .catch(() => {});
      }),
    );
  // One look for an update, a minute after the host said hello, each run of the app: when there
  // is one, the way to Settings carries a mark. Nothing is installed on its own.
  let looked = false;
  effect(() => {
    if (looked || !host.can("upgrade.check")) return;
    looked = true;
    const timer = setTimeout(() => void checkForUpdates(host), updateLookMs);
    return () => clearTimeout(timer);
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
    )
      void Storage.setItem(connectKey, JSON.stringify(current)).catch(() => {});
  });
  const c = computed(() => palette(colorScheme(), paletteId()));
  // The connection and loading screens use the same frame as the workspace.
  const win = useDesktopFrame();
  const translucent = () => layout() !== "phone" && desktopTranslucent();
  useWindowBackdrop(win, translucent);
  effect(() => Scrollbar.setTheme(scrollbarTheme(c())));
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
                              changingHost: forcedConnect(),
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
                                    loadingWebWorkspace() || !workspaceSettled()
                                  }
                                  else={
                                    <Connection
                                      initial={
                                        offeredAddress() ?? host.address()
                                      }
                                      layout={layout()}
                                      resuming={startingLocal()}
                                      openingWeb={openingWeb()}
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
                              onConnect={() => {
                                forcedConnect.set(true);
                                host.start(null);
                              }}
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
mount(App);

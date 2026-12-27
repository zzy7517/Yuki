import {
  type HostAddress,
  defaultAddress,
  type createHost,
} from "../services/host";
import { cleanup, platform, signal, UrlScheme } from "nsh";
import { parsePairingOffer } from "@yuki/relay-contract";
import { uiText } from "../i18n";
import { startLocalHost } from "../pages/connection/local-host";
import {
  connectionMode,
  localHostFailure,
  type LocalHostFailure,
  shouldShowLoadingSkeleton,
} from "../pages/connection/mode";
import {
  requestedTemplate,
  takeTemplateFromPage,
  templateLinkId,
} from "../pages/templates/link";
import {
  createRelayProfileFromOffer,
  ExpiredPairingError,
} from "../services/relay-transport";
import { rememberedHost } from "../services/remembered-host";
import { settled } from "../ui/pending";

export interface AppConnection {
  mode: ReturnType<typeof connectionMode>;
  loadingWorkspace: () => boolean;
  workspaceSettled: () => boolean;
  startingLocal: () => boolean;
  localStartFailure: () => LocalHostFailure | undefined;
  offerError: () => string;
  bootLocalHost: () => void;
  connect: (address: HostAddress) => void;
}

/** Only the latest boot or pairing request may install an address or update the prompt. */
export function createAppConnection(
  host: ReturnType<typeof createHost>,
): AppConnection {
  const initial = defaultAddress();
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
    void resumeLocal(revision);
  }

  async function resumeLocal(revision: number): Promise<void> {
    const previous = await rememberedHost();
    if (revision !== localBootGeneration) {
      return;
    }
    const storedLocal = previous?.local === true ? previous : undefined;
    if (storedLocal) {
      host.watchUpgrade(storedLocal);
    }
    try {
      const resumed = await startLocalHost();
      if (revision === localBootGeneration && !host.address()) {
        host.start({ ...resumed, local: true });
      }
    } catch (error) {
      if (revision !== localBootGeneration) {
        return;
      }
      if (storedLocal && host.upgrade()?.state === "running") {
        host.start(storedLocal);
      } else {
        host.watchUpgrade(null);
        localStartFailure.set(localHostFailure(error));
      }
    } finally {
      if (revision === localBootGeneration) {
        startingLocal.set(false);
      }
    }
  }

  async function resumeMobile(): Promise<void> {
    const address = await rememberedHost();
    if (
      address &&
      address.local !== true &&
      !host.address() &&
      offerGeneration === 0
    ) {
      host.start(address);
    }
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
    void resumeMobile();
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
        if (!offer) {
          return;
        }
        void applyPairingOffer(offer);
      }),
    );
  }
  return {
    mode,
    loadingWorkspace,
    workspaceSettled,
    startingLocal,
    localStartFailure,
    offerError,
    bootLocalHost,
    connect,
  };
}

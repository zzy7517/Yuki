import { type Layout, colors, grow } from "../../ui";

import { type HostAddress, useHost } from "../../services/host";
import { type ConnectionFailure, diagnose } from "./diagnostics";
import { parsePairingOffer } from "@yuki/relay-contract";
import { cleanup, effect, signal, type Signal, View, type JSX } from "nsh";

import { uiText } from "../../i18n";
import { PRODUCT } from "../../product";

import {
  createRelayProfileFromOffer,
  ExpiredPairingError,
  selectDialCredential,
} from "../../services/relay-transport";
import { ConnectionDialog, LostPhoneConnection } from "./connection-errors";

import type { LocalHostFailure, ConnectionMode } from "./mode";
import { PhonePairingForm, TabletPairingDialog } from "./phone-form";
import { Scanner } from "./scanner";
import { WorkspaceSkeleton } from "./workspace-skeleton";
export { WorkspaceSkeleton } from "./workspace-skeleton";

const failureText = {
  protocol: ["connectIncompatible", "connectUpdateBoth"],
  address: ["connectCannotReach", "connectCheckAddress"],
  "not-yuki": ["connectWrongHost", "connectCheckPort"],
  local: ["connectStartFailed", "connectLocalRetryHint"],
  token: ["connectTokenWrong", "connectLocalRetryHint"],
  offline: ["connectDownloadOffline", "connectRetryNetwork"],
  checksum: ["connectChecksumFailure", "connectChecksumDetails"],
  lost: ["connectLostTitle", "connectAgentsContinue"],
} as const;

function createPairingInput(begin: (address: HostAddress) => void): {
  pairingLink: Signal<string>;
  pasteOpen: Signal<boolean>;
  scanned: Signal<boolean>;
  scanFailure: Signal<"unavailable" | "invalid" | undefined>;
  formError: Signal<string>;
  preparing: Signal<boolean>;
  code: (text: string) => void;
  pair: (text: string, fromScanner: boolean) => Promise<void>;
  editPairingLink: (value: string) => void;
} {
  const pairingLink = signal("");
  const pasteOpen = signal(false);
  const scanned = signal(false);
  const scanFailure = signal<"unavailable" | "invalid">();
  const formError = signal("");
  const preparing = signal(false);
  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  function code(text: string): void {
    scanned.set(false);
    void pair(text, true);
  }

  async function pair(text: string, fromScanner: boolean): Promise<void> {
    if (preparing()) {
      return;
    }
    const invalid = (): void => {
      if (fromScanner) {
        scanFailure.set("invalid");
      } else {
        formError.set(uiText("connectInvalidCode"));
      }
    };
    const offer = parsePairingOffer(text);
    if (!offer) {
      invalid();
      return;
    }
    formError.set("");
    scanFailure.set(undefined);
    preparing.set(true);
    try {
      const profiled = await createRelayProfileFromOffer(offer);
      if (!disposed) {
        pairingLink.set("");
        pasteOpen.set(false);
        begin(profiled);
      }
    } catch (error) {
      if (disposed) {
        return;
      }
      if (error instanceof ExpiredPairingError) {
        formError.set(uiText("connectPairingExpired"));
      } else {
        invalid();
      }
    } finally {
      if (!disposed) {
        preparing.set(false);
      }
    }
  }

  function editPairingLink(value: string): void {
    pairingLink.set(value);
    if (formError() !== "") {
      formError.set("");
    }
    if (scanFailure() !== undefined) {
      scanFailure.set(undefined);
    }
  }

  return {
    pairingLink,
    pasteOpen,
    scanned,
    scanFailure,
    formError,
    preparing,
    code,
    pair,
    editPairingLink,
  };
}

const scanLabel = (): string => uiText("connectScanComputerCode");

export function Connection(props: {
  layout: Layout;
  resuming: boolean;
  mode: ConnectionMode;
  localFailure?: LocalHostFailure;
  offerError?: string;
  onRetryLocal: () => void;
  onConnect: (address: HostAddress) => void;
}): JSX.Element {
  const c = colors();
  const host = useHost();
  const localOnlyDesktop = (): boolean => props.mode === "desktop-local";
  const mobilePair = (): boolean => props.mode === "mobile-pair";
  const {
    pairingLink,
    pasteOpen,
    scanned,
    scanFailure,
    formError,
    preparing,
    code,
    pair,
    editPairingLink,
  } = createPairingInput(begin);
  const lost = host.paused() && host.hasConnected();
  const problem = signal<ConnectionFailure | undefined>(
    lost ? "lost" : undefined,
  );
  const attempt = signal<HostAddress | undefined>(
    lost ? (host.address() ?? undefined) : undefined,
  );
  const phone = (): boolean => props.layout === "phone" && !localOnlyDesktop();
  const activeProblem = (): ConnectionFailure | undefined =>
    problem() ?? (localOnlyDesktop() ? props.localFailure?.kind : undefined);
  const activeError = (): string =>
    formError() ||
    ((localOnlyDesktop() ? props.localFailure?.detail : props.offerError) ??
      "") ||
    "";
  const remoteFailure = (): boolean =>
    ["token", "address", "not-yuki", "protocol"].includes(
      activeProblem() ?? "",
    );
  const remoteReason = (): string => {
    if (activeProblem() === "protocol") {
      return uiText("connectUpdateBoth");
    }
    if (activeProblem() === "token") {
      return uiText("connectTokenWrongSentence");
    }
    return activeProblem() === "not-yuki"
      ? uiText("connectAddressNotYuki")
      : uiText("connectNetworkFailed");
  };
  const scanNotice = (): string =>
    scanFailure() === "invalid"
      ? uiText("connectInvalidCode")
      : uiText("connectScannerUnavailableLink");
  const connecting = (): boolean =>
    preparing() || (host.address() !== null && host.failures() === 0);
  const busy = (): boolean => connecting() || props.resuming;
  const message = (): string[] => {
    const next = activeProblem();
    if (next === "token" && props.mode === "web") {
      return [uiText("connectWebUnauthorized"), uiText("connectWebAuthorize")];
    }
    if (next) {
      return failureText[next].map((key) => uiText(key));
    }
    return [
      PRODUCT,
      uiText(localOnlyDesktop() ? "connectStartingLocalHost" : "connecting"),
    ];
  };
  let generation = 0;
  let diagnosedFor: HostAddress | undefined;
  let disposed = false;
  cleanup(() => {
    disposed = true;
    generation++;
  });

  effect(() => {
    const next = host.address();
    if (host.failures() < 1 || !next || host.hasConnected()) {
      return;
    }
    if (host.status() === "incompatible") {
      generation++;
      attempt.set(next);
      problem.set("protocol");
      return;
    }
    // A pending token can still finish an interrupted pairing after the invite expired.
    if (
      !next.tunnel &&
      next.relay &&
      selectDialCredential(next.relay) === null
    ) {
      generation++;
      host.start(null);
      attempt.set(undefined);
      problem.set(undefined);
      formError.set(uiText("connectPairingExpired"));
      return;
    }
    if (diagnosedFor === next) {
      return;
    }
    diagnosedFor = next;
    const revision = ++generation;
    void diagnose(next).then((reason) => {
      if (
        revision !== generation ||
        host.address() !== next ||
        host.hasConnected()
      ) {
        return;
      }
      attempt.set(next);
      const initialReason = reason === "lost" ? "address" : reason;
      problem.set(initialReason);
      if (initialReason === "token") {
        host.start(null);
      }
    });
  });

  effect(() => {
    const address = attempt();
    if (problem() !== "lost" || !address) {
      return;
    }
    let waiting = false;
    const timer = setInterval(() => {
      if (waiting) {
        return;
      }
      waiting = true;
      void diagnose(address)
        .then((reason) => {
          const ready = address.relay
            ? reason === "lost"
            : reason !== "address";
          if (
            ready &&
            !disposed &&
            problem() === "lost" &&
            attempt() === address &&
            host.address() === address &&
            host.paused()
          ) {
            begin(address);
          }
        })
        .finally(() => {
          waiting = false;
        });
    }, 5000);
    cleanup(() => {
      clearInterval(timer);
    });
  });

  function begin(address: HostAddress): void {
    generation++;
    diagnosedFor = undefined;
    formError.set("");
    scanFailure.set(undefined);
    problem.set(undefined);
    attempt.set(address);
    props.onConnect(address);
  }

  function submitPairingLink(): void {
    if (busy() || !pairingLink().trim()) {
      return;
    }
    void pair(pairingLink(), false);
  }

  function retryConnection(): void {
    if (localOnlyDesktop()) {
      generation++;
      diagnosedFor = undefined;
      problem.set(undefined);
      formError.set("");
      props.onRetryLocal();
      return;
    }
    const address = attempt() ?? host.address();
    if (address) {
      begin(address);
    }
  }

  function scanAnotherHost(): void {
    generation++;
    diagnosedFor = undefined;
    host.start(null);
    problem.set(undefined);
    formError.set("");
    attempt.set(undefined);
    pairingLink.set("");
    pasteOpen.set(false);
  }

  return (
    <View style={{ ...grow, backgroundColor: c().canvas }}>
      <If when={!phone()}>
        <WorkspaceSkeleton layout={props.layout} backdrop />
      </If>
      <View style={grow}>
        <If when={!mobilePair()}>
          <ConnectionDialog
            tablet={false}
            message={message()}
            problem={activeProblem()}
            address={attempt()}
            error={activeError()}
            lastOnline={host.lastOnline()}
            busy={!activeProblem()}
            onRetry={retryConnection}
          />
        </If>

        <If when={mobilePair()}>
          <If when={phone() && activeProblem() === "lost"}>
            <LostPhoneConnection
              address={attempt()}
              lastOnline={host.lastOnline()}
              onRetry={retryConnection}
              onChange={scanAnotherHost}
            />
          </If>
          <If when={!phone() && activeProblem() === "lost"}>
            <ConnectionDialog
              tablet
              message={message()}
              problem={activeProblem()}
              address={attempt()}
              error={activeError()}
              lastOnline={host.lastOnline()}
              onRetry={retryConnection}
              onChange={scanAnotherHost}
            />
          </If>
          {/* The full-screen scanner must have the surface to itself on tablets. */}
          <If when={activeProblem() !== "lost" && (phone() || !scanned())}>
            <If
              when={phone()}
              else={
                <TabletPairingDialog
                  remoteFailure={remoteFailure()}
                  remoteReason={remoteReason()}
                  canRetry={Boolean(attempt())}
                  connecting={connecting()}
                  busy={busy()}
                  scanFailure={Boolean(scanFailure())}
                  scanNotice={scanNotice()}
                  scanLabel={scanLabel()}
                  pasteOpen={pasteOpen()}
                  pairingLink={pairingLink()}
                  error={activeError()}
                  onScan={scan}
                  onRetry={retryConnection}
                  onTogglePaste={() => {
                    pasteOpen.set(true);
                  }}
                  onPairingLink={editPairingLink}
                  onSubmitLink={submitPairingLink}
                />
              }
            >
              <View style={{ width: "100%", ...grow }}>
                <PhonePairingForm
                  remoteFailure={remoteFailure()}
                  remoteReason={remoteReason()}
                  canRetry={Boolean(attempt())}
                  connecting={connecting()}
                  busy={busy()}
                  scanFailure={Boolean(scanFailure())}
                  scanNotice={scanNotice()}
                  scanLabel={scanLabel()}
                  pasteOpen={pasteOpen()}
                  pairingLink={pairingLink()}
                  error={activeError()}
                  onScan={scan}
                  onRetry={retryConnection}
                  onTogglePaste={() => {
                    pasteOpen.set(true);
                  }}
                  onPairingLink={editPairingLink}
                  onSubmitLink={submitPairingLink}
                  onDismissScan={() => {
                    scanFailure.set(undefined);
                  }}
                />
              </View>
            </If>
          </If>
        </If>
      </View>
      <If when={scanned()}>
        <Scanner
          onCode={code}
          onClose={() => {
            scanned.set(false);
          }}
          onUnavailable={() => {
            scanned.set(false);
            scanFailure.set("unavailable");
            pasteOpen.set(true);
          }}
        />
      </If>
    </View>
  );

  function scan(): void {
    formError.set("");
    scanFailure.set(undefined);
    scanned.set(true);
  }
}

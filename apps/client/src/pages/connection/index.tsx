import { type Layout, colors, grow } from "../../ui";

import { defaultAddress, type HostAddress, useHost } from "../../services/host";
import {
  type ConnectionFailure,
  diagnose,
  pairingMessages,
} from "./diagnostics";
import { createPairingInput } from "./pairing-input";
import { cleanup, effect, signal, View, type JSX } from "nsh";

import { uiText } from "../../i18n";
import { PRODUCT } from "../../product";

import { selectDialCredential } from "../../services/relay-transport";
import { ConnectionDialog, LostPhoneConnection } from "./connection-errors";

import type { LocalHostFailure, ConnectionMode } from "./mode";
import { PhonePairingForm, TabletPairingDialog } from "./phone-form";
import { Scanner } from "./scanner";
import { WorkspaceSkeleton } from "./workspace-skeleton";
export { WorkspaceSkeleton } from "./workspace-skeleton";

const failureText = {
  ...pairingMessages,
  protocol: ["connectIncompatible", "connectUpdateBoth"],
  address: ["connectCannotReach", "connectCheckAddress"],
  "not-yuki": ["connectWrongHost", "connectCheckPort"],
  local: ["connectStartFailed", "connectLocalRetryHint"],
  token: ["connectTokenWrong", "connectLocalRetryHint"],
  offline: ["connectDownloadOffline", "connectRetryNetwork"],
  checksum: ["connectChecksumFailure", "connectChecksumDetails"],
  lost: ["connectLostTitle", "connectAgentsContinue"],
} as const;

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
    [
      "token",
      "address",
      "not-yuki",
      "protocol",
      "denied",
      "identity",
      "ssh",
    ].includes(activeProblem() ?? "");
  const remoteReason = (): string => {
    const issue = host.pairingIssue();
    if (issue) {
      return uiText(pairingMessages[issue][1]);
    }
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
      uiText(
        localOnlyDesktop() && !host.address()?.relay
          ? "connectStartingLocalHost"
          : "connecting",
      ),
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
    const issue = host.pairingIssue();
    if (issue && issue !== "expired") {
      generation++;
      attempt.set(next);
      problem.set(issue);
      return;
    }
    // A pending token can still finish an interrupted pairing after the invite expired.
    if (
      issue === "expired" ||
      (!next.tunnel && next.relay && selectDialCredential(next.relay) === null)
    ) {
      generation++;
      if (!mobilePair()) {
        attempt.set(next);
        problem.set("expired");
        return;
      }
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

  function returnToDefault(): void {
    if (localOnlyDesktop()) {
      generation++;
      diagnosedFor = undefined;
      problem.set(undefined);
      formError.set("");
      attempt.set(undefined);
      props.onRetryLocal();
      return;
    }
    const site = defaultAddress();
    if (site) {
      begin(site);
    }
  }

  function retryConnection(): void {
    const address = host.address() ?? attempt();
    if (localOnlyDesktop() && !address?.relay) {
      returnToDefault();
    } else if (address) {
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
            onChange={attempt()?.relay ? returnToDefault : undefined}
            changeLabel={uiText(
              localOnlyDesktop() ? "devboxLocal" : "devboxSite",
            )}
            onRetry={retryConnection}
            onSelect={begin}
          />
        </If>

        <If when={mobilePair()}>
          <If when={phone() && activeProblem() === "lost"}>
            <LostPhoneConnection
              address={attempt()}
              lastOnline={host.lastOnline()}
              onRetry={retryConnection}
              onSelect={begin}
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
              onSelect={begin}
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
                  onSelect={begin}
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
                  onSelect={begin}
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

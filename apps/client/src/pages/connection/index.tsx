import type { Layout } from "../../components";
import type { HostAddress } from "../../services/host";
import type { ConnectionFailure } from "./diagnostics";
import { parsePairingOffer } from "@yuki/relay-contract";
import { cleanup, effect, signal, View } from "nsh";
import { colors, grow } from "../../components";
import { uiText } from "../../i18n";
import { PRODUCT } from "../../product";
import { useHost } from "../../services/host";
import { createRelayProfileFromOffer } from "../../services/relay-transport";
import { ConnectionDialog, LostPhoneConnection } from "./connection-errors";
import { diagnose } from "./diagnostics";
import type { LocalHostFailure, ConnectionMode } from "./mode";
import { PhonePairingForm, TabletPairingDialog } from "./phone-form";
import { Scanner } from "./scanner";
import { WorkspaceSkeleton } from "./workspace-skeleton";
export { WorkspaceSkeleton } from "./workspace-skeleton";

const failureText = {
  address: ["connectCannotReach", "connectCheckAddress"],
  "not-yuki": ["connectWrongHost", "connectCheckPort"],
  local: ["connectStartFailed", "connectLocalRetryHint"],
  token: ["connectTokenWrong", "connectLocalRetryHint"],
  offline: ["connectDownloadOffline", "connectRetryNetwork"],
  checksum: ["connectChecksumFailure", "connectChecksumDetails"],
  lost: ["connectLostTitle", "connectAgentsContinue"],
} as const;

export function Connection(props: {
  layout: Layout;
  resuming: boolean;
  mode: ConnectionMode;
  localFailure?: LocalHostFailure;
  offerError?: string;
  onRetryLocal: () => void;
  onConnect: (address: HostAddress) => void;
}) {
  const c = colors();
  const host = useHost();
  const localOnlyDesktop = () => props.mode === "desktop-local";
  const mobilePair = () => props.mode === "mobile-pair";
  const pairingLink = signal("");
  const pasteOpen = signal(false);
  const scanned = signal(false);
  const scanFailure = signal<"unavailable" | "invalid" | undefined>(undefined);
  const error = signal("");
  const problem = signal<ConnectionFailure | undefined>(
    host.paused() ? "lost" : undefined,
  );
  const attempt = signal<HostAddress | undefined>(
    host.paused() ? (host.address() ?? undefined) : undefined,
  );
  const phone = () => props.layout === "phone" && !localOnlyDesktop();
  const activeProblem = () =>
    problem() ?? (localOnlyDesktop() ? props.localFailure?.kind : undefined);
  const activeError = () =>
    error() ||
    (localOnlyDesktop() ? props.localFailure?.detail : props.offerError) ||
    "";
  const remoteFailure = () =>
    ["token", "address", "not-yuki"].includes(activeProblem() ?? "");
  const remoteReason = () =>
    activeProblem() === "token"
      ? uiText("connectTokenWrongSentence")
      : activeProblem() === "not-yuki"
        ? uiText("connectAddressNotYuki")
        : uiText("connectNetworkFailed");
  const scanNotice = () =>
    scanFailure() === "invalid"
      ? uiText("connectInvalidCode")
      : uiText("connectScannerUnavailableLink");
  const connecting = () => !!host.address() && host.failures() === 0;
  const busy = () => connecting() || props.resuming;
  const message = () => {
    const next = activeProblem();
    if (next === "token" && props.mode === "web")
      return [uiText("connectWebUnauthorized"), uiText("connectWebAuthorize")];
    if (next) return failureText[next].map((key) => uiText(key));
    return [
      PRODUCT,
      uiText(localOnlyDesktop() ? "connectStartingLocalHost" : "connecting"),
    ];
  };
  let generation = 0;
  let diagnosedFor: HostAddress | undefined;

  effect(() => {
    const next = host.address();
    if (
      host.failures() < 1 ||
      !next ||
      host.hasConnected() ||
      diagnosedFor === next
    )
      return;
    diagnosedFor = next;
    const revision = ++generation;
    void diagnose(next).then((reason) => {
      if (
        revision !== generation ||
        host.address() !== next ||
        host.hasConnected()
      )
        return;
      attempt.set(next);
      const initialReason = reason === "lost" ? "address" : reason;
      problem.set(initialReason);
      if (initialReason === "token") host.start(null);
    });
  });

  effect(() => {
    const address = attempt();
    if (problem() !== "lost" || !address) return;
    let waiting = false;
    const timer = setInterval(() => {
      if (waiting) return;
      waiting = true;
      void diagnose(address)
        .then((reason) => {
          const ready = address.relay
            ? reason === "lost"
            : reason !== "address";
          if (ready && problem() === "lost") begin(address);
        })
        .finally(() => {
          waiting = false;
        });
    }, 5000);
    cleanup(() => clearInterval(timer));
  });

  function begin(address: HostAddress) {
    generation++;
    diagnosedFor = undefined;
    error.set("");
    scanFailure.set(undefined);
    problem.set(undefined);
    attempt.set(address);
    props.onConnect(address);
  }

  function submitPairingLink() {
    if (busy() || !pairingLink().trim()) return;
    const offer = parsePairingOffer(pairingLink());
    if (!offer) {
      error.set(uiText("connectInvalidCode"));
      return;
    }
    error.set("");
    scanFailure.set(undefined);
    void createRelayProfileFromOffer(offer)
      .then((profiled) => {
        pairingLink.set("");
        pasteOpen.set(false);
        begin(profiled);
      })
      .catch(() => error.set(uiText("connectInvalidCode")));
  }

  function code(text: string) {
    scanned.set(false);
    const offer = parsePairingOffer(text);
    if (!offer) {
      scanFailure.set("invalid");
      return;
    }
    void createRelayProfileFromOffer(offer)
      .then((profiled) => {
        pairingLink.set("");
        pasteOpen.set(false);
        begin(profiled);
      })
      .catch(() => scanFailure.set("invalid"));
  }

  function editPairingLink(value: string) {
    pairingLink.set(value);
    if (error()) error.set("");
    if (scanFailure()) scanFailure.set(undefined);
  }

  function retryConnection() {
    if (localOnlyDesktop()) {
      generation++;
      diagnosedFor = undefined;
      problem.set(undefined);
      error.set("");
      props.onRetryLocal();
      return;
    }
    const address = attempt() ?? host.address();
    if (address) begin(address);
  }

  function scanAnotherHost() {
    generation++;
    diagnosedFor = undefined;
    host.start(null);
    problem.set(undefined);
    error.set("");
    attempt.set(undefined);
    pairingLink.set("");
    pasteOpen.set(false);
  }

  const scanLabel = () => uiText("connectScanComputerCode");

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
                  onTogglePaste={() => pasteOpen.set(true)}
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
                  onTogglePaste={() => pasteOpen.set(true)}
                  onPairingLink={editPairingLink}
                  onSubmitLink={submitPairingLink}
                  onDismissScan={() => scanFailure.set(undefined)}
                />
              </View>
            </If>
          </If>
        </If>
      </View>
      <If when={scanned()}>
        <Scanner
          onCode={code}
          onClose={() => scanned.set(false)}
          onUnavailable={() => {
            scanned.set(false);
            scanFailure.set("unavailable");
            pasteOpen.set(true);
          }}
        />
      </If>
    </View>
  );

  function scan() {
    error.set("");
    scanFailure.set(undefined);
    scanned.set(true);
  }
}

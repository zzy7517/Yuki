import type { Layout } from "../../components";
import type { HostAddress } from "../../services/host";
import type { ConnectionFailure } from "./diagnostics";
import { parsePairingOffer } from "@yuki/relay-contract";
import { cleanup, effect, platform, signal, View } from "nsh";
import { Button, colors, grow, Header, Label, row } from "../../components";
import { control, opacity, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { PRODUCT } from "../../product";
import { isFlatpak } from "../../services/flatpak";
import { addressFrom, useHost } from "../../services/host";
import { isRelayPlaceholderOrigin } from "../../services/host-storage-key";
import { problemText } from "../../services/problem-text";
import { createRelayProfileFromOffer } from "../../services/relay-transport";
import { ConnectionError, LostPhoneConnection } from "./connection-errors";
import { diagnose } from "./diagnostics";
import { HostFields } from "./host-fields";
import { canStartHost, isDesktopPlatform, startLocalHost } from "./local-host";
import { connectionMode, localFailureKind, type ConnectionMode } from "./mode";
import {
  PhoneConnectionForm,
  PhonePairingForm,
  TabletPairingCard,
} from "./phone-form";
import { Scanner } from "./scanner";
import { cardWidth, ConnectionMessage, LocationOption } from "./visuals";
import { WorkspaceSkeleton } from "./workspace-skeleton";
export { WorkspaceSkeleton } from "./workspace-skeleton";

const failureText = {
  address: ["connectCannotReach", "connectCheckAddress"],
  "not-yuki": ["connectWrongHost", "connectCheckPort"],
  local: ["connectStartFailed", "connectFixOrSwitch"],
  offline: ["connectDownloadOffline", "connectRetryNetwork"],
  checksum: ["connectChecksumFailure", "connectChecksumDetails"],
  lost: ["connectLostTitle", "connectAgentsContinue"],
} as const;

function shownAddress(address?: HostAddress | null) {
  if (!address) return "";
  if (isRelayPlaceholderOrigin(address.origin)) {
    return (
      address.relay?.hostName?.trim() ||
      address.relay?.url ||
      address.relay?.relayHostId ||
      ""
    );
  }
  if (!address.origin) return "";
  const url = new URL(address.origin);
  return url.protocol === "http:" ? url.host : address.origin;
}

export function Connection(props: {
  initial: HostAddress | null;
  layout: Layout;
  resuming: boolean;
  openingWeb?: boolean;
  flatpak?: boolean;
  mode?: ConnectionMode;
  localFailure?: ConnectionFailure;
  localError?: string;
  offerError?: string;
  onRetryLocal?: () => void;
  onConnect: (address: HostAddress) => void;
}) {
  const c = colors();
  const host = useHost();
  const inFlatpak = props.flatpak ?? isFlatpak;
  const mode = () =>
    props.mode ?? connectionMode({ os: platform.os, flatpak: inFlatpak });
  const localOnlyDesktop = () => mode() === "desktop-local";
  const mobilePair = () => mode() === "mobile-pair";
  const allowLocalHost = canStartHost && !inFlatpak;
  const draft = signal(shownAddress(props.initial));
  const token = signal(props.initial?.token ?? "");
  const pendingRelay = signal<HostAddress["relay"]>(props.initial?.relay);
  const pendingOrigin = signal<string | undefined>(
    props.initial?.relay ? props.initial.origin : undefined,
  );
  const remote = signal(Boolean(props.initial?.origin) || !allowLocalHost);
  const pairingLink = signal("");
  const pasteOpen = signal(false);
  const scanned = signal(false);
  const scanFailure = signal<"unavailable" | "invalid" | undefined>(undefined);
  const unavailable = () =>
    mobilePair()
      ? uiText("connectScannerUnavailableLink")
      : uiText("connectScannerUnavailable");
  const starting = signal(false);
  const error = signal("");
  const problem = signal<ConnectionFailure | undefined>(
    host.paused() ? "lost" : undefined,
  );
  const attempt = signal<HostAddress | undefined>(
    host.paused() ? (host.address() ?? undefined) : undefined,
  );
  const phone = () => props.layout === "phone" && !isDesktopPlatform;
  const desktop = () => props.layout === "desktop" || isDesktopPlatform;
  const tablet = () => !phone() && !desktop();
  const activeProblem = () =>
    problem() ?? (localOnlyDesktop() ? props.localFailure : undefined);
  const activeError = () =>
    error() || (localOnlyDesktop() ? props.localError : props.offerError) || "";
  const remoteFailure = () =>
    (mobilePair() || !desktop()) &&
    ["token", "address", "not-yuki"].includes(activeProblem() ?? "");
  const remoteReason = () =>
    activeProblem() === "token"
      ? uiText("connectTokenWrongSentence")
      : activeProblem() === "not-yuki"
        ? uiText("connectAddressNotYuki")
        : uiText("connectNetworkFailed");
  const scanNotice = () =>
    scanFailure() === "invalid" ? uiText("connectInvalidCode") : unavailable();
  const connecting = () =>
    props.openingWeb || (!!host.address() && host.failures() === 0);
  const localBusy = () => starting() || props.resuming;
  const busy = () => connecting() || localBusy();
  const failure = () => {
    const next = activeProblem();
    if (!next) return undefined;
    if (localOnlyDesktop()) {
      if (next === "local") {
        return [
          uiText("connectStartFailed"),
          uiText("connectLocalRetryHint"),
        ] as const;
      }
      if (next === "token") {
        return [
          uiText("connectTokenWrong"),
          uiText("connectLocalRetryHint"),
        ] as const;
      }
    }
    return next !== "token"
      ? failureText[next].map((key) => uiText(key))
      : undefined;
  };
  let generation = 0;
  let diagnosedFor: HostAddress | undefined;

  effect(() => {
    if (props.initial) {
      draft.set(shownAddress(props.initial));
      token.set(props.initial.token ?? "");
      pendingRelay.set(props.initial.relay);
      pendingOrigin.set(props.initial.relay ? props.initial.origin : undefined);
      remote.set(true);
    }
  });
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

  function connect() {
    if (busy() || !draft().trim()) return;
    const offer = parsePairingOffer(draft());
    if (offer) {
      void createRelayProfileFromOffer(offer)
        .then((profiled) => {
          draft.set(shownAddress(profiled));
          token.set("");
          pendingRelay.set(profiled.relay);
          pendingOrigin.set(profiled.origin);
          begin(profiled);
        })
        .catch((cause) => error.set(problemText(cause)));
      return;
    }
    try {
      const relay = pendingRelay();
      const preservedOrigin = relay ? pendingOrigin() : undefined;
      begin({
        origin: preservedOrigin ?? addressFrom(draft()),
        token: token().trim() || undefined,
        ...(relay ? { relay } : {}),
      });
    } catch (cause) {
      error.set(problemText(cause));
    }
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

  async function launch() {
    if (busy() || !allowLocalHost) return;
    generation++;
    diagnosedFor = undefined;
    host.start(null);
    error.set("");
    problem.set(undefined);
    starting.set(true);
    try {
      begin({ ...(await startLocalHost()), local: true });
    } catch (cause) {
      error.set(problemText(cause));
      problem.set(localFailureKind(cause));
    } finally {
      starting.set(false);
    }
  }

  function change() {
    generation++;
    diagnosedFor = undefined;
    host.start(null);
    problem.set(undefined);
    error.set("");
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
        draft.set(shownAddress(profiled));
        token.set("");
        pendingRelay.set(profiled.relay);
        pendingOrigin.set(profiled.origin);
        pairingLink.set("");
        pasteOpen.set(false);
        begin(profiled);
      })
      .catch(() => scanFailure.set("invalid"));
  }

  function edit(set: (value: string) => void, value: string) {
    set(value);
    pendingRelay.set(undefined);
    pendingOrigin.set(undefined);
    if (error()) error.set("");
    if (scanFailure()) scanFailure.set(undefined);
    if (problem() === "token") problem.set(undefined);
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
      if (props.onRetryLocal) props.onRetryLocal();
      else void launch();
      return;
    }
    if (
      ["local", "offline", "checksum"].includes(activeProblem() ?? "") ||
      attempt()?.local
    )
      void launch();
    else if (attempt()) begin(attempt()!);
  }

  function useAnotherHost() {
    change();
    attempt.set(undefined);
    draft.set("");
    token.set("");
    pairingLink.set("");
    pasteOpen.set(false);
    pendingRelay.set(undefined);
    pendingOrigin.set(undefined);
  }

  const scanLabel = () => uiText("connectScanComputerCode");

  return (
    <View style={{ ...grow, backgroundColor: c().canvas }}>
      <If when={!phone()}>
        <WorkspaceSkeleton layout={props.layout} backdrop />
      </If>
      <View
        style={{
          ...grow,
          justifyContent: phone() ? "flex-start" : "center",
          alignItems: "center",
          padding: phone() ? 0 : space[24],
        }}
      >
        <If when={localOnlyDesktop()}>
          <If
            when={failure()}
            else={
              <View
                style={{
                  width: "100%",
                  maxWidth: cardWidth,
                  borderWidth: 1,
                  borderColor: c().strong,
                  backgroundColor: c().canvas,
                }}
              >
                <Header
                  title={PRODUCT}
                  layout={props.layout}
                  inset={space[16]}
                  dialog
                />
                <View style={{ padding: space[16], gap: space[12] }}>
                  <Label tone="mutedInk">
                    {uiText("connectStartingLocalHost")}
                  </Label>
                </View>
                <View
                  style={{
                    ...row,
                    justifyContent: "flex-end",
                    borderTopWidth: 1,
                    borderColor: c().border,
                    padding: space[12],
                    paddingHorizontal: space[16],
                  }}
                >
                  <Button
                    label={uiText("retry")}
                    tone="primary"
                    size={control.sm}
                    style={{ paddingHorizontal: space[12] }}
                    busy={busy()}
                    disabled={busy()}
                    onPress={retryConnection}
                  />
                </View>
              </View>
            }
          >
            <ConnectionError
              layout={props.layout}
              tablet={false}
              message={failure()!}
              problem={activeProblem()}
              address={attempt()}
              error={activeError()}
              lastOnline={host.lastOnline()}
              allowChange={false}
              onRetry={retryConnection}
            />
          </If>
        </If>

        <If when={mobilePair()}>
          <If when={phone() && activeProblem() === "lost"}>
            <LostPhoneConnection
              address={attempt()}
              lastOnline={host.lastOnline()}
              changeLabel={uiText("connectScanAnotherHost")}
              onRetry={retryConnection}
              onChange={useAnotherHost}
            />
          </If>
          <If when={!phone() && activeProblem() === "lost" && failure()}>
            <ConnectionError
              layout={props.layout}
              tablet
              message={failure()!}
              problem={activeProblem()}
              address={attempt()}
              error={activeError()}
              lastOnline={host.lastOnline()}
              changeLabel={uiText("connectScanAnotherHost")}
              onRetry={retryConnection}
              onChange={useAnotherHost}
            />
          </If>
          <If when={activeProblem() !== "lost"}>
            <If
              when={phone()}
              else={
                <TabletPairingCard
                  layout={props.layout}
                  remoteFailure={remoteFailure()}
                  remoteReason={remoteReason()}
                  canRetry={Boolean(attempt())}
                  connecting={Boolean(connecting())}
                  busy={Boolean(busy())}
                  localBusy={Boolean(localBusy())}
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
                  connecting={Boolean(connecting())}
                  busy={Boolean(busy())}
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

        <If when={!localOnlyDesktop() && !mobilePair()}>
          <If when={failure() && !phone() && !remoteFailure()}>
            <ConnectionError
              layout={props.layout}
              tablet={tablet()}
              message={failure()!}
              problem={activeProblem()}
              address={attempt()}
              error={activeError()}
              lastOnline={host.lastOnline()}
              onRetry={retryConnection}
              onChange={
                tablet() && activeProblem() === "lost" ? useAnotherHost : change
              }
            />
          </If>
          <If when={phone() && activeProblem() === "lost"}>
            <LostPhoneConnection
              address={attempt()}
              lastOnline={host.lastOnline()}
              onRetry={retryConnection}
              onChange={useAnotherHost}
            />
          </If>
          <If
            when={
              !failure() ||
              remoteFailure() ||
              (phone() && activeProblem() !== "lost")
            }
          >
            <View
              style={{
                width: "100%",
                ...(phone()
                  ? grow
                  : {
                      maxWidth: cardWidth,
                      borderWidth: 1,
                      borderColor: c().strong,
                    }),
                backgroundColor: c().canvas,
              }}
            >
              <If when={desktop()}>
                <Header
                  title={uiText("whereShouldHostRun")}
                  layout={props.layout}
                  inset={space[16]}
                  dialog
                />
              </If>
              <If when={tablet()}>
                <Header
                  title={
                    remoteFailure()
                      ? uiText("cantReachThisHost")
                      : uiText("connectToOneHostReachEvery")
                  }
                  layout={props.layout}
                  inset={space[16]}
                  dialog
                />
              </If>
              <If when={phone()}>
                <PhoneConnectionForm
                  address={draft()}
                  remoteFailure={remoteFailure()}
                  remoteReason={remoteReason()}
                  connecting={Boolean(connecting())}
                  busy={Boolean(busy())}
                  scanFailure={Boolean(scanFailure())}
                  scanNotice={scanNotice()}
                  scanLabel={scanLabel()}
                  error={activeError()}
                  onConnect={connect}
                  onDismissScan={() => scanFailure.set(undefined)}
                  onScan={scan}
                >
                  <HostFields
                    plain
                    address={draft()}
                    token={token()}
                    onAddress={(value) => edit(draft.set, value)}
                    onToken={(value) => edit(token.set, value)}
                    onSubmit={connect}
                  />
                </PhoneConnectionForm>
              </If>
              <If when={!phone()}>
                <View
                  style={{
                    padding: space[16],
                    gap: tablet() ? space[16] : space[12],
                  }}
                >
                  <If
                    when={desktop()}
                    else={
                      <Label tone="mutedInk">
                        {remoteFailure()
                          ? remoteReason()
                          : uiText("thePhoneIsOnlyAScreen")}
                      </Label>
                    }
                  >
                    <View style={{ gap: space[8] }}>
                      <LocationOption
                        title={
                          localBusy()
                            ? uiText("starting")
                            : uiText("runOnThisComputer")
                        }
                        description={
                          inFlatpak
                            ? uiText("flatpakLocalHostUnavailable")
                            : uiText("theHostAndItsDataStay")
                        }
                        selected={false}
                        disabled={!allowLocalHost || busy()}
                        onPress={() => void launch()}
                      />
                      <LocationOption
                        title={uiText("connectToAnExistingHost")}
                        description={uiText("thisComputerIsOnlyAScreen")}
                        selected={remote() && !localBusy()}
                        disabled={busy()}
                        onPress={() => remote.set(true)}
                      />
                    </View>
                  </If>
                  <If when={remote() || !desktop()}>
                    <HostFields
                      address={draft()}
                      token={token()}
                      tablet={tablet()}
                      tokenWrong={tablet() && activeProblem() === "token"}
                      onAddress={(value) => edit(draft.set, value)}
                      onToken={(value) => edit(token.set, value)}
                      onSubmit={connect}
                    />
                    <ConnectionMessage
                      error={
                        activeError() ||
                        (desktop() && activeProblem() === "token"
                          ? uiText("connectTokenWrong")
                          : "")
                      }
                      detail={
                        desktop() && activeProblem() === "token"
                          ? uiText("getANewLinkFromThe")
                          : undefined
                      }
                    />
                  </If>
                </View>
                <View
                  style={{
                    ...row,
                    justifyContent: "space-between",
                    borderTopWidth: 1,
                    borderColor: c().border,
                    gap: tablet() ? space[8] : space[12],
                    padding: space[12],
                    paddingHorizontal: space[16],
                  }}
                >
                  <If when={tablet() && !remoteFailure()}>
                    <Button
                      label={scanLabel()}
                      size={control.touch}
                      labelVariant="body"
                      style={{ flex: 1, paddingHorizontal: space[12] }}
                      onPress={scan}
                      disabled={busy()}
                      dimDisabled={false}
                    />
                  </If>
                  <If when={desktop()}>
                    <Label variant="small" tone="muted" style={{ flex: 1 }}>
                      {inFlatpak
                        ? uiText("flatpakLocalHostFooter")
                        : uiText("theTwoKeepSeparateDataSwitching")}
                    </Label>
                  </If>
                  <If when={tablet() && remoteFailure()}>
                    <View style={{ flex: 1 }} />
                  </If>
                  <If when={remote() || !desktop()}>
                    <Button
                      label={
                        remoteFailure() ? uiText("retry") : uiText("connect")
                      }
                      tone="primary"
                      size={tablet() ? control.touch : undefined}
                      style={
                        tablet()
                          ? {
                              paddingHorizontal: space[24],
                              opacity:
                                !draft().trim() || localBusy()
                                  ? opacity.disabled
                                  : 1,
                            }
                          : { paddingHorizontal: space[12] }
                      }
                      disabled={!draft().trim() || localBusy()}
                      busy={connecting()}
                      onPress={connect}
                    />
                  </If>
                </View>
              </If>
            </View>
          </If>
        </If>
      </View>
      <If when={scanned()}>
        <Scanner
          onCode={code}
          onClose={() => scanned.set(false)}
          onUnavailable={() => {
            scanned.set(false);
            reportUnavailable();
          }}
        />
      </If>
    </View>
  );

  function scan() {
    error.set("");
    scanFailure.set(undefined);
    if (platform.os === "web") {
      reportUnavailable();
      return;
    }
    scanned.set(true);
  }

  function reportUnavailable() {
    if (mobilePair()) {
      scanFailure.set("unavailable");
      pasteOpen.set(true);
    } else if (phone()) {
      scanFailure.set("unavailable");
    } else {
      error.set(unavailable());
    }
  }
}

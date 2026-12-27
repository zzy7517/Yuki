import { isRecord, isStringArray, parseJson } from "@yuki/json";
import type { RelayHostProfile } from "../../src/services/relay-transport";
import { Screen } from "../../src/ui";
import { platform, mount, signal, Storage, Text, View, windowSize } from "nsh";

import { Connection } from "../../src/pages/connection";
import {
  connectionMode,
  localHostFailure,
} from "../../src/pages/connection/mode";
import { LocalHostError } from "../../src/pages/connection/local-host";
import { ReconnectingBanner } from "../../src/pages/connection/reconnecting-banner";
import { createHost, Host, type HostAddress } from "../../src/services/host";

/** The fixture starts with a direct host or a freshly paired relay, before any resume token exists. */
function isFreshRelay(value: unknown): value is RelayHostProfile {
  if (
    !isRecord(value) ||
    !isRecord(value.pair) ||
    !isRecord(value.resumeBundle)
  ) {
    return false;
  }
  return (
    typeof value.url === "string" &&
    typeof value.relayHostId === "string" &&
    typeof value.relayEpoch === "number" &&
    typeof value.hostName === "string" &&
    typeof value.hostX25519PubB64 === "string" &&
    typeof value.hostEd25519PubB64 === "string" &&
    isStringArray(value.directOrigins) &&
    typeof value.deviceId === "string" &&
    typeof value.deviceEd25519PubB64 === "string" &&
    typeof value.deviceEd25519PrivatePkcs8B64 === "string" &&
    (value.mode === "relay-only" || value.mode === "auto") &&
    Object.keys(value.resumeBundle).length === 0 &&
    typeof value.pair.pairNonce === "string" &&
    typeof value.pair.inviteToken === "string" &&
    typeof value.pair.inviteExpiresAt === "number" &&
    typeof value.pair.deviceName === "string"
  );
}

function initialHost(raw: string | null): HostAddress | null {
  if (raw === null || raw === "") {
    return null;
  }
  const value = parseJson(raw);
  if (!isRecord(value) || typeof value.origin !== "string") {
    throw new TypeError("Expected an initial host address");
  }
  const { origin, relay } = value;
  if (relay === undefined) {
    return { origin };
  }
  if (!isFreshRelay(relay)) {
    throw new TypeError("Expected a fresh relay profile");
  }
  return { origin, relay };
}

interface FixtureOptions {
  view: "connection" | "banner";
  initial: HostAddress | null;
  paused: boolean;
  preFailed: boolean;
  localError?: string;
}

function Fixture(props: FixtureOptions) {
  const host = createHost();
  if (props.paused && props.initial) {
    host.address.set(props.initial);
    host.hasConnected.set(true);
    host.paused.set(true);
  } else if (props.preFailed && props.initial) {
    host.address.set(props.initial);
    host.failures.set(2);
  }
  const layout = () =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";
  const connected = signal<HostAddress | null>(null);
  const retries = signal(0);
  const failure =
    props.localError !== undefined && props.localError !== ""
      ? localHostFailure(new LocalHostError("start", props.localError))
      : undefined;

  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <View style={{ flex: 1 }}>
          <Text>
            {connected()
              ? `connected:${connected()?.origin}|relay:${connected()?.relay?.url ?? "none"}`
              : "connected:none"}
          </Text>
          <Text>{`retries:${retries()}`}</Text>
          <If when={props.view === "banner"}>
            <ReconnectingBanner phone={layout() === "phone"} />
          </If>
          <If when={props.view === "connection"}>
            <Connection
              mode={connectionMode(platform.os)}
              layout={layout()}
              resuming={retries() > 0}
              localFailure={retries() ? undefined : failure}
              onRetryLocal={() => {
                retries.update((count) => count + 1);
              }}
              onConnect={(address) => {
                connected.set(address);
              }}
            />
          </If>
        </View>
      </Screen.Provider>
    </Host.Provider>
  );
}

void Promise.all([
  Storage.getItem("view"),
  Storage.getItem("initial"),
  Storage.getItem("paused"),
  Storage.getItem("preFailed"),
  Storage.getItem("localError"),
]).then(([view, rawInitial, paused, preFailed, localError]) => {
  const initial = initialHost(rawInitial);
  mount(() => (
    <Fixture
      view={view === "banner" ? "banner" : "connection"}
      initial={initial}
      paused={paused === "1"}
      preFailed={preFailed === "1"}
      localError={localError ?? undefined}
    />
  ));
});

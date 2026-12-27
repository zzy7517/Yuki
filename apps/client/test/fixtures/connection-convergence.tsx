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
  const initial =
    rawInitial !== null && rawInitial !== ""
      ? (JSON.parse(rawInitial) as HostAddress)
      : null;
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

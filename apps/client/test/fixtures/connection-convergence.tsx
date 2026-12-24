import { mount, signal, Storage, Text, View, windowSize } from "nsh";
import { Screen } from "../../src/components/theme";
import { Connection } from "../../src/pages/connection";
import type { ConnectionFailure } from "../../src/pages/connection/diagnostics";
import { ReconnectingBanner } from "../../src/pages/connection/reconnecting-banner";
import { createHost, Host, type HostAddress } from "../../src/services/host";

interface FixtureOptions {
  view: "connection" | "banner";
  initial: HostAddress | null;
  paused: boolean;
  preFailed: boolean;
  localFailure?: ConnectionFailure;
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
              initial={props.paused ? null : props.initial}
              layout={layout()}
              resuming={false}
              localFailure={props.localFailure}
              localError={props.localError}
              onRetryLocal={() => retries.update((count) => count + 1)}
              onConnect={(address) => connected.set(address)}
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
  Storage.getItem("localFailure"),
  Storage.getItem("localError"),
]).then(([view, rawInitial, paused, preFailed, localFailure, localError]) => {
  const initial = rawInitial ? (JSON.parse(rawInitial) as HostAddress) : null;
  mount(() => (
    <Fixture
      view={view === "banner" ? "banner" : "connection"}
      initial={initial}
      paused={paused === "1"}
      preFailed={preFailed === "1"}
      localFailure={(localFailure as ConnectionFailure | null) ?? undefined}
      localError={localError ?? undefined}
    />
  ));
});

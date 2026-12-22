import { mount, signal, Storage, Text, View, windowSize } from "nsh";
import { Screen } from "../../src/components/theme";
import { Connection } from "../../src/pages/connection";
import { createHost, Host, type HostAddress } from "../../src/services/host";

function Fixture(props: { initial: HostAddress | null; paused: boolean }) {
  const host = createHost();
  if (props.paused && props.initial) {
    host.address.set(props.initial);
    host.hasConnected.set(true);
    host.paused.set(true);
  }
  const layout = () => (windowSize().width < 600 ? "phone" : "desktop");
  const connected = signal<HostAddress | null>(null);

  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <View style={{ flex: 1 }}>
          <Text>
            {connected()
              ? `connected:${connected()?.origin}|relay:${connected()?.relay?.url ?? "none"}`
              : "connected:none"}
          </Text>
          <Connection
            initial={props.paused ? null : props.initial}
            layout={layout()}
            resuming={false}
            flatpak
            onConnect={(address) => connected.set(address)}
          />
        </View>
      </Screen.Provider>
    </Host.Provider>
  );
}

void Promise.all([Storage.getItem("initial"), Storage.getItem("paused")]).then(
  ([raw, paused]) => {
    const initial = raw ? (JSON.parse(raw) as HostAddress) : null;
    mount(() => <Fixture initial={initial} paused={paused === "1"} />);
  },
);

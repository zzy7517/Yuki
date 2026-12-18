import { mount, signal, Storage, View, windowSize } from "nsh";
import { Screen } from "../../src/components/theme";
import { Connection } from "../../src/pages/connection";
import { createHost, Host } from "../../src/services/host";

function Fixture(props: { page: string }) {
  const host = createHost();
  const layout = () => (windowSize().width < 600 ? "phone" : "desktop");
  const connected = signal("");

  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <View style={{ flex: 1 }}>
          <If when={props.page === "connection"}>
            <Connection
              initial={null}
              layout="desktop"
              resuming={false}
              flatpak
              onConnect={(address) => connected.set(JSON.stringify(address))}
            />
          </If>
        </View>
      </Screen.Provider>
    </Host.Provider>
  );
}

void Storage.getItem("page").then((page) =>
  mount(() => <Fixture page={page ?? "connection"} />),
);

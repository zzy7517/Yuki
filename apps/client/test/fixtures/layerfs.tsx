import { mount, signal, Text, View } from "nsh";
import { LayerPanel } from "../../src/pages/settings/layerfs-panel";
import { createHost, Host } from "../../src/services/host";

function Fixture() {
  const host = createHost();
  const calls = signal<string[]>([]);
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: ["layerfs.status", "layerfs.install", "layerfs.disable"],
  }));
  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    const id = (args as { machineId: string }).machineId;
    calls.update((all) => [...all, target + "." + action + " " + id]);
    if (action === "status")
      return (
        id === "local"
          ? "installable"
          : id === "blocked"
            ? "needsFuse"
            : "disabled"
      ) as T;
    return (action === "disable" ? "disabled" : "enabled") as T;
  };
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Text>{calls().join(" | ")}</Text>
        <LayerPanel machineId="local" online phone={false} />
        <LayerPanel machineId="dev" online phone />
        <LayerPanel machineId="blocked" online phone />
        <LayerPanel machineId="unreachable" online={false} phone />
      </View>
    </Host.Provider>
  );
}
mount(() => <Fixture />);

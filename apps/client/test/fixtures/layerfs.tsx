import { mount, signal, Text, UrlScheme, View } from "nsh";
import { LayerPanel } from "../../src/pages/settings/layerfs-panel";
import { createHost, Host } from "../../src/services/host";

function Fixture() {
  const host = createHost();
  const guided = UrlScheme.url()?.includes("guide");
  let reads = 0;
  const failures = UrlScheme.url()?.includes("retry")
    ? ["downloadFailed", "checksumFailed", "verifyFailed"]
    : [];
  const states = new Map<string, string>();
  const calls = signal<string[]>([]);
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: [
      ...(guided ? ["layerfs.guide"] : []),
      "layerfs.status",
      "layerfs.install",
      "layerfs.disable",
    ],
  }));
  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    const id = (args as { machineId: string }).machineId;
    calls.update((all) => [...all, target + "." + action + " " + id]);
    if (action === "install" && failures.length) return failures.shift() as T;
    if (action === "install" || action === "disable")
      states.set(id, action === "install" ? "enabled" : "disabled");
    if (states.has(id))
      return (
        action === "guide" ? { status: states.get(id) } : states.get(id)
      ) as T;
    if (action === "guide") {
      reads++;
      const checks = {
        system: "Ubuntu 24.04",
        manager: "apt",
        device: reads !== 2,
        helper: reads === 1 ? "missing" : "ready",
        installed: false,
      };
      return {
        status:
          reads <= 2 ? "needsFuse" : reads === 3 ? "noPackage" : "installable",
        checks,
      } as T;
    }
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
  if (guided)
    return (
      <Host.Provider value={host}>
        <View style={{ flex: 1 }}>
          <LayerPanel machineId="dev" machineName="dev" online />
          <Text>{calls().join(" | ")}</Text>
        </View>
      </Host.Provider>
    );
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Text>{calls().join(" | ")}</Text>
        <LayerPanel machineId="local" online />
        <LayerPanel machineId="dev" online />
        <LayerPanel machineId="blocked" online />
        <LayerPanel machineId="unreachable" online={false} />
      </View>
    </Host.Provider>
  );
}
mount(() => <Fixture />);

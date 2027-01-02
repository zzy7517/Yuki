import { type JSX, mount, signal, Text, untracked, View } from "nsh";
import { LayerPanel } from "../../src/pages/settings/layerfs-panel";
import { createHost, Host } from "../../src/services/host";
import { scriptedCall } from "./scripted-call";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  const box: { resolve?: (value: T) => void } = {};
  const promise = new Promise<T>((resolve) => {
    box.resolve = resolve;
  });
  return {
    promise,
    resolve: (value: T): void => {
      box.resolve?.(value);
    },
  };
}

function Fixture(): JSX.Element {
  const host = createHost();
  const hostA = "http://host-a.invalid";
  const hostB = "http://host-b.invalid";
  const calls = signal<string[]>([]);
  const limitGateRef: { gate?: Deferred<void> } = {};
  const maxByOrigin = new Map<string, number>([
    [hostA, 16],
    [hostB, 64],
  ]);

  host.address.set({ origin: hostA });
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: [
      "layerfs.status",
      "layerfs.guide",
      "layerfs.install",
      "layerfs.disable",
      "layerfs.setLimit",
    ],
    targets: {
      ...state.targets,
      machines: {
        version: 1,
        revisions: {},
        sections: {
          list: [
            { id: "local", name: "Local", kind: "primary", status: "online" },
          ],
        },
      },
    },
  }));

  host.call = scriptedCall(async (target, action, args) => {
    const origin = untracked(host.address)?.origin ?? "none";
    const parsed = typeof args === "object" && args !== null ? args : undefined;
    const rawMax: unknown =
      parsed !== undefined ? Reflect.get(parsed, "maxWorkspaces") : undefined;
    const maxWorkspaces = typeof rawMax === "number" ? rawMax : undefined;
    calls.update((all) => [
      ...all,
      `${origin} ${target}.${action}${maxWorkspaces !== undefined ? ` ${maxWorkspaces}` : ""}`,
    ]);

    if (target === "layerfs" && action === "setLimit") {
      const gate = deferred<void>();
      limitGateRef.gate = gate;
      await gate.promise;
      const next = maxWorkspaces ?? maxByOrigin.get(origin) ?? 16;
      maxByOrigin.set(origin, next);
      return {
        ok: true,
        maxWorkspaces: next,
        slots: {
          mountedCount: 0,
          maxWorkspaces: next,
          daemonRunning: false,
        },
      };
    }

    if (target === "layerfs" && action === "guide") {
      if (origin === hostB) {
        return {
          status: "installable",
          checks: {
            system: "Ubuntu 24.04",
            device: true,
            helper: "ready",
            installed: false,
          },
        };
      }
      const currentMax = maxByOrigin.get(origin) ?? 16;
      return {
        status: "enabled",
        checks: {
          system: "Ubuntu 24.04",
          device: true,
          helper: "ready",
          installed: true,
          slots: {
            mountedCount: 0,
            maxWorkspaces: currentMax,
            daemonRunning: false,
          },
        },
      };
    }

    if (target === "layerfs" && action === "disable") {
      return "disabled";
    }
    return "enabled";
  });

  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <LayerPanel machineId="local" machineName="Local" online />
        <View
          testID="release-limit"
          onPress={() => {
            limitGateRef.gate?.resolve();
          }}
        >
          <Text>Release limit</Text>
        </View>
        <View
          testID="switch-host-b"
          onPress={() => {
            host.address.set({ origin: hostB });
          }}
        >
          <Text>Switch host B</Text>
        </View>
        <Text>{`Calls: ${calls().join(" | ")}`}</Text>
      </View>
    </Host.Provider>
  );
}

mount(() => <Fixture />);

import type { RustHostStatusView } from "@yuki/client-contracts";
import { type JSX, mount, signal, Text, untracked, View } from "nsh";
import { RustAccelerationPanel } from "../../src/pages/settings/rust-acceleration-panel";
import { createHost, Host } from "../../src/services/host";
import { scriptedCall } from "./scripted-call";

const hostA = "http://host-a.invalid";
const hostB = "http://host-b.invalid";

function makeView(installed: boolean, enabled: boolean): RustHostStatusView {
  let effectiveStatus: RustHostStatusView["effectiveStatus"] = "not_installed";
  if (installed) {
    effectiveStatus = enabled ? "active" : "disabled";
  }
  return {
    machineId: "local",
    machineName: "Local",
    online: true,
    enabled,
    effectiveStatus,
    error: null,
    probe: {
      supported: true,
      unsupportedReason: null,
      platform: "linux",
      arch: "x64",
      libc: "glibc",
      targetTriple: "x86_64-unknown-linux-gnu",
      toolRoot: "/home/u/.yuki/tools/cargo-fork",
      installed,
      activeVersion: installed ? "0.103.0-3" : null,
      activeBinaryPath: installed
        ? "/home/u/.yuki/tools/cargo-fork/versions/0.103.0-3/cargo"
        : null,
      activeBinDir: installed
        ? "/home/u/.yuki/tools/cargo-fork/versions/0.103.0-3"
        : null,
      activeCargoVersion: installed ? "cargo 1.102.0" : null,
      previousVersion: null,
      installedVersions: [],
      latestVersion: "0.103.0-3",
      updateAvailable: false,
      checkedAt: 1,
      official: {
        cargoPath: "/home/u/.cargo/bin/cargo",
        cargoVersion: "cargo 1.100.1",
        rustcPath: "/home/u/.cargo/bin/rustc",
        rustcVersion: "rustc 1.100.1",
        rustupPath: "/home/u/.cargo/bin/rustup",
        rustupVersion: "rustup 1.29.4",
      },
      cache: {
        path: "/home/u/.cargo/targets",
        exists: false,
        totalBytes: 0,
        sharedDepsBytes: 0,
        projectsBytes: 0,
        projectCount: 0,
      },
      pathShadowed: false,
      loginShellCargoPath: null,
    },
  };
}

function Fixture(): JSX.Element {
  const host = createHost();
  const calls = signal<string[]>([]);
  const viewA = makeView(true, true);
  const viewB = makeView(false, false);

  host.address.set({ origin: hostA });
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: ["rustAcceleration.status", "rustAcceleration.install"],
  }));

  host.call = scriptedCall(async (target, action) => {
    const origin = untracked(host.address)?.origin ?? "none";
    calls.update((all) => [...all, `${origin} ${target}.${action}`]);
    if (target === "rustAcceleration" && action === "status") {
      return { host: origin === hostB ? viewB : viewA };
    }
    throw new Error(`unexpected call ${target}.${action}`);
  });

  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <RustAccelerationPanel machineId="local" machineName="Local" online />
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

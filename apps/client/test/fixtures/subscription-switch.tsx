import { mount, signal, View, Text } from "nsh";
import { SubscriptionBar } from "../../src/app/subscription-bar";
import { Button } from "../../src/components";
import { createHost, Host } from "../../src/services/host";
import { allowances } from "./subscription";

function Fixture() {
  const host = createHost();
  const remote = signal(false);
  const calls = signal(0);
  const local = allowances("local", false, false);
  let ssh = allowances("ssh", false, true);
  const sample = ssh.readings[0]!;
  sample.sampledAt = Date.now() - 600000;
  const windows = sample.pools[0]!.windows;
  windows[0]!.usedRatio = 1;
  windows[1]!.resetsAt = Date.now() - 1000;
  const publish = () =>
    host.state.update((state) => ({
      ...state,
      status: "open",
      targets: {
        machines: {
          version: 1,
          revisions: {},
          sections: {
            list: [
              { id: "local", kind: "primary", name: "Home", status: "online" },
              { id: "ssh", kind: "ssh", name: "Remote", status: "online" },
            ],
          },
        },
        projects: {
          version: 1,
          revisions: {},
          sections: { list: [{ id: "project", machineId: "ssh" }] },
        },
        subscription: {
          version: 1,
          revisions: {},
          sections: { list: [local, ssh] },
        },
      },
    }));
  publish();
  let rejectOld: (() => void) | undefined;
  host.call = (async (
    _target: string,
    _action: string,
    args: { force: boolean; machineId: string },
  ) => {
    calls.update((n) => n + 1);
    if (args.force)
      await new Promise<void>((_, reject) => {
        rejectOld = () => reject(new Error("late failure"));
      });
    return args.machineId === "ssh" ? ssh : local;
  }) as typeof host.call;
  const newLogin = () => {
    ssh = {
      ...ssh,
      readings: ssh.readings.map((r) =>
        r.source === "antigravity"
          ? { source: r.source, status: "idle", pools: [], rateLimited: false }
          : r,
      ),
    };
    publish();
  };
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Button label="Switch machine" onPress={() => remote.set(!remote())} />
        <Button label="Switch login" onPress={newLogin} />
        <Button label="Reject old" onPress={() => rejectOld?.()} />
        <Text>{`requests:${calls()}`}</Text>
        <SubscriptionBar
          phone={false}
          projectId={remote() ? "project" : null}
          hidden={false}
        />
      </View>
    </Host.Provider>
  );
}
mount(Fixture);

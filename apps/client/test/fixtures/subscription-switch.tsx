import { Button } from "../../src/ui";
import { expectPresent } from "../../../../test/expect-present";
import { mount, signal, View, Text, UrlScheme } from "nsh";
import { SubscriptionBar } from "../../src/app/subscription-bar";

import { createHost, Host } from "../../src/services/host";
import { allowances } from "./subscription";

function Fixture() {
  const host = createHost();
  const remote = signal(false);
  const calls = signal(0);
  const polling = UrlScheme.url()?.includes("polling");
  let local = allowances("local", false, false);
  if (polling === true) {
    local.readings = local.readings.filter((r) => r.status === "error");
  }
  let ssh = allowances("ssh", false, true);
  const sample = expectPresent(ssh.readings[0]);
  sample.sampledAt = Date.now() - 601_000;
  const windows = expectPresent(sample.pools[0]).windows;
  expectPresent(windows[0]).usedRatio = 1;
  expectPresent(windows[1]).resetsAt = Date.now() - 1000;
  const publish = () => {
    host.state.update((state) => ({
      ...state,
      status: "open",
      targets: {
        machines: {
          version: 1,
          revisions: {},
          sections: {
            list:
              polling === true
                ? [
                    {
                      id: "local",
                      kind: "primary",
                      name: "Home",
                      status: "online",
                    },
                  ]
                : [
                    {
                      id: "local",
                      kind: "primary",
                      name: "Home",
                      status: "online",
                    },
                    {
                      id: "ssh",
                      kind: "ssh",
                      name: "Remote",
                      status: "online",
                    },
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
          sections: { list: polling === true ? [local] : [local, ssh] },
        },
      },
    }));
  };
  publish();
  let rejectOld: (() => void) | undefined;
  host.call = (async (
    _target: string,
    _action: string,
    args: { force: boolean; machineId: string },
  ) => {
    calls.update((n) => n + 1);
    if (polling === true) {
      if (calls() === 2) {
        local = allowances("local", false, false);
        local.readings = local.readings.filter(
          (r) => r.source === "antigravity",
        );
        for (const pool of local.readings.flatMap((r) => r.pools)) {
          for (const w of pool.windows) {
            w.usedRatio = 0;
          }
        }
      } else if (calls() === 3) {
        local = {
          ...local,
          readings: local.readings.map((reading) => ({
            ...reading,
            status: "error",
            reason: "timeout",
            readAt: Date.now(),
          })),
        };
      } else if (calls() === 4) {
        throw new Error("connection timed out");
      } else if (calls() === 5) {
        local = allowances("local", false, true);
      } else if (calls() === 6) {
        local = {
          ...local,
          readings: local.readings.map((r) => ({
            source: r.source,
            status: "unavailable",
            reason: "not_signed_in",
            pools: [],
            rateLimited: false,
          })),
        };
      }
      publish();
      return local;
    }
    if (args.force) {
      await new Promise<void>((_, reject) => {
        rejectOld = () => {
          reject(new Error("late failure"));
        };
      });
    }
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
        <Button
          label="Switch machine"
          onPress={() => {
            remote.set(!remote());
          }}
        />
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

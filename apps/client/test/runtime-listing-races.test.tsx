import type {
  AgentRuntimeInfo,
  AgentRuntimeModel,
  MachineView,
} from "@yuki/client-contracts";
import { mount, View } from "nsh";
import { expect, test } from "nsh/test";
import { createRuntimeListing } from "../src/pages/settings/runtimes/listing";
import { createHost, Host } from "../src/services/host";

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: Error) => void;
} {
  const box: {
    resolve?: (value: T) => void;
    reject?: (reason: Error) => void;
  } = {};
  const promise = new Promise<T>((resolve, reject) => {
    box.resolve = resolve;
    box.reject = reject;
  });
  return {
    promise,
    resolve: (value: T): void => {
      box.resolve?.(value);
    },
    reject: (reason: Error): void => {
      box.reject?.(reason);
    },
  };
}

const primaryMachine: MachineView = {
  id: "m-primary",
  name: "Primary",
  kind: "primary",
  status: "online",
  fingerprint: null,
  home: "/home/dev",
  os: "linux",
  createdAt: 1000,
  lastSeenAt: 1000,
  version: null,
  build: null,
  platform: null,
  install: null,
  protocol: null,
  updateError: null,
  tailnetNode: null,
};

function makeModel(id: string): AgentRuntimeModel {
  return {
    id,
    name: id,
    default: true,
    efforts: [],
  };
}

function makeRuntime(
  id: AgentRuntimeInfo["id"],
  overrides: Partial<AgentRuntimeInfo> = {},
): AgentRuntimeInfo {
  return {
    id,
    label: id,
    status: "available",
    models: [makeModel("default")],
    ...overrides,
  };
}

function mountListing(
  onCall: (
    target: string,
    action: string,
    args: Record<string, unknown>,
  ) => Promise<unknown>,
) {
  const ref: {
    host?: ReturnType<typeof createHost>;
    listing?: ReturnType<typeof createRuntimeListing>;
  } = {};

  const dispose = mount(() => {
    const host = createHost();
    host.address.set({ origin: "http://host-a.invalid" });
    host.state.update((s) => ({
      ...s,
      status: "open",
      ops: [
        "agents.runtimes",
        "agents.configureRuntime",
        "agents.runtimeAccount",
      ],
      targets: {
        ...s.targets,
        machines: {
          version: 1,
          revisions: { list: "1" },
          sections: { list: [primaryMachine] },
        },
      },
    }));
    Reflect.set(
      host,
      "call",
      async (
        target: string,
        action: string,
        args?: unknown,
      ): Promise<unknown> => {
        const record: Record<string, unknown> =
          typeof args === "object" && args !== null ? { ...args } : {};
        return onCall(target, action, record);
      },
    );
    function Harness() {
      ref.listing = createRuntimeListing();
      return <View />;
    }
    ref.host = host;
    return (
      <Host.Provider value={host}>
        <Harness />
      </Host.Provider>
    );
  });

  return {
    host: () => {
      if (ref.host === undefined) {
        throw new Error("missing host");
      }
      return ref.host;
    },
    listing: () => {
      if (ref.listing === undefined) {
        throw new Error("missing listing");
      }
      return ref.listing;
    },
    dispose,
  };
}

test("slow initial ask(false) cannot overwrite newer refresh(true) or write null on failure", async () => {
  const slowInitial = deferred<{ runtimes: AgentRuntimeInfo[] }>();
  const fastFresh = deferred<{ runtimes: AgentRuntimeInfo[] }>();
  let calls = 0;

  const harness = mountListing(async (_target, action, args) => {
    if (action === "runtimes") {
      calls++;
      return args.fresh === true ? fastFresh.promise : slowInitial.promise;
    }
    await Promise.resolve();
    return {};
  });

  try {
    const listing = harness.listing();
    listing.ensureLoaded(primaryMachine);
    await Promise.resolve();
    expect(calls).toBe(1);

    // Trigger explicit fresh refresh before initial ask settles.
    const refreshing = listing.refresh(primaryMachine);
    expect(calls).toBe(2);

    const freshRows = [
      makeRuntime("claude", { models: [makeModel("sonnet-4")] }),
    ];
    fastFresh.resolve({ runtimes: freshRows });
    await refreshing;
    expect(listing.runtimes(primaryMachine)).toEqual(freshRows);

    // Late initial ask resolves with stale data -> MUST be ignored!
    slowInitial.resolve({
      runtimes: [makeRuntime("claude", { models: [makeModel("old-model")] })],
    });
    await Promise.resolve();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(listing.runtimes(primaryMachine)).toEqual(freshRows);
  } finally {
    harness.dispose();
  }
});

test("explicit fresh refreshRuntime supersedes an in-flight background modelsPending probe", async () => {
  const bgProbe = deferred<{ runtimes: AgentRuntimeInfo[] }>();
  const freshProbe = deferred<{ runtimes: AgentRuntimeInfo[] }>();
  let runtimeCalls = 0;

  const harness = mountListing(async (_target, action, args) => {
    if (action === "runtimes" && args.runtime === undefined) {
      return {
        runtimes: [makeRuntime("claude", { modelsPending: true, models: [] })],
      };
    }
    if (action === "runtimes" && args.runtime === "claude") {
      runtimeCalls++;
      return args.fresh === true ? freshProbe.promise : bgProbe.promise;
    }
    await Promise.resolve();
    return {};
  });

  try {
    const listing = harness.listing();
    listing.ensureLoaded(primaryMachine);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
    // Background non-fresh modelsPending probe is now in flight.
    expect(runtimeCalls).toBe(1);

    // User clicks explicit fresh refresh -> must NOT silently drop; must supersede background probe.
    const explicit = listing.refreshRuntime(primaryMachine, "claude");
    expect(runtimeCalls).toBe(2);

    const freshInfo = makeRuntime("claude", {
      models: [makeModel("fresh-sonnet")],
    });
    freshProbe.resolve({ runtimes: [freshInfo] });
    expect(await explicit).toEqual(freshInfo);

    // Stale background probe resolves late -> must NOT overwrite freshInfo!
    bgProbe.resolve({
      runtimes: [makeRuntime("claude", { models: [makeModel("stale-bg")] })],
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(listing.runtimes(primaryMachine)?.at(0)?.models).toEqual([
      makeModel("fresh-sonnet"),
    ]);
  } finally {
    harness.dispose();
  }
});

test("configureRuntime invalidates both default and custom profile account states", async () => {
  const harness = mountListing(async (_target, action) => {
    if (action === "runtimeAccount") {
      return {
        account: {
          authenticated: true,
          email: "old@example.com",
        },
      };
    }
    if (action === "configureRuntime") {
      return {
        runtime: makeRuntime("claude"),
        removed: false,
      };
    }
    await Promise.resolve();
    return { runtimes: [makeRuntime("claude")] };
  });

  try {
    const listing = harness.listing();
    listing.loadAccount(primaryMachine, "claude");
    listing.loadAccount(primaryMachine, "claude", false, "work-profile");
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 15);
    });

    expect(listing.account(primaryMachine, "claude")?.state).toBe("ready");
    expect(
      listing.account(primaryMachine, "claude", "work-profile")?.state,
    ).toBe("ready");

    await listing.configureRuntime(primaryMachine, {
      runtime: "claude",
      explicitCliPath: "/usr/local/bin/claude",
    });

    expect(listing.account(primaryMachine, "claude")).toBeUndefined();
    expect(
      listing.account(primaryMachine, "claude", "work-profile"),
    ).toBeUndefined();
  } finally {
    harness.dispose();
  }
});

test("refresh(machine) and machine offline invalidate in-flight refreshRuntime probes via machineGen", async () => {
  const bgRuntimeProbe = deferred<{ runtimes: AgentRuntimeInfo[] }>();
  const freshMachineList = deferred<{ runtimes: AgentRuntimeInfo[] }>();
  const sshOfflineProbe = deferred<{ runtimes: AgentRuntimeInfo[] }>();
  const sshReconnectedProbe = deferred<{ runtimes: AgentRuntimeInfo[] }>();
  let sshProbeCount = 0;

  const sshOnline: MachineView = {
    ...primaryMachine,
    id: "m-ssh",
    name: "SSH Box",
    kind: "ssh",
    status: "online",
  };

  const harness = mountListing(async (_target, action, args) => {
    if (
      action === "runtimes" &&
      args.machineId === undefined &&
      args.runtime === undefined
    ) {
      return args.fresh === true
        ? freshMachineList.promise
        : {
            runtimes: [
              makeRuntime("claude", { modelsPending: true, models: [] }),
            ],
          };
    }
    if (
      action === "runtimes" &&
      args.machineId === undefined &&
      args.runtime === "claude"
    ) {
      return bgRuntimeProbe.promise;
    }
    if (
      action === "runtimes" &&
      args.machineId === "m-ssh" &&
      args.runtime === "claude"
    ) {
      sshProbeCount++;
      return sshProbeCount === 1
        ? sshOfflineProbe.promise
        : sshReconnectedProbe.promise;
    }
    if (action === "runtimes" && args.machineId === "m-ssh") {
      return { runtimes: [makeRuntime("claude")] };
    }
    await Promise.resolve();
    return {};
  });

  try {
    const listing = harness.listing();
    listing.ensureLoaded(primaryMachine);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(listing.probing(primaryMachine, "claude")).toBe(true);

    // Full machine refresh bumps machineGen and must invalidate the slow background runtime probe.
    const refreshing = listing.refresh(primaryMachine);
    const freshRows = [
      makeRuntime("claude", { models: [makeModel("fresh-machine-model")] }),
    ];
    freshMachineList.resolve({ runtimes: freshRows });
    await refreshing;
    expect(listing.runtimes(primaryMachine)).toEqual(freshRows);

    // Stale background refreshRuntime resolves late -> must NOT overwrite freshRows!
    bgRuntimeProbe.resolve({
      runtimes: [makeRuntime("claude", { models: [makeModel("stale-bg")] })],
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(listing.runtimes(primaryMachine)).toEqual(freshRows);

    // Now verify offline transition clears an in-flight fresh refreshRuntime so reconnect is not blocked.
    const host = harness.host();
    host.state.update((s) => ({
      ...s,
      targets: {
        ...s.targets,
        machines: {
          version: 2,
          revisions: { list: "2" },
          sections: { list: [primaryMachine, sshOnline] },
        },
      },
    }));
    listing.ensureLoaded(sshOnline);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
    const staleSshProbe = listing.refreshRuntime(sshOnline, "claude");
    expect(sshProbeCount).toBe(1);
    expect(listing.probing(sshOnline, "claude")).toBe(true);

    // Machine drops offline -> bumpMachine must clear probingRuntime for m-ssh.
    host.state.update((s) => ({
      ...s,
      targets: {
        ...s.targets,
        machines: {
          version: 3,
          revisions: { list: "3" },
          sections: {
            list: [primaryMachine, { ...sshOnline, status: "offline" }],
          },
        },
      },
    }));
    expect(listing.probing(sshOnline, "claude")).toBe(false);

    // Machine reconnects and user probes again -> must NOT be blocked by the stale probe!
    host.state.update((s) => ({
      ...s,
      targets: {
        ...s.targets,
        machines: {
          version: 4,
          revisions: { list: "4" },
          sections: { list: [primaryMachine, sshOnline] },
        },
      },
    }));
    const newSshProbe = listing.refreshRuntime(sshOnline, "claude");
    expect(sshProbeCount).toBe(2);

    const newInfo = makeRuntime("claude", {
      models: [makeModel("reconnected-model")],
    });
    sshReconnectedProbe.resolve({ runtimes: [newInfo] });
    expect(await newSshProbe).toEqual(newInfo);

    sshOfflineProbe.resolve({
      runtimes: [
        makeRuntime("claude", { models: [makeModel("offline-stale")] }),
      ],
    });
    expect(await staleSshProbe).toBeUndefined();
    expect(listing.runtimes(sshOnline)?.at(0)?.models).toEqual([
      makeModel("reconnected-model"),
    ]);
  } finally {
    harness.dispose();
  }
});

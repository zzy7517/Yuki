// Replays V14 (SSH host rename closes tabs) of docs/tla-ts-findings.md.
// Lead 6 (survey L7a): renaming an SSH host changes its label / alias set, and reconcile() treats
// that like a reconnect: detach (unregister -> every tab of the machine closed as
// `node_disconnected`), then re-register. REAL: attachSshBrowserNodes, TaskBrowsers,
// BrowserNodeRegistry, createSshBrowserNode, createWire. FAKE: the hosts port (copied from
// apps/host/test/ssh-browsers.test.ts:147-233) and the daemon's answers.
import {
  attachSshBrowserNodes,
  REQUIRED_REMOTE_BROWSER_CAPABILITIES,
  type SshBrowserHostsPort,
  type SshBrowserProgram,
} from "../../../../apps/host/src/ssh/browsers.ts";
import { browserEventTarget } from "../../../../packages/client-contracts/src/index.ts";
import { PROTOCOL } from "../../../../packages/remote-protocol/src/index.ts";
import { flush, makeHarness, makeState, type AnyRecord } from "./_fakes.mts";

const OWNER = "task-a";
const MACHINE = "mach-mac";

interface Record_ {
  id: string;
  machineId: string;
  label: string;
  host: string;
  configHost: string;
}

class FakeHostsPort implements SshBrowserHostsPort {
  readonly #records = new Map<string, Record_>();
  readonly #programs = new Map<string, SshBrowserProgram | null>();
  readonly #watchers = new Map<
    string,
    Set<(method: string, params: Record<string, unknown>) => void>
  >();
  readonly #changeHandlers = new Set<(machineId: string) => void>();

  addHost(record: Record_, program: SshBrowserProgram | null): void {
    this.#records.set(record.machineId, record);
    this.#programs.set(record.machineId, program);
  }
  /** What `sshHosts.update` writes to the store. `emit` false = the rename alone (it fires no onChange). */
  rename(machineId: string, change: Partial<Record_>, emit: boolean): void {
    Object.assign(this.#records.get(machineId)!, change);
    if (emit) {
      this.emitChange(machineId);
    }
  }
  emitChange(machineId: string): void {
    for (const handler of this.#changeHandlers) {
      handler(machineId);
    }
  }
  emitNotification(
    machineId: string,
    method: string,
    params: Record<string, unknown>,
  ): void {
    for (const handler of this.#watchers.get(machineId) ?? []) {
      handler(method, params);
    }
  }
  list(): readonly Record_[] {
    return [...this.#records.values()];
  }
  byMachine(machineId: string): Record_ | undefined {
    return this.#records.get(machineId);
  }
  machineView(record: Record_): {
    id: string;
    name: string;
    status: "online" | "offline";
    platform: string | null;
  } {
    return {
      id: record.machineId,
      name: record.label,
      status: "online",
      platform: "darwin-arm64",
    };
  }
  program(machineId: string): SshBrowserProgram | null {
    return this.#programs.get(machineId) ?? null;
  }
  watch(
    machineId: string,
    handler: (method: string, params: Record<string, unknown>) => void,
  ): () => void {
    let set = this.#watchers.get(machineId);
    if (set === undefined) {
      this.#watchers.set(machineId, (set = new Set()));
    }
    set.add(handler);
    return () => void set!.delete(handler);
  }
  onChange(handler: (machineId: string) => void): () => void {
    this.#changeHandlers.add(handler);
    return () => void this.#changeHandlers.delete(handler);
  }
}

function makeProgram(
  log: string[],
  daemonTabs: Map<string, boolean>,
): SshBrowserProgram {
  const capabilities = {
    managed: true,
    attach: true,
    headless: true,
    persistentProfiles: true,
    maxTabs: 16,
    maxFrameBytes: 256 * 1024,
  };
  let opened = 0;
  const handlers: Record<string, (params: AnyRecord) => AnyRecord> = {
    "browser.probe": () => ({
      available: true,
      defaultMode: "managed",
      supportedModes: ["managed"],
      capabilities,
      activeTabs: [...daemonTabs.values()].filter((open) => open).length,
      diagnostics: [],
    }),
    "browser.open": (params) => {
      opened += 1;
      const browserId = `tab-${String(opened)}`;
      daemonTabs.set(browserId, true);
      return {
        browserId,
        mode: "managed",
        profile: { kind: "named", name: "default" },
        startedAt: 100,
        state: makeState(browserId, { url: params.url }),
      };
    },
    "browser.close": (params) => {
      daemonTabs.set(String(params.browserId), false);
      return { closed: true };
    },
  };
  return {
    hello: {
      name: "yuki-remote",
      version: "0.1.0",
      protocol: PROTOCOL,
      oar: "0.157.0",
      node: "v24.0.0",
      execPath: "/usr/bin/node",
      bundle: "/tmp/yuki-remote.cjs",
      sha256: "a".repeat(64),
      platform: "darwin",
      arch: "arm64",
      libc: "darwin",
      pid: 1234,
      capabilities: ["hello", "ping", ...REQUIRED_REMOTE_BROWSER_CAPABILITIES],
      runtimes: [],
      loginShell: {
        status: "captured",
        shell: "/bin/zsh",
        ms: 10,
        timedOut: false,
        pathSegments: 3,
      },
      idleMs: 900_000,
      unattendedMs: 600_000,
      retainBytes: 32 * 1024 * 1024,
      home: "/home/dev",
      own: {},
    } as never,
    async request(method: string, params: AnyRecord): Promise<unknown> {
      const run = handlers[method];
      if (run === undefined) {
        throw new Error(`fake daemon: unexpected ${method}`);
      }
      log.push(
        method === "browser.open"
          ? "browser.open"
          : method === "browser.close"
            ? `browser.close(${String(params.browserId)})`
            : method,
      );
      return run(params);
    },
  };
}

async function scene(): Promise<{
  h: ReturnType<typeof makeHarness>;
  hosts: FakeHostsPort;
  log: string[];
  daemonTabs: Map<string, boolean>;
  off: () => void;
  events: string[];
  report(label: string): Promise<void>;
}> {
  const h = makeHarness({ machineId: MACHINE });
  const hosts = new FakeHostsPort();
  const log: string[] = [];
  const daemonTabs = new Map<string, boolean>();
  hosts.addHost(
    {
      id: "host-mac",
      machineId: MACHINE,
      label: "MacBook-Pro-96",
      host: "MacBook-Pro-96",
      configHost: "macbook",
    },
    makeProgram(log, daemonTabs),
  );
  const events: string[] = [];
  h.wire.attachSink((addressed) => {
    const frame = addressed.frame as AnyRecord;
    if (frame.type === "event") {
      events.push(
        `${String(frame.name)}${frame.name === "closed" ? ` reason=${String(frame.data.reason)} message="${String(frame.data.message)}"` : ""}`,
      );
    }
  });
  const off = attachSshBrowserNodes(hosts, h.browsers);
  for (const url of ["https://a.test", "https://b.test"]) {
    const { browser } = await h.browsers.open(OWNER, undefined, { url });
    h.wire.subscribe(1, browserEventTarget(browser.browserId as string));
  }
  const report = async (label: string): Promise<void> => {
    await flush();
    const { browsers } = await h.browsers.list(OWNER, undefined);
    const { nodes, defaultNodeId } = await h.browsers.nodes(
      OWNER,
      undefined,
      false,
    );
    console.log(
      `${label.padEnd(44)} host table: [${browsers.map((b) => b.browserId).join(", ")}]`,
    );
    console.log(
      `${"   daemon still has open:".padEnd(44)} ${JSON.stringify([...daemonTabs].filter(([, open]) => open).map(([id]) => id))}`,
    );
    console.log(
      `${"   node:".padEnd(44)} ${JSON.stringify(nodes.filter((n) => n.kind === "ssh").map((n) => ({ nodeId: n.nodeId, label: n.label, status: n.status, activeTabs: n.activeTabs })))} default=${String(defaultNodeId)}`,
    );
    console.log(
      `${"   wire -> socket 1:".padEnd(44)} ${JSON.stringify(events.splice(0))}`,
    );
    console.log(
      `${"   daemon was asked:".padEnd(44)} ${JSON.stringify(log.splice(0))}`,
    );
  };
  await report("1. two tabs open on MacBook-Pro-96");
  return { h, hosts, log, daemonTabs, off, events, report };
}

console.log(
  "=== A. the user renames the host (label), and the machine's onChange fires ===",
);
{
  const s = await scene();
  s.hosts.rename(MACHINE, { label: "Work MacBook" }, true);
  await s.report("2. after rename + onChange");
  const again = await s.h.browsers
    .open(OWNER, undefined, { url: "https://c.test" })
    .then(
      (r) => `resolved ${r.browser.browserId} on "${r.browser.nodeLabel}"`,
      (e: AnyRecord) => `rejected ${String(e?.problem?.code)}`,
    );
  console.log(`(3) open a new tab after the rename: ${again}`);
  await s.report("3. after the new open");
  s.off();
  await s.h.browsers.dispose();
  s.h.wire.dispose();
}

console.log("\n=== B. only an alias changes (the label stays) ===");
{
  const s = await scene();
  s.hosts.rename(MACHINE, { configHost: "macbook-work" }, true);
  await s.report("2. after alias change + onChange");
  s.off();
  await s.h.browsers.dispose();
  s.h.wire.dispose();
}

console.log("\n=== C. control: onChange fires with nothing renamed ===");
{
  const s = await scene();
  s.hosts.emitChange(MACHINE);
  await s.report("2. after onChange, no change");
  s.off();
  await s.h.browsers.dispose();
  s.h.wire.dispose();
}

console.log(
  "\n=== D. the rename alone (sshHosts.update fires no onChange), then a later onChange with the same program ===",
);
{
  const s = await scene();
  s.hosts.rename(MACHINE, { label: "Work MacBook" }, false);
  await s.report("2. after rename, no onChange yet");
  s.hosts.emitChange(MACHINE);
  await s.report("3. after the next onChange (same program)");
  s.off();
  await s.h.browsers.dispose();
  s.h.wire.dispose();
}

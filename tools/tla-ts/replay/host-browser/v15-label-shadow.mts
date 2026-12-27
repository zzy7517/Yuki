// Replays V15 (client label shadows an SSH alias) of docs/tla-ts-findings.md.
// Lead 7 (survey L1c): a desktop client registers with a label equal to an SSH host's alias.
// REAL: BrowserNodeRegistry.resolveFor / registerClientNode, createClientBrowserNode,
// attachSshBrowserNodes, createSshBrowserNode, TaskBrowsers.open, createWire.
// FAKE: the hosts port, the daemon's answers, socket 42 (the desktop client) and its reply.
import {
  attachSshBrowserNodes,
  REQUIRED_REMOTE_BROWSER_CAPABILITIES,
  type SshBrowserHostsPort,
  type SshBrowserProgram,
} from "../../../../apps/host/src/ssh/browsers.ts";
import { PROTOCOL } from "../../../../packages/remote-protocol/src/index.ts";
import {
  flush,
  makeHarness,
  makeState,
  outcome,
  type AnyRecord,
} from "./_fakes.mts";

const OWNER = "task-a";
const MAC = "MacBook-Pro-96";

class Hosts implements SshBrowserHostsPort {
  readonly #changeHandlers = new Set<(machineId: string) => void>();
  readonly online: boolean;
  /** One program object for the machine's life: the bridge compares by identity. */
  readonly #program: SshBrowserProgram = {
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
      if (method !== "browser.open") {
        return {};
      }
      return {
        browserId: "mac-tab-1",
        mode: "managed",
        profile: { kind: "named", name: "default" },
        startedAt: 100,
        state: makeState("mac-tab-1", { url: params.url }),
      };
    },
  };
  constructor(online: boolean) {
    this.online = online;
  }
  list(): readonly AnyRecord[] {
    return [
      {
        id: "host-mac",
        machineId: "mach-mac",
        label: MAC,
        host: MAC,
        configHost: "macbook",
      },
    ];
  }
  byMachine(machineId: string): AnyRecord | undefined {
    return this.list().find((r) => r.machineId === machineId);
  }
  machineView(record: AnyRecord): {
    id: string;
    name: string;
    status: "online" | "offline";
    platform: string | null;
  } {
    return {
      id: record.machineId,
      name: record.label,
      status: this.online ? "online" : "offline",
      platform: "darwin-arm64",
    };
  }
  program(): SshBrowserProgram | null {
    return this.online ? this.#program : null;
  }
  watch(): () => void {
    return () => undefined;
  }
  onChange(handler: (machineId: string) => void): () => void {
    this.#changeHandlers.add(handler);
    return () => void this.#changeHandlers.delete(handler);
  }
}

async function run(
  title: string,
  options: { sshOnline: boolean; clientLabel?: string },
): Promise<void> {
  console.log(`=== ${title} ===`);
  const h = makeHarness({ machineId: "mach-linux" });
  const offSsh = attachSshBrowserNodes(
    new Hosts(options.sshOnline),
    h.browsers,
  );
  // The desktop client on socket 42 registers; the host checks only its nodeId (no label check).
  let registered = "not registered";
  if (options.clientLabel !== undefined) {
    const reply = h.browsers.registerClientHost(
      {
        nodeId: "desktop-1",
        label: options.clientLabel,
        platform: "darwin",
        arch: "arm64",
        defaultMode: "managed",
        supportedModes: ["managed"],
        capabilities: {
          managed: true,
          attach: false,
          headless: true,
          persistentProfiles: true,
          maxTabs: 8,
          maxFrameBytes: 256 * 1024,
        },
      } as never,
      42,
    );
    registered = `${reply.nodeId} (label "${options.clientLabel}")`;
  }
  console.log(`client registration: ${registered}`);
  const { nodes } = await h.browsers.nodes(OWNER, undefined, false);
  console.log(
    `nodes(): ${JSON.stringify(nodes.map((n) => ({ nodeId: n.nodeId, kind: n.kind, label: n.label, status: n.status })))}`,
  );

  // The desktop client answers whatever command the host sends it.
  let commandId: string | undefined;
  h.wire.attachSink((addressed) => {
    const frame = addressed.frame as AnyRecord;
    if (
      frame.type === "event" &&
      frame.name === "command" &&
      addressed.socketId === 42
    ) {
      commandId = frame.data.commandId;
    }
  });
  const open = async (node: string): Promise<string> => {
    commandId = undefined;
    const pending = outcome(
      h.browsers
        .open(OWNER, undefined, { node, url: "https://internal.corp.example" })
        .then(
          (r) =>
            `tab ${r.browser.browserId} on node ${r.browser.nodeId} (kind ${r.browser.nodeKind}, label "${r.browser.nodeLabel}", machineId ${String(r.browser.machineId)})`,
        ),
    );
    await flush();
    if (commandId !== undefined) {
      h.browsers.handleClientHostReply(
        {
          kind: "result",
          nodeId: "desktop-1",
          commandId,
          ok: true,
          result: {
            kind: "open",
            browserId: "desk-tab-1",
            mode: "managed",
            profile: { kind: "named", name: "default" },
            startedAt: 100,
            state: makeState("desk-tab-1"),
          },
        } as never,
        42,
      );
    }
    const text = await pending;
    console.log(`open({ node: "${node}" }) -> ${text}`);
    return text;
  };
  await open(MAC);
  if (options.sshOnline) {
    await open("ssh:mach-mac");
  }
  offSsh();
  await h.browsers.dispose();
  h.wire.dispose();
}

await run(
  "A. SSH Mac online; a desktop client is registered with the same label",
  { sshOnline: true, clientLabel: MAC },
);
await run(
  "B. SSH Mac offline (not registered); the desktop client keeps the Mac's name",
  { sshOnline: false, clientLabel: MAC },
);
await run("C. control: SSH Mac offline, no desktop client with that name", {
  sshOnline: false,
});
await run(
  "D. SSH Mac online; the desktop client's label differs only by case",
  { sshOnline: true, clientLabel: "macbook-pro-96" },
);

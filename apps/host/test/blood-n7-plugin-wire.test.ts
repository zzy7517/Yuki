import { initialWireState, Wire, type WireState } from "@yuki/client-transport";
import { createServer } from "node:http";
import { connect as connectTcp } from "node:net";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { launchStandaloneBloodHost } from "../src/blood-host-launcher";

const binary =
  process.env.YUKI_TEST_SERVER_BIN ??
  join(import.meta.dirname, "../../../native/server/dist/yuki-server");

function install(dir: string, id: string, slash: string): void {
  const root = join(dir, "plugins", id);
  mkdirSync(root, { recursive: true });
  const manifest = {
    id,
    name: id,
    version: "1.0.0",
    entry: "index.mjs",
    capabilities: ["wire:ops", "ui:actions"],
    allowedWireTargets: ["streamProbe"],
  };
  writeFileSync(join(root, "plugin.json"), JSON.stringify(manifest));
  writeFileSync(
    join(root, "index.mjs"),
    `
import { appendFileSync } from "node:fs";
export const plugin = {
  manifest: ${JSON.stringify(manifest)},
  activate(ctx) {
    ctx.registerWireOp("streamProbe", "crash", () => {
      setTimeout(() => process.kill(process.pid, "SIGKILL"), 50);
      return true;
    });
    let count = 0;
    let drops = 0;
    const stats = () => ({ count, drops, pid: process.pid });
    ctx.registerAction({ id: "${id}:stats", label: "Stats", slash: "${slash}", run: stats });
    ctx.registerWireOp("streamProbe", "watch", (args, peer) => {
      count++;
      const value = args.string("value");
      peer.onDrop(() => drops++);
      peer.emit("sample", value);
      setTimeout(() => peer.emit("sample", value + "-later"), 80);
      return stats();
    });
  },
  deactivate() {
    appendFileSync(new URL("./closed", import.meta.url), "x");
  },
};
`,
  );
}

function client(url: string): {
  wire: Wire;
  ready: Promise<void>;
  state(): WireState;
  samples: unknown[];
} {
  let state = initialWireState();
  const samples: unknown[] = [];
  const ready = Promise.withResolvers<void>();
  const wire = new Wire({
    store: {
      getState: () => state,
      setState: (update) => {
        state = {
          ...state,
          ...(typeof update === "function" ? update(state) : update),
        };
      },
    },
    observer: {
      hello: () => {
        ready.resolve();
      },
      attemptFailed: () => {
        ready.reject(new Error("failed to connect"));
      },
    },
    open: (events) => {
      const ws = new WebSocket(url);
      ws.once("open", events.open);
      ws.once("close", events.close);
      ws.on("error", () => {
        ws.close();
      });
      ws.on("message", (data) => {
        if (Buffer.isBuffer(data)) {
          events.message(data.toString("utf8"));
        }
      });
      return {
        send: (text) => {
          ws.send(text);
        },
        close: () => {
          ws.close();
        },
      };
    },
  });
  wire.subscribe("streamProbe");
  wire.onEvent("streamProbe", (event) => {
    samples.push(event.data);
  });
  wire.connect();
  return { wire, ready: ready.promise, state: () => state, samples };
}

it.skipIf(
  process.platform === "win32" ||
    (process.env.YUKI_REQUIRE_BLOOD_BIN !== "1" &&
      process.env.YUKI_TEST_SERVER_BIN === undefined &&
      !existsSync(binary)),
)(
  "keeps the launched worker alive, scopes peer streams and replaces ops on both live connections",
  async ({ onTestFinished }) => {
    const dataDir = mkdtempSync(join(tmpdir(), "yuki-plugin-wire-"));
    onTestFinished(() => {
      rmSync(dataDir, { recursive: true, force: true });
    });
    install(dataDir, "ext.one", "stats");
    const releases = join(dataDir, "plugins", "ext.one", "closed");
    const launch = async (): Promise<
      Awaited<ReturnType<typeof launchStandaloneBloodHost>>
    > =>
      launchStandaloneBloodHost({
        dataDir,
        bloodServerBin: binary,
        forwardSignals: false,
      });
    let host = await launch();
    onTestFinished(async () => {
      await host.stop();
    });
    const first = client(host.wsUrl);
    const second = client(host.wsUrl);
    onTestFinished(() => {
      first.wire.close();
      second.wire.close();
    });
    await Promise.all([first.ready, second.ready]);
    const enable = async (
      pluginId: string,
      enabled: boolean,
    ): Promise<unknown> =>
      second.wire.call("plugins", "setEnabled", { pluginId, enabled });
    const stats = async (): Promise<unknown> =>
      second.wire.call("plugins", "invokeAction", {
        actionId: "ext.one:stats",
      });
    const watch = "streamProbe.watch";
    expect(first.state().ops).not.toContain(watch);
    await enable("ext.one", true);
    await vi.waitFor(() => {
      expect(first.state().ops).toContain(watch);
      expect(second.state().ops).toContain(watch);
    });
    install(dataDir, "ext.two", "stats");
    await expect(enable("ext.two", true)).rejects.toThrow(
      /duplicate plugin slash/u,
    );
    const result = await first.wire.call("streamProbe", "watch", {
      value: "private",
    });
    expect(result).toMatchObject({ count: 1, drops: 0 });
    await vi.waitFor(() => {
      expect(first.samples).toEqual(["private", "private-later"]);
    });
    await expect(
      second.wire.call("streamProbe", "watch", { value: "other" }),
    ).resolves.toMatchObject({ count: 2 });
    await vi.waitFor(() => {
      expect(second.samples).toEqual(["other", "other-later"]);
    });
    expect(first.samples).toEqual(["private", "private-later"]);
    first.wire.close();
    await vi.waitFor(async () => {
      expect(await stats()).toMatchObject({ count: 2, drops: 1 });
    });
    await expect(
      second.wire.call("plugins", "runSlash", { command: "/stats" }),
    ).resolves.toMatchObject({ count: 2 });
    await enable("yuki.market-watch", true);
    await vi.waitFor(() => {
      expect(second.state().ops).toContain("marketWatch.watch");
    });
    await expect(
      second.wire.call("marketWatch", "watch", { symbols: [] }),
    ).resolves.toEqual({ ok: true });
    await enable("yuki.market-watch", false);
    await vi.waitFor(() => {
      expect(second.state().ops).not.toContain("marketWatch.watch");
    });
    expect(await stats()).toMatchObject({ count: 2, drops: 1 });
    await enable("ext.one", false);
    expect(readFileSync(releases, "utf8")).toBe("x");
    await vi.waitFor(() => {
      expect(second.state().ops).not.toContain(watch);
    });
    await expect(
      second.wire.call("streamProbe", "watch", { value: "late" }),
    ).rejects.toThrow(/unknown op/u);
    await enable("ext.one", true);
    await vi.waitFor(() => {
      expect(second.state().ops).toContain(watch);
    });
    expect(await stats()).toMatchObject({ count: 0, drops: 0 });
    await second.wire.call("streamProbe", "crash");
    await vi.waitFor(() => {
      expect(second.state().ops).not.toContain(watch);
    });
    await expect(stats()).rejects.toThrow(/not available/u);
    await enable("ext.one", true);
    await vi.waitFor(() => {
      expect(second.state().ops).toContain(watch);
    });
    second.wire.close();
    await host.stop();
    expect(readFileSync(releases, "utf8")).toBe("xx");
    host = await launch();
    const restored = client(host.wsUrl);
    onTestFinished(() => {
      restored.wire.close();
    });
    await restored.ready;
    expect(restored.state().ops).toContain(watch);
    expect(
      await restored.wire.call("streamProbe", "watch", { value: "after" }),
    ).toMatchObject({ count: 1 });
  },
  30_000,
);

it.skipIf(
  process.platform === "win32" ||
    (process.env.YUKI_REQUIRE_BLOOD_BIN !== "1" &&
      process.env.YUKI_TEST_SERVER_BIN === undefined &&
      !existsSync(binary)),
)(
  "auto-restores surviving yuki.market-watch after sibling crash and enforces worker proxy + supervisor env stripping",
  async ({ onTestFinished }) => {
    const dataDir = mkdtempSync(join(tmpdir(), "yuki-plugin-bitget-e2e-"));
    onTestFinished(() => {
      rmSync(dataDir, { recursive: true, force: true });
    });

    // Offline loopback HTTP CONNECT proxy + mock upstream (zero external internet).
    const proxiedTargets: string[] = [];
    const upstreamServer = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ proxied: true, path: req.url ?? "" }));
    });
    await new Promise<void>((resolve) => {
      upstreamServer.listen(0, "127.0.0.1", resolve);
    });
    onTestFinished(async () => {
      await new Promise<void>((resolve) => {
        upstreamServer.close(() => {
          resolve();
        });
      });
    });
    const upAddr = upstreamServer.address();
    if (upAddr === null || typeof upAddr === "string") {
      throw new Error("expected numeric upstream address");
    }
    const upstreamPort = upAddr.port;

    const proxyServer = createServer((req, res) => {
      proxiedTargets.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ proxied: true, path: req.url ?? "" }));
    });
    proxyServer.on("connect", (req, clientSocket, head) => {
      proxiedTargets.push(req.url ?? "");
      const upstream = connectTcp(upstreamPort, "127.0.0.1", () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) {
          upstream.write(head);
        }
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => {
        clientSocket.destroy();
      });
      clientSocket.on("error", () => {
        upstream.destroy();
      });
    });
    await new Promise<void>((resolve) => {
      proxyServer.listen(0, "127.0.0.1", resolve);
    });
    onTestFinished(async () => {
      await new Promise<void>((resolve) => {
        proxyServer.close(() => {
          resolve();
        });
      });
    });
    const addr = proxyServer.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("expected numeric proxy address");
    }
    const proxyPort = addr.port;
    const proxyUrl = `http://127.0.0.1:${String(proxyPort)}`;

    install(dataDir, "ext.one", "stats");
    const envProbeDir = join(dataDir, "plugins", "ext.envprobe");
    mkdirSync(envProbeDir, { recursive: true });
    const envProbeManifest = {
      id: "ext.envprobe",
      name: "Env & Proxy Probe",
      version: "1.0.0",
      entry: "index.mjs",
      capabilities: ["wire:ops"],
      allowedWireTargets: ["envProbe"],
    };
    writeFileSync(
      join(envProbeDir, "plugin.json"),
      JSON.stringify(envProbeManifest),
    );
    writeFileSync(
      join(envProbeDir, "index.mjs"),
      `
export const plugin = {
  manifest: ${JSON.stringify(envProbeManifest)},
  activate(ctx) {
    ctx.registerWireOp("envProbe", "check", async () => {
      const resp = await fetch("http://bitget-proxy-test.invalid/api/v2/spot/market/tickers");
      const body = await resp.json();
      return {
        supervisor: process.env.YUKI_SUPERVISOR ?? null,
        supervisorToken: process.env.YUKI_SUPERVISOR_TOKEN ?? null,
        nodeUseEnvProxy: process.env.NODE_USE_ENV_PROXY ?? null,
        body,
      };
    });
  },
};
`,
    );

    const host = await launchStandaloneBloodHost({
      dataDir,
      bloodServerBin: binary,
      forwardSignals: false,
      env: {
        ...process.env,
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        https_proxy: proxyUrl,
        ALL_PROXY: undefined,
        all_proxy: undefined,
        NODE_USE_ENV_PROXY: undefined,
        NO_PROXY: "",
        no_proxy: "",
        YUKI_SUPERVISOR: "http://127.0.0.1:19999",
        YUKI_SUPERVISOR_TOKEN: "secret-supervisor-token-must-be-stripped",
      },
    });
    onTestFinished(async () => {
      await host.stop();
    });

    const conn = client(host.wsUrl);
    onTestFinished(() => {
      conn.wire.close();
    });
    await conn.ready;

    // 1. Verify Blood worker strips YUKI_SUPERVISOR* AND sets NODE_USE_ENV_PROXY=1 so fetch() honors HTTP_PROXY!
    await conn.wire.call("plugins", "setEnabled", {
      pluginId: "ext.envprobe",
      enabled: true,
    });
    await vi.waitFor(() => {
      expect(conn.state().ops).toContain("envProbe.check");
    });
    const probeRes = await conn.wire.call("envProbe", "check", {});
    expect(probeRes).toMatchObject({
      supervisor: null,
      supervisorToken: null,
      nodeUseEnvProxy: "1",
      body: {
        proxied: true,
        path: "/api/v2/spot/market/tickers",
      },
    });
    expect(
      proxiedTargets.some((t) => t.includes("bitget-proxy-test.invalid")),
    ).toBe(true);

    // 2. Enable yuki.market-watch + ext.one -> trigger ext.one SIGKILL crash -> verify ext.one stays disabled
    //    while surviving yuki.market-watch automatically restores and serves marketWatch.watch again!
    await conn.wire.call("plugins", "setEnabled", {
      pluginId: "yuki.market-watch",
      enabled: true,
    });
    await conn.wire.call("plugins", "setEnabled", {
      pluginId: "ext.one",
      enabled: true,
    });
    await vi.waitFor(() => {
      expect(conn.state().ops).toContain("marketWatch.watch");
      expect(conn.state().ops).toContain("streamProbe.watch");
    });

    await conn.wire.call("streamProbe", "crash");
    await vi.waitFor(() => {
      expect(conn.state().ops).not.toContain("streamProbe.watch");
    });
    // Within ~2s backoff, healthy sibling yuki.market-watch auto-restores while ext.one stays disabled!
    await vi.waitFor(
      () => {
        expect(conn.state().ops).toContain("marketWatch.watch");
      },
      { timeout: 8000 },
    );
    expect(conn.state().ops).not.toContain("streamProbe.watch");
    await expect(
      conn.wire.call("marketWatch", "watch", { symbols: [] }),
    ).resolves.toEqual({ ok: true });
  },
  30_000,
);

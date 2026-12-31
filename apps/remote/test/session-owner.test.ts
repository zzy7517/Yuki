import type { Registry } from "@yuki/runtimes";
import { scriptedRuntime } from "../../host/test/fixtures/oar-free-testing";

type Runtime = ReturnType<Registry["list"]>[number];
type Session = Awaited<ReturnType<Runtime["session"]>>;
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runDaemon } from "../src/daemon/daemon";
import { ErrorCode } from "@yuki/remote-protocol";
import { paths, type Paths } from "../src/self";
import { Client, installed, until } from "./yard";

async function withDaemon(
  decorate: (session: Session) => Session,
  verify: (host: Client, at: Paths) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "yuki-session-owner-"));
  const at = paths(root);
  const scripted = scriptedRuntime({ id: "scripted", turn: () => undefined });
  const runtime: Runtime = {
    ...scripted,
    async session(...args) {
      return decorate(await scripted.session(...args));
    },
  };
  const stopped = runDaemon({
    paths: at,
    idleMs: 1000,
    loginShell: false,
    registry: { get: () => runtime, list: () => [runtime] },
  });
  try {
    await until(() => existsSync(at.socket), "daemon listening");
    const client = await Client.open(at.socket);
    try {
      await verify(client, at);
    } finally {
      await client.request("daemon.stop", { force: true });
      client.end();
    }
  } finally {
    await stopped;
    rmSync(at.root, { recursive: true, force: true });
  }
}

const start = (hostId: string) => ({
  hostId,
  runtimeId: "scripted",
  installation: installed,
});

it("keeps independent journals for sessions whose external identifiers normalize to the same path", async () => {
  const ids = ["agent/worker", "agent_worker"];
  await withDaemon(
    (session) => ({ ...session, id: ids.shift() ?? session.id }),
    async (host, at) => {
      await host.ask("session.start", start("first"));
      await host.ask("session.start", start("second"));
      expect(readdirSync(at.journal)).toHaveLength(2);
    },
  );
});

it("reclaims an opened session if reading the initial records fails before publication", async () => {
  let disposed = false;
  await withDaemon(
    (session) => ({
      ...session,
      records() {
        throw new Error("missing initial records");
      },
      async dispose() {
        disposed = true;
        return session.dispose();
      },
    }),
    async (host) => {
      await host.refuse(
        "session.start",
        start("first"),
        ErrorCode.runtime_error,
      );
      expect(disposed).toBe(true);
      expect(await host.ask("daemon.status")).toMatchObject({ sessions: [] });
    },
  );
});

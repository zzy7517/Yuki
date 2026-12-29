import type { Registry } from "@yuki/runtimes";
import { scriptedRuntime } from "../../host/test/fixtures/oar-free-testing";

type Runtime = ReturnType<Registry["list"]>[number];
type Session = Awaited<ReturnType<Runtime["session"]>>;
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runDaemon } from "../src/daemon/daemon";
import { encodeJson, ErrorCode } from "@yuki/remote-protocol";
import { paths } from "../src/self";
import { Client, installed, until } from "./yard";

it.each(["host", "remote"] as const)(
  "%s rejects a lost Leader preload before publishing the session, but accepts a replacement shim",
  async (build) => {
    const root = mkdtempSync(join(tmpdir(), "yuki-leader-preload-"));
    const at = paths(root);
    const runtime = scriptedRuntime({
      id: "antigravity",
      turn: () => undefined,
    });
    let duringOpen = async () => {};
    let failDispose = false;
    const opened: Session[] = [];
    const gated: Runtime = {
      ...runtime,
      async session(...args) {
        await duringOpen();
        const session = await runtime.session(...args);
        opened.push(session);
        if (failDispose) {
          return {
            ...session,
            async dispose() {
              await session.dispose();
              throw new Error("runtime did not confirm release");
            },
          };
        }
        return session;
      },
    };
    const stopped = runDaemon({
      paths: at,
      build,
      idleMs: 1000,
      loginShell: false,
      registry: { get: () => gated, list: () => [gated] },
    });
    const clients: Client[] = [];
    let connection: Client | undefined;
    try {
      await until(() => existsSync(at.socket), "daemon listening");
      const host = await Client.open(at.socket);
      connection = host;
      for (const mode of [
        "close",
        "disconnect",
        "releaseFailed",
        "replacement",
        "probe",
        "worker",
      ]) {
        const bridgeId = `yuki-${mode}`;
        failDispose = mode === "releaseFailed";
        duringOpen = async () => {
          const shim = await Client.open(at.socket);
          clients.push(shim);
          const send = (
            client: Client,
            method: string,
            seq: number,
            data?: string,
          ) =>
            client.socket.write(
              encodeJson(
                { jsonrpc: "2.0", method, params: { bridgeId, data } },
                seq,
                0,
              ),
            );
          send(shim, "mcp.open", 1);
          send(
            shim,
            "mcp.write",
            2,
            JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
          );
          if (mode === "probe") {
            await until(
              () =>
                host.notes.some(
                  (note) =>
                    note.method === "mcp.write" &&
                    note.params.bridgeId === bridgeId,
                ),
              "probe request",
            );
            send(
              host,
              "mcp.write",
              1,
              JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }),
            );
            await until(
              () => shim.notes.some((note) => note.method === "mcp.write"),
              "probe answered",
            );
          }
          if (mode === "disconnect") {
            shim.end();
          } else {
            send(shim, "mcp.close", 3);
          }
          await until(
            () =>
              host.notes.some(
                (note) =>
                  note.method === "mcp.close" &&
                  note.params.bridgeId === bridgeId,
              ),
            "shim closed during open",
          );
          if (mode === "replacement") {
            const fresh = await Client.open(at.socket);
            clients.push(fresh);
            send(fresh, "mcp.open", 1);
            send(
              fresh,
              "mcp.write",
              2,
              JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/initialized",
              }),
            );
            await until(
              () =>
                host.notes.some(
                  (note) =>
                    note.params.bridgeId === bridgeId &&
                    String(note.params.data).includes("initialized"),
                ),
              "new shim connected",
            );
          }
        };
        const result = await host.request("session.start", {
          hostId: mode === "probe" || mode === "worker" ? mode : "leader",
          runtimeId: "antigravity",
          installation: installed,
          options: {
            cwd: root,
            env: mode === "worker" ? {} : { YUKI_LEADER: "1" },
          },
          mcp: [{ name: "yuki", bridgeId }],
        });
        if (mode === "releaseFailed") {
          expect(result.error).toMatchObject({
            code: ErrorCode.runtime_error,
            message: "runtime did not confirm release",
          });
          expect(host.records).toHaveLength(0);
        } else if (mode === "close" || mode === "disconnect") {
          expect(result.error).toMatchObject({
            code: ErrorCode.leader_mcp_preload,
          });
          expect(host.records).toHaveLength(0);
          expect(
            opened
              .at(-1)
              ?.records()
              .some(
                (record) =>
                  record.kind === "request" &&
                  record.direction === "toRuntime" &&
                  record.body.kind === "dispose",
              ),
          ).toBe(true);
        } else {
          expect(result.error).toBeUndefined();
        }
      }
    } finally {
      for (const client of clients) {
        client.end();
      }
      try {
        await connection?.request("daemon.stop", { force: true });
      } finally {
        connection?.end();
        await stopped;
        rmSync(root, { recursive: true, force: true });
      }
    }
  },
);

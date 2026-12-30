import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { expect, it } from "vitest";
import { pinnedBinaryPath, resolveToolsDir } from "../../../scripts/nsh.mjs";
import { mockLeaderEnv } from "./fixtures/blood-cli";
import { launchStandaloneBloodHost } from "../src/blood-host-launcher";

const root = new URL("../../..", import.meta.url).pathname;
const client = join(root, "apps/client");
const binary = process.env.YUKI_TEST_SERVER_BIN;
const nsh = process.env.NSH ?? pinnedBinaryPath(resolveToolsDir({ root }));

const nativeNshRuns =
  existsSync(nsh) &&
  spawnSync(nsh, ["--version"], { stdio: "ignore" }).status === 0;

it.skipIf(binary === undefined || !nativeNshRuns)(
  "mounts Workspace across graceful and forced Blood restarts",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-nsh-live-"));
    try {
      const path = join(dir, "workspace");
      mkdirSync(path);
      writeFileSync(join(path, "notes.txt"), "before\n");
      execFileSync("git", ["init", "--quiet", path]);
      execFileSync("git", ["add", "notes.txt"], { cwd: path });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "-c",
          "commit.gpgSign=false",
          "commit",
          "-qm",
          "fixture",
        ],
        { cwd: path },
      );
      const dataDir = join(dir, "data");
      mkdirSync(dataDir, { mode: 0o700 });
      const env = { ...process.env, ...mockLeaderEnv(dataDir) };
      const start = async (port: number) =>
        launchStandaloneBloodHost({
          dataDir,
          port,
          bloodServerBin: binary,
          sqliteLib: process.env.YUKI_SQLITE_LIB,
          env,
        });
      let host = await start(0);
      const route = `/${globalThis.crypto.randomUUID()}`;
      let restarts = 0;
      const restart = async () => {
        const port = host.port;
        if (++restarts === 1) {
          await host.stop();
        } else {
          process.kill(host.pid, "SIGKILL");
          await host.exitPromise;
        }
        host = await start(port);
      };
      const pending: Promise<void>[] = [];
      const control = createServer((req, res) => {
        if (
          req.url !== route ||
          req.method !== "POST" ||
          restarts >= 2 ||
          pending.length > 0
        ) {
          res.writeHead(404).end();
          return;
        }
        pending.push(
          (async () => {
            try {
              await restart();
              res.end();
            } catch (error) {
              res.writeHead(500).end(String(error));
            } finally {
              pending.pop();
            }
          })(),
        );
      });
      try {
        control.listen(0, "127.0.0.1");
        await once(control, "listening");
        const address = control.address();
        if (address === null || typeof address === "string") {
          throw new TypeError("No loopback port");
        }
        const controller = `http://127.0.0.1:${address.port}${route}`;
        // nsh isolates process.env. Pass only these ephemeral addresses to the test engine.
        mkdirSync(join(client, ".nsh"), { recursive: true });
        const runner = mkdtempSync(join(client, ".nsh", "blood-"));
        try {
          const entry = join(runner, "live.test.ts");
          writeFileSync(
            entry,
            `import { registerBootstrap } from "../../test/blood-live-host-bootstrap.test";
registerBootstrap(${JSON.stringify(host.baseUrl)}, ${JSON.stringify(path)}, ${JSON.stringify(controller)});\n`,
          );
          const child = spawn(
            process.execPath,
            [join(root, "scripts/nsh.mjs"), "test", "--offline", entry],
            {
              env: { ...process.env, NSH: nsh },
              cwd: client,
              timeout: 40_000,
              stdio: ["ignore", "ignore", "pipe"],
            },
          );
          let output = "";
          child.stderr.setEncoding("utf8").on("data", (line: string) => {
            output += line;
          });
          await once(child, "close");
          expect(child.exitCode, output).toBe(0);
          expect(restarts).toBe(2);
          expect(readFileSync(join(path, "notes.txt"), "utf8")).toBe("after\n");
        } finally {
          rmSync(runner, { recursive: true, force: true });
        }
      } finally {
        control.close();
        await Promise.all(pending);
        await host.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  60_000,
);

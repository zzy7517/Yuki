/**
 * Standalone C.3 acceptance check for the Node supervisor. Both generations run
 * the worktree Host. Only the temporary checkout and build outputs are staged.
 * From apps/host run node --import tsx test/n7-sqlite-rollback.ts
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readStoredUpgradeStatus } from "../src/upgrade/status";
import { connect, until, type Client } from "./client";
import { lab, type Lab } from "./upgrade-lab";

function agents(path: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    return db
      .prepare("SELECT name FROM agent ORDER BY name")
      .all()
      .map((row) => String(row.name));
  } finally {
    db.close();
  }
}

async function bounded<T>(work: Promise<T>): Promise<T> {
  const { promise, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    reject(new Error("Host timed out"));
  }, 30_000);
  try {
    return await Promise.race([work, promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function check(one: Lab): Promise<void> {
  const first = one.head();
  const second = one.publish({ "README.md": "candidate\n" }, "candidate");
  const dir = join(one.dir, "data");
  const path = join(dir, "yuki.sqlite");
  const status = () => readStoredUpgradeStatus(dir);
  const supervisor = spawn(
    process.execPath,
    [
      join(import.meta.dirname, "../supervisor.mjs"),
      "--port",
      "0",
      "--data-dir",
      dir,
      "--checkout",
      one.checkout,
    ],
    {
      detached: true,
      env: { ...one.env, YUKI_SUPERVISOR_HOLD_MS: "10000" },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const closed = once(supervisor, "close");
  let output = "";
  supervisor.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
  });
  // Each generation binds its own ephemeral port. Confirm the actual commit
  // before issuing any request, even if the OS recycles a port.
  async function write<T>(
    generation: number,
    commit: string,
    name: string,
    after: (client: Client) => Promise<T>,
  ): Promise<T> {
    const port = () =>
      [...output.matchAll(/is on http:\/\/[\d.]+:(\d+)/gu)][generation]?.[1];
    await until(() => port() !== undefined, `Host ${generation}`, 120_000);
    const address = `127.0.0.1:${port()}`;
    const version = await fetch(`http://${address}/version`, {
      signal: AbortSignal.timeout(5000),
    });
    const info: unknown = await version.json();
    assert.partialDeepStrictEqual(info, { commit });
    const client = connect(`ws://${address}/ws`);
    try {
      await bounded(client.greeted);
      await bounded(
        client.call("agents", "create", { name, runtime: "claude" }),
      );
      return await bounded(after(client));
    } finally {
      client.close();
    }
  }

  try {
    const { id } = await write(0, first, "Before", async (client) =>
      client.call<{ id: string }>("upgrade", "start", { force: true }),
    );
    await until(() => status()?.phase === "verifying", "verification", 150_000);
    const [old, candidate] = one.hosts();
    assert.ok(old?.dataDir === dir && candidate?.dataDir === dir);
    assert.throws(() => process.kill(old.pid, 0), { code: "ESRCH" });
    const backup = join(dir, "backups", `yuki-${id}.sqlite`);
    assert.deepEqual(agents(backup), ["Before"]);
    await write(1, second, "During", async () => {
      const committed = agents(path);
      console.log("Old Host exited. Candidate database", committed);
      assert.deepEqual(committed, ["Before", "During"]);
      assert.equal(status()?.phase, "verifying");
      assert.equal(status()?.state, "running");
      // Only interrupt the test's own writer, after an independent connection
      // has observed the acknowledged write. No fixed delay from startup.
      const command = execFileSync(
        "ps",
        ["-ww", "-p", String(candidate.pid), "-o", "command="],
        { encoding: "utf8" },
      );
      assert.ok(command.includes(`--data-dir ${dir} `));
      process.kill(candidate.pid, "SIGKILL");
    });
    await until(
      () => status()?.state === "rolled-back" || status()?.state === "broken",
      "rollback",
      150_000,
    );
    assert.equal(status()?.state, "rolled-back", status()?.error ?? output);
    assert.equal(status()?.failedPhase, "verifying");
    assert.throws(() => process.kill(candidate.pid, 0), { code: "ESRCH" });
    const restored = agents(path);
    console.log("After rollback, before the next write", restored);
    await write(2, first, "Recovered", async () => {
      const recovered = agents(path);
      console.log("Recovered Host accepted a write. Agents on disk", recovered);
      assert.deepEqual(restored, ["Before", "During"]);
      assert.deepEqual(recovered, ["Before", "During", "Recovered"]);
    });
  } finally {
    await stop();
  }

  async function stop(): Promise<void> {
    supervisor.kill("SIGINT");
    try {
      await bounded(closed);
    } catch (error) {
      // The detached group belongs only to this lab.
      if (
        supervisor.pid !== undefined &&
        supervisor.exitCode === null &&
        supervisor.signalCode === null
      ) {
        process.kill(-supervisor.pid, "SIGKILL");
        await closed;
      }
      throw error;
    }
  }
}

process.env.GIT_ALLOW_PROTOCOL = "file";
const one = lab();
try {
  await check(one);
} finally {
  one.remove();
}

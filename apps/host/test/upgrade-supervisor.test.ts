/*
 * The update end to end, in processes of their own: the supervisor (`supervisor.mjs`) starts the
 * host (the worktree's real entry, by a stand-in for pnpm), the page starts the update over the
 * wire, the old host stops, the supervisor swaps in the new builds, backs up the database,
 * starts the new host and verifies it. Then the same with a new commit that cannot start (the
 * way back), with a new host that is up and is not the one asked for under a pnpm that is a
 * script (it is stopped all the same), with an install that fails (nothing changed, the old host
 * serving), with a start asked for twice, and with a Ctrl-C while it is under way. And a stop
 * asked of the supervisor alone under that pnpm.
 *
 * The checkout is a directory of the test's (`upgrade-lab.ts`), which the host is told by
 * `--checkout` to keep its eye on.
 */
import { expectPresent } from "../../../test/expect-present";
import {
  type ChildProcess,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { UpgradeStatusView } from "@yuki/client-contracts";
import { afterEach, describe, expect, it } from "vitest";
import { connect, until } from "./client";
import { kindsOf, lab, type Lab } from "./upgrade-lab";
import { readStoredUpgradeStatus } from "../src/upgrade/status";

interface Run {
  supervisor: ChildProcess;
  dataDir: string;
  /** What the supervisor and the hosts said. */
  said(): string;
  /** The port the host that is up listens on, by its line; 0 before one said so. */
  port(): number;
  ended: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** A client on the host that is up. */
  client(): Promise<ReturnType<typeof connect>>;
}

const runs: Run[] = [];
const labs: Lab[] = [];
/** The data directories of the runs, to go after them. */
const gone: string[] = [];
const hasProc = existsSync("/proc/self/stat");

/** Descendants of a test supervisor, children before parents. */
function under(pid: number): number[] {
  const children = new Map<number, number[]>();
  const add = (child: number, parent: number) => {
    children.set(parent, [...(children.get(parent) ?? []), child]);
  };
  if (hasProc) {
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/u.test(name)) {
        continue;
      }
      try {
        const stat = readFileSync(`/proc/${name}/stat`, "utf8");
        add(
          Number(name),
          Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]),
        );
      } catch {
        // Gone meanwhile.
      }
    }
  } else {
    // macOS has no procfs. Only ask for numeric IDs across the process table.
    const rows = execFileSync("ps", ["-A", "-o", "pid=", "-o", "ppid="], {
      encoding: "utf8",
    });
    for (const row of rows.split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s*$/u.exec(row);
      if (match) {
        add(Number(match[1]), Number(match[2]));
      }
    }
  }
  const out: number[] = [];
  const walk = (at: number): void => {
    for (const kid of children.get(at) ?? []) {
      walk(kid);
      out.push(kid);
    }
  };
  walk(pid);
  return out;
}
/** Read only a recorded host's command. Its data directory can be far beyond column 80. */
function commandLine(pid: number): string {
  if (hasProc) {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return "";
      }
      throw error;
    }
  }
  const result = spawnSync("ps", ["-ww", "-p", String(pid), "-o", "command="], {
    encoding: "utf8",
  });
  if (result.error) {
    throw result.error;
  }
  // ps exits with 1 and no rows when the process has already exited.
  if (result.status === 1 && !result.stdout.trim() && !result.stderr.trim()) {
    return "";
  }
  if (result.status !== 0) {
    throw new Error(`ps failed for pid ${pid}: ${result.stderr}`);
  }
  return result.stdout;
}

/** A host can outlive ghost-pnpm. Check the unique test directory before acting on a reused PID. */
function leftBehind(one: Lab): number[] {
  return one
    .hosts()
    .filter(
      ({ pid, dataDir }) =>
        Number.isSafeInteger(pid) &&
        pid > 1 &&
        dataDir !== "" &&
        // The wrong-checkout fixture changes the checkout, but keeps this directory.
        commandLine(pid).includes(`--data-dir ${dataDir} `),
    )
    .map(({ pid }) => pid);
}
afterEach(async () => {
  for (const run of runs.splice(0)) {
    if (
      run.supervisor.exitCode === null &&
      run.supervisor.signalCode === null
    ) {
      run.supervisor.kill("SIGINT");
      await Promise.race([
        run.ended,
        new Promise((resolve) => {
          setTimeout(resolve, 20_000);
        }),
      ]);
      if (
        run.supervisor.exitCode !== null ||
        run.supervisor.signalCode !== null
      ) {
        continue;
      }
      // Whatever is left (a host under a stand-in that did not hear): ended, not asked.
      for (const pid of under(expectPresent(run.supervisor.pid))) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      run.supervisor.kill("SIGKILL");
    }
  }
  for (const one of labs) {
    for (const pid of leftBehind(one))
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
  }
  for (const dir of gone.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const one of labs.splice(0)) {
    one.remove();
  }
}, 90_000);

const short = (commit: string): string => commit.slice(0, 7);

/** The supervisor on a data directory of the test's, with the host up. */
async function supervised(one: Lab): Promise<Run> {
  const dataDir = mkdtempSync(join(tmpdir(), "yuki-supervised-"));
  // A port of the test's own: the host after the update is on the port the one before had (as
  // it is for a person, where `--port 0` would take another).
  const free = createServer();
  await new Promise<void>((resolve) => {
    free.listen(0, "127.0.0.1", resolve);
  });
  const port = (free.address() as AddressInfo).port;
  await new Promise<void>((resolve) => {
    free.close(() => {
      resolve();
    });
  });
  const supervisor = spawn(
    process.execPath,
    [
      join(import.meta.dirname, "..", "supervisor.mjs"),
      "--port",
      String(port),
      "--data-dir",
      dataDir,
      "--checkout",
      one.checkout,
    ],
    { env: one.env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let said = "";
  expectPresent(supervisor.stdout).on("data", (chunk: Buffer) => {
    said += chunk.toString("utf8");
  });
  expectPresent(supervisor.stderr).on("data", (chunk: Buffer) => {
    said += chunk.toString("utf8");
  });
  const run: Run = {
    supervisor,
    dataDir,
    said: () => said,
    port: () =>
      Number(
        [...said.matchAll(/is on http:\/\/[\d.]+:(\d+)/gu)].at(-1)?.[1] ?? 0,
      ),
    ended: new Promise((resolve) => {
      supervisor.once("exit", (code, signal) => {
        resolve({ code, signal });
      });
    }),
    client: async () => {
      const client = connect(`ws://127.0.0.1:${run.port()}/ws`);
      await client.greeted;
      return client;
    },
  };
  runs.push(run);
  gone.push(dataDir);
  await until(
    () => run.port() > 0,
    `the host to be up (${said.slice(-300)})`,
    120_000,
  );
  return run;
}

const statusOf = (run: Run): UpgradeStatusView | undefined =>
  readStoredUpgradeStatus(run.dataDir);

/** The port's answer to `/up`, or 0 when nothing answers. */
async function up(port: number): Promise<number> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/up`)).status;
  } catch {
    return 0;
  }
}

const version = async (port: number): Promise<{ commit: string }> =>
  (await (await fetch(`http://127.0.0.1:${port}/version`)).json()) as {
    commit: string;
  };

/** The second host's port, when it is not the first's. */
async function nextPort(was: number): Promise<number> {
  for (const end = Date.now() + 60_000; (await up(was)) !== 200; ) {
    if (Date.now() > end) {
      throw new Error("the host did not come up again");
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
  }
  return was;
}

/** The agents the database holds, read from beside the host: what must be the same after a way back. */
function agentsOf(dataDir: string, file = "yuki.sqlite"): string[] {
  const db = new DatabaseSync(join(dataDir, file), { readOnly: true });
  try {
    expect(db.prepare("PRAGMA quick_check").get()).toEqual({
      quick_check: "ok",
    });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    return db
      .prepare("SELECT name FROM agent ORDER BY name")
      .all()
      .map((row) => String(row.name));
  } finally {
    db.close();
  }
}

async function settled(run: Run): Promise<UpgradeStatusView> {
  await until(
    () => statusOf(run)?.state !== "running" && statusOf(run) !== undefined,
    `the update to end (${run.said().slice(-600)})`,
    150_000,
  );
  return expectPresent(statusOf(run));
}

const built = (one: Lab): { page: string; program: string } => ({
  page: join(one.checkout, "apps", "client", "dist", "Yuki", "index.html"),
  program: join(one.checkout, "apps", "remote", "dist", "yuki-remote.cjs"),
});

describe("an update through the supervisor", () => {
  it("the new host is on the second commit, with the new builds in place and the database backed up", async () => {
    const one = lab();
    labs.push(one);
    const first = one.head();
    const second = one.publish({ "README.md": "two\n" }, "the second commit");
    const run = await supervised(one);
    const was = run.port();
    const client = await run.client();
    // Something of the old host's own, that the new one must still have.
    await client.wire.call("agents", "create", {
      name: "Kept",
      runtime: "claude",
    });
    expect(await version(was)).toEqual({
      name: "yuki",
      version: "0.1.0",
      commit: first,
    });
    const check = await client.call<
      UpgradeStatusView & { available: boolean; behind: number }
    >("upgrade", "check", {});
    expect(check).toMatchObject({
      available: true,
      behind: 1,
      blocked: null,
      supervised: true,
    });
    const { id } = await client.call<{ id: string }>("upgrade", "start", {
      force: true,
    });
    const end = await settled(run);
    expect(end).toMatchObject({ id, state: "done", from: first, to: second });
    // The new host, on the port the old one had.
    const now = await nextPort(was);
    expect(now).toBe(was);
    expect(await up(now)).toBe(200);
    expect(await version(now)).toEqual({
      name: "yuki",
      version: "0.1.0",
      commit: second,
    });
    // What the page reads: the phases the supervisor wrote, and the end.
    expect(end.phase).toBe("verifying");
    expect(end.log.join("\n")).toContain("the database is backed up");
    expect(readdirSync(join(run.dataDir, "backups"))).toEqual([
      `yuki-${id}.sqlite`,
    ]);
    // Started by the supervisor, then installed, built and tried for the new commit, and started.
    expect(kindsOf(one.calls())).toEqual([
      "start",
      "install",
      "package",
      "remote",
      "version",
      "start",
    ]);
    // The builds were swapped in, and nothing is left waiting or kept.
    expect(readFileSync(built(one).page, "utf8")).toContain(
      `built for ${short(second)}`,
    );
    expect(readFileSync(built(one).program, "utf8")).toContain(short(second));
    for (const dir of ["apps/client/dist", "apps/remote/dist"]) {
      for (const left of [".upgrade-next", ".upgrade-prev"])
        expect(existsSync(join(one.checkout, dir, left))).toBe(false);
    }
    // The old host's own is still there, and its socket takes a client.
    expect(agentsOf(run.dataDir)).toEqual(["Kept"]);
    const again = await run.client();
    again.close();
    client.close();
    // The supervisor goes on, and a Ctrl-C still ends it all.
    run.supervisor.kill("SIGINT");
    expect(await run.ended).toEqual({ code: 0, signal: null });
    expect(await up(now)).toBe(0);
  }, 180_000);

  it("a new commit that cannot start: the old commit, the old builds and the data are put back", async () => {
    const one = lab();
    labs.push(one);
    const first = one.head();
    const second = one.publish({ "README.md": "two\n" }, "the second commit");
    one.mark("exit-at-start", second);
    const run = await supervised(one);
    const was = run.port();
    const client = await run.client();
    await client.wire.call("agents", "create", {
      name: "Kept",
      runtime: "claude",
    });
    // The builds as the first commit left them: none, which the way back puts back (none).
    expect(existsSync(built(one).page)).toBe(false);
    const { id } = await client.call<{ id: string }>("upgrade", "start", {
      force: true,
    });
    const end = await settled(run);
    expect(end).toMatchObject({ id, state: "rolled-back", from: first });
    expect(end.failedPhase).toBe("restarting");
    expect(end.error).toContain("did not hold");
    const now = await nextPort(was);
    expect(now).toBe(was);
    expect(await version(now)).toEqual({
      name: "yuki",
      version: "0.1.0",
      commit: first,
    });
    // The data is from before the update, the builds too (none were there), and the old host
    // serves: a client is taken.
    expect(agentsOf(run.dataDir)).toEqual(["Kept"]);
    expect(one.head()).toBe(first);
    expect(existsSync(built(one).page)).toBe(false);
    expect(existsSync(built(one).program)).toBe(false);
    expect(readdirSync(join(run.dataDir, "backups"))).toEqual([
      `yuki-${id}.sqlite`,
    ]);
    // Started (by the supervisor), installed for the new commit and built, tried, started and
    // ended; then installed for the old one again and started: the old one.
    expect(kindsOf(one.calls())).toEqual([
      "start",
      "install",
      "package",
      "remote",
      "version",
      "start",
      "install",
      "start",
    ]);
    const again = await run.client();
    again.close();
    client.close();
    run.supervisor.kill("SIGINT");
    expect(await run.ended).toEqual({ code: 0, signal: null });
  }, 180_000);

  it("a new host that is up and is not the one asked for, under a pnpm that is a script: stopped all the same, and put back", async () => {
    const one = lab();
    labs.push(one);
    const first = one.head();
    const second = one.publish({ "README.md": "two\n" }, "the second commit");
    // A pnpm that is a script (Corepack's `bin/pnpm.mjs`), for the host before and after: a term
    // ends it and leaves the host, and it hears no interrupt.
    one.mark("ghost-pnpm", "*");
    // The new host comes up from the second clone, which is on the first commit: up, on the port,
    // with the database open, and not what the update brought.
    one.mark("wrong-checkout", second);
    one.elsewhere(first);
    const run = await supervised(one);
    const was = run.port();
    const client = await run.client();
    await client.wire.call("agents", "create", {
      name: "Kept",
      runtime: "claude",
    });
    const { id } = await client.call<{ id: string }>("upgrade", "start", {
      force: true,
    });
    const end = await settled(run);
    expect(end).toMatchObject({ id, state: "rolled-back", from: first });
    expect(end.failedPhase).toBe("verifying");
    expect(end.error).toContain("it says it runs");
    expect(end.log.join("\n")).not.toContain("ending it");
    // The host that was not asked for is gone before anything is put back: the old one has the
    // port, and the database from before the update, whole.
    const now = await nextPort(was);
    expect(await version(now)).toEqual({
      name: "yuki",
      version: "0.1.0",
      commit: first,
    });
    expect(agentsOf(run.dataDir)).toEqual(["Kept"]);
    expect(one.head()).toBe(first);
    // Started, then built and tried for the new commit and started; then installed again and
    // started: the old one.
    expect(kindsOf(one.calls())).toEqual([
      "start",
      "install",
      "package",
      "remote",
      "version",
      "start",
      "install",
      "start",
    ]);
    const again = await run.client();
    again.close();
    client.close();
    run.supervisor.kill("SIGINT");
    expect(await run.ended).toEqual({ code: 0, signal: null });
    expect(leftBehind(one)).toEqual([]);
    expect(await up(now)).toBe(0);
  }, 240_000);

  it("a stop asked of the supervisor alone, under a pnpm that is a script: the host stops all the same", async () => {
    const one = lab();
    labs.push(one);
    one.mark("ghost-pnpm", "*");
    const run = await supervised(one);
    const was = run.port();
    expect(await up(was)).toBe(200);
    // An empty result after shutdown is only meaningful if both lookups saw the live host.
    const hosts = one.hosts();
    expect(hosts).toHaveLength(1);
    expect(under(expectPresent(run.supervisor.pid))).toContain(
      expectPresent(hosts[0]).pid,
    );
    expect(leftBehind(one)).toEqual([expectPresent(hosts[0]).pid]);
    // A signal to the supervisor alone (a `kill`, a process manager), which that pnpm would
    // hear as nothing: the host is asked itself.
    run.supervisor.kill("SIGINT");
    expect(await run.ended).toEqual({ code: 0, signal: null });
    expect(leftBehind(one)).toEqual([]);
    expect(await up(was)).toBe(0);
  }, 180_000);

  it.each([
    { label: "unchanged schema", change: "" },
    {
      label: "unrecorded DDL",
      change: "CREATE TABLE candidate_only (id INTEGER)",
    },
    {
      label: "changed migration",
      change:
        "UPDATE schema_migration SET checksum = 'changed' WHERE id = '0001-init'",
    },
  ])(
    "keeps writes acknowledged during verification ($label)",
    async ({ change }) => {
      const one = lab();
      labs.push(one);
      one.env.YUKI_SUPERVISOR_HOLD_MS = "10000";
      const first = one.head();
      const second = one.publish({ "README.md": "two\n" }, "the second commit");
      const run = await supervised(one);
      const client = await run.client();
      await client.call("agents", "create", {
        name: "Before",
        runtime: "claude",
      });
      const { id } = await client.call<{ id: string }>("upgrade", "start", {
        force: true,
      });
      client.close();

      await until(
        () => statusOf(run)?.phase === "verifying",
        "verification",
        150_000,
      );
      const [old, next] = one.hosts();
      const pid = expectPresent(next).pid;
      expect(commandLine(expectPresent(old).pid)).toBe("");
      expect(await version(run.port())).toMatchObject({ commit: second });
      const backup = join("backups", `yuki-${id}.sqlite`);
      expect(agentsOf(run.dataDir, backup)).toEqual(["Before"]);
      const candidate = await run.client();
      await candidate.call("agents", "create", {
        name: "During",
        runtime: "claude",
      });
      candidate.close();
      expect(agentsOf(run.dataDir)).toEqual(["Before", "During"]);

      if (change) {
        const db = new DatabaseSync(join(run.dataDir, "yuki.sqlite"));
        try {
          db.exec(change);
        } finally {
          db.close();
        }
      }
      // Crash only this lab's candidate, after observing the commit independently.
      expect(statusOf(run)).toMatchObject({
        state: "running",
        phase: "verifying",
      });
      expect(leftBehind(one)).toEqual([pid]);
      process.kill(pid, "SIGKILL");

      const end = await settled(run);
      expect(end.failedPhase).toBe("verifying");
      expect(end.error).toContain("it ended as it was checked");
      expect(commandLine(pid)).toBe("");
      expect(agentsOf(run.dataDir, backup)).toEqual(["Before"]);
      expect(agentsOf(run.dataDir)).toEqual(["Before", "During"]);
      if (change) {
        expect(end.state).toBe("broken");
        expect(one.head()).toBe(second);
        expect(one.hosts()).toHaveLength(2);
        expect(await up(run.port())).toBe(0);
        return;
      }

      expect(end.state).toBe("rolled-back");
      expect(await version(run.port())).toMatchObject({ commit: first });
      const recovered = await run.client();
      await recovered.call("agents", "create", {
        name: "Recovered",
        runtime: "claude",
      });
      recovered.close();
      expect(agentsOf(run.dataDir)).toEqual(["Before", "During", "Recovered"]);
    },
    180_000,
  );

  it("an install that fails: failed, the old host never went down, the checkout on the old commit", async () => {
    const one = lab();
    labs.push(one);
    const first = one.head();
    const second = one.publish({ "README.md": "two\n" }, "the second commit");
    one.mark("fail-install", second);
    const run = await supervised(one);
    const client = await run.client();
    await client.wire.call("upgrade", "start", { force: true });
    const end = await settled(run);
    expect(end).toMatchObject({
      state: "failed",
      phase: "installing",
      from: first,
    });
    expect(end.error).toContain("ended with 1");
    expect(one.head()).toBe(first);
    // The client of before is still on the host of before: nothing was restarted.
    expect(await version(run.port())).toEqual({
      name: "yuki",
      version: "0.1.0",
      commit: first,
    });
    expect(await client.wire.call("upgrade", "check", {})).toMatchObject({
      commit: first,
    });
    expect(existsSync(join(run.dataDir, "backups"))).toBe(false);
    client.close();
  }, 180_000);

  it("asked for twice under way: the second is refused", async () => {
    const one = lab();
    labs.push(one);
    one.publish({ "README.md": "two\n" }, "the second commit");
    const run = await supervised(one);
    const client = await run.client();
    one.mark("hold-install");
    await client.wire.call("upgrade", "start", { force: true });
    await until(
      () => statusOf(run)?.phase === "installing" && one.calls().length > 0,
      "installing",
      60_000,
    );
    await expect(
      client.wire.call("upgrade", "start", { force: true }),
    ).rejects.toMatchObject({
      problem: { code: "upgrade_running" },
    });
    one.unmark("hold-install");
    const end = await settled(run);
    expect(end.state).toBe("done");
    client.close();
  }, 180_000);

  it("a Ctrl-C while it is under way: the update is cancelled, the checkout put back, and the host starts again after", async () => {
    const one = lab();
    labs.push(one);
    const first = one.head();
    one.publish({ "README.md": "two\n" }, "the second commit");
    const run = await supervised(one);
    const client = await run.client();
    one.mark("hold-install");
    await client.wire.call("upgrade", "start", { force: true });
    await until(
      () => statusOf(run)?.phase === "installing" && one.calls().length > 0,
      "installing",
      60_000,
    );
    // The signal a terminal gives; the dependencies put back are installed again, not held.
    run.supervisor.kill("SIGINT");
    one.unmark("hold-install");
    expect(await run.ended).toEqual({ code: 0, signal: null });
    expect(statusOf(run)).toMatchObject({
      state: "cancelled",
      phase: "installing",
    });
    expect(one.head()).toBe(first);
    client.close();
    // Starts again as before.
    rmSync(run.dataDir, { recursive: true, force: true });
    const again = await supervised(one);
    expect(await version(again.port())).toEqual({
      name: "yuki",
      version: "0.1.0",
      commit: first,
    });
    again.supervisor.kill("SIGINT");
    expect(await again.ended).toEqual({ code: 0, signal: null });
  }, 240_000);
});

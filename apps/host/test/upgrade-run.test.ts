/*
 * An update as the host does it (`upgrade.start`), in a host of the test's own: the steps in
 * order and each in the status file, the hand-off to the supervisor (a stand-in of the test's),
 * and every way it fails before the stop: the old host serving all along, the checkout put back,
 * the dependencies installed again. Started twice under way, cancelled, and ended by the host's
 * own stop.
 *
 * The checkout is a directory of the test's (`upgrade-lab.ts`), which the host is told to keep
 * its eye on; pnpm is the stand-in there, first on the PATH and named to the host.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { UpgradeBusy, UpgradeStatusView } from "@yuki/client-contracts";
import { afterEach, describe, expect, it } from "vitest";
import { connect, until } from "./client";
import { kindsOf, lab, type Lab } from "./upgrade-lab";
import { startHost, type Host } from "../src/host";
import { command } from "../src/upgrade/run";
import { readStoredUpgradeStatus } from "../src/upgrade/status";

/** The supervisor as the test stands in for it: pinged, told the host is ready, asked to restart. */
interface Supervisor {
  url: string;
  token: string;
  /** The restart asked for, if any. */
  asked(): Record<string, unknown> | undefined;
  /** Whether to refuse the restart asked for. */
  refuse: boolean;
  /** Optional gate that holds the `/restart` response until resolved. */
  holdRestart?: Promise<void> | undefined;
  onRestartAsked?: (() => void) | undefined;
  close(): Promise<void>;
}

async function standIn(): Promise<Supervisor> {
  const token = "stand-in";
  let asked: Record<string, unknown> | undefined;
  const boss: Supervisor = {
    url: "",
    token,
    asked: () => asked,
    refuse: false,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
  const server: Server = createServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(403).end();
      return;
    }
    if (request.url === "/ping" || request.url === "/ready") {
      response.writeHead(204).end();
      return;
    }
    if (request.url === "/restart") {
      let body = "";
      request.on("data", (part) => {
        body += part;
      });
      request.on("end", () => {
        asked = JSON.parse(body) as Record<string, unknown>;
        boss.onRestartAsked?.();
        const finish = (): void => {
          response.writeHead(boss.refuse ? 500 : 200).end();
        };
        if (boss.holdRestart !== undefined) {
          void boss.holdRestart.then(finish);
        } else {
          finish();
        }
      });
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  boss.url = `http://127.0.0.1:${port}`;
  return boss;
}

interface Started {
  host: Host;
  dataDir: string;
  /** Whether the hand-off ended the host. */
  exited(): boolean;
}

const hosts: Started[] = [];
const labs: Lab[] = [];
const bosses: Supervisor[] = [];
afterEach(async () => {
  for (const one of hosts.splice(0)) {
    await one.host.stop();
  }
  for (const one of bosses.splice(0)) {
    await one.close();
  }
  for (const one of labs.splice(0)) {
    one.remove();
  }
});

async function start(
  one: Lab,
  boss: Supervisor,
  options: {
    busy?: () => UpgradeBusy[];
    dev?: boolean;
    timings?: Record<string, number>;
  } = {},
): Promise<Started> {
  const dataDir = mkdtempSync(join(tmpdir(), "yuki-upgrade-data-"));
  let exited = false;
  const host = await startHost({
    dataDir,
    port: 0,
    warn: () => undefined,
    upgrade: {
      root: one.checkout,
      pnpm: join(one.bin, "pnpm"),
      env: { YUKI_LAB: one.dir, YUKI_CHECKOUT: one.checkout },
      supervisor: { url: boss.url, token: boss.token },
      timings: { pollMs: 50, ...options.timings },
      ...(options.busy === undefined ? {} : { busy: options.busy }),
      exit: async () => {
        exited = true;
      },
      ...(options.dev === undefined ? {} : { dev: options.dev }),
    },
  });
  const started: Started = { host, dataDir, exited: () => exited };
  hosts.push(started);
  return started;
}

const statusOf = (started: Started): UpgradeStatusView | undefined =>
  readStoredUpgradeStatus(started.dataDir);

/** What the status file said, read as it changed, until `over` holds. */
async function phases(
  started: Started,
  over: () => boolean,
): Promise<UpgradeStatusView[]> {
  const seen: UpgradeStatusView[] = [];
  let last = "";
  for (;;) {
    const status = statusOf(started);
    const key = `${status?.phase}/${status?.state}`;
    if (status !== undefined && key !== last) {
      last = key;
      seen.push(status);
    }
    if (over()) {
      return seen;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}

const names = (statuses: readonly UpgradeStatusView[]): string[] =>
  statuses.map((status) => status.phase);

/** What is built under a directory of the test's: the web client's page, the remote program's file. */
function staged(one: Lab): { web: string; remote: string } {
  return {
    web: join(
      one.checkout,
      "apps",
      "client",
      "dist",
      ".upgrade-next",
      "Yuki",
      "index.html",
    ),
    remote: join(
      one.checkout,
      "apps",
      "remote",
      "dist",
      ".upgrade-next",
      "yuki-remote.cjs",
    ),
  };
}

/** A lab with a second commit on its upstream, and its two commits. */
function behind(): { one: Lab; first: string; second: string } {
  const one = lab();
  labs.push(one);
  const first = one.head();
  const second = one.publish({ "README.md": "two\n" }, "the second commit");
  return { one, first, second };
}

async function boss(): Promise<Supervisor> {
  const one = await standIn();
  bosses.push(one);
  return one;
}

/** That the old host goes on serving: `/up` answers and a client is taken. */
async function serving(host: Host): Promise<void> {
  expect(await fetch(`${host.url}/up`).then((answer) => answer.status)).toBe(
    200,
  );
  const client = connect(`${host.url.replace(/^http/u, "ws")}/ws`);
  try {
    await client.greeted;
  } finally {
    client.close();
  }
}

describe("an update, as the host does it", () => {
  it("refuses to switch to a different release if upstream moves while waiting", async () => {
    const { one, first, second } = behind();
    const supervisor = await boss();
    let quiet = false;
    const started = await start(one, supervisor, {
      busy: () => (quiet ? [] : [{ kind: "task", number: 1, name: "Wait" }]),
    });
    const client = connect(`${started.host.url.replace(/^http/u, "ws")}/ws`);
    try {
      await client.greeted;
      await client.wire.call("upgrade", "start", { release: second });
      await until(() => (statusOf(started)?.busy?.length ?? 0) > 0, "waiting");
      one.publish({ "README.md": "three\n" }, "not yet released");
      quiet = true;
      await started.host.upgrade.idle();
      expect(one.head()).toBe(first);
      expect(supervisor.asked()).toBeUndefined();
      expect(one.calls()).toEqual([]);
      expect(statusOf(started)).toMatchObject({
        state: "failed",
        phase: "fetching",
      });
    } finally {
      client.close();
    }
  }, 60_000);

  it("rejects unknown, non-forward and non-commit release targets before installation", async () => {
    const { one, first, second } = behind();
    const tip = one.publish({ "README.md": "three\n" }, "latest");
    const started = await start(one, await boss());
    for (const release of ["HEAD", "a".repeat(40), first, second]) {
      await expect(started.host.upgrade.start(false, release)).rejects.toThrow(
        /release/u,
      );
    }
    expect(one.head()).toBe(first);
    expect(one.calls()).toEqual([]);
    await started.host.upgrade.start(false, tip);
    await started.host.upgrade.idle();
    expect(one.head()).toBe(tip);
    expect(started.exited()).toBe(true);
  }, 60_000);

  it("brings the branch forward, installs, builds, and hands the restart to the supervisor: each step in the status file", async () => {
    const { one, first, second } = behind();
    const supervisor = await boss();
    // A task at work until the test lets it go, that the waiting step is on disk to be read.
    let quiet = false;
    const started = await start(one, supervisor, {
      busy: () =>
        quiet ? [] : [{ kind: "task", number: 3, name: "A moment" }],
    });
    let over = false;
    const seen = phases(started, () => started.exited() || over);
    const { id } = await started.host.upgrade.start(false);
    await until(() => (statusOf(started)?.busy?.length ?? 0) > 0, "it to wait");
    quiet = true;
    await started.host.upgrade.idle();
    over = true;
    const all = await seen;
    expect(started.exited()).toBe(true);
    // The checkout is on the second commit; the builds wait beside the old ones.
    expect(one.head()).toBe(second);
    expect(existsSync(staged(one).web)).toBe(true);
    expect(existsSync(staged(one).remote)).toBe(true);
    // What pnpm was asked, in order.
    expect(kindsOf(one.calls())).toEqual([
      "install",
      "package",
      "remote",
      "version",
    ]);
    // What the supervisor was asked, the hand-off last: the supervisor writes the rest.
    expect(supervisor.asked()).toEqual({
      id,
      from: first,
      to: second,
      root: one.checkout,
      dataDir: started.dataDir,
      swaps: [
        join(one.checkout, "apps", "client", "dist"),
        join(one.checkout, "apps", "remote", "dist"),
      ],
    });
    expect(names(all)).toEqual([
      "waiting",
      "fetching",
      "installing",
      "building",
      "stopping",
    ]);
    expect(all[0]).toMatchObject({
      id,
      state: "running",
      from: first,
      owner: "host",
    });
    expect(all.at(-1)).toMatchObject({ phase: "stopping", to: second });
    expect(statusOf(started)).toMatchObject({
      state: "running",
      phase: "stopping",
    });
    expect(statusOf(started)?.log.at(-1)).toBe("the new host loads");
    // The page's way of asking (`/upgrade/status`) says the same.
    const read = (await (
      await fetch(`${started.host.url}/upgrade/status`)
    ).json()) as UpgradeStatusView;
    expect(read).toMatchObject({
      id,
      state: "running",
      phase: "stopping",
      from: first,
      to: second,
    });
  }, 60_000);

  it("waits for the work a restart would end, and says which", async () => {
    const { one } = behind();
    const supervisor = await boss();
    let atWork = true;
    const started = await start(one, supervisor, {
      busy: () =>
        atWork ? [{ kind: "task", number: 7, name: "Tidy the inbox" }] : [],
    });
    let over = false;
    const seen = phases(started, () => started.exited() || over);
    await started.host.upgrade.start(false);
    await until(
      () => (statusOf(started)?.busy?.length ?? 0) > 0,
      "the status to say what it waits for",
    );
    atWork = false;
    await started.host.upgrade.idle();
    over = true;
    const all = await seen;
    expect(all[0]).toMatchObject({
      phase: "waiting",
      busy: [{ kind: "task", number: 7, name: "Tidy the inbox" }],
    });
    expect(all.at(-1)?.phase).toBe("stopping");
    expect(supervisor.asked()).toBeDefined();
  }, 60_000);

  it("keeps the host serving when work starts during a build", async () => {
    const { one, first } = behind();
    const supervisor = await boss();
    const started = await start(one, supervisor, {
      busy: () =>
        one.calls().length ? [{ kind: "reply", name: "Late child" }] : [],
    });
    await started.host.upgrade.start(false);
    await started.host.upgrade.idle();
    expect(supervisor.asked()).toBeUndefined();
    expect(statusOf(started)?.error).toContain("work started while building");
    expect(one.head()).toBe(first);
    await serving(started.host);
  }, 60_000);

  it("waits no longer than its time, and then nothing changed", async () => {
    const { one, first } = behind();
    const supervisor = await boss();
    const started = await start(one, supervisor, {
      busy: () => [{ kind: "reply", name: "Standup" }],
      timings: { waitMs: 300, pollMs: 20 },
    });
    await started.host.upgrade.start(false);
    await started.host.upgrade.idle();
    expect(statusOf(started)).toMatchObject({
      state: "failed",
      phase: "waiting",
    });
    expect(statusOf(started)?.error).toContain("still going on");
    expect(statusOf(started)?.error).toContain("a reply in Standup");
    expect(started.exited()).toBe(false);
    expect(one.head()).toBe(first);
    expect(one.calls()).toEqual([]);
    expect(supervisor.asked()).toBeUndefined();
    await serving(started.host);
  }, 60_000);

  it("with force it does not wait", async () => {
    const { one } = behind();
    const supervisor = await boss();
    const started = await start(one, supervisor, {
      busy: () => [{ kind: "task", number: 1, name: "Busy" }],
      timings: { waitMs: 300, pollMs: 20 },
    });
    await started.host.upgrade.start(true);
    await started.host.upgrade.idle();
    expect(started.exited()).toBe(true);
    expect(statusOf(started)?.log[0]).toContain(
      "not waiting for work under way",
    );
  }, 60_000);

  it("an install that fails: failed in its step, the old host serving, the checkout put back and its dependencies installed again", async () => {
    const { one, first, second } = behind();
    const supervisor = await boss();
    const started = await start(one, supervisor);
    one.mark("fail-install", second);
    await started.host.upgrade.start(false);
    await started.host.upgrade.idle();
    expect(statusOf(started)).toMatchObject({
      state: "failed",
      phase: "installing",
    });
    expect(statusOf(started)?.error).toMatch(
      /^install --frozen-lockfile ended with 1/u,
    );
    expect(statusOf(started)?.error).toContain("ERR_PNPM_OUTDATED_LOCKFILE");
    expect(started.exited()).toBe(false);
    expect(one.head()).toBe(first);
    expect(kindsOf(one.calls())).toEqual(["install", "install"]);
    expect(existsSync(staged(one).web)).toBe(false);
    expect(existsSync(staged(one).remote)).toBe(false);
    expect(supervisor.asked()).toBeUndefined();
    await serving(started.host);
  }, 60_000);

  it.each([["fail-build"], ["fail-dry-run"]] as const)(
    "a build that fails (%s): failed in building, the checkout put back",
    async (mark) => {
      const { one, first, second } = behind();
      const supervisor = await boss();
      const started = await start(one, supervisor);
      one.mark(mark, second);
      await started.host.upgrade.start(false);
      await started.host.upgrade.idle();
      expect(statusOf(started)).toMatchObject({
        state: "failed",
        phase: "building",
      });
      expect(one.head()).toBe(first);
      expect(started.exited()).toBe(false);
      expect(kindsOf(one.calls()).at(-1)).toBe("install");
      expect(supervisor.asked()).toBeUndefined();
      await serving(started.host);
    },
    60_000,
  );

  it("the supervisor not taking the restart: failed, the checkout put back, and the person told to restart by hand", async () => {
    const { one, first } = behind();
    const supervisor = await boss();
    supervisor.refuse = true;
    const started = await start(one, supervisor);
    await started.host.upgrade.start(false);
    await started.host.upgrade.idle();
    expect(statusOf(started)).toMatchObject({
      state: "failed",
      phase: "stopping",
    });
    expect(statusOf(started)?.error).toContain("did not take the restart");
    expect(one.head()).toBe(first);
    expect(started.exited()).toBe(false);
  }, 60_000);

  it("started again under way is refused; cancelled while the host still serves, nothing changed", async () => {
    const { one, first } = behind();
    const supervisor = await boss();
    const started = await start(one, supervisor);
    const client = connect(`${started.host.url.replace(/^http/u, "ws")}/ws`);
    await client.greeted;
    one.mark("hold-install");
    await started.host.upgrade.start(false);
    await until(
      () => statusOf(started)?.phase === "installing" && one.calls().length > 0,
      "the update to be installing",
    );
    await expect(
      client.wire.call("upgrade", "start", {}),
    ).rejects.toMatchObject({
      problem: { code: "upgrade_running" },
    });
    await expect(started.host.upgrade.start(true)).rejects.toMatchObject({
      problem: { code: "upgrade_running" },
    });
    const cancelling = client.call<{ cancelled: boolean }>(
      "upgrade",
      "cancel",
      {},
    );
    // The dependencies of the commit put back are installed again: not held.
    one.unmark("hold-install");
    expect(await cancelling).toEqual({ cancelled: true });
    // Nothing is under way now: nothing to cancel.
    expect(await client.wire.call("upgrade", "cancel", {})).toEqual({
      cancelled: false,
    });
    await started.host.upgrade.idle();
    expect(statusOf(started)).toMatchObject({
      state: "cancelled",
      phase: "installing",
    });
    expect(one.head()).toBe(first);
    expect(started.exited()).toBe(false);
    expect(kindsOf(one.calls())).toEqual(["install", "install"]);
    await serving(started.host);
    client.close();
  }, 60_000);

  it("the host's own stop ends an update under way: cancelled, the checkout put back", async () => {
    const { one, first } = behind();
    const supervisor = await boss();
    const started = await start(one, supervisor);
    one.mark("hold-install");
    await started.host.upgrade.start(false);
    await until(
      () => statusOf(started)?.phase === "installing" && one.calls().length > 0,
      "the update to be installing",
    );
    const stopping = started.host.stop();
    one.unmark("hold-install");
    await stopping;
    expect(statusOf(started)).toMatchObject({ state: "cancelled" });
    expect(statusOf(started)?.error).toContain("the host was stopped");
    expect(one.head()).toBe(first);
    expect(kindsOf(one.calls())).toEqual(["install", "install"]);
  }, 60_000);

  it("nothing to bring, or a checkout that cannot be updated from here: refused before anything runs", async () => {
    const one = lab();
    labs.push(one);
    const supervisor = await boss();
    const started = await start(one, supervisor);
    await expect(started.host.upgrade.start(false)).rejects.toMatchObject({
      problem: { code: "upgrade_up_to_date" },
    });
    const dev = await start(one, supervisor, { dev: true });
    await expect(dev.host.upgrade.start(false)).rejects.toMatchObject({
      problem: { code: "upgrade_blocked" },
    });
    expect(one.calls()).toEqual([]);
    expect(statusOf(dev)).toBeUndefined();
  }, 60_000);

  it("command() does not spawn a child when given an already-aborted AbortSignal (V-06)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-cmd-abort-"));
    const marker = join(dir, "ran.txt");
    try {
      const controller = new AbortController();
      controller.abort();
      const end = await command(
        process.execPath,
        [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`,
        ],
        { cwd: dir, ms: 5000, signal: controller.signal },
      );
      expect(end).toEqual({ code: 1, ended: "stopped" });
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("halt() waits for an in-flight /restart ask to settle and completes rollback before returning when refused (V-07)", async () => {
    const { one, first } = behind();
    const supervisor = await boss();
    supervisor.refuse = true;
    let releaseRestart!: () => void;
    supervisor.holdRestart = new Promise<void>((resolve) => {
      releaseRestart = resolve;
    });
    let restartArrived!: () => void;
    const restartAsked = new Promise<void>((resolve) => {
      restartArrived = resolve;
    });
    supervisor.onRestartAsked = () => {
      restartArrived();
    };

    const started = await start(one, supervisor);
    await started.host.upgrade.start(false);
    await restartAsked;

    let haltSettled = false;
    const halting = started.host.upgrade.halt().then(() => {
      haltSettled = true;
    });
    // While /restart is still in flight, halt() must NOT return prematurely.
    await new Promise((resolve) => {
      setTimeout(resolve, 60);
    });
    expect(haltSettled).toBe(false);

    releaseRestart();
    await halting;

    // By the time halt() resolves, rollback to `first` must already be finished.
    expect(one.head()).toBe(first);
    expect(started.exited()).toBe(false);
    expect(["failed", "cancelled"]).toContain(statusOf(started)?.state);
  }, 60_000);
});

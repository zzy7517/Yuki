/*
 * Updating the checkout the host runs from, from the page.
 *
 * The checkout is the unit: the host's code is run from it (`node --import tsx`), the web client
 * it serves is built in it (`apps/client/dist`), and the remote program it puts on SSH hosts is
 * built from it too (`apps/remote/dist`). So one update brings all three, and it is this branch
 * fast-forwarded to its own upstream: nothing is merged, rebased or reset, and the credentials
 * are the person's own in git (nothing is kept here).
 *
 * What a start does, each step in the status file (`status.ts`) as it is reached:
 *
 * 1. `waiting`: for the work a restart would end on this machine (task runs and replies under
 *    way here; work on SSH hosts goes on there). At most `waitMs`, then nothing changed; not at
 *    all with `force`.
 * 2. `fetching`: `git fetch`, then `git merge --ff-only` to the branch's upstream. From here the
 *    disk holds new code while this process goes on with what it loaded, which is why the long
 *    wait is before it.
 * 3. `installing`: `pnpm install --frozen-lockfile`.
 * 4. `building`: the web client and the remote program into `.upgrade-next` beside the old ones
 *    (never over what this process may still read), then the new host's `--version`: its whole
 *    module graph is loaded once, by the new code with the new dependencies.
 * 5. `stopping`: the supervisor (`apps/host/supervisor.mjs`, which started this host) is asked
 *    for the restart and this host stops. The rest is the supervisor's: the new builds are
 *    swapped in, the database is backed up, the new host is started and verified, and when the
 *    new host does not hold everything is put back.
 *
 * A failure before the stop leaves the old host serving and the checkout as it was: it is put
 * back (`git reset --keep`) and the dependencies are installed again. A stop of the host while
 * a step is under way (`halt`) ends the update the same way, as `cancelled`. From the hand-off
 * on nothing can be cancelled: the supervisor has it.
 */
import type {
  UpgradeBlock,
  UpgradeBusy,
  UpgradeCheckView,
  UpgradeRemoteView,
  UpgradeStatusView,
  SshProgram,
} from "@yuki/client-contracts";

import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import { op, Refusal } from "@yuki/host-core/wire";
import {
  type Branch,
  branchOf,
  changedFiles,
  commitAt,
  commitsBetween,
  counts,
  fastForward,
  fetchUpstream,
  gitRunner,
  goBack,
  head,
  type GitRun,
} from "./git";
import { command } from "./run";
import {
  isUpgradeOwnedBy,
  readUpgradeStatus,
  upgradeUnderWay,
  UpgradeStatusWriter,
} from "./status";

/** How many commits the page lists, and how many files it names of a checkout with changes. */
export const COMMITS_SHOWN = 30;
export const DIRTY_SHOWN = 20;

/**
 * Where a new build waits for the restart, and where the old one is kept until the new one
 * holds: a directory of that name beside the build, in `apps/client/dist` and in
 * `apps/remote/dist`. The supervisor moves one over the other.
 */
export const NEXT = ".upgrade-next";
export const PREV = ".upgrade-prev";

export interface UpgradeTimings {
  /** `git fetch`. */
  fetchMs: number;
  /** How long work on this machine may keep the update waiting. */
  waitMs: number;
  /** How often the work is looked at while waiting. */
  pollMs: number;
  installMs: number;
  /** The web client, the remote program, and the new host's `--version`, each. */
  buildMs: number;
  dryRunMs: number;
  /** Asking the supervisor whether it is there. */
  pingMs: number;
  /** Handing the restart to the supervisor. */
  handMs: number;
}

const TIMINGS: UpgradeTimings = {
  fetchMs: 60_000,
  waitMs: 600_000,
  pollMs: 2000,
  installMs: 900_000,
  buildMs: 600_000,
  dryRunMs: 30_000,
  pingMs: 3000,
  handMs: 10_000,
};

/** The directories an update builds in: where the web client is served from, and where the remote program is read from. */
export interface UpgradeDirs {
  web: string;
  remote: string;
}

export const upgradeDirsOf = (root: string): UpgradeDirs => ({
  web: join(root, "apps", "client", "dist"),
  remote: join(root, "apps", "remote", "dist"),
});

/** The supervisor that started this host, as it told it in the environment. */
export interface Supervisor {
  url: string;
  token: string;
}

/**
 * How the remote program on an SSH host stands against the build this checkout has (`build`, the
 * content hash `scripts/remote.mjs` wrote; null where none is built). Nothing is known of a host
 * that is not connected, or whose program could not be put there: `offline`. A program kept for
 * the sessions it has while the new build waits is `pending`. One running of this checkout's
 * build is `current`; of any other, `older`: it follows the host at the next connection.
 */
export function remoteStanding(
  program: SshProgram | null | undefined,
  version: string | null | undefined,
  build: string | null,
): UpgradeRemoteView["state"] {
  if (program == null || program.status === "failed") {
    return "offline";
  }
  if (program.status === "update-pending") {
    return "pending";
  }
  return build !== null && version === build ? "current" : "older";
}

/**
 * pnpm as it is run: the program, the words before pnpm's own, and whether a shell stands
 * between. A pnpm that is a script (`npm_execpath` where pnpm came from npm or corepack, which is
 * what it is on Windows) runs under this Node; a bare name on Windows is a `.cmd`, which only a
 * shell runs; otherwise it runs as it is (the native one, or a name on the PATH elsewhere).
 */
export function pnpmCommand(
  pnpm: string,
  platform: NodeJS.Platform = process.platform,
): { program: string; before: string[]; shell: boolean } {
  if (/\.[cm]?js$/iu.test(pnpm)) {
    return { program: process.execPath, before: [pnpm], shell: false };
  }
  return {
    program: pnpm,
    before: [],
    shell: platform === "win32" && !/[\\/]/u.test(pnpm),
  };
}

export const SUPERVISOR_URL = "YUKI_SUPERVISOR";
export const SUPERVISOR_TOKEN = "YUKI_SUPERVISOR_TOKEN";

/**
 * The supervisor's address and token, read once from the environment and taken out of it: the
 * agents the host starts inherit its environment, and these are not theirs.
 */
export function supervisorFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Supervisor | undefined {
  const url = env[SUPERVISOR_URL];
  const token = env[SUPERVISOR_TOKEN];
  delete env[SUPERVISOR_URL];
  delete env[SUPERVISOR_TOKEN];
  if (url === undefined || token === undefined || url === "" || token === "") {
    return undefined;
  }
  return { url, token };
}

export interface UpgradeOptions {
  /** The checkout the host runs from. */
  root: string;
  dataDir: string;
  /** The programs, as the machine has them; a test puts scripts of its own first on the PATH. */
  git?: string | undefined;
  pnpm?: string | undefined;
  /** The host runs under `pnpm dev`, which starts it again on every change: an update would be cut in two. */
  dev?: boolean | undefined;
  supervisor?: Supervisor | undefined;
  /** The web client was given (`--web-dir`): it is the person's, built by hand, and is not staged. */
  webDir?: string | undefined;
  timings?: Partial<UpgradeTimings> | undefined;
  now?: () => number;
  warn: (message: string) => void;
  /** What a restart would end on this machine right now. */
  busy: () => UpgradeBusy[];
  /** Stops the host and ends the process: what the hand-off ends in. */
  exit: () => Promise<void>;
  dirs?: UpgradeDirs | undefined;
  /** More for the environment of the programs run (a test tells its stand-in where it is). */
  env?: NodeJS.ProcessEnv | undefined;
  /** The remote program on each SSH host as it stands there (the host's `ssh/hosts.ts`). */
  remotes?: (() => Promise<UpgradeRemoteView[]>) | undefined;
}

/** What the supervisor is asked at the hand-off: the directories that hold a new build to swap in. */
export interface RestartRequest {
  id: string;
  from: string;
  to: string;
  root: string;
  /** Where the host keeps everything: the status file, and the database that is backed up. */
  dataDir: string;
  /** Each a directory with a `${NEXT}` beside the old build: the web client's, and the remote program's. */
  swaps: string[];
}

/** A step's failure: one sentence, for the log and the page. */
class UpgradeFailure extends Error {}

const NO_SUPERVISOR =
  'this host was not started by its supervisor ("pnpm start"), so nothing would restart it: start it that way to update from here';

/**
 * Said when an update is not started because the status file cannot say whether one is under
 * way, and by `check` as the reason the page cannot update from here.
 */
const STATUS_UNREADABLE =
  "whether an update is under way cannot be read from this host's status file (upgrade-status.json in its data directory), so another is not started: if no update is going on, take that file away and check again";

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    const stop = (): void => {
      clearTimeout(timer);
      reject(new UpgradeFailure("stopped"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    if (signal.aborted) {
      stop();
    } else {
      signal.addEventListener("abort", stop, { once: true });
    }
  });

const short = (commit: string): string => commit.slice(0, 7);
const minutes = (ms: number): number => Math.max(1, Math.round(ms / 60_000));
const plural = (count: number): string => (count === 1 ? "" : "s");

/** One thing a restart would end, as a sentence names it. */
const busyText = (item: UpgradeBusy): string =>
  item.kind === "task"
    ? `task #${item.number ?? "?"} ${item.name}`
    : `a reply in ${item.name}`;

const saidOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

interface Run {
  id: string;
  from: string;
  controller: AbortController;
  done: Promise<void>;
  /** Whether the supervisor is being asked or has confirmed ownership of the restart. */
  handoff: "none" | "asking" | "confirmed";
  /** Resolves once an in-flight `/restart` ask settles to either `"confirmed"` or `"none"`. */
  handoffSettled: Promise<"confirmed" | "none"> | undefined;
}

export class Upgrader {
  readonly #options: UpgradeOptions;
  readonly #timings: UpgradeTimings;
  #run: Run | undefined;

  constructor(options: UpgradeOptions) {
    this.#options = options;
    this.#timings = { ...TIMINGS, ...options.timings };
  }

  /** The commit checked out: what `/version` says is running. Null where there is none. */
  commit(): Promise<string | null> {
    return head(this.#git());
  }

  /**
   * The build of the remote program this checkout has (`apps/remote/dist`, as `scripts/remote.mjs`
   * wrote it last), by its content hash; null where none is built. Read, never built: what the
   * remote program on an SSH host is compared with.
   */
  remoteBuild(): string | null {
    const dir = this.#options.dirs ?? upgradeDirsOf(this.#options.root);
    try {
      const meta = JSON.parse(
        readFileSync(join(dir.remote, "yuki-remote.meta.json"), "utf8"),
      ) as { sha256?: unknown };
      return typeof meta.sha256 === "string" ? meta.sha256 : null;
    } catch {
      return null;
    }
  }

  #git(): GitRun {
    return gitRunner({
      root: this.#options.root,
      ...(this.#options.git === undefined ? {} : { git: this.#options.git }),
    });
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  #pnpm(): string {
    return (
      this.#options.pnpm ??
      process.env.YUKI_PNPM ??
      process.env.npm_execpath ??
      "pnpm"
    );
  }

  /** The supervisor's answer to one request: whether it was taken. */
  #ask(path: string, body: unknown, ms: number): Promise<boolean> {
    const supervisor = this.#options.supervisor;
    if (supervisor === undefined) {
      return Promise.resolve(false);
    }
    return fetch(new URL(path, supervisor.url), {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${supervisor.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(ms),
    }).then(
      (answer) => answer.ok,
      () => false,
    );
  }

  /** Whether the supervisor that started this host is there to be asked. */
  supervised(): Promise<boolean> {
    return this.#ask("/ping", undefined, this.#timings.pingMs);
  }

  /**
   * What the update page is shown: where the checkout stands beside its upstream, and whether
   * it can be updated from here.
   */
  async check(): Promise<UpgradeCheckView> {
    const git = this.#git();
    const view: UpgradeCheckView = {
      commit: null,
      branch: null,
      commitAt: null,
      target: null,
      targetAt: null,
      behind: 0,
      ahead: 0,
      commits: [],
      available: false,
      blocked: null,
      reason: null,
      dirty: [],
      busy: [],
      remotes: [],
      supervised: false,
      webDir: this.#options.webDir ?? null,
      checkedAt: this.#now(),
      error: null,
    };
    const branch = await branchOf(git);
    if (branch === null) {
      return {
        ...view,
        busy: this.#options.busy(),
        remotes: await this.#remotes(),
        checkedAt: this.#now(),
        blocked: "no-git",
        reason:
          'this host does not run from a git working tree, so it cannot update itself: update it by hand and start it again with "pnpm start"',
      };
    }
    view.commit = branch.commit;
    view.branch = branch.branch;
    view.commitAt = branch.commitAt;
    const dirty = await changedFiles(git, DIRTY_SHOWN);
    const fetched =
      branch.upstream === null
        ? { ok: false as const, error: "the branch has no upstream" }
        : await fetchUpstream(git, branch, this.#timings.fetchMs);
    if (fetched.ok && branch.upstream !== null) {
      const target = await commitAt(git, branch.upstream);
      if (target === null) {
        view.error = `nothing named ${branch.upstream} was found after the fetch`;
      } else {
        const both = await counts(git, branch.commit, target);
        const made = await git(["show", "-s", "--format=%cI", target]);
        view.target = target;
        view.targetAt = made.code === 0 ? made.out.trim() : null;
        view.behind = both.behind;
        view.ahead = both.ahead;
        view.available = both.behind > 0;
        view.commits = await commitsBetween(
          git,
          branch.commit,
          target,
          COMMITS_SHOWN,
        );
      }
    } else if (!fetched.ok) {
      view.error = fetched.error;
    }
    view.dirty = dirty;
    const block = blockOf(
      branch,
      dirty,
      view.ahead,
      this.#options.dev === true,
    );
    // Only a checkout that could be updated, or one under `pnpm dev`, is worth asking the
    // supervisor about: with anything else in the way it changes nothing.
    const supervised =
      block.blocked === null || block.blocked === "dev"
        ? await this.supervised()
        : false;
    view.supervised = supervised;
    // Of a checkout that could be updated, what may still be in the way: nobody to restart it,
    // or not knowing whether an update is already going on (`upgradeUnderWay`). Both are said
    // here, for the button that starts an update would only be refused (`#refuseUnderWay`).
    const underWay =
      block.blocked === null ? upgradeUnderWay(this.#options.dataDir) : "no";
    if (underWay === "unknown") {
      view.blocked = "status-unreadable";
      view.reason = STATUS_UNREADABLE;
    } else if (block.blocked === null && !supervised) {
      view.blocked = "no-supervisor";
      view.reason = NO_SUPERVISOR;
    } else {
      view.blocked = block.blocked;
      view.reason = block.reason;
    }
    view.busy = this.#options.busy();
    view.remotes = await this.#remotes();
    view.checkedAt = this.#now();
    return view;
  }

  async #remotes(): Promise<UpgradeRemoteView[]> {
    return (await this.#options.remotes?.()) ?? [];
  }

  /** Read-only proof for a desktop installer while the app and host speak different protocols.
   * Never fetch, reveal the working tree contents, or treat a failed status lookup as clean. */
  async verifyInstallation(
    running: string | null,
  ): Promise<{ id: string; commit: string } | undefined> {
    const result = this.status();
    if (
      running === null ||
      running === "" ||
      result?.state !== "done" ||
      result.phase !== "verifying" ||
      result.failedPhase ||
      (result.error !== undefined && result.error !== "") ||
      result.to !== running ||
      result.from === running
    ) {
      return undefined;
    }
    const git = this.#git();
    const status = await git([
      "status",
      "--porcelain=v1",
      "--untracked-files=normal",
    ]);
    if (
      status.code !== 0 ||
      status.out !== "" ||
      (await head(git)) !== running
    ) {
      return undefined;
    }
    const current = this.status();
    if (
      current?.id !== result.id ||
      current.state !== "done" ||
      current.to !== running
    ) {
      return undefined;
    }
    return { id: result.id, commit: running };
  }

  /** The last upgrade and how it stands, from the status file. */
  status(): UpgradeStatusView | undefined {
    return readUpgradeStatus(this.#options.dataDir, this.#now());
  }

  /**
   * Starts an update: refused while one may be under way (this host's own, one the status file
   * tells of, or one it cannot tell of, its file not being readable), when the checkout cannot be
   * updated from here, or when there is nothing to bring. Resolves as soon as the status file says
   * `running`.
   */
  async start(force: boolean, release?: string): Promise<{ id: string }> {
    this.#refuseUnderWay();
    const view = await this.check();
    if (view.error !== null) {
      throw new Refusal("upgrade_check_failed", view.error);
    }
    if (view.blocked !== null) {
      throw new Refusal(
        "upgrade_blocked",
        view.reason ?? "this checkout cannot be updated from here",
        {
          ...(view.dirty.length > 0 ? { detail: view.dirty.join("\n") } : {}),
        },
      );
    }
    if (!view.available || view.target === null || view.commit === null) {
      throw new Refusal(
        "upgrade_up_to_date",
        `${view.branch ?? "the checkout"} is already at its upstream (${short(view.commit ?? "")})`,
      );
    }
    // The client can constrain the host's choice, never select a different
    // revision for the host to build, including an intermediate commit.
    if (release !== undefined && release !== view.target) {
      throw new Refusal(
        "upgrade_blocked",
        "The release does not match the upstream tip.",
      );
    }
    this.#refuseUnderWay();
    const run: Run = {
      id: randomUUID(),
      from: view.commit,
      controller: new AbortController(),
      done: Promise.resolve(),
      handoff: "none",
      handoffSettled: undefined,
    };
    this.#run = run;
    run.done = this.#execute(run, force, view, release).catch(
      (error: unknown) => {
        // What went wrong outside the steps themselves: said, and the status says it.
        this.#options.warn(`[upgrade] ${saidOf(error)}`);
      },
    );
    return { id: run.id };
  }

  /** When no update is under way: the one started last has ended. */
  async idle(): Promise<void> {
    await this.#run?.done;
  }

  /**
   * The guard of `start`: nothing is started over an update under way, this host's own or one the
   * status file tells of — and none over a file that cannot say (`upgradeUnderWay`), which is
   * refused in a sentence of its own.
   */
  #refuseUnderWay(): void {
    const way =
      this.#run === undefined ? upgradeUnderWay(this.#options.dataDir) : "yes";
    if (way === "no") {
      return;
    }
    throw new Refusal(
      "upgrade_running",
      way === "unknown" ? STATUS_UNREADABLE : "an update is already under way",
    );
  }

  /**
   * Ends the update under way while the host still serves: nothing is changed. From the
   * hand-off on there is none to end.
   */
  async cancel(): Promise<{ cancelled: boolean }> {
    const run = this.#run;
    if (run === undefined || run.handoff !== "none") {
      return { cancelled: false };
    }
    run.controller.abort();
    await run.done;
    return { cancelled: true };
  }

  /**
   * The host is stopping with an update under way: the step is ended where it is, the checkout
   * is put back, and the status says `cancelled`. Nothing once the supervisor has the restart.
   */
  async halt(): Promise<void> {
    const run = this.#run;
    if (run === undefined || run.handoff === "confirmed") {
      return;
    }
    if (run.handoff === "asking") {
      const outcome = await run.handoffSettled;
      if (outcome === "confirmed") {
        return;
      }
    }
    run.controller.abort();
    await run.done;
  }

  async #execute(
    run: Run,
    force: boolean,
    view: UpgradeCheckView,
    release?: string,
  ): Promise<void> {
    const options = this.#options;
    const timings = this.#timings;
    const signal = run.controller.signal;
    const writer = new UpgradeStatusWriter(
      options.dataDir,
      {
        id: run.id,
        from: run.from,
        owner: "host",
        pid: process.pid,
        startedAt: this.#now(),
      },
      { now: () => this.#now(), flushMs: 200 },
    );
    const dirs = options.dirs ?? upgradeDirsOf(options.root);
    // The web client is the person's own when one was given: built by hand, left alone.
    const swaps =
      options.webDir === undefined ? [dirs.web, dirs.remote] : [dirs.remote];
    // Whether the checkout was moved: then a failure puts it back.
    let moved = false;
    try {
      writer.log(
        `updating ${view.branch} from ${short(run.from)} to ${short(view.target ?? "?")}${force ? ", not waiting for work under way" : ""}`,
      );
      writer.phase("waiting", options.busy());
      if (!force) {
        const deadline = this.#now() + timings.waitMs;
        for (;;) {
          const busy = options.busy();
          writer.phase("waiting", busy);
          if (busy.length === 0) {
            break;
          }
          if (this.#now() >= deadline) {
            throw new UpgradeFailure(
              `work is still going on after ${minutes(timings.waitMs)} minutes (${busy.map(busyText).join("; ")}): nothing changed`,
            );
          }
          await sleep(timings.pollMs, signal);
        }
      }

      if (signal.aborted) {
        throw new UpgradeFailure("stopped");
      }
      writer.phase("fetching");
      const branch = await branchOf(this.#git());
      if (
        branch === null ||
        branch.upstream === null ||
        branch.commit !== run.from
      ) {
        throw new UpgradeFailure(
          "the checkout is not where it was when the update began: nothing was changed, check again",
        );
      }
      const fetched = await fetchUpstream(
        this.#git(),
        branch,
        timings.fetchMs,
        signal,
      );
      if (!fetched.ok) {
        throw new UpgradeFailure(fetched.error);
      }
      const target = await commitAt(this.#git(), branch.upstream);
      if (target === null) {
        throw new UpgradeFailure(
          `nothing named ${branch.upstream} was found after the fetch`,
        );
      }
      if (release !== undefined && release !== target) {
        throw new UpgradeFailure(
          "The upstream changed after the release check. Check again.",
        );
      }
      const both = await counts(this.#git(), branch.commit, target);
      if (both.ahead > 0) {
        throw new UpgradeFailure(
          `${branch.branch} is ${both.ahead} commit${plural(both.ahead)} ahead of ${branch.upstream}: push them first`,
        );
      }
      writer.target(target);
      if (target === branch.commit) {
        writer.log("the checkout is already at its upstream");
        writer.finish("done");
        return;
      }
      if (signal.aborted) {
        throw new UpgradeFailure("stopped");
      }
      moved = true;
      const forward = await fastForward(this.#git(), target, signal);
      if (!forward.ok) {
        throw new UpgradeFailure(forward.error);
      }
      writer.log(`the checkout is on ${short(target)}`);

      if (signal.aborted) {
        throw new UpgradeFailure("stopped");
      }
      writer.phase("installing");
      await this.#program(run, writer, ["install", "--frozen-lockfile"], {
        cwd: options.root,
        ms: timings.installMs,
        env: { CI: "true" },
      });

      if (signal.aborted) {
        throw new UpgradeFailure("stopped");
      }
      writer.phase("building");
      if (options.webDir === undefined) {
        // The client's own `package:web`, written beside the build that is being served.
        await this.#program(
          run,
          writer,
          [
            "exec",
            "node",
            "../../scripts/nsh.mjs",
            "package",
            "App.tsx",
            "--target",
            "web",
            "--out",
            `dist/${NEXT}`,
          ],
          { cwd: join(options.root, "apps", "client"), ms: timings.buildMs },
        );
      }
      await this.#program(
        run,
        writer,
        [
          "exec",
          "node",
          "scripts/remote.mjs",
          "build",
          "--out",
          join(dirs.remote, NEXT),
          "--as",
          dirs.remote,
        ],
        { cwd: options.root, ms: timings.buildMs },
      );
      for (const dir of swaps) {
        if (!staged(dir))
          throw new UpgradeFailure(
            `nothing was built into ${join(dir, NEXT)}: the build wrote nowhere`,
          );
      }
      // The new host, by the new code with the new dependencies: `--version` loads its whole
      // module graph and ends, and this host goes on serving.
      await this.#program(run, writer, ["run", "serve", "--version"], {
        cwd: join(options.root, "apps", "host"),
        ms: timings.dryRunMs,
      });
      writer.log("the new host loads");

      // A turn or native child may have started during the build.
      if (!force && options.busy().length) {
        throw new UpgradeFailure(
          "work started while building: retry the update when it finishes",
        );
      }
      if (signal.aborted) {
        throw new UpgradeFailure("stopped");
      }
      const handoffDeferred = Promise.withResolvers<"confirmed" | "none">();
      run.handoffSettled = handoffDeferred.promise;
      run.handoff = "asking";
      writer.phase("stopping");
      let taken = false;
      try {
        taken = await this.#ask(
          "/restart",
          {
            id: run.id,
            from: run.from,
            to: target,
            root: options.root,
            dataDir: options.dataDir,
            swaps,
          } satisfies RestartRequest,
          timings.handMs,
        );
        if (taken || isUpgradeOwnedBy(options.dataDir, run.id, "supervisor")) {
          // Once the supervisor takes the restart (or already wrote ownership on disk before a
          // lost response), keep the hand-off intact so the host does not roll back the checkout.
          run.handoff = "confirmed";
        } else {
          run.handoff = "none";
        }
      } finally {
        const settled: "confirmed" | "none" =
          run.handoff === "confirmed" ? "confirmed" : "none";
        run.handoff = settled;
        handoffDeferred.resolve(settled);
      }
      if (run.handoff !== "confirmed") {
        throw new UpgradeFailure(
          "the supervisor did not take the restart: start the host again by hand to run the new code",
        );
      }
      await options.exit();
    } catch (error) {
      if (run.handoff === "confirmed") {
        // The supervisor has the restart from here, whatever became of this host's own stop.
        return;
      }
      const stopped = signal.aborted;
      const said = stopped
        ? "the host was stopped during the update"
        : error instanceof UpgradeFailure
          ? error.message
          : `the update failed: ${saidOf(error)}`;
      // What a failed update left is taken away; what could not be is said with the rest.
      const back = moved
        ? await this.#putBack(run, writer, signal.aborted)
        : undefined;
      const undone = back !== undefined;
      const ended = stopped && !undone ? "cancelled" : "failed";
      // The terminal, where the person who started the host is looking: one line.
      const was = short(run.from);
      this.#options.warn(
        `[upgrade] ${was} to ${short(view.target ?? "?")} ${ended === "cancelled" ? "was cancelled" : "failed"} (${said}); ${
          undone
            ? `the checkout was not put back on ${was}: ${back}`
            : `the checkout is on ${was} and the host goes on serving`
        }`,
      );
      writer.finish(
        ended,
        undone
          ? `${said}; and the checkout was not put back on ${was}: ${back}`
          : said,
      );
    } finally {
      if (this.#run === run) {
        this.#run = undefined;
      }
    }
  }

  /**
   * What a failed update left is taken away: the checkout is put on `from` again and that
   * commit's dependencies are installed once more, so the host that goes on serving, and the one
   * that starts after, find what they had. What could not be done is returned as a sentence;
   * undefined when all is back. Not to be stopped: by now the host is on its way out or the
   * update is over.
   */
  async #putBack(
    run: Run,
    writer: UpgradeStatusWriter,
    aborted: boolean,
  ): Promise<string | undefined> {
    const options = this.#options;
    const git = this.#git();
    if (aborted) {
      await clearIndexLock(git);
    }
    const now = await head(git);
    if (now !== run.from) {
      const back = await goBack(git, run.from);
      if (!back.ok) {
        return back.error;
      }
      writer.log(`the checkout is back on ${short(run.from)}`);
    }
    try {
      await this.#program(
        { ...run, controller: new AbortController() },
        writer,
        ["install", "--frozen-lockfile"],
        {
          cwd: options.root,
          ms: this.#timings.installMs,
          env: { CI: "true" },
        },
      );
    } catch (error) {
      return `its dependencies were not installed again (${saidOf(error)})`;
    }
    const dirs = options.dirs ?? upgradeDirsOf(options.root);
    for (const dir of [dirs.web, dirs.remote]) {
      rmSync(join(dir, NEXT), { recursive: true, force: true });
    }
    return undefined;
  }

  /**
   * One program of the update (`pnpm`), to its end: what it says goes to the log, and anything
   * but a clean end is the step's failure.
   */
  async #program(
    run: Run,
    writer: UpgradeStatusWriter,
    args: readonly string[],
    options: {
      cwd: string;
      ms: number;
      env?: NodeJS.ProcessEnv;
    },
  ): Promise<void> {
    const pnpm = this.#pnpm();
    const { program, before, shell } = pnpmCommand(pnpm);
    writer.log(`$ ${[pnpm, ...args].join(" ")}`);
    // What it said, for the failure's words: of the last few lines the longest, since what says
    // the trouble (pnpm's code and sentence) is seldom the very last line.
    const said: string[] = [];
    const end = await command(program, [...before, ...args], {
      cwd: options.cwd,
      ms: options.ms,
      shell,
      env: { ...this.#options.env, ...options.env },
      signal: run.controller.signal,
      line: (line) => {
        said.push(line.trim());
        if (said.length > 4) {
          said.shift();
        }
        writer.log(`  ${line}`);
      },
    });
    const last = said.reduce<string | undefined>(
      (longest, line) =>
        longest === undefined || line.length > longest.length ? line : longest,
      undefined,
    );
    const tail = last === undefined ? "" : `; its last words: ${last}`;
    if (end.ended === "stopped") {
      throw new UpgradeFailure("stopped");
    }
    if (end.ended === "timeout") {
      throw new UpgradeFailure(
        `${args.slice(0, 2).join(" ")} did not end within ${minutes(options.ms)} minute${plural(minutes(options.ms))}${tail}`,
      );
    }
    if (end.code !== 0) {
      throw new UpgradeFailure(
        `${args.slice(0, 2).join(" ")} ended with ${end.code}${tail}`,
      );
    }
  }
}

/** Why the checkout cannot be updated from here: the first of the reasons that holds. */
function blockOf(
  branch: Branch,
  dirty: readonly string[],
  ahead: number,
  dev: boolean,
): { blocked: UpgradeBlock | null; reason: string | null } {
  if (branch.branch === null) {
    return {
      blocked: "detached",
      reason:
        'the checkout is not on a branch (its HEAD is detached): run "git switch <branch>" in it, then start the host again',
    };
  }
  if (branch.upstream === null) {
    return {
      blocked: "no-upstream",
      reason: `the branch ${branch.branch} has no upstream: set one with "git branch --set-upstream-to=<remote>/<branch> ${branch.branch}"`,
    };
  }
  if (dirty.length > 0) {
    return {
      blocked: "dirty",
      reason: `the checkout has changes not committed (${dirty.join(", ")}${dirty.length >= DIRTY_SHOWN ? ", ..." : ""}): commit or stash them first`,
    };
  }
  if (ahead > 0) {
    return {
      blocked: "ahead",
      reason: `${branch.branch} is ${ahead} commit${plural(ahead)} ahead of ${branch.upstream}: push them first, an update only moves a branch forward`,
    };
  }
  if (dev) {
    return {
      blocked: "dev",
      reason:
        'the host runs under "pnpm dev", which starts it again on every change: an update can be checked here, not started',
    };
  }
  return { blocked: null, reason: null };
}

/** Whether a build is waiting in a directory's `${NEXT}`: something of the checkout's is in it. */
function staged(dir: string): boolean {
  try {
    return readdirSync(join(dir, NEXT)).some((name) => !name.startsWith("."));
  } catch {
    return false;
  }
}

/**
 * The lock git leaves on the index when it was killed where it stood (a merge the host's stop
 * ended): no git of ours is running by now, and the one that follows would be refused for it.
 */
async function clearIndexLock(git: GitRun): Promise<void> {
  const at = await git(["rev-parse", "--git-path", "index.lock"]);
  const path = at.out.trim();
  if (at.code !== 0 || path === "") {
    return;
  }
  const absolute = path.startsWith("/") ? path : resolve(git.cwd, path);
  try {
    unlinkSync(absolute);
  } catch {
    // There was none.
  }
}

/** Registers the update on the wire: the three calls of the `upgrade` target. */
export function registerUpgrade(
  wire: Wire,
  upgrader: Upgrader,
  runningCommit: string | null,
): () => void {
  const off = [
    op(
      wire,
      "upgrade",
      "status",
      () => ({ status: upgrader.status() ?? null }),
      { unordered: true },
    ),
    op(wire, "upgrade", "check", async () => ({
      ...(await upgrader.check()),
      runningCommit,
      releasePin: true,
    })),
    op(wire, "upgrade", "start", async (args) =>
      upgrader.start(
        args.optionalBoolean("force") === true,
        args.optionalString("release"),
      ),
    ),
    op(wire, "upgrade", "cancel", async () => upgrader.cancel()),
  ];
  return () => {
    for (const one of off) {
      one();
    }
  };
}

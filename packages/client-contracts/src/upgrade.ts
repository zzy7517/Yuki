/* ------------------------------------------------------------------ upgrade */

/**
 * Where a running upgrade is, in order. The checkout is what is updated: the host runs from it,
 * and so do the web client and the remote program it serves. Until `stopping` the host goes on
 * serving.
 */
export const UPGRADE_PHASES = [
  /** For work going on this machine that the restart would end (skipped with `force`). */
  "waiting",
  /** `git fetch`, then the branch is fast-forwarded to its upstream. */
  "fetching",
  "installing",
  /** The web client and the remote program, built into directories beside the old ones. */
  "building",
  "stopping",
  "backing-up",
  "restarting",
  "verifying",
  "rolling-back",
] as const;
export type UpgradePhase = (typeof UPGRADE_PHASES)[number];

/**
 * How it ended: `failed` before the host was stopped (the checkout is where it was, or put
 * back), `rolled-back` on the old commit with its database, `broken` when going back failed too
 * and the host needs a person, `cancelled` before the stop, `lost` when the process doing it
 * died.
 */
export const UPGRADE_STATES = [
  "running",
  "done",
  "failed",
  "rolled-back",
  "broken",
  "cancelled",
  "lost",
] as const;
export type UpgradeState = (typeof UPGRADE_STATES)[number];

const UPGRADE_BUSY_KINDS = ["task", "reply"] as const;
export type UpgradeBusyKind = (typeof UPGRADE_BUSY_KINDS)[number];

/**
 * One thing a restart would end on this machine: a task's run, or a reply being written. A task
 * has its number; `name` is its title, or the conversation's name. Work on SSH hosts goes on
 * there through a restart, so it is not listed.
 */
export interface UpgradeBusy {
  kind: UpgradeBusyKind;
  name: string;
  number?: number;
}

/**
 * An upgrade, as the process doing it reports it: on disk, so it outlasts the host. `from` and
 * `to` are commits.
 */
export interface UpgradeStatusView {
  id: string;
  state: UpgradeState;
  phase: UpgradePhase;
  /** Where the update failed before rolling back. Older supervisors omit it. */
  failedPhase?: UpgradePhase;
  from: string;
  /** Known once the branch's upstream is fetched. */
  to?: string;
  startedAt: number;
  finishedAt?: number;
  /** What it is waiting for, in the `waiting` phase. */
  busy?: UpgradeBusy[];
  error?: string;
  /** The last lines of what was done, the oldest first. */
  log: string[];
}

/**
 * Why this checkout cannot be updated from the page. `dev` (the host runs under `pnpm dev`,
 * which restarts it on every change) and `no-supervisor` (started without `pnpm start`) can
 * still be checked: nothing else stops the update but the restart there is the person's.
 * `status-unreadable` (the host's update status file is there and cannot be read, so whether an
 * update is already going on is not known) lasts only until that file is seen to.
 */
export type UpgradeBlock =
  | "no-git"
  | "detached"
  | "no-upstream"
  | "dirty"
  | "ahead"
  | "dev"
  | "no-supervisor"
  | "status-unreadable";

/**
 * How the remote program on an SSH host stands against the build the checkout has now. It follows
 * the host: the new build is put on the machine as the host connects to it again.
 */
export interface UpgradeRemoteView {
  machineId: string;
  /** What the list of SSH hosts calls it. */
  name: string;
  /**
   * `current`: the build of this checkout. `pending`: an older one is kept for the sessions it
   * has, and the new one is on the machine for the next connection. `older`: one of another
   * build runs, and it is not said whether the new one is there. `offline`: not connected, so
   * nothing is known.
   */
  state: "current" | "pending" | "older" | "offline";
}

/** One commit the update would bring. */
export interface UpgradeCommit {
  sha: string;
  subject: string;
  /** When it was made, as git writes it (ISO 8601). */
  at: string;
}

export interface UpgradeCheckView {
  /** The process's startup commit, as in /version. Older hosts omit it. */
  runningCommit?: string | null;
  /** This host understands upgrade.start's release pin. Older hosts ignore extra arguments. */
  releasePin?: boolean;
  /** The checkout on disk at check time, which may have moved since startup. */
  commit: string | null;
  branch: string | null;
  commitAt: string | null;
  /** The branch's upstream, as it is after the fetch: null when it could not be found out. */
  target: string | null;
  targetAt: string | null;
  behind: number;
  ahead: number;
  /** The commits behind, the oldest first, at most 30. */
  commits: UpgradeCommit[];
  available: boolean;
  blocked: UpgradeBlock | null;
  /** What a block or a failed check says, in the host's words. */
  reason: string | null;
  /** The files with changes not committed, when `blocked` is `dirty`. */
  dirty: string[];
  /** What a restart would end right now. */
  busy: UpgradeBusy[];
  /** The remote program on each SSH host, against the build this checkout has now. */
  remotes: UpgradeRemoteView[];
  /** Whether the host was started by its supervisor (`apps/host/supervisor.mjs`), which is what restarts it. */
  supervised: boolean;
  /**
   * The web client the host was given (`--web-dir`): the person's own, which an update leaves
   * alone for them to build again. Null when the client served is the checkout's own.
   */
  webDir: string | null;
  checkedAt: number;
  error: string | null;
}

export interface UpgradeArgs {
  status: Record<string, never>;
  check: Record<string, never>;
  /** `force` restarts over work that is going on this machine instead of waiting for it. */
  start: { force?: boolean; release?: string };
  cancel: Record<string, never>;
}

export interface UpgradeResults {
  status: { status: UpgradeStatusView | null };
  check: UpgradeCheckView;
  start: { id: string };
  cancel: { cancelled: boolean };
}

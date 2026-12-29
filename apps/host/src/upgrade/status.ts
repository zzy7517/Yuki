/*
 * Where a running upgrade says how it is going: `<dataDir>/upgrade-status.json`.
 *
 * A file, because whoever reads it (the page, through `/upgrade/status`) comes and goes while the
 * upgrade lives through the restart, and the second half of it is written by another process
 * (`supervisor.mjs`). Independent of SQLite so a failed database check can still be reported. Written by
 * renaming a whole file over it, so a reader never sees half of one.
 *
 * The same file is written by the supervisor, in plain JavaScript (`apps/host/supervisor.mjs`,
 * `writeStatus` there): the two must agree on the fields, which are the view's (`UpgradeStatusView`)
 * and two more of its own.
 */
import type {
  UpgradeBusy,
  UpgradePhase,
  UpgradeState,
  UpgradeStatusView,
} from "@yuki/client-contracts";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

/** Who is doing the upgrade: the host until it stops for it, the supervisor from there. */
export type UpgradeOwner = "host" | "supervisor";

/** What is on disk: the view, who writes it, and the process doing the upgrade (0: none yet). */
export interface StoredUpgradeStatus extends UpgradeStatusView {
  owner: UpgradeOwner;
  pid: number;
}

/** How long a status may say `running` with no process named before it is nobody's. */
const START_GRACE_MS = 30_000;
const LOG_LINES = 200;

export const upgradeStatusPath = (dataDir: string): string =>
  join(dataDir, "upgrade-status.json");

export function writeUpgradeStatus(
  dataDir: string,
  status: StoredUpgradeStatus,
): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = upgradeStatusPath(dataDir);
  const part = `${path}.${process.pid}.part`;
  writeFileSync(part, JSON.stringify(status), { mode: 0o600 });
  renameSync(part, path);
}

/** Why nothing was read of the status file: there is none, or there is one and it cannot be read as a status. */
export type NoStatus = "absent" | "unknown";

/** Whether an error of reading is that there is no file there, and nothing else that went wrong. */
const noFile = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  error.code === "ENOENT";

/**
 * The status file as it stands: the status, or why none was read. One that is there and cannot be
 * read, or that is not a status once read, is `unknown`: whether an update is under way cannot be
 * said of it, and that is not the same as none being under way.
 */
export function readStatusFile(
  dataDir: string,
): StoredUpgradeStatus | NoStatus {
  let text: string;
  try {
    text = readFileSync(upgradeStatusPath(dataDir), "utf8");
  } catch (error) {
    return noFile(error) ? "absent" : "unknown";
  }
  try {
    const status = JSON.parse(text) as StoredUpgradeStatus;
    return typeof status.id === "string" ? status : "unknown";
  } catch {
    return "unknown";
  }
}

/** The status file as it is on disk: undefined when there is none, and when none could be read of it. */
export function readStoredUpgradeStatus(
  dataDir: string,
): StoredUpgradeStatus | undefined {
  const read = readStatusFile(dataDir);
  return typeof read === "string" ? undefined : read;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * The last upgrade, if there was one. One that says it is running with nobody doing it (the
 * process named is gone, or none was named and the start is long past) is `lost`: the host that
 * died on the way leaves it so, and the next start says it.
 */
export function readUpgradeStatus(
  dataDir: string,
  now: number = Date.now(),
): UpgradeStatusView | undefined {
  const stored = readStoredUpgradeStatus(dataDir);
  if (stored === undefined) {
    return undefined;
  }
  const { owner, pid, ...status } = stored;
  const writer = typeof pid === "number" ? pid : 0;
  const gone =
    writer === 0 ? now - status.startedAt > START_GRACE_MS : !alive(writer);
  if (status.state !== "running" || !gone) {
    return status;
  }
  return {
    ...status,
    state: "lost",
    error: `the upgrade stopped by itself during ${status.phase}`,
  };
}

/** What the status file says of an update being under way: it is, it is not, or it may be (`unknown`: the file is there and cannot be read). */
export type UnderWay = "yes" | "no" | "unknown";

/**
 * Whether an upgrade is under way, by the status file: one is writing it, and lives. A file that
 * is there and cannot be read says nothing either way, and is `unknown`: starting an update is
 * refused on it as on one under way, for another started over an update that may be going on is
 * the costlier mistake.
 */
export function upgradeUnderWay(dataDir: string): UnderWay {
  const read = readStatusFile(dataDir);
  if (read === "unknown") {
    return "unknown";
  }
  if (read === "absent") {
    return "no";
  }
  return read.state === "running" &&
    typeof read.pid === "number" &&
    read.pid !== 0 &&
    alive(read.pid)
    ? "yes"
    : "no";
}

/** Whether `upgrade-status.json` currently records `id` as owned by `owner`. */
export function isUpgradeOwnedBy(
  dataDir: string,
  id: string,
  owner: UpgradeOwner,
): boolean {
  const onDisk = readStoredUpgradeStatus(dataDir);
  return onDisk?.id === id && onDisk.owner === owner;
}

/**
 * One writer's side of the status: every change goes to the file at once, because the next
 * moment may be its last. What a program says (`log`, many lines in a second) is written at most
 * every `flushMs`, and always before anything else is.
 */
export class UpgradeStatusWriter {
  readonly #dataDir: string;
  readonly #now: () => number;
  readonly #flushMs: number;
  #status: StoredUpgradeStatus;
  #pending: string[] = [];
  #timer: ReturnType<typeof setTimeout> | undefined;
  #yielded = false;

  constructor(
    dataDir: string,
    first: {
      id: string;
      from: string;
      owner: UpgradeOwner;
      pid: number;
      startedAt?: number;
    },
    options: { now?: () => number; flushMs?: number } = {},
  ) {
    this.#dataDir = dataDir;
    this.#now = options.now ?? Date.now;
    this.#flushMs = options.flushMs ?? 500;
    const announced = readStoredUpgradeStatus(dataDir);
    this.#status = {
      id: first.id,
      state: "running",
      phase: "waiting",
      from: first.from,
      startedAt:
        first.startedAt ??
        (announced?.id === first.id ? announced.startedAt : this.#now()),
      log: [],
      owner: first.owner,
      pid: first.pid,
    };
    writeUpgradeStatus(this.#dataDir, this.#status);
  }

  /** Whether another writer (the supervisor, or a newer upgrade) has taken over the status file. */
  get yielded(): boolean {
    return this.#yielded;
  }

  /**
   * Re-read the file before writing so two processes (host and supervisor) cannot clobber one
   * another during hand-off: once the supervisor writes its own ownership for this `id`, or a
   * newer upgrade replaces it, this writer stops writing.
   */
  #canWrite(): boolean {
    if (this.#yielded) {
      return false;
    }
    const onDisk = readStatusFile(this.#dataDir);
    if (onDisk === "absent") {
      return true;
    }
    if (onDisk === "unknown") {
      return false;
    }
    if (
      onDisk.id !== this.#status.id ||
      onDisk.owner !== this.#status.owner ||
      onDisk.pid !== this.#status.pid
    ) {
      this.#yielded = true;
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.#pending = [];
      return false;
    }
    return true;
  }

  #save(): void {
    if (!this.#canWrite()) {
      return;
    }
    writeUpgradeStatus(this.#dataDir, this.#status);
  }

  #flush(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#pending.length === 0) {
      return;
    }
    this.#status = {
      ...this.#status,
      log: [...this.#status.log, ...this.#pending].slice(-LOG_LINES),
    };
    this.#pending = [];
    this.#save();
  }

  /** A line of what was done, or of what a program said. */
  log(line: string): void {
    if (this.#status.state !== "running") {
      return;
    }
    this.#pending.push(line.slice(0, 400));
    if (this.#flushMs === 0) {
      this.#flush();
    } else {
      this.#timer ??= setTimeout(() => {
        this.#flush();
      }, this.#flushMs);
    }
  }

  target(to: string): void {
    this.#flush();
    this.#status = { ...this.#status, to };
    this.#save();
  }

  phase(phase: UpgradePhase, busy?: UpgradeBusy[]): void {
    this.#flush();
    const { busy: _, ...status } = this.#status;
    this.#status = {
      ...status,
      phase,
      ...(busy === undefined ? {} : { busy }),
    };
    this.#save();
  }

  finish(state: Exclude<UpgradeState, "running">, error?: string): void {
    this.#flush();
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const { busy: _, ...status } = this.#status;
    this.#status = {
      ...status,
      state,
      finishedAt: this.#now(),
      ...(error === undefined ? {} : { error }),
    };
    this.#save();
  }
}

/*
 * Independent task verification service on the host (`TaskVerifications`).
 *
 * Owns:
 * - Capturing read-only workspace code snapshots (`VerificationCodeSnapshot`) via the execution
 *   machine's git (`Machine.git`) without modifying `.git` or working files.
 * - Executing user-configured project checks (`ProjectVerificationCheck`) on the task's execution
 *   machine (`Machine.runCheck`), recording `before` and `after` snapshots, exit codes, timings,
 *   provenance, and redacted output summaries in `task_verification`.
 * - Recording executor self-reported claims (`source: "worker_self_report"`) separately so they are
 *   visible to the reviewer and never mistaken for an independent pass.
 * - Producing deterministic `TaskVerificationEvaluation`s (both synchronous cached reads for board
 *   lists and live machine-probed reads for `tasks.checkVerification` and P4 policies).
 */
import { createHash } from "node:crypto";
import {
  briefOfEvaluation,
  evaluateTaskVerification,
  sameVerificationSnapshot,
  type MachinePlaceOp,
  type PlaceResolved,
  type ProjectVerificationCheck,
  type TaskActor,
  type TaskVerificationBatchView,
  type TaskVerificationBrief,
  type TaskVerificationOutcome,
  type TaskVerificationRecordView,
  type TaskVerificationSection,
  type TaskVerificationSource,
  type VerificationCodeSnapshot,
  type WorkspaceObservation,
} from "@eta/client-contracts";
import { sanitizeVerificationText } from "@yuki/remote/check-runner";
import type { Machine, MachineOf } from "../machine-work";
import type { ProjectRecord, Projects } from "../projects";
import { newId, type Row, type Store } from "../store";
import { Refusal } from "../wire";
import type { TaskRecord, TaskStore } from "./store";

const MAX_HASHED_DIRTY_FILES = 200;
const HASH_BATCH_SIZE = 50;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Canonical digest of a project check's identity and command. */
export function checkConfigDigestOf(
  check: Pick<ProjectVerificationCheck, "id" | "command">,
): string {
  return sha256(JSON.stringify({ id: check.id, command: check.command }));
}

interface VerificationRow extends Row {
  id: string;
  batch_id: string;
  task_id: string;
  run_id: string | null;
  project_id: string | null;
  directory_id: string | null;
  machine_id: string | null;
  workspace_path: string;
  source: string;
  check_id: string | null;
  check_name: string;
  check_command: string | null;
  project_checks_version: number | null;
  check_config_digest: string | null;
  actor: string;
  actor_agent: string | null;
  outcome: string;
  exit_code: number | null;
  changed_during_run: number;
  before_snapshot: string | null;
  after_snapshot: string | null;
  summary: string;
  started_at: number;
  finished_at: number;
  duration_ms: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sourceOfRow(value: string): TaskVerificationSource {
  return value === "worker_self_report"
    ? "worker_self_report"
    : "project_check";
}

function actorKindOfRow(value: string): TaskActor["kind"] {
  if (value === "agent" || value === "system") return value;
  return "user";
}

function outcomeOfRow(value: string): TaskVerificationOutcome {
  switch (value) {
    case "passed":
    case "failed":
    case "timed_out":
    case "missing_program":
    case "too_much_output":
    case "error":
    case "self_reported":
      return value;
    default:
      return "error";
  }
}

function parseSnapshot(raw: string | null): VerificationCodeSnapshot | null {
  if (raw === null || raw === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    if (typeof parsed.isGit !== "boolean") return null;
    const head = typeof parsed.head === "string" ? parsed.head : null;
    const branch = typeof parsed.branch === "string" ? parsed.branch : null;
    const clean = parsed.clean === true;
    let dirty: VerificationCodeSnapshot["dirty"] = null;
    if (isRecord(parsed.dirty)) {
      if (
        typeof parsed.dirty.staged === "number" &&
        typeof parsed.dirty.unstaged === "number" &&
        typeof parsed.dirty.untracked === "number"
      ) {
        dirty = {
          staged: parsed.dirty.staged,
          unstaged: parsed.dirty.unstaged,
          untracked: parsed.dirty.untracked,
        };
      }
    }
    const stagedDigest =
      typeof parsed.stagedDigest === "string" ? parsed.stagedDigest : null;
    const unstagedDigest =
      typeof parsed.unstagedDigest === "string" ? parsed.unstagedDigest : null;
    const untrackedDigest =
      typeof parsed.untrackedDigest === "string"
        ? parsed.untrackedDigest
        : null;
    const stateDigest =
      typeof parsed.stateDigest === "string" ? parsed.stateDigest : null;
    return {
      isGit: parsed.isGit,
      head,
      branch,
      clean,
      dirty,
      stagedDigest,
      unstagedDigest,
      untrackedDigest,
      stateDigest,
    };
  } catch {
    return null;
  }
}

function recordViewOf(row: VerificationRow): TaskVerificationRecordView {
  return {
    id: row.id,
    batchId: row.batch_id,
    taskId: row.task_id,
    runId: row.run_id,
    projectId: row.project_id,
    directoryId: row.directory_id,
    machineId: row.machine_id,
    workspacePath: row.workspace_path,
    source: sourceOfRow(row.source),
    checkId: row.check_id,
    checkName: row.check_name,
    checkCommand: row.check_command,
    projectChecksVersion: row.project_checks_version,
    checkConfigDigest: row.check_config_digest,
    actor: {
      kind: actorKindOfRow(row.actor),
      agentId: row.actor_agent,
    },
    outcome: outcomeOfRow(row.outcome),
    exitCode: row.exit_code,
    changedDuringRun: row.changed_during_run === 1,
    before: parseSnapshot(row.before_snapshot),
    after: parseSnapshot(row.after_snapshot),
    summary: row.summary,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
  };
}

function groupBatches(
  records: readonly TaskVerificationRecordView[],
): TaskVerificationBatchView[] {
  const byBatch = new Map<string, TaskVerificationRecordView[]>();
  for (const record of records) {
    const existing = byBatch.get(record.batchId);
    if (existing) existing.push(record);
    else byBatch.set(record.batchId, [record]);
  }
  const batches: TaskVerificationBatchView[] = [];
  for (const [batchId, group] of byBatch) {
    // Records arrive newest-first; sort chronologically within each batch.
    const ordered = [...group].sort((a, b) => a.startedAt - b.startedAt);
    const first = ordered[0];
    if (!first) continue;
    const startedAt = Math.min(...ordered.map((r) => r.startedAt));
    const finishedAt = Math.max(...ordered.map((r) => r.finishedAt));
    batches.push({
      batchId,
      taskId: first.taskId,
      runId: first.runId,
      source: first.source,
      actor: first.actor,
      projectChecksVersion: first.projectChecksVersion,
      startedAt,
      finishedAt,
      durationMs: Math.max(0, finishedAt - startedAt),
      records: ordered,
    });
  }
  return batches.sort((a, b) => b.startedAt - a.startedAt);
}

/**
 * Parse `git status --porcelain=v2 -z --branch --untracked-files=all` output and hash any dirty
 * worktree files with `git hash-object --no-filters` (read-only; never writes to `.git`).
 */
export async function captureWorkspaceObservation(
  machine: Machine,
  directoryId: string | null,
  path: string | null,
): Promise<WorkspaceObservation> {
  if (path === null || path.trim() === "") {
    return { directoryId, path: null, state: "missing", snapshot: null };
  }
  const capability = machine.checkCapability?.() ?? "ready";
  if (capability === "offline") {
    return { directoryId, path, state: "offline", snapshot: null };
  }

  try {
    const op: MachinePlaceOp = { op: "resolve", path };
    const resolved = await machine.place<PlaceResolved>(op);
    if (!resolved.exists || !resolved.directory) {
      return { directoryId, path, state: "missing", snapshot: null };
    }
  } catch (error) {
    if (error instanceof Refusal) {
      const code = error.problem.code;
      if (
        code === "not_connected" ||
        code === "offline" ||
        code === "machine_offline"
      ) {
        return { directoryId, path, state: "offline", snapshot: null };
      }
      if (code === "unsupported" || code === "remote_unsupported") {
        return {
          directoryId,
          path,
          state: "remote_unsupported",
          snapshot: null,
        };
      }
    }
    return { directoryId, path, state: "error", snapshot: null };
  }

  let statusOut: string;
  try {
    const reply = await machine.git(
      ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all"],
      path,
      "reading workspace verification status",
    );
    if (!reply.ok) {
      const probe = await machine.git(
        ["rev-parse", "--is-inside-work-tree"],
        path,
        "checking whether workspace is a repository",
      );
      if (!probe.ok && probe.why === "refused") {
        return {
          directoryId,
          path,
          state: "present",
          snapshot: {
            isGit: false,
            head: null,
            branch: null,
            clean: false,
            dirty: null,
            stagedDigest: null,
            unstagedDigest: null,
            untrackedDigest: null,
            stateDigest: null,
          },
        };
      }
      return { directoryId, path, state: "error", snapshot: null };
    }
    statusOut = reply.stdout;
  } catch (error) {
    if (error instanceof Refusal) {
      const code = error.problem.code;
      if (
        code === "not_connected" ||
        code === "offline" ||
        code === "machine_offline"
      ) {
        return { directoryId, path, state: "offline", snapshot: null };
      }
      if (code === "unsupported" || code === "remote_unsupported") {
        return {
          directoryId,
          path,
          state: "remote_unsupported",
          snapshot: null,
        };
      }
    }
    return { directoryId, path, state: "error", snapshot: null };
  }

  const tokens = statusOut.split("\u0000");
  if (tokens.at(-1) === "") tokens.pop();

  let head: string | null = null;
  let branch: string | null = null;
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;
  let unhashable = false;

  const stagedLines: string[] = [];
  const unstagedDeletedLines: string[] = [];
  const unstagedFiles: { mode: string; path: string }[] = [];
  const untrackedPaths: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined || token === "") continue;
    if (token.startsWith("# ")) {
      if (token.startsWith("# branch.oid ")) {
        const oid = token.slice("# branch.oid ".length).trim();
        head = /^[0-9a-f]{40,64}$/.test(oid) ? oid : null;
      } else if (token.startsWith("# branch.head ")) {
        const name = token.slice("# branch.head ".length).trim();
        branch = name === "(detached)" || name === "" ? null : name;
      }
      continue;
    }
    if (token.startsWith("? ")) {
      const relPath = token.slice(2);
      untrackedCount += 1;
      untrackedPaths.push(relPath);
      continue;
    }
    if (token.startsWith("u ")) {
      stagedCount += 1;
      unstagedCount += 1;
      unhashable = true;
      continue;
    }
    if (token.startsWith("1 ")) {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const parts = token.split(" ");
      if (parts.length < 9) {
        unhashable = true;
        continue;
      }
      const xy = parts[1] ?? "..";
      const sub = parts[2] ?? "N...";
      const mI = parts[4] ?? "";
      const mW = parts[5] ?? "";
      const hI = parts[7] ?? "";
      const relPath = parts.slice(8).join(" ");
      const x = xy[0] ?? ".";
      const y = xy[1] ?? ".";
      if (x !== ".") {
        stagedCount += 1;
        stagedLines.push(`1|${x}|${mI}|${hI}|${relPath}`);
      }
      if (y !== ".") {
        unstagedCount += 1;
        if (y === "D") {
          unstagedDeletedLines.push(`D|${relPath}`);
        } else if ((mW === "100644" || mW === "100755") && sub === "N...") {
          unstagedFiles.push({ mode: mW, path: relPath });
        } else {
          unhashable = true;
        }
      }
      continue;
    }
    if (token.startsWith("2 ")) {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <Xscore> <path>\0<origPath>
      const parts = token.split(" ");
      const origPath = tokens[i + 1] ?? "";
      i += 1;
      if (parts.length < 10) {
        unhashable = true;
        continue;
      }
      const xy = parts[1] ?? "..";
      const sub = parts[2] ?? "N...";
      const mI = parts[4] ?? "";
      const mW = parts[5] ?? "";
      const hI = parts[7] ?? "";
      const relPath = parts.slice(9).join(" ");
      const x = xy[0] ?? ".";
      const y = xy[1] ?? ".";
      if (x !== ".") {
        stagedCount += 1;
        stagedLines.push(`2|${x}|${mI}|${hI}|${relPath}|${origPath}`);
      }
      if (y !== ".") {
        unstagedCount += 1;
        if (y === "D") {
          unstagedDeletedLines.push(`D|${relPath}`);
        } else if ((mW === "100644" || mW === "100755") && sub === "N...") {
          unstagedFiles.push({ mode: mW, path: relPath });
        } else {
          unhashable = true;
        }
      }
      continue;
    }
  }

  const dirty = {
    staged: stagedCount,
    unstaged: unstagedCount,
    untracked: untrackedCount,
  };

  if (head === null) {
    return {
      directoryId,
      path,
      state: "present",
      snapshot: {
        isGit: true,
        head: null,
        branch,
        clean: false,
        dirty,
        stagedDigest: null,
        unstagedDigest: null,
        untrackedDigest: null,
        stateDigest: null,
      },
    };
  }

  const toHash = [
    ...new Set([...unstagedFiles.map((f) => f.path), ...untrackedPaths]),
  ];

  if (toHash.length > MAX_HASHED_DIRTY_FILES) {
    unhashable = true;
  }

  const diskHashes = new Map<string, string>();
  if (!unhashable && toHash.length > 0) {
    for (let at = 0; at < toHash.length; at += HASH_BATCH_SIZE) {
      const batch = toHash.slice(at, at + HASH_BATCH_SIZE);
      const hashed = await machine
        .git(
          [
            "--literal-pathspecs",
            "hash-object",
            "--no-filters",
            "--",
            ...batch,
          ],
          path,
          "hashing uncommitted workspace files",
        )
        .catch(() => null);
      if (!hashed || !hashed.ok) {
        unhashable = true;
        break;
      }
      const lines = hashed.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (lines.length !== batch.length) {
        unhashable = true;
        break;
      }
      for (let j = 0; j < batch.length; j += 1) {
        const file = batch[j];
        const oid = lines[j];
        if (!file || !oid || !/^[0-9a-f]{40,64}$/.test(oid)) {
          unhashable = true;
          break;
        }
        diskHashes.set(file, oid);
      }
      if (unhashable) break;
    }
  }

  if (unhashable) {
    return {
      directoryId,
      path,
      state: "present",
      snapshot: {
        isGit: true,
        head,
        branch,
        clean: false,
        dirty,
        stagedDigest: null,
        unstagedDigest: null,
        untrackedDigest: null,
        stateDigest: null,
      },
    };
  }

  const stagedDigest =
    stagedLines.length === 0
      ? ""
      : sha256([...stagedLines].sort().join("\u0000"));
  const unstagedEntries = [
    ...unstagedDeletedLines,
    ...unstagedFiles.map(
      (f) => `F|${f.mode}|${diskHashes.get(f.path) ?? ""}|${f.path}`,
    ),
  ];
  const unstagedDigest =
    unstagedEntries.length === 0
      ? ""
      : sha256(unstagedEntries.sort().join("\u0000"));
  const untrackedEntries = untrackedPaths.map(
    (p) => `U|${diskHashes.get(p) ?? ""}|${p}`,
  );
  const untrackedDigest =
    untrackedEntries.length === 0
      ? ""
      : sha256(untrackedEntries.sort().join("\u0000"));
  const clean =
    stagedCount === 0 && unstagedCount === 0 && untrackedCount === 0;
  const stateDigest = sha256(
    `v1|head=${head}|staged=${stagedDigest}|unstaged=${unstagedDigest}|untracked=${untrackedDigest}`,
  );

  return {
    directoryId,
    path,
    state: "present",
    snapshot: {
      isGit: true,
      head,
      branch,
      clean,
      dirty,
      stagedDigest,
      unstagedDigest,
      untrackedDigest,
      stateDigest,
    },
  };
}

export interface TaskVerificationsDeps {
  store: Store;
  tasks: Pick<TaskStore, "get" | "find" | "list">;
  projects: Pick<Projects, "get" | "directory">;
  machineOf: MachineOf;
  primaryMachineId: string;
  sshStanding?:
    | ((machineId: string) => "online" | "trying" | "down")
    | undefined;
  sshCheckCapability?:
    | ((machineId: string) => "ready" | "offline" | "remote_unsupported")
    | undefined;
  onChange: (taskId: string) => void;
  now?: (() => number) | undefined;
}

interface ResolvedTaskPlace {
  directoryId: string | null;
  path: string | null;
  machineId: string;
}

export class TaskVerifications {
  readonly #deps: TaskVerificationsDeps;
  readonly #now: () => number;
  /** Tasks currently running a verification batch (in-memory mutex per task). */
  readonly #running = new Set<string>();
  /** Latest observed workspace snapshots per task, refreshed on check runs and live probes. */
  readonly #observed = new Map<string, WorkspaceObservation[]>();

  constructor(deps: TaskVerificationsDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
  }

  isRunning(taskId: string): boolean {
    return this.#running.has(taskId);
  }

  /** All stored verification records of a task, newest first. */
  recordsOf(taskId: string): TaskVerificationRecordView[] {
    return this.#deps.store
      .all<VerificationRow>(
        `SELECT * FROM task_verification
          WHERE task_id = ?
          ORDER BY started_at DESC, rowid DESC`,
        taskId,
      )
      .map(recordViewOf);
  }

  /** Batch-grouped verification history of a task, newest batch first. */
  historyOf(taskId: string): TaskVerificationBatchView[] {
    return groupBatches(this.recordsOf(taskId));
  }

  /** Resolve a task's bound workspace directories without disk I/O. */
  #placesOf(
    task: TaskRecord,
    project: ProjectRecord | undefined,
  ): ResolvedTaskPlace[] {
    if (!project) return [];
    const byId = new Map(project.directories.map((d) => [d.id, d]));
    const rows =
      task.workspaces.length > 0
        ? task.workspaces
        : project.primary
          ? [
              {
                directoryId: project.primary.id,
                path:
                  task.workspaceMode === "local"
                    ? project.primary.path
                    : task.worktreePath,
                branch: task.worktreeBranch,
              },
            ]
          : [];
    return rows.map((ws) => {
      const dir = byId.get(ws.directoryId);
      if (!dir) {
        return {
          directoryId: ws.directoryId,
          path: null,
          machineId: project.machineId,
        };
      }
      const path =
        task.workspaceMode === "local" ? dir.path : (ws.path ?? null);
      return {
        directoryId: dir.id,
        path,
        machineId: dir.machineId,
      };
    });
  }

  #runCapabilityOf(
    project: ProjectRecord | undefined,
  ): "ready" | "offline" | "remote_unsupported" {
    if (!project) return "ready";
    if (project.machineId === this.#deps.primaryMachineId) return "ready";
    if (this.#deps.sshCheckCapability) {
      return this.#deps.sshCheckCapability(project.machineId);
    }
    if (this.#deps.sshStanding) {
      return this.#deps.sshStanding(project.machineId) === "online"
        ? "ready"
        : "offline";
    }
    return "offline";
  }

  /**
   * Synchronous observations for `board.list()` / `board.detail()` (zero child-process I/O):
   * uses live SSH standing, worktree presence in `task`, `#observed` cache, or the newest
   * check's `after` snapshot until a workspace change or live probe supersedes it.
   */
  #syncObservations(
    task: TaskRecord,
    project: ProjectRecord | undefined,
    records: readonly TaskVerificationRecordView[],
  ): WorkspaceObservation[] {
    const places = this.#placesOf(task, project);
    const capability = this.#runCapabilityOf(project);
    const cached = this.#observed.get(task.id);
    return places.map((place) => {
      if (capability === "offline") {
        return {
          directoryId: place.directoryId,
          path: place.path,
          state: "offline",
          snapshot: null,
        };
      }
      if (place.path === null) {
        return {
          directoryId: place.directoryId,
          path: null,
          state: "missing",
          snapshot: null,
        };
      }
      const fromCache = cached?.find(
        (obs) =>
          obs.directoryId === place.directoryId && obs.path === place.path,
      );
      if (fromCache) return fromCache;
      // Fall back to the latest independent record's `after` snapshot unless a newer task run
      // has started or is executing since that check finished.
      const latestForPlace = records.find(
        (r) =>
          r.source === "project_check" &&
          r.directoryId === place.directoryId &&
          r.workspacePath === place.path,
      );
      if (!latestForPlace) {
        return {
          directoryId: place.directoryId,
          path: place.path,
          state: "present",
          snapshot: null,
        };
      }
      const runStartedAfter =
        task.runStatus === "running" ||
        task.runStatus === "starting" ||
        (task.runStartedAt != null &&
          task.runStartedAt > latestForPlace.finishedAt);
      if (runStartedAfter) {
        return {
          directoryId: place.directoryId,
          path: place.path,
          state: "error",
          snapshot: null,
        };
      }
      return {
        directoryId: place.directoryId,
        path: place.path,
        state: "present",
        snapshot: latestForPlace.after,
      };
    });
  }

  /** Clear cached live snapshot when host mutates a task workspace (commit, save, new run, clearWorktree). */
  invalidateObservation(taskId: string): void {
    this.#observed.delete(taskId);
  }

  /** Synchronous `BoardTaskView.verification` brief (no disk/SSH I/O). */
  briefOf(task: TaskRecord): TaskVerificationBrief | undefined {
    const project =
      task.projectId === null
        ? undefined
        : this.#deps.projects.get(task.projectId);
    const hasConfigured =
      project !== undefined &&
      (project.verificationChecks.length > 0 ||
        project.verificationChecksCorrupted);
    const verifying = this.#running.has(task.id);
    const records = this.recordsOf(task.id);
    if (
      task.status !== "in_review" &&
      !hasConfigured &&
      !verifying &&
      records.length === 0
    ) {
      return undefined;
    }
    const evaluation = evaluateTaskVerification({
      hasProject: project !== undefined,
      checksCorrupted: project?.verificationChecksCorrupted,
      configuredChecks: (project?.verificationChecks ?? []).map((check) => ({
        check,
        configDigest: checkConfigDigestOf(check),
      })),
      workspaces: this.#syncObservations(task, project, records),
      records,
      runCapability: this.#runCapabilityOf(project),
    });
    return briefOfEvaluation(evaluation, verifying);
  }

  /** Synchronous `TaskDetailSections.verification` section (no disk/SSH I/O). */
  sectionOf(taskId: string): TaskVerificationSection | undefined {
    const task = this.#deps.tasks.find(taskId);
    if (!task) return undefined;
    const project =
      task.projectId === null
        ? undefined
        : this.#deps.projects.get(task.projectId);
    const records = this.recordsOf(task.id);
    const evaluation = evaluateTaskVerification({
      hasProject: project !== undefined,
      checksCorrupted: project?.verificationChecksCorrupted,
      configuredChecks: (project?.verificationChecks ?? []).map((check) => ({
        check,
        configDigest: checkConfigDigestOf(check),
      })),
      workspaces: this.#syncObservations(task, project, records),
      records,
      runCapability: this.#runCapabilityOf(project),
    });
    return {
      evaluation,
      configuredChecks: project?.verificationChecks ?? [],
      projectChecksVersion: project?.verificationChecksVersion ?? 0,
      verifying: this.#running.has(task.id),
      history: groupBatches(records),
    };
  }

  /**
   * Re-evaluate workspace state when a run submits `finish_task`, skipping git subprocesses when
   * the project has no configured checks and the task has no verification records.
   */
  async afterSubmit(taskId: string): Promise<void> {
    const task = this.#deps.tasks.find(taskId);
    if (!task) return;
    const project =
      task.projectId === null
        ? undefined
        : this.#deps.projects.get(task.projectId);
    const hasConfigured =
      project !== undefined &&
      (project.verificationChecks.length > 0 ||
        project.verificationChecksCorrupted);
    if (!hasConfigured && this.recordsOf(task.id).length === 0) return;
    await this.evaluateLive(task.id);
  }

  /**
   * Read-only live probe of the task's workspace(s) on the execution machine.
   * Updates the in-memory snapshot cache and pushes wire state if the brief changed.
   * Directly reusable by P4 auto-acceptance / auto-merge policies (`requiredCheckIds`, `requireClean`).
   */
  async evaluateLive(
    taskId: string,
    options?: {
      requiredCheckIds?: readonly string[] | undefined;
      requireClean?: boolean | undefined;
    },
  ): Promise<TaskVerificationSection> {
    const task = this.#deps.tasks.find(taskId);
    if (!task) {
      throw new Refusal("unknown_task", `no task is ${taskId}`, { id: taskId });
    }
    const beforeBrief = JSON.stringify(this.briefOf(task));
    const project =
      task.projectId === null
        ? undefined
        : this.#deps.projects.get(task.projectId);
    const places = this.#placesOf(task, project);
    const capability = this.#runCapabilityOf(project);

    const observations: WorkspaceObservation[] = [];
    for (const place of places) {
      if (capability === "offline") {
        observations.push({
          directoryId: place.directoryId,
          path: place.path,
          state: "offline",
          snapshot: null,
        });
        continue;
      }
      if (place.path === null) {
        observations.push({
          directoryId: place.directoryId,
          path: null,
          state: "missing",
          snapshot: null,
        });
        continue;
      }
      let machine: Machine;
      try {
        machine = this.#deps.machineOf(place.machineId);
      } catch {
        observations.push({
          directoryId: place.directoryId,
          path: place.path,
          state: "offline",
          snapshot: null,
        });
        continue;
      }
      observations.push(
        await captureWorkspaceObservation(
          machine,
          place.directoryId,
          place.path,
        ),
      );
    }

    this.#observed.set(task.id, observations);

    const freshTask = this.#deps.tasks.get(task.id) ?? task;
    const records = this.recordsOf(freshTask.id);
    const evaluation = evaluateTaskVerification({
      hasProject: project !== undefined,
      checksCorrupted: project?.verificationChecksCorrupted,
      configuredChecks: (project?.verificationChecks ?? []).map((check) => ({
        check,
        configDigest: checkConfigDigestOf(check),
      })),
      workspaces: observations,
      records,
      runCapability: capability,
      requiredCheckIds: options?.requiredCheckIds,
      requireClean: options?.requireClean,
    });

    const afterBrief = JSON.stringify(this.briefOf(freshTask));
    if (beforeBrief !== afterBrief) {
      this.#deps.onChange(freshTask.id);
    }

    return {
      evaluation,
      configuredChecks: project?.verificationChecks ?? [],
      projectChecksVersion: project?.verificationChecksVersion ?? 0,
      verifying: this.#running.has(freshTask.id),
      history: groupBatches(records),
    };
  }

  /**
   * Record an executor's self-reported check note (from `finish_task`).
   * Stored with `source = 'worker_self_report'` and `outcome = 'self_reported'` so it is never
   * mistaken for a host-verified pass.
   */
  async recordSelfReport(input: {
    taskId: string;
    runId: string | null;
    agentId: string;
    note: string;
  }): Promise<TaskVerificationRecordView | undefined> {
    const cleaned = sanitizeVerificationText(input.note);
    if (cleaned === "") return undefined;
    const task = this.#deps.tasks.find(input.taskId);
    if (!task) return undefined;
    const project =
      task.projectId === null
        ? undefined
        : this.#deps.projects.get(task.projectId);
    const places = this.#placesOf(task, project);
    const primary = places[0];
    let snapshot: VerificationCodeSnapshot | null = null;
    if (primary && primary.path !== null) {
      try {
        const machine = this.#deps.machineOf(primary.machineId);
        const obs = await captureWorkspaceObservation(
          machine,
          primary.directoryId,
          primary.path,
        );
        snapshot = obs.snapshot;
      } catch {
        snapshot = null;
      }
    }
    const now = this.#now();
    const id = newId();
    const batchId = newId();
    this.#deps.store.run(
      `INSERT INTO task_verification (
        id, batch_id, task_id, run_id, project_id, directory_id, machine_id, workspace_path,
        source, check_id, check_name, check_command, project_checks_version, check_config_digest,
        actor, actor_agent, outcome, exit_code, changed_during_run,
        before_snapshot, after_snapshot, summary, started_at, finished_at, duration_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'worker_self_report', NULL, ?, NULL, ?, NULL, 'agent', ?, 'self_reported', NULL, 0, ?, ?, ?, ?, ?, 0)`,
      id,
      batchId,
      task.id,
      input.runId,
      task.projectId,
      primary?.directoryId ?? null,
      primary?.machineId ?? project?.machineId ?? null,
      primary?.path ?? "",
      "Executor self-report",
      project?.verificationChecksVersion ?? null,
      input.agentId,
      snapshot === null ? null : JSON.stringify(snapshot),
      snapshot === null ? null : JSON.stringify(snapshot),
      cleaned,
      now,
      now,
    );
    this.#deps.onChange(task.id);
    const row = this.#deps.store.get<VerificationRow>(
      "SELECT * FROM task_verification WHERE id = ?",
      id,
    );
    return row ? recordViewOf(row) : undefined;
  }

  /**
   * Execute user-configured project checks inside the task's workspace(s) on the execution machine.
   * Only checks configured on the project may run; arbitrary commands are never accepted here.
   */
  async runChecks(input: {
    taskId: string;
    actor: TaskActor;
    runId?: string | null | undefined;
    checkIds?: readonly string[] | undefined;
    directoryId?: string | undefined;
  }): Promise<{
    section: TaskVerificationSection;
    batch: TaskVerificationBatchView;
  }> {
    const task = this.#deps.tasks.find(input.taskId);
    if (!task) {
      throw new Refusal("unknown_task", `no task is ${input.taskId}`, {
        id: input.taskId,
      });
    }
    if (this.#running.has(task.id)) {
      throw new Refusal(
        "verification_running",
        "Verification checks are already running for this task.",
        { taskId: task.id },
      );
    }
    if (task.projectId === null) {
      throw new Refusal(
        "no_project",
        "This task does not belong to a project.",
        { taskId: task.id },
      );
    }
    const project = this.#deps.projects.get(task.projectId);
    if (!project) {
      throw new Refusal(
        "unknown_project",
        "The project this task belongs to no longer exists.",
        { taskId: task.id },
      );
    }
    if (project.verificationChecksCorrupted === true) {
      throw new Refusal(
        "checks_corrupted",
        "The project's verification checks configuration could not be read.",
        { projectId: project.id },
      );
    }
    if (project.verificationChecks.length === 0) {
      throw new Refusal(
        "no_checks_configured",
        "No verification checks are configured for this project yet.",
        { projectId: project.id },
      );
    }

    const byCheckId = new Map(
      project.verificationChecks.map((check) => [check.id, check]),
    );
    let selectedChecks: ProjectVerificationCheck[];
    if (input.checkIds !== undefined && input.checkIds.length > 0) {
      const uniqueIds = [...new Set(input.checkIds)];
      selectedChecks = uniqueIds.map((id) => {
        const found = byCheckId.get(id);
        if (!found) {
          throw new Refusal(
            "unknown_check",
            `No configured verification check has id "${id}".`,
            { checkId: id, projectId: project.id },
          );
        }
        return found;
      });
    } else {
      const enabled = project.verificationChecks.filter((c) => c.enabled);
      selectedChecks =
        enabled.length > 0 ? enabled : [...project.verificationChecks];
    }

    const capability = this.#runCapabilityOf(project);
    if (capability === "offline") {
      throw new Refusal(
        "machine_offline",
        "The SSH host for this project is offline; connect it before running verification checks.",
        { machineId: project.machineId },
      );
    }
    if (capability === "remote_unsupported") {
      throw new Refusal(
        "remote_unsupported",
        "The remote program on that SSH host does not support independent verification checks yet. Reconnect the SSH host to update it.",
        { machineId: project.machineId },
      );
    }

    const allPlaces = this.#placesOf(task, project);
    const places =
      input.directoryId === undefined
        ? allPlaces
        : allPlaces.filter((p) => p.directoryId === input.directoryId);
    if (places.length === 0) {
      throw new Refusal(
        "workspace_missing",
        "This task has no workspace directory to verify.",
        { taskId: task.id },
      );
    }
    for (const place of places) {
      if (place.path === null) {
        throw new Refusal(
          "workspace_missing",
          "The task's worktree has not been created yet or has been removed.",
          { taskId: task.id, directoryId: place.directoryId ?? "" },
        );
      }
    }

    const checksVersion = project.verificationChecksVersion;
    const batchId = newId();

    this.#running.add(task.id);
    this.#deps.onChange(task.id);

    try {
      const writtenIds: string[] = [];
      const latestObservations = new Map<string, WorkspaceObservation>();

      for (const place of places) {
        const workspacePath = place.path ?? "";
        const machine = this.#deps.machineOf(place.machineId);
        if (!machine.runCheck) {
          throw new Refusal(
            "remote_unsupported",
            "This machine cannot run independent verification checks.",
            { machineId: place.machineId },
          );
        }

        const existsProbe = await captureWorkspaceObservation(
          machine,
          place.directoryId,
          workspacePath,
        );
        if (existsProbe.state === "missing") {
          throw new Refusal(
            "workspace_missing",
            "The task's workspace directory is missing on disk.",
            { taskId: task.id, path: workspacePath },
          );
        }
        if (existsProbe.state === "offline") {
          throw new Refusal(
            "machine_offline",
            "The SSH host disconnected before verification could start.",
            { machineId: place.machineId },
          );
        }
        if (existsProbe.state === "remote_unsupported") {
          throw new Refusal(
            "remote_unsupported",
            "The remote program on that SSH host does not support independent verification checks yet.",
            { machineId: place.machineId },
          );
        }

        for (const check of selectedChecks) {
          const configDigest = checkConfigDigestOf(check);
          const beforeObs = await captureWorkspaceObservation(
            machine,
            place.directoryId,
            workspacePath,
          );
          const startedAt = this.#now();

          let outcome: TaskVerificationOutcome;
          let exitCode: number | null = null;
          let summary = "";

          try {
            const ran = await machine.runCheck({
              command: check.command,
              cwd: workspacePath,
              timeoutMs: check.timeoutMs,
            });
            exitCode = ran.code;
            summary = ran.summary;
            if (ran.workspaceMissing) {
              outcome = "error";
            } else if (ran.missing) {
              outcome = "missing_program";
            } else if (ran.timedOut) {
              outcome = "timed_out";
            } else if (ran.tooMuch) {
              outcome = "too_much_output";
            } else if (ran.code === 0) {
              outcome = "passed";
            } else {
              outcome = "failed";
            }
          } catch (error) {
            outcome = "error";
            summary = sanitizeVerificationText(
              error instanceof Error ? error.message : String(error),
            );
          }

          const finishedAt = this.#now();
          const afterObs = await captureWorkspaceObservation(
            machine,
            place.directoryId,
            workspacePath,
          );
          latestObservations.set(
            `${place.directoryId ?? ""}:${workspacePath}`,
            afterObs,
          );

          const beforeSnap = beforeObs.snapshot;
          const afterSnap = afterObs.snapshot;
          const changedDuringRun =
            beforeObs.state !== "present" ||
            afterObs.state !== "present" ||
            (beforeSnap !== null &&
              afterSnap !== null &&
              beforeSnap.isGit &&
              !sameVerificationSnapshot(beforeSnap, afterSnap));

          const id = newId();
          this.#deps.store.run(
            `INSERT INTO task_verification (
              id, batch_id, task_id, run_id, project_id, directory_id, machine_id, workspace_path,
              source, check_id, check_name, check_command, project_checks_version, check_config_digest,
              actor, actor_agent, outcome, exit_code, changed_during_run,
              before_snapshot, after_snapshot, summary, started_at, finished_at, duration_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'project_check', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            id,
            batchId,
            task.id,
            input.runId ?? null,
            project.id,
            place.directoryId,
            place.machineId,
            workspacePath,
            check.id,
            check.name,
            check.command,
            checksVersion,
            configDigest,
            input.actor.kind,
            input.actor.agentId,
            outcome,
            exitCode,
            changedDuringRun ? 1 : 0,
            beforeSnap === null ? null : JSON.stringify(beforeSnap),
            afterSnap === null ? null : JSON.stringify(afterSnap),
            summary,
            startedAt,
            finishedAt,
            Math.max(0, finishedAt - startedAt),
          );
          writtenIds.push(id);
        }
      }

      // Refresh full live observations across all workspaces of the task.
      const section = await this.evaluateLive(task.id);
      const batch =
        section.history.find((b) => b.batchId === batchId) ??
        groupBatches(
          writtenIds
            .map((id) =>
              this.#deps.store.get<VerificationRow>(
                "SELECT * FROM task_verification WHERE id = ?",
                id,
              ),
            )
            .filter((row): row is VerificationRow => row !== undefined)
            .map(recordViewOf),
        )[0];
      if (!batch) {
        throw new Error("Verification batch could not be read after write.");
      }
      return { section, batch };
    } finally {
      this.#running.delete(task.id);
      this.#deps.onChange(task.id);
    }
  }
}

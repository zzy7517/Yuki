/*
 * On-demand native agent session locator for the global Leader (`locate_task_session`).
 *
 * Returns only minimal location metadata for one task run — never transcript content,
 * tool payloads, credentials, or file read permissions, and never guesses a native file path
 * from a runtime's `nativeId`.
 */
import type { HostTool, HostToolResult } from "@botiverse/oar/mcp";
import {
  AGENT_RUNTIMES,
  isExecutingRunStatus,
  type TaskRunView,
} from "@yuki/client-contracts";
import { PathRules } from "@yuki/places";
import type { ProjectRecord } from "../projects";
import type { SessionRecord } from "../sessions";
import type { TaskBoard } from "./board";

export type NativeFileProbe =
  | { kind: "not_live" }
  | { kind: "unsupported" }
  | { kind: "verified"; path: string; verifiedAt: number }
  | { kind: "missing" }
  | { kind: "failed"; reason: string };

export interface SessionLocationDeps {
  board: Pick<TaskBoard, "find" | "detail" | "isPlan">;
  projects: { get(id: string): ProjectRecord | undefined };
  agentOf: (agentId: string) => { name: string } | undefined;
  primary: { id: string; name: string };
  machineName: (machineId: string | null | undefined) => string;
  machineOnline: (machineId: string) => boolean;
  machineHome: (machineId: string) => string | null;
  sessionOf: (sessionId: string) => SessionRecord | undefined;
  probeNativeFile: (sessionId: string) => Promise<NativeFileProbe>;
  tempSessionCount: (taskId: string) => number;
}

type Lane = "executor" | "reviewer" | "any";
type Selector = "latest_with_session" | "latest" | "active";
type StorageKind =
  | "local_file"
  | "local_db_opaque"
  | "id_only_opaque"
  | "cloud_or_opaque"
  | "unknown";
type LocationStatus =
  | "verified_file"
  | "cached_unverified"
  | "id_only"
  | "not_found"
  | "unavailable"
  | "forbidden";

const LANES: readonly Lane[] = ["executor", "reviewer", "any"];
const SELECTORS: readonly Selector[] = [
  "latest_with_session",
  "latest",
  "active",
];
const FIELDS = new Set(["task", "run", "lane", "selector"]);

type BuiltinAgentRuntime = (typeof AGENT_RUNTIMES)[number];

/**
 * Exhaustive default native session storage classification across all `AGENT_RUNTIMES`.
 * Live or persisted verification (`probe.kind === "verified"` / `persistedPath !== null`) always
 * overrides the static default to `"local_file"` so newly added OAR file locators are never misreported.
 */
const DEFAULT_RUNTIME_STORAGE_KIND: Readonly<
  Record<BuiltinAgentRuntime, Exclude<StorageKind, "unknown">>
> = {
  codex: "local_file",
  pi: "local_file",
  muse: "local_file",
  dsh: "local_file",
  antigravity: "local_db_opaque",
  cursor: "cloud_or_opaque",
  devin: "cloud_or_opaque",
  grok: "cloud_or_opaque",
  claude: "id_only_opaque",
  opencode: "id_only_opaque",
  qwen: "id_only_opaque",
  vibe: "id_only_opaque",
  bottega: "id_only_opaque",
  codebuddy: "id_only_opaque",
  factory: "id_only_opaque",
  kimi: "id_only_opaque",
  qoder: "id_only_opaque",
};

const MAX_OTHER_RUNS = 20;

const ACCESS_NOTICE = {
  contentReadGranted: false,
  note: "Location metadata only. Transcript content is not loaded and this tool does not grant file read access.",
} as const;

function isBuiltinAgentRuntime(value: string): value is BuiltinAgentRuntime {
  return (AGENT_RUNTIMES as readonly string[]).includes(value);
}

function defaultStorageKindOf(runtime: string): StorageKind {
  if (isBuiltinAgentRuntime(runtime)) {
    return DEFAULT_RUNTIME_STORAGE_KIND[runtime];
  }
  if (runtime.startsWith("acp.")) {
    return "unknown";
  }
  return "id_only_opaque";
}

function expectsNativeFileLocator(runtime: string): boolean {
  return defaultStorageKindOf(runtime) === "local_file";
}

function displayPathOf(path: string, home: string | null): string {
  if (home === null || home === "") {
    return path;
  }
  const isWin = /^[a-zA-Z]:[/\\]|^\\\\/u.test(home);
  const shown = new PathRules(isWin ? "win32" : "posix", home).display(path);
  return isWin && shown.startsWith("~\\") ? shown.replaceAll("\\", "/") : shown;
}

function runLane(run: TaskRunView): "executor" | "reviewer" {
  return run.agentId === null ? "executor" : "reviewer";
}

function formatRunSummary(
  run: TaskRunView,
  index: number,
  selectedSessionId: string | null,
  agentOf: (id: string) => { name: string } | undefined,
): Record<string, unknown> {
  return {
    runIndex: index,
    runId: run.id,
    lane: runLane(run),
    ...(run.agentId === null
      ? {}
      : { reviewer: agentOf(run.agentId)?.name ?? "a deleted agent" }),
    status: run.status,
    hasSession: run.sessionId !== null,
    sameSession:
      selectedSessionId !== null && run.sessionId === selectedSessionId,
  };
}

function jsonAnswer(
  payload: Record<string, unknown>,
  isError = false,
): HostToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function otherRunsOf(
  runs: readonly TaskRunView[],
  selectedId: string | null,
  selectedSessionId: string | null,
  agentOf: (id: string) => { name: string } | undefined,
): {
  otherRuns: Record<string, unknown>[];
  omittedOtherRuns: number;
} {
  const others: Record<string, unknown>[] = [];
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]!;
    if (run.id === selectedId) {
      continue;
    }
    others.push(formatRunSummary(run, i + 1, selectedSessionId, agentOf));
  }
  if (others.length <= MAX_OTHER_RUNS) {
    return { otherRuns: others, omittedOtherRuns: 0 };
  }
  return {
    otherRuns: others.slice(-MAX_OTHER_RUNS),
    omittedOtherRuns: others.length - MAX_OTHER_RUNS,
  };
}

interface LocationRequest {
  task: string;
  run: string | undefined;
  lane: Lane;
  selector: Selector;
}

function parseRequest(
  input: Readonly<Record<string, unknown>>,
): LocationRequest | { error: string } {
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (
      !FIELDS.has(key) ||
      typeof value !== "string" ||
      !value.trim() ||
      value.includes("\0")
    ) {
      return { error: `Invalid argument: ${key}` };
    }
    fields[key] = value.trim();
  }
  const {
    task,
    run,
    lane = "executor",
    selector = "latest_with_session",
  } = fields;
  if (task === undefined || task === "") {
    return { error: "Specify `task` by number (e.g. '#198') or id." };
  }
  const matchedLane = LANES.find((value) => value === lane);
  if (!matchedLane) {
    return { error: `lane must be one of ${LANES.join(", ")}` };
  }
  const matchedSelector = SELECTORS.find((value) => value === selector);
  if (!matchedSelector) {
    return { error: `selector must be one of ${SELECTORS.join(", ")}` };
  }
  return { task, run, lane: matchedLane, selector: matchedSelector };
}

function missingLocation(reason: string) {
  return {
    locationStatus: "not_found" satisfies LocationStatus,
    reason,
    storageKind: "unknown" satisfies StorageKind,
    path: null,
    displayPath: null,
    verifiedAt: null,
    verificationSource: "none",
  };
}

interface LocatedTask {
  meta: {
    number: number;
    id: string;
    projectId: string | null;
    projectName: string | null;
    tempWorkspaceSessions: number;
  };
  runs: readonly TaskRunView[];
  distinctSessions: number;
  machineId: string | null | undefined;
  assigneeAgentId: string | null | undefined;
}

/** Authorize before querying run history, projects, machines or sessions. Only
 * the projected task identity may be shown on a refusal. */
function lookupTask(
  deps: SessionLocationDeps,
  taskRef: string,
  authorize: (projectId: string | null) => void,
): LocatedTask | { answer: HostToolResult } {
  const record = deps.board.find(taskRef);
  const missing = {
    locationStatus: "not_found" satisfies LocationStatus,
    reason: "task_not_found",
    path: null,
    displayPath: null,
  };
  if (!record) {
    return {
      answer: jsonAnswer({
        scope: "single_task_run_location",
        task: { ref: taskRef },
        nativeLocation: missing,
        access: ACCESS_NOTICE,
        nextSteps: [
          'Call list_tasks(scope="leading", view="open") or include_closed=true to find the task number.',
        ],
      }),
    };
  }
  const task = { number: record.number, id: record.id };
  try {
    authorize(record.projectId);
  } catch (error) {
    return {
      answer: jsonAnswer(
        {
          scope: "single_task_run_location",
          task,
          nativeLocation: {
            locationStatus: "forbidden" satisfies LocationStatus,
            reason: "outside_managed_projects",
            path: null,
            displayPath: null,
          },
          message: error instanceof Error ? error.message : String(error),
          access: ACCESS_NOTICE,
        },
        true,
      ),
    };
  }

  const detail = deps.board.detail(record.id);
  if (!detail) {
    return {
      answer: jsonAnswer({
        scope: "single_task_run_location",
        task,
        nativeLocation: missing,
        access: ACCESS_NOTICE,
      }),
    };
  }
  const project =
    detail.projectId === null ? undefined : deps.projects.get(detail.projectId);
  const runs = detail.runs;
  return {
    meta: {
      number: detail.number,
      id: detail.id,
      projectId: detail.projectId,
      projectName: project?.name ?? null,
      tempWorkspaceSessions: deps.tempSessionCount(detail.id),
    },
    runs,
    distinctSessions: new Set(
      runs.flatMap((run) => (run.sessionId === null ? [] : [run.sessionId])),
    ).size,
    machineId: project?.machineId,
    assigneeAgentId: detail.assigneeAgentId,
  };
}

interface Selection {
  run: TaskRunView;
  index: number;
  rule: "explicit_run" | Selector;
  note?: string;
}
type NoRun =
  | "run_not_found"
  | "no_runs_in_lane"
  | "no_active_run"
  | "never_run"
  | "plan_has_no_runs";

/** Explicit IDs take priority over numeric indexes. Lane selection never
 * renumbers runs, so an index from get_task identifies the same run here. */
function selectRun(
  runs: readonly TaskRunView[],
  { run: requested, lane, selector }: LocationRequest,
): Selection | NoRun {
  if (runs.length === 0) {
    return "never_run";
  }
  if (requested !== undefined) {
    const byId = runs.findIndex((run) => run.id === requested);
    const byNumber = /^#?([1-9]\d*)$/u.exec(requested);
    if (byId === -1 && !byNumber) {
      return "run_not_found";
    }
    const index = byId >= 0 ? byId + 1 : Number(byNumber?.[1]);
    const run = runs[index - 1];
    return run ? { run, index, rule: "explicit_run" } : "run_not_found";
  }

  const candidates = runs
    .map((run, i) => ({ run, index: i + 1, rule: selector }))
    .filter(({ run }) => lane === "any" || lane === runLane(run));
  const last = candidates.at(-1);
  if (!last) {
    return "no_runs_in_lane";
  }
  if (selector === "active") {
    return (
      candidates.findLast(({ run }) => isExecutingRunStatus(run.status)) ??
      "no_active_run"
    );
  }
  if (selector === "latest") {
    return last;
  }
  const previous = candidates.findLast(({ run }) => run.sessionId !== null);
  if (!previous || previous.run.id === last.run.id) {
    return last;
  }
  return {
    ...previous,
    note: `Newest run #${last.index} (${last.run.id}, ${last.run.status}) has no session yet; selected latest run with a session (#${previous.index}, ${previous.run.id}).`,
  };
}

function noRunAnswer(
  task: LocatedTask,
  request: LocationRequest,
  reason: NoRun,
  agentOf: SessionLocationDeps["agentOf"],
): HostToolResult {
  const { runs, meta, distinctSessions } = task;
  const { otherRuns, omittedOtherRuns } = otherRunsOf(
    runs,
    null,
    null,
    agentOf,
  );
  const nextSteps: Record<NoRun, string> = {
    plan_has_no_runs: `Task #${meta.number} is a plan whose subtasks run independently; call get_task(task="#${meta.number}", detail="summary") to see subtasks.`,
    never_run: `Task #${meta.number} has never run yet; no native session exists.`,
    run_not_found: `Pass one of the run ids or 1-based indexes (1..${runs.length}) from otherRuns to locate_task_session.`,
    no_runs_in_lane:
      'Retry with lane="any" or an explicit run id from otherRuns.',
    no_active_run: `No run is currently active. Call locate_task_session(task="#${meta.number}") with default selector "latest_with_session" or pass an explicit run.`,
  };
  return jsonAnswer({
    scope: "single_task_run_location",
    task: meta,
    selection: {
      rule: request.run !== undefined ? "explicit_run" : request.selector,
      ...(reason === "run_not_found"
        ? { requestedRun: request.run }
        : { lane: request.lane }),
      selectedRunId: null,
      totalRuns: runs.length,
      distinctSessions,
    },
    nativeLocation: missingLocation(reason),
    access: ACCESS_NOTICE,
    otherRuns,
    ...(omittedOtherRuns > 0 ? { omittedOtherRuns } : {}),
    nextSteps: [nextSteps[reason]],
  });
}

interface NativeLocation {
  locationStatus: LocationStatus;
  reason: string;
  path?: string;
  verifiedAt?: number | null;
  verificationSource?: "live_native_session_file" | "persisted_from_live";
  note?: string;
}

/** A failed probe can report the last verified path. An unsupported probe
 * cannot certify any file for this runtime version. Never expose probe errors. */
function nativeLocationOf(
  runtime: string,
  cached: { path: string; verifiedAt: number | null } | undefined,
  probe: NativeFileProbe | { kind: "offline" } | { kind: "unassigned" },
): NativeLocation {
  const expectsFile = expectsNativeFileLocator(runtime);
  const persisted = cached && {
    ...cached,
    verificationSource: "persisted_from_live" as const,
  };
  switch (probe.kind) {
    case "unassigned":
      return { locationStatus: "not_found", reason: "native_id_unassigned" };
    case "verified":
      return {
        locationStatus: "verified_file",
        reason: "verified_live",
        path: probe.path,
        verifiedAt: probe.verifiedAt,
        verificationSource: "live_native_session_file",
      };
    case "unsupported":
      return {
        locationStatus: "id_only",
        reason: expectsFile
          ? "runtime_version_no_file_locator"
          : "runtime_no_file_locator",
        note: `Runtime "${runtime}" does not expose a verifiable native session file path via OAR for this session. Path is intentionally omitted rather than guessed from nativeId.`,
      };
    case "missing":
      return persisted
        ? {
            locationStatus: "cached_unverified",
            reason: "live_file_unconfirmed",
            ...persisted,
          }
        : {
            locationStatus: "not_found",
            reason: "native_file_not_written_yet",
          };
    case "failed":
      return {
        locationStatus: "unavailable",
        reason: "live_probe_failed",
        ...persisted,
        note: "Live probe did not complete; returning host-side metadata without restarting the runtime.",
      };
    case "offline":
      return {
        locationStatus: "unavailable",
        reason: "machine_offline",
        ...persisted,
        note:
          expectsFile || persisted
            ? "Execution machine is offline; cannot verify files on disk. Host-stored metadata is shown."
            : `Execution machine is offline, and runtime "${runtime}" does not expose a verifiable native session file path via OAR. Path is intentionally omitted rather than guessed from nativeId.`,
      };
    case "not_live":
      if (persisted) {
        return {
          locationStatus: "cached_unverified",
          reason: "session_not_live",
          ...persisted,
          note: "Session process is not currently live; showing the last runtime-verified path without restarting the CLI.",
        };
      }
      if (!expectsFile) {
        return {
          locationStatus: "id_only",
          reason: "runtime_no_file_locator",
          note: `Runtime "${runtime}" does not expose a verifiable native session file path via OAR. Path is intentionally omitted rather than guessed from nativeId.`,
        };
      }
      return {
        locationStatus: "unavailable",
        reason: "session_not_live_and_unpersisted",
        note: "Session process is not live and no native file path was persisted while it ran; the host will not wake the CLI solely to locate it.",
      };
  }
}

/** Project only the permitted session fields and the path's verification provenance. */
async function sessionMetadata(
  deps: SessionLocationDeps,
  machine: { id: string; online: boolean },
  run: TaskRunView,
  session: SessionRecord | undefined,
) {
  if (run.sessionId === null) {
    const reason =
      run.status === "queued" || run.status === "starting"
        ? "run_not_started"
        : "session_not_opened";
    return { yukiSession: null, nativeLocation: missingLocation(reason) };
  }
  if (session === undefined) {
    return {
      yukiSession: { sessionId: run.sessionId, deleted: true },
      nativeLocation: missingLocation("session_record_deleted"),
    };
  }

  const home = deps.machineHome(machine.id);
  const cached =
    session.nativeSessionFile == null
      ? undefined
      : {
          path: session.nativeSessionFile,
          verifiedAt: session.nativeFileVerifiedAt ?? null,
        };
  const probe =
    session.nativeId === null
      ? ({ kind: "unassigned" } as const)
      : machine.online
        ? await deps.probeNativeFile(session.id)
        : ({ kind: "offline" } as const);
  const location = nativeLocationOf(session.runtime, cached, probe);
  const live =
    probe.kind !== "unassigned" &&
    probe.kind !== "offline" &&
    probe.kind !== "not_live";
  const path = location.path ?? null;
  return {
    yukiSession: {
      sessionId: session.id,
      runtime: session.runtime,
      nativeId: session.nativeId,
      cwd: session.cwd,
      retired: session.retired,
      live,
      hostTranscriptStore: {
        kind: "yuki_host_sqlite",
        table: "session_entry",
        machineScope: "host_primary",
        readAccessGranted: false,
      },
    },
    nativeLocation: {
      locationStatus: location.locationStatus,
      reason: location.reason,
      storageKind:
        path !== null ? "local_file" : defaultStorageKindOf(session.runtime),
      path,
      displayPath: path === null ? null : displayPathOf(path, home),
      verifiedAt:
        location.verifiedAt == null
          ? null
          : new Date(location.verifiedAt).toISOString(),
      verificationSource: location.verificationSource ?? "none",
      ...(location.note === undefined ? {} : { note: location.note }),
    },
  };
}

async function runLocationAnswer(
  deps: SessionLocationDeps,
  task: LocatedTask,
  {
    run: selected,
    index: selectedIndex,
    rule: selectionRule,
    note: selectionNote,
  }: Selection,
): Promise<HostToolResult> {
  const { runs, distinctSessions } = task;
  const machineId = selected.machineId ?? task.machineId ?? deps.primary.id;
  const isLocal = machineId === deps.primary.id;
  const online = isLocal || deps.machineOnline(machineId);
  const executionMachine = {
    id: machineId,
    label: deps.machineName(machineId),
    scope: isLocal ? ("local" as const) : ("ssh" as const),
    online,
  };

  const session =
    selected.sessionId === null
      ? undefined
      : deps.sessionOf(selected.sessionId);

  const runAgentId =
    session?.agentId ?? selected.agentId ?? task.assigneeAgentId ?? null;
  const selectionMeta: Record<string, unknown> = {
    rule: selectionRule,
    selectedRunId: selected.id,
    runIndex: selectedIndex,
    totalRuns: runs.length,
    distinctSessions,
    continuesRunId: selected.continuesRunId,
    lane: runLane(selected),
    agent:
      runAgentId === null
        ? null
        : {
            id: runAgentId,
            name: deps.agentOf(runAgentId)?.name ?? "a deleted agent",
          },
    runStatus: selected.status,
    ...(selected.queueReason !== null
      ? { queueReason: selected.queueReason }
      : {}),
    ...(selectionNote !== undefined ? { note: selectionNote } : {}),
  };

  const { otherRuns, omittedOtherRuns } = otherRunsOf(
    runs,
    selected.id,
    selected.sessionId,
    deps.agentOf,
  );

  const nextSteps: string[] = [];
  const different = otherRuns.find((one) => one.sameSession === false);
  if (different !== undefined) {
    nextSteps.push(
      `Pass run="${String(different.runId)}" to locate_task_session to inspect a separate run/session on this task.`,
    );
  }
  nextSteps.push(
    `Call get_task(task="#${task.meta.number}", detail="summary") for run history or detail="full" for the task timeline.`,
  );

  return jsonAnswer({
    scope: "single_task_run_location",
    task: task.meta,
    selection: selectionMeta,
    executionMachine,
    ...(await sessionMetadata(deps, executionMachine, selected, session)),
    access: ACCESS_NOTICE,
    otherRuns,
    ...(omittedOtherRuns > 0 ? { omittedOtherRuns } : {}),
    nextSteps,
  });
}

/**
 * Locate the native agent session metadata for one task run on demand.
 * Only registered for authorized global Leader turns.
 */
export function locateTaskSessionTool(
  deps: SessionLocationDeps,
  authorize: (projectId: string | null) => void,
): HostTool {
  return {
    name: "locate_task_session",
    description:
      "Locate where a specific task run's native agent session is stored (machine, runtime, " +
      "sessionId, nativeId, storageKind, and verified file path when the runtime supports one). " +
      "Global Leader only, on demand. Returns metadata only — never transcript content or file " +
      "read permissions, and never guesses paths from nativeId. Omit `run` to apply `lane` " +
      "(default executor) and `selector` (default latest_with_session).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["task"],
      properties: {
        task: {
          type: "string",
          description: "Task number (e.g. '#198' or '198') or task id.",
        },
        run: {
          type: "string",
          description:
            "Optional run id (from get_task Runs index) or 1-based run index (e.g. '2'). Omit to use lane + selector.",
        },
        lane: {
          type: "string",
          enum: [...LANES],
          description:
            "Run lane when `run` is omitted: executor (default), reviewer, or any.",
        },
        selector: {
          type: "string",
          enum: [...SELECTORS],
          description:
            "Selection rule when `run` is omitted: latest_with_session (default), latest, or active.",
        },
      },
    },
    async handler(input): Promise<HostToolResult> {
      try {
        const request = parseRequest(input);
        if ("error" in request) {
          return jsonAnswer(
            {
              scope: "single_task_run_location",
              locationStatus: "not_found" satisfies LocationStatus,
              reason: "invalid_argument",
              message: request.error,
            },
            true,
          );
        }
        const task = lookupTask(deps, request.task, authorize);
        if ("answer" in task) {
          return task.answer;
        }
        const selection = selectRun(task.runs, request);
        if (typeof selection === "string") {
          const reason =
            selection === "never_run" && deps.board.isPlan(task.meta.id)
              ? "plan_has_no_runs"
              : selection;
          return noRunAnswer(task, request, reason, deps.agentOf);
        }
        return await runLocationAnswer(deps, task, selection);
      } catch (error) {
        return jsonAnswer(
          {
            scope: "single_task_run_location",
            nativeLocation: {
              locationStatus: "unavailable" satisfies LocationStatus,
              reason: "internal_error",
              path: null,
              displayPath: null,
            },
            message: error instanceof Error ? error.message : String(error),
            access: ACCESS_NOTICE,
          },
          true,
        );
      }
    },
  };
}

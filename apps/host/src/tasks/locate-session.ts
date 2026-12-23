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
  if (runtime.startsWith("acp.")) return "unknown";
  return "id_only_opaque";
}

function expectsNativeFileLocator(runtime: string): boolean {
  return defaultStorageKindOf(runtime) === "local_file";
}

function displayPathOf(path: string, home: string | null): string {
  if (home === null || home === "") return path;
  const isWin = /^[a-zA-Z]:[/\\]|^\\\\/.test(home);
  const shown = new PathRules(isWin ? "win32" : "posix", home).display(path);
  return isWin && shown.startsWith("~\\") ? shown.replaceAll("\\", "/") : shown;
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
    lane: run.agentId === null ? "executor" : "reviewer",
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
    if (run.id === selectedId) continue;
    others.push(formatRunSummary(run, i + 1, selectedSessionId, agentOf));
  }
  if (others.length <= MAX_OTHER_RUNS)
    return { otherRuns: others, omittedOtherRuns: 0 };
  return {
    otherRuns: others.slice(-MAX_OTHER_RUNS),
    omittedOtherRuns: others.length - MAX_OTHER_RUNS,
  };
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
        for (const [key, value] of Object.entries(input)) {
          if (
            !FIELDS.has(key) ||
            typeof value !== "string" ||
            value.trim() === "" ||
            value.includes("\0")
          ) {
            return jsonAnswer(
              {
                scope: "single_task_run_location",
                locationStatus: "not_found" satisfies LocationStatus,
                reason: "invalid_argument",
                message: `Invalid argument: ${key}`,
              },
              true,
            );
          }
        }
        const taskRef = (input.task as string | undefined)?.trim() ?? "";
        if (taskRef === "") {
          return jsonAnswer(
            {
              scope: "single_task_run_location",
              locationStatus: "not_found" satisfies LocationStatus,
              reason: "invalid_argument",
              message: "Specify `task` by number (e.g. '#198') or id.",
            },
            true,
          );
        }
        const runAsked = (input.run as string | undefined)?.trim();
        const laneRaw =
          (input.lane as string | undefined)?.trim() ?? "executor";
        if (!LANES.includes(laneRaw as Lane)) {
          return jsonAnswer(
            {
              scope: "single_task_run_location",
              locationStatus: "not_found" satisfies LocationStatus,
              reason: "invalid_argument",
              message: `lane must be one of ${LANES.join(", ")}`,
            },
            true,
          );
        }
        const lane = laneRaw as Lane;
        const selectorRaw =
          (input.selector as string | undefined)?.trim() ??
          "latest_with_session";
        if (!SELECTORS.includes(selectorRaw as Selector)) {
          return jsonAnswer(
            {
              scope: "single_task_run_location",
              locationStatus: "not_found" satisfies LocationStatus,
              reason: "invalid_argument",
              message: `selector must be one of ${SELECTORS.join(", ")}`,
            },
            true,
          );
        }
        const selector = selectorRaw as Selector;

        const record = deps.board.find(taskRef);
        if (record === undefined) {
          return jsonAnswer({
            scope: "single_task_run_location",
            task: { ref: taskRef },
            nativeLocation: {
              locationStatus: "not_found" satisfies LocationStatus,
              reason: "task_not_found",
              path: null,
              displayPath: null,
            },
            access: ACCESS_NOTICE,
            nextSteps: [
              'Call list_tasks(scope="leading", view="open") or include_closed=true to find the task number.',
            ],
          });
        }
        try {
          authorize(record.projectId);
        } catch (error) {
          return jsonAnswer(
            {
              scope: "single_task_run_location",
              task: { number: record.number, id: record.id },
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
          );
        }

        const detail = deps.board.detail(record.id);
        if (detail === undefined) {
          return jsonAnswer({
            scope: "single_task_run_location",
            task: { number: record.number, id: record.id },
            nativeLocation: {
              locationStatus: "not_found" satisfies LocationStatus,
              reason: "task_not_found",
              path: null,
              displayPath: null,
            },
            access: ACCESS_NOTICE,
          });
        }

        const project =
          detail.projectId === null
            ? undefined
            : deps.projects.get(detail.projectId);
        const runs = detail.runs;
        const distinctSessions = new Set(
          runs.flatMap((r) => (r.sessionId === null ? [] : [r.sessionId])),
        ).size;
        const tempWorkspaceSessions = deps.tempSessionCount(detail.id);
        const taskMeta = {
          number: detail.number,
          id: detail.id,
          projectId: detail.projectId,
          projectName: project?.name ?? null,
          tempWorkspaceSessions,
        };

        if (runs.length === 0) {
          const isPlan = deps.board.isPlan(detail.id);
          return jsonAnswer({
            scope: "single_task_run_location",
            task: taskMeta,
            selection: {
              rule: runAsked !== undefined ? "explicit_run" : selector,
              lane,
              selectedRunId: null,
              totalRuns: 0,
              distinctSessions: 0,
            },
            nativeLocation: {
              locationStatus: "not_found" satisfies LocationStatus,
              reason: isPlan ? "plan_has_no_runs" : "never_run",
              storageKind: "unknown" satisfies StorageKind,
              path: null,
              displayPath: null,
              verifiedAt: null,
              verificationSource: "none",
            },
            access: ACCESS_NOTICE,
            otherRuns: [],
            nextSteps: isPlan
              ? [
                  `Task #${detail.number} is a plan whose subtasks run independently; call get_task(task="#${detail.number}", detail="summary") to see subtasks.`,
                ]
              : [
                  `Task #${detail.number} has never run yet; no native session exists.`,
                ],
          });
        }

        let selected: TaskRunView | undefined;
        let selectedIndex = -1;
        let selectionRule: "explicit_run" | Selector =
          runAsked !== undefined ? "explicit_run" : selector;
        let selectionNote: string | undefined;

        if (runAsked !== undefined) {
          const byId = runs.findIndex((r) => r.id === runAsked);
          const indexMatch = /^#?([1-9]\d*)$/.exec(runAsked);
          if (byId >= 0) {
            selected = runs[byId];
            selectedIndex = byId + 1;
          } else if (indexMatch !== null) {
            const idx = Number(indexMatch[1]) - 1;
            if (idx < runs.length) {
              selected = runs[idx];
              selectedIndex = idx + 1;
            }
          }
          if (selected === undefined) {
            const { otherRuns, omittedOtherRuns } = otherRunsOf(
              runs,
              null,
              null,
              deps.agentOf,
            );
            return jsonAnswer({
              scope: "single_task_run_location",
              task: taskMeta,
              selection: {
                rule: "explicit_run",
                requestedRun: runAsked,
                selectedRunId: null,
                totalRuns: runs.length,
                distinctSessions,
              },
              nativeLocation: {
                locationStatus: "not_found" satisfies LocationStatus,
                reason: "run_not_found",
                storageKind: "unknown" satisfies StorageKind,
                path: null,
                displayPath: null,
                verifiedAt: null,
                verificationSource: "none",
              },
              access: ACCESS_NOTICE,
              otherRuns,
              ...(omittedOtherRuns > 0 ? { omittedOtherRuns } : {}),
              nextSteps: [
                `Pass one of the run ids or 1-based indexes (1..${runs.length}) from otherRuns to locate_task_session.`,
              ],
            });
          }
        } else {
          const indexed = runs
            .map((run, i) => ({ run, index: i + 1 }))
            .filter(({ run }) =>
              lane === "executor"
                ? run.agentId === null
                : lane === "reviewer"
                  ? run.agentId !== null
                  : true,
            );
          if (indexed.length === 0) {
            const { otherRuns, omittedOtherRuns } = otherRunsOf(
              runs,
              null,
              null,
              deps.agentOf,
            );
            return jsonAnswer({
              scope: "single_task_run_location",
              task: taskMeta,
              selection: {
                rule: selector,
                lane,
                selectedRunId: null,
                totalRuns: runs.length,
                distinctSessions,
              },
              nativeLocation: {
                locationStatus: "not_found" satisfies LocationStatus,
                reason: "no_runs_in_lane",
                storageKind: "unknown" satisfies StorageKind,
                path: null,
                displayPath: null,
                verifiedAt: null,
                verificationSource: "none",
              },
              access: ACCESS_NOTICE,
              otherRuns,
              ...(omittedOtherRuns > 0 ? { omittedOtherRuns } : {}),
              nextSteps: [
                `Retry with lane="any" or an explicit run id from otherRuns.`,
              ],
            });
          }
          if (selector === "active") {
            const hit = [...indexed]
              .reverse()
              .find(({ run }) => isExecutingRunStatus(run.status));
            if (hit === undefined) {
              const { otherRuns, omittedOtherRuns } = otherRunsOf(
                runs,
                null,
                null,
                deps.agentOf,
              );
              return jsonAnswer({
                scope: "single_task_run_location",
                task: taskMeta,
                selection: {
                  rule: "active",
                  lane,
                  selectedRunId: null,
                  totalRuns: runs.length,
                  distinctSessions,
                },
                nativeLocation: {
                  locationStatus: "not_found" satisfies LocationStatus,
                  reason: "no_active_run",
                  storageKind: "unknown" satisfies StorageKind,
                  path: null,
                  displayPath: null,
                  verifiedAt: null,
                  verificationSource: "none",
                },
                access: ACCESS_NOTICE,
                otherRuns,
                ...(omittedOtherRuns > 0 ? { omittedOtherRuns } : {}),
                nextSteps: [
                  `No run is currently active. Call locate_task_session(task="#${detail.number}") with default selector "latest_with_session" or pass an explicit run.`,
                ],
              });
            }
            selected = hit.run;
            selectedIndex = hit.index;
          } else if (selector === "latest") {
            const last = indexed.at(-1)!;
            selected = last.run;
            selectedIndex = last.index;
          } else {
            const last = indexed.at(-1)!;
            const withSession = [...indexed]
              .reverse()
              .find(({ run }) => run.sessionId !== null);
            if (withSession !== undefined) {
              selected = withSession.run;
              selectedIndex = withSession.index;
              if (withSession.run.id !== last.run.id) {
                selectionNote = `Newest run #${last.index} (${last.run.id}, ${last.run.status}) has no session yet; selected latest run with a session (#${withSession.index}, ${withSession.run.id}).`;
              }
            } else {
              selected = last.run;
              selectedIndex = last.index;
            }
          }
        }

        const machineId =
          selected.machineId ?? project?.machineId ?? deps.primary.id;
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
          session?.agentId ??
          selected.agentId ??
          detail.assigneeAgentId ??
          null;
        const selectionMeta: Record<string, unknown> = {
          rule: selectionRule,
          selectedRunId: selected.id,
          runIndex: selectedIndex,
          totalRuns: runs.length,
          distinctSessions,
          continuesRunId: selected.continuesRunId,
          lane: selected.agentId === null ? "executor" : "reviewer",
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
        if (otherRuns.length > 0) {
          const different = otherRuns.find((one) => one.sameSession === false);
          if (different !== undefined) {
            nextSteps.push(
              `Pass run="${String(different.runId)}" to locate_task_session to inspect a separate run/session on this task.`,
            );
          }
        }
        nextSteps.push(
          `Call get_task(task="#${detail.number}", detail="summary") for run history or detail="full" for the task timeline.`,
        );

        if (selected.sessionId === null) {
          const reason =
            selected.status === "queued" || selected.status === "starting"
              ? "run_not_started"
              : "session_not_opened";
          return jsonAnswer({
            scope: "single_task_run_location",
            task: taskMeta,
            selection: selectionMeta,
            executionMachine,
            yukiSession: null,
            nativeLocation: {
              locationStatus: "not_found" satisfies LocationStatus,
              reason,
              storageKind: "unknown" satisfies StorageKind,
              path: null,
              displayPath: null,
              verifiedAt: null,
              verificationSource: "none",
            },
            access: ACCESS_NOTICE,
            otherRuns,
            ...(omittedOtherRuns > 0 ? { omittedOtherRuns } : {}),
            nextSteps,
          });
        }

        if (session === undefined) {
          return jsonAnswer({
            scope: "single_task_run_location",
            task: taskMeta,
            selection: selectionMeta,
            executionMachine,
            yukiSession: {
              sessionId: selected.sessionId,
              deleted: true,
            },
            nativeLocation: {
              locationStatus: "not_found" satisfies LocationStatus,
              reason: "session_record_deleted",
              storageKind: "unknown" satisfies StorageKind,
              path: null,
              displayPath: null,
              verifiedAt: null,
              verificationSource: "none",
            },
            access: ACCESS_NOTICE,
            otherRuns,
            ...(omittedOtherRuns > 0 ? { omittedOtherRuns } : {}),
            nextSteps,
          });
        }

        const expectsFile = expectsNativeFileLocator(session.runtime);
        const home = deps.machineHome(machineId);
        const persistedPath = session.nativeSessionFile ?? null;
        const persistedAt = session.nativeFileVerifiedAt ?? null;
        const isoOf = (at: number | null): string | null =>
          at === null ? null : new Date(at).toISOString();

        let locationStatus: LocationStatus;
        let reason: string;
        let path: string | null = null;
        let verifiedAt: number | null = null;
        let verificationSource:
          | "live_native_session_file"
          | "persisted_from_live"
          | "none" = "none";
        let live = false;
        let locationNote: string | undefined;

        if (session.nativeId === null) {
          locationStatus = "not_found";
          reason = "native_id_unassigned";
        } else {
          const probe = online
            ? await deps.probeNativeFile(session.id)
            : ({ kind: "not_live" } as const);
          if (probe.kind === "verified") {
            live = true;
            locationStatus = "verified_file";
            reason = "verified_live";
            path = probe.path;
            verifiedAt = probe.verifiedAt;
            verificationSource = "live_native_session_file";
          } else if (probe.kind === "unsupported") {
            live = true;
            locationStatus = "id_only";
            reason = expectsFile
              ? "runtime_version_no_file_locator"
              : "runtime_no_file_locator";
            locationNote = `Runtime "${session.runtime}" does not expose a verifiable native session file path via OAR for this session. Path is intentionally omitted rather than guessed from nativeId.`;
          } else if (probe.kind === "missing") {
            live = true;
            if (persistedPath !== null) {
              locationStatus = "cached_unverified";
              reason = "live_file_unconfirmed";
              path = persistedPath;
              verifiedAt = persistedAt;
              verificationSource = "persisted_from_live";
            } else {
              locationStatus = "not_found";
              reason = "native_file_not_written_yet";
            }
          } else if (probe.kind === "failed") {
            live = true;
            locationStatus = "unavailable";
            reason = "live_probe_failed";
            if (persistedPath !== null) {
              path = persistedPath;
              verifiedAt = persistedAt;
              verificationSource = "persisted_from_live";
            }
            locationNote =
              "Live probe did not complete; returning host-side metadata without restarting the runtime.";
          } else {
            // Session process is not currently live (never wake/restart the CLI just to locate).
            if (!online) {
              locationStatus = "unavailable";
              reason = "machine_offline";
              if (persistedPath !== null) {
                path = persistedPath;
                verifiedAt = persistedAt;
                verificationSource = "persisted_from_live";
              }
              locationNote =
                expectsFile || persistedPath !== null
                  ? "Execution machine is offline; cannot verify files on disk. Host-stored metadata is shown."
                  : `Execution machine is offline, and runtime "${session.runtime}" does not expose a verifiable native session file path via OAR. Path is intentionally omitted rather than guessed from nativeId.`;
            } else if (persistedPath !== null) {
              locationStatus = "cached_unverified";
              reason = "session_not_live";
              path = persistedPath;
              verifiedAt = persistedAt;
              verificationSource = "persisted_from_live";
              locationNote =
                "Session process is not currently live; showing the last runtime-verified path without restarting the CLI.";
            } else if (!expectsFile) {
              locationStatus = "id_only";
              reason = "runtime_no_file_locator";
              locationNote = `Runtime "${session.runtime}" does not expose a verifiable native session file path via OAR. Path is intentionally omitted rather than guessed from nativeId.`;
            } else {
              locationStatus = "unavailable";
              reason = "session_not_live_and_unpersisted";
              locationNote =
                "Session process is not live and no native file path was persisted while it ran; the host will not wake the CLI solely to locate it.";
            }
          }
        }

        const storageKind: StorageKind =
          path !== null ? "local_file" : defaultStorageKindOf(session.runtime);

        return jsonAnswer({
          scope: "single_task_run_location",
          task: taskMeta,
          selection: selectionMeta,
          executionMachine,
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
            locationStatus,
            reason,
            storageKind,
            path,
            displayPath: path === null ? null : displayPathOf(path, home),
            verifiedAt: isoOf(verifiedAt),
            verificationSource,
            ...(locationNote === undefined ? {} : { note: locationNote }),
          },
          access: ACCESS_NOTICE,
          otherRuns,
          ...(omittedOtherRuns > 0 ? { omittedOtherRuns } : {}),
          nextSteps,
        });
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

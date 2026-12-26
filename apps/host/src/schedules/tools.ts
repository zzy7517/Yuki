/*
 * Agent MCP tools for autonomous schedule management (`yuki` MCP server):
 * - `list_schedules`: read-only list in authorized scope, or single-schedule detail (`id`)
 *   with full prompt, creator provenance, next 5 upcoming runs, and recent run history.
 * - `manage_schedule`: `action: "create" | "update" | "pause" | "resume" | "delete"` directly
 *   backed by `HostSchedules` (100% reusing local/SSH scheduling, SQLite store, Inbox, and UI).
 *
 * Guardrails:
 * - Scheduled runs never mount `yuki` MCP tools (structural anti-self-reproduction).
 * - Agent create / cron update / resume enforce >= 5-minute cadence (`minCronIntervalMinutes`).
 * - Quotas: <= 10 active/project, <= 30 active/host, <= 50 non-completed/host; duplicate guard.
 * - Project chats are locked to their bound project; Global Leader / free chats must name an
 *   active code project (never `agent_home` or archived).
 */
import type { HostTool, HostToolResult } from "@botiverse/oar/mcp";
import {
  isAgentRuntime,
  isThinkingLevel,
  minCronIntervalMinutes,
  previewNextCronRuns,
  SCHEDULE_ISOLATIONS,
  SCHEDULE_STATUSES,
  validateCronExpression,
  validateScheduleTimezone,
  type ScheduleIsolation,
  type ScheduleStatus,
  type ScheduleUpdateInput,
  type ScheduleView,
} from "@yuki/client-contracts";
import type { Agents } from "../agents";
import type { ConversationRecord } from "../conversations/store";
import { effectiveDirectoriesOf, type ProjectRecord } from "../projects";
import { resolveCodeProject } from "../tasks/discovery";
import type { HostSchedules } from "./index";

export const AGENT_MIN_SCHEDULE_INTERVAL_MINUTES = 5;
export const AGENT_MAX_ACTIVE_SCHEDULES_PER_PROJECT = 10;
export const AGENT_MAX_ACTIVE_SCHEDULES_TOTAL = 30;
export const AGENT_MAX_NON_COMPLETED_SCHEDULES_TOTAL = 50;
export const AGENT_MAX_SCHEDULE_NAME_CHARS = 120;
export const AGENT_MAX_SCHEDULE_PROMPT_CHARS = 32_768;
export const AGENT_MAX_SCHEDULE_MAX_RUNS = 10_000;

const MANAGE_ACTIONS = [
  "create",
  "update",
  "pause",
  "resume",
  "delete",
] as const;
type ManageAction = (typeof MANAGE_ACTIONS)[number];

export const SCHEDULE_TOOLS_INSTRUCTIONS =
  "Recurring automations (`list_schedules`, `manage_schedule`): schedules run a self-contained " +
  "prompt in an isolated headless session on a 5-field Cron cadence (local or SSH) and deliver " +
  "results to the user's Inbox (never the task board). Only create, update, pause, resume, or " +
  "delete schedules when asked; minimum cadence is 5 minutes. Always report the name, id, " +
  "project, cron, timezone, next run time, and that the user can manage it in Yuki's Schedules page.";

export interface ScheduleGuardrailLimits {
  readonly minIntervalMinutes?: number | undefined;
  readonly maxActivePerProject?: number | undefined;
  readonly maxActiveTotal?: number | undefined;
  readonly maxNonCompletedTotal?: number | undefined;
}

export interface ScheduleToolsDeps {
  readonly schedules: Pick<
    HostSchedules,
    | "listViews"
    | "getView"
    | "createSchedule"
    | "updateSchedule"
    | "pauseSchedule"
    | "resumeSchedule"
    | "deleteSchedule"
    | "listRuns"
  >;
  readonly projects: {
    get(id: string): ProjectRecord | undefined;
    list(): ProjectRecord[];
  };
  readonly agents: Pick<Agents, "get" | "list">;
  readonly runtimeOnly?: ((id: string) => boolean) | undefined;
  readonly primaryId: string;
  readonly machineName: (machineId: string | null | undefined) => string;
  readonly machineOnline?: ((machineId: string) => boolean) | undefined;
  readonly now?: (() => number) | undefined;
  readonly limits?: ScheduleGuardrailLimits | undefined;
}

export interface ScheduleToolContext {
  readonly agentId: string;
  readonly place: () => {
    conversation: ConversationRecord | undefined;
    project: ProjectRecord | undefined;
  };
  readonly isGeneralChat: () => boolean;
  readonly ledProjects: () => ProjectRecord[] | undefined;
}

const failure = (error: unknown): HostToolResult => ({
  content: [
    {
      type: "text",
      text: error instanceof Error ? error.message : String(error),
    },
  ],
  isError: true,
});

function str(
  input: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const v = input[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new Error(`${key} must be a string`);
  return v;
}

function nullableStr(
  input: Readonly<Record<string, unknown>>,
  key: string,
): string | null | undefined {
  const v = input[key];
  if (v === undefined || v === null) return v;
  if (typeof v !== "string") throw new Error(`${key} must be a string or null`);
  return v;
}

function bool(
  input: Readonly<Record<string, unknown>>,
  key: string,
): boolean | undefined {
  const v = input[key];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw new Error(`${key} must be a boolean`);
  return v;
}

function parseMaxRuns(
  input: Readonly<Record<string, unknown>>,
): number | null | undefined {
  const v = input.max_runs;
  if (v === undefined || v === null) return v;
  if (
    typeof v !== "number" ||
    !Number.isInteger(v) ||
    v < 1 ||
    v > AGENT_MAX_SCHEDULE_MAX_RUNS
  ) {
    throw new Error(
      `max_runs must be an integer between 1 and ${AGENT_MAX_SCHEDULE_MAX_RUNS}, or null`,
    );
  }
  return v;
}

function parseBoundedText(
  raw: string,
  label: string,
  maxChars: number,
): string {
  const trimmed = raw.trim();
  if (trimmed === "") throw new Error(`${label} is required`);
  if (trimmed.length > maxChars) {
    throw new Error(`${label} must be at most ${maxChars} characters`);
  }
  return trimmed;
}

function parseIsolation(raw: string): ScheduleIsolation {
  if (raw !== "local" && raw !== "worktree") {
    throw new Error("isolation must be 'local' or 'worktree'");
  }
  return raw;
}

function parseThinking(raw: string | null): string | null {
  const normalized = raw === null || raw.trim() === "" ? null : raw.trim();
  if (normalized !== null && !isThinkingLevel(normalized)) {
    throw new Error(`Invalid thinking_level "${normalized}"`);
  }
  return normalized;
}

function hostTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && validateScheduleTimezone(tz) === null) return tz;
  } catch {
    // Fall back to UTC.
  }
  return "UTC";
}

function formatTime(ms: number, timezone: string): string {
  const iso = new Date(ms).toISOString();
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(ms);
    const part = (type: string) =>
      parts.find((entry) => entry.type === type)?.value ?? "";
    const hh = part("hour") === "24" ? "00" : part("hour");
    return `${part("year")}-${part("month")}-${part("day")} ${hh}:${part("minute")} ${timezone} (${iso})`;
  } catch {
    return iso;
  }
}

function clip(text: string, maxChars: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= maxChars
    ? single
    : `${single.slice(0, maxChars - 1)}…`;
}

export function sessionScheduleTools(
  deps: ScheduleToolsDeps,
  ctx: ScheduleToolContext,
): HostTool[] {
  const now = deps.now ?? Date.now;
  const minInterval =
    deps.limits?.minIntervalMinutes ?? AGENT_MIN_SCHEDULE_INTERVAL_MINUTES;
  const maxActivePerProject =
    deps.limits?.maxActivePerProject ?? AGENT_MAX_ACTIVE_SCHEDULES_PER_PROJECT;
  const maxActiveTotal =
    deps.limits?.maxActiveTotal ?? AGENT_MAX_ACTIVE_SCHEDULES_TOTAL;
  const maxNonCompletedTotal =
    deps.limits?.maxNonCompletedTotal ??
    AGENT_MAX_NON_COMPLETED_SCHEDULES_TOTAL;

  const projectName = (id: string): string => deps.projects.get(id)?.name ?? id;

  const executorLabel = (s: ScheduleView): string => {
    const agent = s.agentId !== null ? deps.agents.get(s.agentId) : undefined;
    if (!agent) return s.runtimeId ?? "default";
    return deps.runtimeOnly?.(agent.id) === true
      ? `runtime ${s.runtimeId ?? agent.runtime}`
      : `${agent.name} (${agent.runtime})`;
  };

  const creatorLabel = (s: ScheduleView): string => {
    if (s.createdByKind !== "agent") return "user";
    const name =
      s.createdByAgentId != null
        ? deps.agents.get(s.createdByAgentId)?.name
        : undefined;
    return name ? `agent:${name}` : "agent";
  };

  const currentScope = () => {
    const at = ctx.place();
    const led = ctx.ledProjects();
    if (!ctx.isGeneralChat()) {
      const bound = at.project;
      if (!bound || bound.kind === "agent_home") {
        throw new Error(
          "this chat is not bound to an active code project; pass a project from list_projects",
        );
      }
      if (bound.archived) {
        throw new Error(
          `project "${bound.name}" is archived; restore it before managing schedules`,
        );
      }
      return { bound, led, conversation: at.conversation };
    }
    return { bound: undefined, led, conversation: at.conversation };
  };

  const inScope = (
    s: ScheduleView,
    scope: ReturnType<typeof currentScope>,
  ): boolean => {
    const project = deps.projects.get(s.projectId);
    if (!project || project.kind === "agent_home" || project.archived) {
      return false;
    }
    if (scope.bound) return s.projectId === scope.bound.id;
    return !scope.led || scope.led.some((one) => one.id === s.projectId);
  };

  const requireSchedule = (id: string): ScheduleView => {
    const scope = currentScope();
    const trimmed = id.trim();
    if (trimmed === "") throw new Error("id is required");
    const schedule = deps.schedules.getView(trimmed);
    const project = schedule
      ? deps.projects.get(schedule.projectId)
      : undefined;
    if (!schedule || !project || project.kind === "agent_home") {
      throw new Error(`Schedule '${trimmed}' not found`);
    }
    if (project.archived) {
      throw new Error(
        `Project "${project.name}" is archived; unarchive it before managing its schedules`,
      );
    }
    if (scope.bound && schedule.projectId !== scope.bound.id) {
      throw new Error(
        `Schedule '${trimmed}' belongs to project "${project.name}". In this project chat you can only manage schedules for "${scope.bound.name}".`,
      );
    }
    if (scope.led && !scope.led.some((one) => one.id === schedule.projectId)) {
      throw new Error(
        "Outside the active code projects you manage in this turn",
      );
    }
    return schedule;
  };

  const resolveProject = (
    asked: string | undefined,
    scope: ReturnType<typeof currentScope>,
  ): ProjectRecord => {
    const wanted = asked?.trim() ?? "";
    if (scope.bound) {
      if (wanted === "") return scope.bound;
      const resolved = resolveCodeProject(
        deps.projects,
        wanted,
        deps.machineName,
      );
      if (resolved.id !== scope.bound.id) {
        throw new Error(
          `In this project chat you can only manage schedules for "${scope.bound.name}", not "${resolved.name}".`,
        );
      }
      return scope.bound;
    }
    if (wanted === "") {
      throw new Error(
        "this chat is not bound to a project; call list_projects and pass `project` (never guess).",
      );
    }
    const resolved = resolveCodeProject(
      deps.projects,
      wanted,
      deps.machineName,
    );
    if (scope.led && !scope.led.some((one) => one.id === resolved.id)) {
      throw new Error(
        "Outside the active code projects you manage in this turn",
      );
    }
    return resolved;
  };

  const resolveDirectory = (
    project: ProjectRecord,
    asked: string | undefined,
  ) => {
    const dirs = effectiveDirectoriesOf(project);
    const wanted = asked?.trim() ?? "";
    const chosen =
      wanted === ""
        ? project.mode === "git"
          ? dirs[0]
          : (project.primary ?? dirs[0])
        : dirs.find((dir) => dir.id === wanted || dir.path === wanted);
    if (!chosen) {
      throw new Error(
        wanted === ""
          ? `Project "${project.name}" has no bound working directory`
          : `Directory "${wanted}" does not belong to project "${project.name}". Available: ${dirs.map((d) => `${d.path} (${d.id})`).join(", ")}`,
      );
    }
    return chosen;
  };

  const resolveAgent = (asked: string, targetMachineId: string): string => {
    const wanted = asked.trim();
    const regular = deps.agents.list().filter((a) => a.systemRole === null);
    let found = regular.find((a) => a.id === wanted);
    if (!found) {
      const lower = wanted.toLowerCase();
      const matches = regular.filter(
        (a) =>
          deps.runtimeOnly?.(a.id) !== true && a.name.toLowerCase() === lower,
      );
      if (matches.length > 1) {
        throw new Error(
          `Agent "${wanted}" is ambiguous; pass its id: ${matches.map((a) => `${a.name} (${a.id})`).join(", ")}`,
        );
      }
      found = matches[0];
    }
    if (!found) {
      throw new Error(
        `No regular agent matches "${wanted}"; call list_agents first.`,
      );
    }
    const agentMachine = found.machineId ?? deps.primaryId;
    if (agentMachine !== targetMachineId) {
      throw new Error(
        `Agent "${found.name}" runs on ${deps.machineName(agentMachine)}, not ${deps.machineName(targetMachineId)}.`,
      );
    }
    return found.id;
  };

  const enforceCadence = (cron: string, timezone: string): void => {
    const expr = cron.trim();
    if (expr === "" || expr.length > 256) {
      throw new Error("cron must be a non-empty 5-field expression");
    }
    const cronErr = validateCronExpression(expr);
    if (cronErr !== null) throw new Error(cronErr);
    const tzErr = validateScheduleTimezone(timezone);
    if (tzErr !== null) throw new Error(tzErr);
    const minGap = minCronIntervalMinutes(expr);
    if (minGap === null) {
      throw new Error(`Cron expression '${expr}' never matches any date`);
    }
    if (minGap < minInterval) {
      throw new Error(
        `Cron '${expr}' fires every ${minGap} min, below the ${minInterval}-minute minimum for agent-managed schedules.`,
      );
    }
    if (previewNextCronRuns(expr, timezone, now(), 1).length === 0) {
      throw new Error(
        `Cron '${expr}' has no upcoming runs in timezone '${timezone}'`,
      );
    }
  };

  const enforceQuotas = (opts: {
    projectId: string;
    becomingActive: boolean;
    creatingNew: boolean;
    excludeId?: string;
  }): void => {
    const others = deps.schedules
      .listViews()
      .filter((s) => s.id !== opts.excludeId);
    if (opts.creatingNew) {
      const nonCompleted = others.filter(
        (s) => s.status !== "completed",
      ).length;
      if (nonCompleted >= maxNonCompletedTotal) {
        throw new Error(
          `Schedule limit reached: ${nonCompleted} non-completed schedules (limit ${maxNonCompletedTotal}).`,
        );
      }
    }
    if (!opts.becomingActive) return;
    const activeTotal = others.filter((s) => s.status === "active").length;
    if (activeTotal >= maxActiveTotal) {
      throw new Error(
        `Active schedule limit reached: ${activeTotal} active on host (limit ${maxActiveTotal}).`,
      );
    }
    const activeInProject = others.filter(
      (s) => s.status === "active" && s.projectId === opts.projectId,
    ).length;
    if (activeInProject >= maxActivePerProject) {
      throw new Error(
        `Active schedule limit reached for project "${projectName(opts.projectId)}": ${activeInProject} active (limit ${maxActivePerProject}).`,
      );
    }
  };

  const enforceNotDuplicate = (opts: {
    projectId: string;
    directoryId: string;
    cron: string;
    name: string;
    prompt: string;
    allowDuplicate: boolean;
  }): void => {
    if (opts.allowDuplicate) return;
    const normCron = opts.cron.trim().replace(/\s+/g, " ");
    const normName = opts.name.trim().toLowerCase();
    const normPrompt = opts.prompt.trim();
    const hit = deps.schedules
      .listViews()
      .find(
        (s) =>
          s.status !== "completed" &&
          s.projectId === opts.projectId &&
          s.directoryId === opts.directoryId &&
          s.cron.trim().replace(/\s+/g, " ") === normCron &&
          (s.name.trim().toLowerCase() === normName ||
            s.prompt.trim() === normPrompt),
      );
    if (hit) {
      throw new Error(
        `A non-completed schedule with the same cadence already exists: "${hit.name || hit.id}" (id: ${hit.id}, status: ${hit.status}). Use manage_schedule action "update", or pass allow_duplicate: true.`,
      );
    }
  };

  const formatSummary = (s: ScheduleView, previewCount = 3): string => {
    const isRemote = s.machineId !== deps.primaryId;
    const hostPart = isRemote
      ? `${deps.machineName(s.machineId)} (${s.remoteSyncedAt !== null ? "synced to SSH" : "pending SSH sync"})`
      : deps.machineName(s.machineId);
    const lines = [
      `Schedule: ${s.name || "(unnamed)"} (id: ${s.id})`,
      `Status: ${s.status} | Created by: ${creatorLabel(s)}`,
      `Project: ${projectName(s.projectId)} (${s.cwd}) on ${hostPart}`,
      `Executor: ${executorLabel(s)}${s.model ? ` | Model: ${s.model}` : ""}${s.thinkingLevel ? ` | Thinking: ${s.thinkingLevel}` : ""}`,
      `Cadence: ${s.cron} (${s.timezone}) | Isolation: ${s.isolation} | Archive: ${s.archiveOnFinish ? "yes" : "no"} | Runs: ${s.runCount}/${s.maxRuns === null ? "∞" : String(s.maxRuns)}`,
    ];
    if (s.status === "active") {
      const upcoming = previewNextCronRuns(
        s.cron,
        s.timezone,
        now(),
        previewCount,
      );
      if (upcoming.length > 0) {
        lines.push(
          `Upcoming runs:\n${upcoming.map((ts) => `  - ${formatTime(ts, s.timezone)}`).join("\n")}`,
        );
      }
    }
    if (s.lastRunAt !== null) {
      lines.push(
        `Last run: ${formatTime(s.lastRunAt, s.timezone)} (${s.lastRunStatus ?? "unknown"})`,
      );
    }
    if (s.lastError !== null) lines.push(`Last error: ${s.lastError}`);
    if (isRemote && s.remoteSyncedAt === null) {
      const online = deps.machineOnline?.(s.machineId) ?? false;
      lines.push(
        online
          ? "Note: SSH sync pending."
          : `Note: SSH host "${deps.machineName(s.machineId)}" is currently offline; saved locally and will sync automatically on reconnect.`,
      );
    }
    return lines.join("\n");
  };

  const listSchedulesTool: HostTool = {
    name: "list_schedules",
    description:
      "List recurring schedules in your authorized scope, or pass `id` to inspect one schedule " +
      "(full prompt, creator provenance, next 5 upcoming runs, and recent runs). Completed " +
      'schedules are hidden unless `include_completed` is true or `status` is "completed".',
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Inspect one schedule by id." },
        project: {
          type: "string",
          description: "Filter by project (name, name@host, path, or id).",
        },
        status: { type: "string", enum: [...SCHEDULE_STATUSES] },
        query: {
          type: "string",
          description: "Substring match on name/prompt.",
        },
        include_completed: { type: "boolean" },
        runs_limit: {
          type: "integer",
          description: "Recent runs to return with `id` (1..20, default 5).",
        },
      },
      additionalProperties: false,
    },
    handler(input) {
      try {
        const id = str(input, "id")?.trim();
        if (id) {
          const schedule = requireSchedule(id);
          const rawLimit = input.runs_limit;
          const limit =
            rawLimit === undefined
              ? 5
              : typeof rawLimit === "number" &&
                  Number.isInteger(rawLimit) &&
                  rawLimit >= 1 &&
                  rawLimit <= 20
                ? rawLimit
                : (() => {
                    throw new Error("runs_limit must be an integer 1..20");
                  })();
          const runs = deps.schedules.listRuns(schedule.id, limit);
          const runsBlock =
            runs.length === 0
              ? "Recent runs: none yet."
              : `Recent runs (${runs.length}):\n${runs
                  .map(
                    (r) =>
                      `  - [${r.status}, ${r.trigger}] ${formatTime(r.startedAt, schedule.timezone)}${r.conversationId ? `, chat: ${r.conversationId}` : ""} — ${r.error !== null ? `error: ${clip(r.error, 140)}` : r.output !== null ? clip(r.output, 140) : "(no output)"}`,
                  )
                  .join("\n")}`;
          return [
            formatSummary(schedule, 5),
            `Prompt:\n${schedule.prompt}`,
            runsBlock,
          ].join("\n\n");
        }

        const scope = currentScope();
        const askedProject = str(input, "project")?.trim();
        const filterProject = askedProject
          ? resolveProject(askedProject, scope)
          : undefined;
        const status = str(input, "status")?.trim();
        if (
          status &&
          !(SCHEDULE_STATUSES as readonly string[]).includes(status)
        ) {
          throw new Error(`status must be ${SCHEDULE_STATUSES.join(", ")}`);
        }
        const wantedStatus = status ? (status as ScheduleStatus) : undefined;
        const includeCompleted =
          bool(input, "include_completed") === true ||
          wantedStatus === "completed";
        const query = (str(input, "query") ?? "").trim().toLowerCase();

        const rows = deps.schedules.listViews().filter((s) => {
          if (!inScope(s, scope)) return false;
          if (filterProject && s.projectId !== filterProject.id) return false;
          if (!includeCompleted && s.status === "completed") return false;
          if (wantedStatus && s.status !== wantedStatus) return false;
          if (
            query &&
            !s.name.toLowerCase().includes(query) &&
            !s.prompt.toLowerCase().includes(query)
          ) {
            return false;
          }
          return true;
        });
        if (rows.length === 0) return "No matching schedules found.";
        return `${rows.length} schedule${rows.length === 1 ? "" : "s"}:\n${rows
          .map(
            (s) =>
              `- ${s.name || "(unnamed)"} (id: ${s.id}) [${s.status}] — project: ${projectName(s.projectId)}, executor: ${executorLabel(s)}, cron: ${s.cron} (${s.timezone}), by: ${creatorLabel(s)} — "${clip(s.prompt, 80)}"`,
          )
          .join("\n")}`;
      } catch (error) {
        return failure(error);
      }
    },
  };

  const manageScheduleTool: HostTool = {
    name: "manage_schedule",
    description:
      "Create, update, pause, resume, or delete a recurring automated schedule on Yuki's " +
      "unified local/SSH scheduler. Call only when the user asks. For `create`: pass `name`, " +
      "`prompt` (self-contained), `cron` (5-field, >= 5m cadence), and `project` (required " +
      "outside a project chat). For `update` / `pause` / `resume` / `delete`: pass `id`.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [...MANAGE_ACTIONS],
          description: "create, update, pause, resume, or delete.",
        },
        id: {
          type: "string",
          description: "Schedule id (required for update/pause/resume/delete).",
        },
        name: { type: "string", description: "Short title (1..120 chars)." },
        prompt: {
          type: "string",
          description:
            "Self-contained prompt run on each fire (1..32768 chars).",
        },
        cron: {
          type: "string",
          description: "5-field Cron expression (>= 5-minute cadence).",
        },
        timezone: {
          type: "string",
          description:
            "IANA timezone (defaults to host local timezone on create).",
        },
        project: {
          type: "string",
          description: "Active code project by name, name@host, path, or id.",
        },
        directory: {
          type: "string",
          description: "Directory id or path for multi-directory projects.",
        },
        agent: {
          type: ["string", "null"],
          description: "Named agent (name or id) on target machine, or null.",
        },
        runtime: {
          type: ["string", "null"],
          description: "Runtime id from list_host_runtimes, or null.",
        },
        model: { type: ["string", "null"], description: "Model id, or null." },
        thinking_level: {
          type: ["string", "null"],
          description: "low, medium, high, xhigh, or null.",
        },
        isolation: { type: "string", enum: [...SCHEDULE_ISOLATIONS] },
        archive_on_finish: { type: "boolean" },
        max_runs: {
          type: ["integer", "null"],
          description: "1..10000 (1 for one-off), or null for unlimited.",
        },
        paused: {
          type: "boolean",
          description: "Create initially paused (create only, default false).",
        },
        allow_duplicate: {
          type: "boolean",
          description: "Bypass duplicate guard (create only, default false).",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async handler(input) {
      try {
        const rawAction = str(input, "action");
        if (
          !rawAction ||
          !(MANAGE_ACTIONS as readonly string[]).includes(rawAction)
        ) {
          throw new Error(`action must be one of ${MANAGE_ACTIONS.join(", ")}`);
        }
        const action = rawAction as ManageAction;

        if (action === "pause") {
          const current = requireSchedule(str(input, "id") ?? "");
          return `Paused schedule.\n\n${formatSummary(await deps.schedules.pauseSchedule(current.id))}`;
        }

        if (action === "resume") {
          const current = requireSchedule(str(input, "id") ?? "");
          if (current.status === "paused") {
            enforceCadence(current.cron, current.timezone);
            enforceQuotas({
              projectId: current.projectId,
              becomingActive: true,
              creatingNew: false,
              excludeId: current.id,
            });
          }
          return `Resumed schedule.\n\n${formatSummary(await deps.schedules.resumeSchedule(current.id))}`;
        }

        if (action === "delete") {
          const current = requireSchedule(str(input, "id") ?? "");
          const deleted = await deps.schedules.deleteSchedule(current.id);
          if (!deleted) {
            throw new Error(`Schedule '${current.id}' was already deleted.`);
          }
          const offlineNote =
            current.machineId !== deps.primaryId &&
            !(deps.machineOnline?.(current.machineId) ?? true)
              ? ` Note: SSH host "${deps.machineName(current.machineId)}" is offline; it will be removed there on reconnect.`
              : "";
          return `Deleted schedule "${current.name || current.id}" (id: ${current.id}) in project "${projectName(current.projectId)}".${offlineNote}`;
        }

        if (action === "create") {
          const scope = currentScope();
          const name = parseBoundedText(
            str(input, "name") ?? "",
            "name",
            AGENT_MAX_SCHEDULE_NAME_CHARS,
          );
          const prompt = parseBoundedText(
            str(input, "prompt") ?? "",
            "prompt",
            AGENT_MAX_SCHEDULE_PROMPT_CHARS,
          );
          const cron = (str(input, "cron") ?? "").trim();
          const timezone = (
            str(input, "timezone")?.trim() || hostTimezone()
          ).trim();
          enforceCadence(cron, timezone);

          const project = resolveProject(str(input, "project"), scope);
          const directory = resolveDirectory(project, str(input, "directory"));
          const targetMachine = directory.machineId;

          const askedAgent = nullableStr(input, "agent")?.trim() ?? "";
          const askedRuntime = nullableStr(input, "runtime")?.trim() ?? "";
          if (askedAgent && askedRuntime) {
            throw new Error("Pass either `agent` or `runtime`, not both.");
          }
          let agentId: string | null = null;
          let runtimeId: string | null = null;
          if (askedAgent) {
            agentId = resolveAgent(askedAgent, targetMachine);
          } else if (askedRuntime) {
            if (!isAgentRuntime(askedRuntime)) {
              throw new Error(`Unknown runtime "${askedRuntime}"`);
            }
            runtimeId = askedRuntime;
          } else {
            const self = deps.agents.get(ctx.agentId);
            if (
              self &&
              self.systemRole === null &&
              (self.machineId ?? deps.primaryId) === targetMachine
            ) {
              agentId = self.id;
            }
          }

          const rawIsolation = str(input, "isolation");
          const paused = bool(input, "paused") === true;
          enforceQuotas({
            projectId: project.id,
            becomingActive: !paused,
            creatingNew: true,
          });
          enforceNotDuplicate({
            projectId: project.id,
            directoryId: directory.id,
            cron,
            name,
            prompt,
            allowDuplicate: bool(input, "allow_duplicate") === true,
          });

          const created = await deps.schedules.createSchedule({
            name,
            prompt,
            projectId: project.id,
            directoryId: directory.id,
            agentId,
            runtimeId,
            model: nullableStr(input, "model")?.trim() || null,
            thinkingLevel: parseThinking(
              nullableStr(input, "thinking_level") ?? null,
            ),
            cron,
            timezone,
            isolation: rawIsolation ? parseIsolation(rawIsolation) : "local",
            archiveOnFinish: bool(input, "archive_on_finish") ?? true,
            maxRuns: parseMaxRuns(input) ?? null,
            initialStatus: paused ? "paused" : "active",
            createdByKind: "agent",
            createdByAgentId: ctx.agentId,
            createdByConversationId: scope.conversation?.id ?? null,
          });
          return `Created schedule.\n\n${formatSummary(created)}`;
        }

        // action === "update"
        const current = requireSchedule(str(input, "id") ?? "");
        const scope = currentScope();
        const patch: ScheduleUpdateInput = { id: current.id };
        let changed = false;

        const nextName = str(input, "name");
        if (nextName !== undefined) {
          patch.name = parseBoundedText(
            nextName,
            "name",
            AGENT_MAX_SCHEDULE_NAME_CHARS,
          );
          changed = true;
        }
        const nextPrompt = str(input, "prompt");
        if (nextPrompt !== undefined) {
          patch.prompt = parseBoundedText(
            nextPrompt,
            "prompt",
            AGENT_MAX_SCHEDULE_PROMPT_CHARS,
          );
          changed = true;
        }

        let targetProjectId = current.projectId;
        let targetMachineId = current.machineId;
        const askedProject = str(input, "project");
        const askedDir = str(input, "directory");
        if (askedProject !== undefined || askedDir !== undefined) {
          const project =
            askedProject !== undefined
              ? resolveProject(askedProject, scope)
              : deps.projects.get(current.projectId)!;
          const directory =
            askedDir !== undefined
              ? resolveDirectory(project, askedDir)
              : project.id === current.projectId
                ? (effectiveDirectoriesOf(project).find(
                    (d) => d.id === current.directoryId,
                  ) ?? resolveDirectory(project, undefined))
                : resolveDirectory(project, undefined);
          patch.projectId = project.id;
          patch.directoryId = directory.id;
          targetProjectId = project.id;
          targetMachineId = directory.machineId;
          changed = true;
        }

        const nextCron = str(input, "cron");
        const nextTz = str(input, "timezone");
        const effectiveCron =
          nextCron !== undefined ? nextCron.trim() : current.cron;
        const effectiveTz =
          nextTz !== undefined ? nextTz.trim() : current.timezone;
        if (nextCron !== undefined) {
          enforceCadence(effectiveCron, effectiveTz);
          patch.cron = effectiveCron;
          changed = true;
        }
        if (nextTz !== undefined) {
          const tzErr = validateScheduleTimezone(effectiveTz);
          if (tzErr !== null) throw new Error(tzErr);
          if (
            previewNextCronRuns(effectiveCron, effectiveTz, now(), 1).length ===
            0
          ) {
            throw new Error(
              `Cron '${effectiveCron}' has no upcoming runs in timezone '${effectiveTz}'`,
            );
          }
          patch.timezone = effectiveTz;
          changed = true;
        }

        const rawAgent = nullableStr(input, "agent");
        const rawRuntime = nullableStr(input, "runtime");
        const hasAgent = typeof rawAgent === "string" && rawAgent.trim() !== "";
        const hasRuntime =
          typeof rawRuntime === "string" && rawRuntime.trim() !== "";
        if (hasAgent && hasRuntime) {
          throw new Error("Pass either `agent` or `runtime`, not both.");
        }
        if (rawAgent !== undefined) {
          patch.agentId = hasAgent
            ? resolveAgent(rawAgent, targetMachineId)
            : null;
          if (hasAgent && rawRuntime === undefined) patch.runtimeId = null;
          changed = true;
        }
        if (rawRuntime !== undefined) {
          if (hasRuntime) {
            const rt = rawRuntime.trim();
            if (!isAgentRuntime(rt)) throw new Error(`Unknown runtime "${rt}"`);
            patch.runtimeId = rt;
            if (rawAgent === undefined) patch.agentId = null;
          } else {
            patch.runtimeId = null;
          }
          changed = true;
        }

        const rawModel = nullableStr(input, "model");
        if (rawModel !== undefined) {
          patch.model =
            rawModel === null || rawModel.trim() === ""
              ? null
              : rawModel.trim();
          changed = true;
        }
        const rawThinking = nullableStr(input, "thinking_level");
        if (rawThinking !== undefined) {
          patch.thinkingLevel = parseThinking(rawThinking);
          changed = true;
        }
        const rawIsolation = str(input, "isolation");
        if (rawIsolation !== undefined) {
          patch.isolation = parseIsolation(rawIsolation);
          changed = true;
        }
        const rawArchive = bool(input, "archive_on_finish");
        if (rawArchive !== undefined) {
          patch.archiveOnFinish = rawArchive;
          changed = true;
        }

        const rawMaxRuns = parseMaxRuns(input);
        let reactivating = false;
        if (rawMaxRuns !== undefined) {
          patch.maxRuns = rawMaxRuns;
          changed = true;
          if (
            current.status === "completed" &&
            (rawMaxRuns === null || current.runCount < rawMaxRuns)
          ) {
            reactivating = true;
          }
        }
        if (!changed) {
          throw new Error("Pass at least one field to update.");
        }
        if (reactivating) enforceCadence(effectiveCron, effectiveTz);
        if (
          reactivating ||
          (current.status === "active" && targetProjectId !== current.projectId)
        ) {
          enforceQuotas({
            projectId: targetProjectId,
            becomingActive: true,
            creatingNew: false,
            excludeId: current.id,
          });
        }

        return `Updated schedule.\n\n${formatSummary(await deps.schedules.updateSchedule(patch))}`;
      } catch (error) {
        return failure(error);
      }
    },
  };

  return [listSchedulesTool, manageScheduleTool];
}

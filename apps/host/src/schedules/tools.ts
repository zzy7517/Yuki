/*
 * Agent MCP host tools for autonomous schedule management (`yuki` MCP server):
 * - `list_schedules`: list schedules in the caller's authorized project scope, or inspect one
 *   schedule's full prompt, creator provenance, next 5 upcoming fire times, and recent runs.
 * - `create_schedule`: create a recurring scheduled session directly on `HostSchedules` (100%
 *   reusing the unified local/SSH scheduler, SQLite store, Inbox delivery, and Schedules page).
 * - `update_schedule`: modify an existing schedule's cadence, prompt, project, executor, or limits.
 * - `pause_schedule` / `resume_schedule`: pause or resume a schedule within authorized scope.
 * - `delete_schedule`: delete a schedule by exact id within authorized scope.
 *
 * Safety & low-risk guardrails:
 * - Structural anti-self-reproduction: scheduled runs execute via headless `runtime.session`
 *   without mounting the `yuki` MCP server, so scheduled runs can never create or mutate schedules.
 * - Minimum cadence: agent-managed create/update/resume reject any 5-field Cron expression whose
 *   exact minimum gap (`minCronIntervalMinutes`) is below 5 minutes.
 * - Quantity caps: bounded active schedules per project (10), host-wide active schedules (30),
 *   and total non-completed schedules (50) prevent runaway schedule creation.
 * - Duplicate guard: refuses creating a duplicate non-completed schedule with the same
 *   project + directory + cron + name/prompt unless `allow_duplicate: true`.
 * - Scope enforcement: project chats are locked to their bound project; global Leader and unbound
 *   free chats must target an active non-`agent_home` code project.
 * - Full provenance: every agent-created schedule records `createdByKind: "agent"`,
 *   `createdByAgentId`, and `createdByConversationId` and appears immediately in Yuki's Schedules
 *   page where the user can inspect, edit, pause, resume, run now, or delete it at any time.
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

export const SCHEDULE_TOOLS_INSTRUCTIONS = [
  "Recurring automations (`list_schedules`, `create_schedule`, `update_schedule`, " +
    "`pause_schedule`, `resume_schedule`, `delete_schedule`): each schedule runs its prompt in " +
    "an isolated headless session on a 5-field Cron cadence (local or SSH project) and delivers " +
    "the result to the user's Inbox (never the task board). Create, update, pause, resume, or " +
    "delete schedules only when the user asks; write a self-contained `prompt` that does not " +
    "depend on this chat's history. Minimum cadence for agent-managed schedules is 5 minutes. " +
    "Always report the schedule name, id, project, cron, timezone, next run time, and that the " +
    "user can inspect, edit, pause, or delete it anytime in Yuki's Schedules page.",
].join("\n");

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

const schema = (
  properties: Record<string, unknown>,
  required: readonly string[] = [],
) => ({
  type: "object",
  properties,
  ...(required.length === 0 ? {} : { required }),
  additionalProperties: false,
});

function stringOf(
  input: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new Error(`${key} must be a string`);
  }
  return value;
}

function nullableStringOf(
  input: Readonly<Record<string, unknown>>,
  key: string,
): string | null | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new Error(`${key} must be a string or null`);
  }
  return value;
}

function booleanOf(
  input: Readonly<Record<string, unknown>>,
  key: string,
): boolean | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`${key} must be a boolean`);
  }
  return value;
}

function nullableMaxRunsOf(
  input: Readonly<Record<string, unknown>>,
  key: string,
): number | null | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > AGENT_MAX_SCHEDULE_MAX_RUNS
  ) {
    throw new Error(
      `${key} must be an integer between 1 and ${AGENT_MAX_SCHEDULE_MAX_RUNS}, or null`,
    );
  }
  return value;
}

function defaultHostTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && validateScheduleTimezone(tz) === null) return tz;
  } catch {
    // Fall back to UTC below.
  }
  return "UTC";
}

function formatTimeInZone(ms: number, timezone: string): string {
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
    const get = (type: string): string =>
      parts.find((part) => part.type === type)?.value ?? "";
    const hour = get("hour") === "24" ? "00" : get("hour");
    return `${get("year")}-${get("month")}-${get("day")} ${hour}:${get("minute")} ${timezone} (${iso})`;
  } catch {
    return iso;
  }
}

function previewText(text: string, maxChars: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, maxChars - 1)}…`;
}

export function sessionScheduleTools(
  deps: ScheduleToolsDeps,
  ctx: ScheduleToolContext,
): HostTool[] {
  const now = deps.now ?? Date.now;
  const minIntervalMinutes =
    deps.limits?.minIntervalMinutes ?? AGENT_MIN_SCHEDULE_INTERVAL_MINUTES;
  const maxActivePerProject =
    deps.limits?.maxActivePerProject ?? AGENT_MAX_ACTIVE_SCHEDULES_PER_PROJECT;
  const maxActiveTotal =
    deps.limits?.maxActiveTotal ?? AGENT_MAX_ACTIVE_SCHEDULES_TOTAL;
  const maxNonCompletedTotal =
    deps.limits?.maxNonCompletedTotal ??
    AGENT_MAX_NON_COMPLETED_SCHEDULES_TOTAL;

  const projectName = (projectId: string): string =>
    deps.projects.get(projectId)?.name ?? projectId;

  const agentLabel = (schedule: ScheduleView): string => {
    if (schedule.agentId !== null) {
      const agent = deps.agents.get(schedule.agentId);
      if (agent !== undefined) {
        return deps.runtimeOnly?.(agent.id) === true
          ? `runtime ${schedule.runtimeId ?? agent.runtime}`
          : `${agent.name} (${agent.runtime})`;
      }
    }
    return schedule.runtimeId ?? "default";
  };

  const creatorLabel = (schedule: ScheduleView): string => {
    if (schedule.createdByKind === "agent") {
      const creator =
        schedule.createdByAgentId != null
          ? deps.agents.get(schedule.createdByAgentId)?.name
          : undefined;
      return creator ? `agent:${creator}` : "agent";
    }
    return "user";
  };

  const scopeProjects = (): {
    boundProject: ProjectRecord | undefined;
    led: ProjectRecord[] | undefined;
    conversation: ConversationRecord | undefined;
  } => {
    const at = ctx.place();
    const led = ctx.ledProjects();
    if (!ctx.isGeneralChat()) {
      const bound = at.project;
      if (bound === undefined || bound.kind === "agent_home") {
        throw new Error(
          "this chat is not bound to an active code project; pass a project from list_projects",
        );
      }
      if (bound.archived) {
        throw new Error(
          `project "${bound.name}" is archived; restore it before managing schedules`,
        );
      }
      return { boundProject: bound, led, conversation: at.conversation };
    }
    return { boundProject: undefined, led, conversation: at.conversation };
  };

  const isScheduleInScope = (
    schedule: ScheduleView,
    scope: ReturnType<typeof scopeProjects>,
  ): boolean => {
    const project = deps.projects.get(schedule.projectId);
    if (!project || project.kind === "agent_home" || project.archived) {
      return false;
    }
    if (scope.boundProject !== undefined) {
      return schedule.projectId === scope.boundProject.id;
    }
    if (scope.led !== undefined) {
      return scope.led.some((one) => one.id === schedule.projectId);
    }
    return true;
  };

  const requireAuthorizedSchedule = (id: string): ScheduleView => {
    const scope = scopeProjects();
    const trimmed = id.trim();
    if (trimmed === "") throw new Error("schedule id is required");
    const schedule = deps.schedules.getView(trimmed);
    if (!schedule) throw new Error(`Schedule '${trimmed}' not found`);
    const project = deps.projects.get(schedule.projectId);
    if (!project || project.kind === "agent_home") {
      throw new Error(`Schedule '${trimmed}' not found`);
    }
    if (project.archived) {
      throw new Error(
        `Project "${project.name}" is archived; unarchive it before managing its schedules`,
      );
    }
    if (
      scope.boundProject !== undefined &&
      schedule.projectId !== scope.boundProject.id
    ) {
      throw new Error(
        `Schedule '${trimmed}' belongs to project "${project.name}". In this project chat you can only manage schedules for "${scope.boundProject.name}".`,
      );
    }
    if (
      scope.led !== undefined &&
      !scope.led.some((one) => one.id === schedule.projectId)
    ) {
      throw new Error(
        "Outside the active code projects you manage in this turn",
      );
    }
    return schedule;
  };

  const resolveTargetProject = (
    askedProject: string | undefined,
    scope: ReturnType<typeof scopeProjects>,
  ): ProjectRecord => {
    const wanted = askedProject?.trim() ?? "";
    if (scope.boundProject !== undefined) {
      if (wanted === "") return scope.boundProject;
      const resolved = resolveCodeProject(
        deps.projects,
        wanted,
        deps.machineName,
      );
      if (resolved.id !== scope.boundProject.id) {
        throw new Error(
          `In this project chat you can only manage schedules for "${scope.boundProject.name}", not "${resolved.name}".`,
        );
      }
      return scope.boundProject;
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
    if (
      scope.led !== undefined &&
      !scope.led.some((one) => one.id === resolved.id)
    ) {
      throw new Error(
        "Outside the active code projects you manage in this turn",
      );
    }
    return resolved;
  };

  const resolveDirectory = (
    project: ProjectRecord,
    askedDirectory: string | undefined,
  ): { id: string; machineId: string; path: string } => {
    const dirs = effectiveDirectoriesOf(project);
    if (dirs.length === 0) {
      throw new Error(
        project.mode === "git"
          ? `Git project "${project.name}" has no bound checkout directory yet`
          : `Project "${project.name}" has no working directory`,
      );
    }
    const wanted = askedDirectory?.trim() ?? "";
    if (wanted === "") {
      const primaryDir =
        project.mode === "git" ? dirs[0] : (project.primary ?? dirs[0]);
      if (!primaryDir) {
        throw new Error(`Project "${project.name}" has no working directory`);
      }
      return primaryDir;
    }
    const matched = dirs.find(
      (dir) => dir.id === wanted || dir.path === wanted,
    );
    if (!matched) {
      const choices = dirs.map((dir) => `${dir.path} (${dir.id})`).join(", ");
      throw new Error(
        `Directory "${wanted}" does not belong to project "${project.name}". Available: ${choices}`,
      );
    }
    return matched;
  };

  const resolveAgentByRef = (
    asked: string,
    targetMachineId: string,
  ): string => {
    const wanted = asked.trim();
    const regularAgents = deps.agents
      .list()
      .filter((agent) => agent.systemRole === null);
    const byId = regularAgents.find((agent) => agent.id === wanted);
    let found = byId;
    if (!found) {
      const lower = wanted.toLowerCase();
      const byName = regularAgents.filter(
        (agent) =>
          deps.runtimeOnly?.(agent.id) !== true &&
          agent.name.toLowerCase() === lower,
      );
      if (byName.length === 1) {
        found = byName[0];
      } else if (byName.length > 1) {
        const candidates = byName
          .map(
            (agent) =>
              `${agent.name} (${agent.id}, ${deps.machineName(agent.machineId ?? deps.primaryId)})`,
          )
          .join("; ");
        throw new Error(
          `Agent "${wanted}" is ambiguous; pass its id instead: ${candidates}`,
        );
      }
    }
    if (!found) {
      throw new Error(
        `No regular agent matches "${wanted}"; call list_agents to see available agents.`,
      );
    }
    const agentMachineId = found.machineId ?? deps.primaryId;
    if (agentMachineId !== targetMachineId) {
      throw new Error(
        `Agent "${found.name}" runs on ${deps.machineName(agentMachineId)}, but the target project directory is on ${deps.machineName(targetMachineId)}. Pick an agent or runtime on ${deps.machineName(targetMachineId)}.`,
      );
    }
    return found.id;
  };

  const enforceCadence = (cron: string, timezone: string): void => {
    const trimmedCron = cron.trim();
    if (trimmedCron.length === 0 || trimmedCron.length > 256) {
      throw new Error(
        "cron must be a non-empty 5-field expression (max 256 chars)",
      );
    }
    const cronError = validateCronExpression(trimmedCron);
    if (cronError !== null) throw new Error(cronError);
    const tzError = validateScheduleTimezone(timezone);
    if (tzError !== null) throw new Error(tzError);

    const minGap = minCronIntervalMinutes(trimmedCron);
    if (minGap === null) {
      throw new Error(
        `Cron expression '${trimmedCron}' never matches any calendar date`,
      );
    }
    if (minGap < minIntervalMinutes) {
      throw new Error(
        `Cron expression '${trimmedCron}' can fire every ${minGap} minute${minGap === 1 ? "" : "s"}, which is below the ${minIntervalMinutes}-minute minimum for agent-managed schedules. Use a less frequent cadence (e.g. '*/${minIntervalMinutes} * * * *', hourly, or daily) or ask the user to configure it directly in Yuki's Schedules page.`,
      );
    }
    const upcoming = previewNextCronRuns(trimmedCron, timezone, now(), 1);
    if (upcoming.length === 0) {
      throw new Error(
        `Cron expression '${trimmedCron}' has no upcoming occurrences in timezone '${timezone}'`,
      );
    }
  };

  const enforceQuotas = (options: {
    targetProjectId: string;
    becomingActive: boolean;
    creatingNew: boolean;
    excludeScheduleId?: string | undefined;
  }): void => {
    const existing = deps.schedules
      .listViews()
      .filter((entry) => entry.id !== options.excludeScheduleId);
    if (options.creatingNew) {
      const nonCompleted = existing.filter(
        (entry) => entry.status !== "completed",
      ).length;
      if (nonCompleted >= maxNonCompletedTotal) {
        throw new Error(
          `Schedule limit reached: this host already has ${nonCompleted} non-completed schedules (limit ${maxNonCompletedTotal}). Delete or clean up unused schedules before creating another.`,
        );
      }
    }
    if (options.becomingActive) {
      const activeTotal = existing.filter(
        (entry) => entry.status === "active",
      ).length;
      if (activeTotal >= maxActiveTotal) {
        throw new Error(
          `Active schedule limit reached: this host already has ${activeTotal} active schedules (limit ${maxActiveTotal}). Pause or delete an existing schedule first.`,
        );
      }
      const activeInProject = existing.filter(
        (entry) =>
          entry.status === "active" &&
          entry.projectId === options.targetProjectId,
      ).length;
      if (activeInProject >= maxActivePerProject) {
        throw new Error(
          `Active schedule limit reached for project "${projectName(options.targetProjectId)}": already ${activeInProject} active schedules (limit ${maxActivePerProject}). Pause or delete one first.`,
        );
      }
    }
  };

  const enforceNotDuplicate = (options: {
    projectId: string;
    directoryId: string;
    cron: string;
    name: string;
    prompt: string;
    allowDuplicate: boolean;
  }): void => {
    if (options.allowDuplicate) return;
    const normCron = options.cron.trim().replace(/\s+/g, " ");
    const normName = options.name.trim().toLowerCase();
    const normPrompt = options.prompt.trim();
    for (const existing of deps.schedules.listViews()) {
      if (existing.status === "completed") continue;
      if (
        existing.projectId !== options.projectId ||
        existing.directoryId !== options.directoryId
      ) {
        continue;
      }
      const existingCron = existing.cron.trim().replace(/\s+/g, " ");
      if (existingCron !== normCron) continue;
      const sameName =
        normName !== "" && existing.name.trim().toLowerCase() === normName;
      const samePrompt = existing.prompt.trim() === normPrompt;
      if (sameName || samePrompt) {
        throw new Error(
          `A non-completed schedule with the same cadence and ${sameName ? "name" : "prompt"} already exists: "${existing.name || existing.id}" (id: ${existing.id}, status: ${existing.status}). Update it with update_schedule instead, or pass allow_duplicate: true if you intentionally want another copy.`,
        );
      }
    }
  };

  const formatSummary = (
    schedule: ScheduleView,
    options?: { previewCount?: number },
  ): string => {
    const isRemote = schedule.machineId !== deps.primaryId;
    const machinePart = isRemote
      ? `${deps.machineName(schedule.machineId)} (${schedule.remoteSyncedAt !== null ? "synced to SSH" : "pending SSH sync"})`
      : deps.machineName(schedule.machineId);
    const lines = [
      `Schedule: ${schedule.name || "(unnamed)"} (id: ${schedule.id})`,
      `Status: ${schedule.status} | Created by: ${creatorLabel(schedule)}`,
      `Project: ${projectName(schedule.projectId)} (${schedule.cwd}) on ${machinePart}`,
      `Executor: ${agentLabel(schedule)}${schedule.model ? ` | Model: ${schedule.model}` : ""}${schedule.thinkingLevel ? ` | Thinking: ${schedule.thinkingLevel}` : ""}`,
      `Cadence: ${schedule.cron} (${schedule.timezone}) | Isolation: ${schedule.isolation} | Archive on finish: ${schedule.archiveOnFinish ? "yes" : "no"} | Max runs: ${schedule.maxRuns === null ? "unlimited" : String(schedule.maxRuns)} (completed: ${schedule.runCount})`,
    ];
    if (schedule.status === "active") {
      const count = options?.previewCount ?? 3;
      const upcoming = previewNextCronRuns(
        schedule.cron,
        schedule.timezone,
        now(),
        count,
      );
      if (upcoming.length > 0) {
        lines.push(
          `Upcoming runs:\n${upcoming.map((ts) => `  - ${formatTimeInZone(ts, schedule.timezone)}`).join("\n")}`,
        );
      }
    }
    if (schedule.lastRunAt !== null) {
      lines.push(
        `Last run: ${formatTimeInZone(schedule.lastRunAt, schedule.timezone)} (${schedule.lastRunStatus ?? "unknown"})`,
      );
    }
    if (schedule.lastError !== null) {
      lines.push(`Last error: ${schedule.lastError}`);
    }
    if (isRemote && schedule.remoteSyncedAt === null) {
      const online = deps.machineOnline?.(schedule.machineId) ?? false;
      lines.push(
        online
          ? "Note: SSH sync is still pending; verify connection in Yuki's Schedules page."
          : `Note: SSH host "${deps.machineName(schedule.machineId)}" is currently offline; this schedule is saved and will sync automatically when the host reconnects.`,
      );
    }
    lines.push(
      "The user can inspect, edit, pause, resume, run now, or delete this schedule anytime in Yuki's Schedules page.",
    );
    return lines.join("\n");
  };

  const listSchedulesTool: HostTool = {
    name: "list_schedules",
    description:
      "List recurring schedules in your authorized scope, or pass `id` to inspect one schedule " +
      "in full detail (full prompt, next 5 upcoming fire times, and recent run history). " +
      "Completed schedules are excluded by default unless `include_completed` is true or " +
      '`status` is "completed".',
    inputSchema: schema({
      id: {
        type: "string",
        description:
          "Inspect one schedule by id (returns full prompt, next 5 upcoming runs, and recent runs).",
      },
      project: {
        type: "string",
        description:
          "Filter by project (name, name@host, path, or id from list_projects).",
      },
      status: {
        type: "string",
        enum: [...SCHEDULE_STATUSES],
        description: "Filter by status: active, paused, or completed.",
      },
      query: {
        type: "string",
        description: "Filter by case-insensitive substring in name or prompt.",
      },
      include_completed: {
        type: "boolean",
        description: "Include completed schedules (default false).",
      },
      runs_limit: {
        type: "integer",
        description:
          "Number of recent runs to include when inspecting a single schedule by id (1 to 20, default 5).",
      },
    }),
    handler(input) {
      try {
        const id = stringOf(input, "id")?.trim();
        if (id !== undefined && id !== "") {
          const schedule = requireAuthorizedSchedule(id);
          const rawRunsLimit = input.runs_limit;
          let runsLimit = 5;
          if (rawRunsLimit !== undefined) {
            if (
              typeof rawRunsLimit !== "number" ||
              !Number.isInteger(rawRunsLimit) ||
              rawRunsLimit < 1 ||
              rawRunsLimit > 20
            ) {
              throw new Error("runs_limit must be an integer between 1 and 20");
            }
            runsLimit = rawRunsLimit;
          }
          const runs = deps.schedules.listRuns(schedule.id, runsLimit);
          const runsBlock =
            runs.length === 0
              ? "Recent runs: none yet."
              : `Recent runs (${runs.length}):\n${runs
                  .map((run) => {
                    const summary =
                      run.error !== null
                        ? `error: ${previewText(run.error, 140)}`
                        : run.output !== null
                          ? previewText(run.output, 140)
                          : "(no output)";
                    const chatPart = run.conversationId
                      ? `, chat: ${run.conversationId}`
                      : "";
                    return `  - [${run.status}, ${run.trigger}] ${formatTimeInZone(run.startedAt, schedule.timezone)}${chatPart} — ${summary}`;
                  })
                  .join("\n")}`;
          return [
            formatSummary(schedule, { previewCount: 5 }),
            `Prompt:\n${schedule.prompt}`,
            runsBlock,
          ].join("\n\n");
        }

        const scope = scopeProjects();
        const askedProject = stringOf(input, "project")?.trim();
        const filterProject =
          askedProject !== undefined && askedProject !== ""
            ? resolveTargetProject(askedProject, scope)
            : undefined;
        const status = stringOf(input, "status")?.trim();
        if (
          status !== undefined &&
          status !== "" &&
          !(SCHEDULE_STATUSES as readonly string[]).includes(status)
        ) {
          throw new Error(
            `status must be one of ${SCHEDULE_STATUSES.join(", ")}`,
          );
        }
        const wantedStatus =
          status === undefined || status === ""
            ? undefined
            : (status as ScheduleStatus);
        const includeCompleted =
          booleanOf(input, "include_completed") === true ||
          wantedStatus === "completed";
        const query = (stringOf(input, "query") ?? "").trim().toLowerCase();

        const rows = deps.schedules.listViews().filter((entry) => {
          if (!isScheduleInScope(entry, scope)) return false;
          if (
            filterProject !== undefined &&
            entry.projectId !== filterProject.id
          )
            return false;
          if (!includeCompleted && entry.status === "completed") return false;
          if (wantedStatus !== undefined && entry.status !== wantedStatus)
            return false;
          if (
            query !== "" &&
            !entry.name.toLowerCase().includes(query) &&
            !entry.prompt.toLowerCase().includes(query)
          ) {
            return false;
          }
          return true;
        });

        if (rows.length === 0) {
          return "No matching schedules found.";
        }
        const lines = rows.map((entry) => {
          const isRemote = entry.machineId !== deps.primaryId;
          const nextPart =
            entry.status === "active" && entry.nextRunAt !== null
              ? `next: ${formatTimeInZone(entry.nextRunAt, entry.timezone)}`
              : entry.status;
          const remotePart = isRemote
            ? `, host: ${deps.machineName(entry.machineId)} (${entry.remoteSyncedAt !== null ? "synced" : "pending sync"})`
            : "";
          return (
            `- ${entry.name || "(unnamed)"} (id: ${entry.id}) [${entry.status}] — ` +
            `project: ${projectName(entry.projectId)}, executor: ${agentLabel(entry)}, ` +
            `cron: ${entry.cron} (${entry.timezone}), ${nextPart}, ` +
            `runs: ${entry.runCount}${entry.maxRuns !== null ? `/${entry.maxRuns}` : ""}, ` +
            `by: ${creatorLabel(entry)}${remotePart} — "${previewText(entry.prompt, 80)}"`
          );
        });
        return `${rows.length} schedule${rows.length === 1 ? "" : "s"}:\n${lines.join("\n")}`;
      } catch (error) {
        return failure(error);
      }
    },
  };

  const createScheduleTool: HostTool = {
    name: "create_schedule",
    description:
      "Create a recurring automated schedule on Yuki's unified scheduler (works on local and " +
      "SSH remote projects; results land in the user's Inbox as standalone sessions). Call only " +
      "when the user asks for recurring or delayed automated work. Write a self-contained " +
      "`prompt` with no dependency on this conversation. Minimum cadence is 5 minutes. " +
      "Omit both `agent` and `runtime` to default to yourself (when on the project's machine) " +
      "or the machine's default agent; otherwise pass either `agent` (from list_agents) or " +
      "`runtime` (from list_host_runtimes).",
    inputSchema: schema(
      {
        name: {
          type: "string",
          description:
            "Short, clear title shown in Yuki's Schedules page and Inbox (max 120 chars).",
        },
        prompt: {
          type: "string",
          description:
            "Full self-contained instructions executed on each scheduled run (max 32768 chars).",
        },
        cron: {
          type: "string",
          description:
            "5-field Cron expression (minute hour day-of-month month day-of-week), e.g. '0 9 * * 1-5' or '*/15 * * * *'. Minimum interval is 5 minutes.",
        },
        timezone: {
          type: "string",
          description:
            "IANA timezone name (e.g. 'Asia/Shanghai', 'America/New_York', 'UTC'). Defaults to the host's local timezone.",
        },
        project: {
          type: "string",
          description:
            "Target active code project by name, name@host, path, or id (from list_projects). Required when this chat is not bound to a project; omitted in a project chat to use the current project.",
        },
        directory: {
          type: "string",
          description:
            "Optional directory id or path when the project has multiple directories/checkouts.",
        },
        agent: {
          type: "string",
          description:
            "Optional named agent (name or id from list_agents) on the target project's machine. Do not combine with `runtime`.",
        },
        runtime: {
          type: "string",
          description:
            "Optional runtime id (from list_host_runtimes, e.g. 'claude', 'codex', 'gemini') on the target machine. Do not combine with `agent`.",
        },
        model: {
          type: "string",
          description: "Optional model id for the chosen executor.",
        },
        thinking_level: {
          type: "string",
          description:
            "Optional thinking/reasoning level (low, medium, high, xhigh).",
        },
        isolation: {
          type: "string",
          enum: [...SCHEDULE_ISOLATIONS],
          description:
            "'local' (project directory, default) or 'worktree' (isolated temporary git worktree cleaned up after each run).",
        },
        archive_on_finish: {
          type: "boolean",
          description:
            "Archive the standalone session after each run finishes (default true).",
        },
        max_runs: {
          type: ["integer", "null"],
          description:
            "Optional maximum number of scheduled runs (1 to 10000). Use 1 for a one-off future run; omit or pass null for unlimited.",
        },
        paused: {
          type: "boolean",
          description:
            "Create the schedule initially paused so the user can review and enable it manually (default false).",
        },
        allow_duplicate: {
          type: "boolean",
          description:
            "Set true only if intentionally creating another schedule with the same cadence and name/prompt (default false).",
        },
      },
      ["name", "prompt", "cron"],
    ),
    async handler(input) {
      try {
        const scope = scopeProjects();
        const name = (stringOf(input, "name") ?? "").trim();
        if (name === "") throw new Error("name is required");
        if (name.length > AGENT_MAX_SCHEDULE_NAME_CHARS) {
          throw new Error(
            `name must be at most ${AGENT_MAX_SCHEDULE_NAME_CHARS} characters`,
          );
        }
        const prompt = (stringOf(input, "prompt") ?? "").trim();
        if (prompt === "") throw new Error("prompt is required");
        if (prompt.length > AGENT_MAX_SCHEDULE_PROMPT_CHARS) {
          throw new Error(
            `prompt must be at most ${AGENT_MAX_SCHEDULE_PROMPT_CHARS} characters`,
          );
        }
        const cron = (stringOf(input, "cron") ?? "").trim();
        const timezone = (
          stringOf(input, "timezone")?.trim() || defaultHostTimezone()
        ).trim();
        enforceCadence(cron, timezone);

        const project = resolveTargetProject(stringOf(input, "project"), scope);
        const directory = resolveDirectory(
          project,
          stringOf(input, "directory"),
        );
        const targetMachineId = directory.machineId;

        const askedAgent = stringOf(input, "agent")?.trim() ?? "";
        const askedRuntime = stringOf(input, "runtime")?.trim() ?? "";
        if (askedAgent !== "" && askedRuntime !== "") {
          throw new Error(
            "Pass either `agent` (from list_agents) or `runtime` (from list_host_runtimes), not both.",
          );
        }
        let agentId: string | null = null;
        let runtimeId: string | null = null;
        if (askedAgent !== "") {
          agentId = resolveAgentByRef(askedAgent, targetMachineId);
        } else if (askedRuntime !== "") {
          if (!isAgentRuntime(askedRuntime)) {
            throw new Error(
              `Unknown runtime "${askedRuntime}"; call list_host_runtimes to see available runtimes.`,
            );
          }
          runtimeId = askedRuntime;
        } else {
          // Default to the calling agent itself when it is a regular agent on the target machine.
          const self = deps.agents.get(ctx.agentId);
          if (
            self !== undefined &&
            self.systemRole === null &&
            (self.machineId ?? deps.primaryId) === targetMachineId
          ) {
            agentId = self.id;
          }
        }

        const model = stringOf(input, "model")?.trim() || null;
        const thinkingLevel = stringOf(input, "thinking_level")?.trim() || null;
        if (thinkingLevel !== null && !isThinkingLevel(thinkingLevel)) {
          throw new Error(`Invalid thinking_level "${thinkingLevel}"`);
        }
        const rawIsolation = stringOf(input, "isolation");
        if (
          rawIsolation !== undefined &&
          rawIsolation !== "local" &&
          rawIsolation !== "worktree"
        ) {
          throw new Error("isolation must be 'local' or 'worktree'");
        }
        const isolation: ScheduleIsolation = rawIsolation ?? "local";
        const archiveOnFinish = booleanOf(input, "archive_on_finish") ?? true;
        const maxRuns = nullableMaxRunsOf(input, "max_runs") ?? null;
        const paused = booleanOf(input, "paused") === true;
        const allowDuplicate = booleanOf(input, "allow_duplicate") === true;

        enforceQuotas({
          targetProjectId: project.id,
          becomingActive: !paused,
          creatingNew: true,
        });
        enforceNotDuplicate({
          projectId: project.id,
          directoryId: directory.id,
          cron,
          name,
          prompt,
          allowDuplicate,
        });

        const created = await deps.schedules.createSchedule({
          name,
          prompt,
          projectId: project.id,
          directoryId: directory.id,
          agentId,
          runtimeId,
          model,
          thinkingLevel,
          cron,
          timezone,
          isolation,
          archiveOnFinish,
          maxRuns,
          initialStatus: paused ? "paused" : "active",
          createdByKind: "agent",
          createdByAgentId: ctx.agentId,
          createdByConversationId: scope.conversation?.id ?? null,
        });
        return `Created schedule.\n\n${formatSummary(created)}`;
      } catch (error) {
        return failure(error);
      }
    },
  };

  const updateScheduleTool: HostTool = {
    name: "update_schedule",
    description:
      "Update an existing schedule's title, prompt, cron cadence, timezone, project/directory, " +
      "executor, isolation, archive behavior, or max_runs. Only pass fields you want to change. " +
      "Use pause_schedule / resume_schedule to pause or resume.",
    inputSchema: schema(
      {
        id: { type: "string", description: "The schedule id to update." },
        name: {
          type: "string",
          description: "New title (1 to 120 chars).",
        },
        prompt: {
          type: "string",
          description: "Replacement full prompt (1 to 32768 chars).",
        },
        cron: {
          type: "string",
          description:
            "New 5-field Cron expression (minimum 5-minute cadence).",
        },
        timezone: {
          type: "string",
          description: "New IANA timezone name.",
        },
        project: {
          type: "string",
          description:
            "Move to another active code project (not allowed inside a project chat).",
        },
        directory: {
          type: "string",
          description: "New directory id or path within the target project.",
        },
        agent: {
          type: ["string", "null"],
          description:
            "New named agent (name or id) on the target machine, or null to clear.",
        },
        runtime: {
          type: ["string", "null"],
          description:
            "New runtime id on the target machine, or null to clear.",
        },
        model: {
          type: ["string", "null"],
          description: "New model id, or null to clear.",
        },
        thinking_level: {
          type: ["string", "null"],
          description:
            "New thinking level (low, medium, high, xhigh), or null to clear.",
        },
        isolation: {
          type: "string",
          enum: [...SCHEDULE_ISOLATIONS],
          description: "'local' or 'worktree'.",
        },
        archive_on_finish: {
          type: "boolean",
          description:
            "Whether to archive each run's standalone session on finish.",
        },
        max_runs: {
          type: ["integer", "null"],
          description: "New max runs (1 to 10000), or null for unlimited.",
        },
      },
      ["id"],
    ),
    async handler(input) {
      try {
        const id = stringOf(input, "id")?.trim() ?? "";
        const current = requireAuthorizedSchedule(id);
        const scope = scopeProjects();

        const patch: ScheduleUpdateInput = { id: current.id };
        let changed = false;

        const nextName = stringOf(input, "name");
        if (nextName !== undefined) {
          const trimmed = nextName.trim();
          if (trimmed === "") throw new Error("name cannot be empty");
          if (trimmed.length > AGENT_MAX_SCHEDULE_NAME_CHARS) {
            throw new Error(
              `name must be at most ${AGENT_MAX_SCHEDULE_NAME_CHARS} characters`,
            );
          }
          patch.name = trimmed;
          changed = true;
        }

        const nextPrompt = stringOf(input, "prompt");
        if (nextPrompt !== undefined) {
          const trimmed = nextPrompt.trim();
          if (trimmed === "") throw new Error("prompt cannot be empty");
          if (trimmed.length > AGENT_MAX_SCHEDULE_PROMPT_CHARS) {
            throw new Error(
              `prompt must be at most ${AGENT_MAX_SCHEDULE_PROMPT_CHARS} characters`,
            );
          }
          patch.prompt = trimmed;
          changed = true;
        }

        let targetProjectId = current.projectId;
        let targetMachineId = current.machineId;
        const askedProject = stringOf(input, "project");
        const askedDirectory = stringOf(input, "directory");
        if (askedProject !== undefined || askedDirectory !== undefined) {
          const project =
            askedProject !== undefined
              ? resolveTargetProject(askedProject, scope)
              : deps.projects.get(current.projectId)!;
          const directory =
            askedDirectory !== undefined
              ? resolveDirectory(project, askedDirectory)
              : project.id === current.projectId
                ? (effectiveDirectoriesOf(project).find(
                    (dir) => dir.id === current.directoryId,
                  ) ?? resolveDirectory(project, undefined))
                : resolveDirectory(project, undefined);
          patch.projectId = project.id;
          patch.directoryId = directory.id;
          targetProjectId = project.id;
          targetMachineId = directory.machineId;
          changed = true;
        }

        const nextCron = stringOf(input, "cron");
        const nextTimezone = stringOf(input, "timezone");
        const effectiveCron =
          nextCron !== undefined ? nextCron.trim() : current.cron;
        const effectiveTimezone =
          nextTimezone !== undefined ? nextTimezone.trim() : current.timezone;
        if (nextCron !== undefined) {
          enforceCadence(effectiveCron, effectiveTimezone);
          patch.cron = effectiveCron;
          changed = true;
        }
        if (nextTimezone !== undefined) {
          const tzErr = validateScheduleTimezone(effectiveTimezone);
          if (tzErr !== null) throw new Error(tzErr);
          const upcoming = previewNextCronRuns(
            effectiveCron,
            effectiveTimezone,
            now(),
            1,
          );
          if (upcoming.length === 0) {
            throw new Error(
              `Cron expression '${effectiveCron}' has no upcoming occurrences in timezone '${effectiveTimezone}'`,
            );
          }
          patch.timezone = effectiveTimezone;
          changed = true;
        }

        const rawAgent = nullableStringOf(input, "agent");
        const rawRuntime = nullableStringOf(input, "runtime");
        const hasNonEmptyAgent =
          typeof rawAgent === "string" && rawAgent.trim() !== "";
        const hasNonEmptyRuntime =
          typeof rawRuntime === "string" && rawRuntime.trim() !== "";
        if (hasNonEmptyAgent && hasNonEmptyRuntime) {
          throw new Error(
            "Pass either `agent` or `runtime`, not both at the same time.",
          );
        }
        if (rawAgent !== undefined) {
          patch.agentId = hasNonEmptyAgent
            ? resolveAgentByRef(rawAgent, targetMachineId)
            : null;
          if (hasNonEmptyAgent && rawRuntime === undefined) {
            patch.runtimeId = null;
          }
          changed = true;
        }
        if (rawRuntime !== undefined) {
          if (hasNonEmptyRuntime) {
            const rt = rawRuntime.trim();
            if (!isAgentRuntime(rt)) {
              throw new Error(
                `Unknown runtime "${rt}"; call list_host_runtimes to see available runtimes.`,
              );
            }
            patch.runtimeId = rt;
            if (rawAgent === undefined) {
              patch.agentId = null;
            }
          } else {
            patch.runtimeId = null;
          }
          changed = true;
        }

        const rawModel = nullableStringOf(input, "model");
        if (rawModel !== undefined) {
          patch.model =
            rawModel === null || rawModel.trim() === ""
              ? null
              : rawModel.trim();
          changed = true;
        }
        const rawThinking = nullableStringOf(input, "thinking_level");
        if (rawThinking !== undefined) {
          const normalized =
            rawThinking === null || rawThinking.trim() === ""
              ? null
              : rawThinking.trim();
          if (normalized !== null && !isThinkingLevel(normalized)) {
            throw new Error(`Invalid thinking_level "${normalized}"`);
          }
          patch.thinkingLevel = normalized;
          changed = true;
        }

        const rawIsolation = stringOf(input, "isolation");
        if (rawIsolation !== undefined) {
          if (rawIsolation !== "local" && rawIsolation !== "worktree") {
            throw new Error("isolation must be 'local' or 'worktree'");
          }
          patch.isolation = rawIsolation;
          changed = true;
        }

        const rawArchive = booleanOf(input, "archive_on_finish");
        if (rawArchive !== undefined) {
          patch.archiveOnFinish = rawArchive;
          changed = true;
        }

        const rawMaxRuns = nullableMaxRunsOf(input, "max_runs");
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
          throw new Error(
            "No fields to update were provided; pass at least one field to change.",
          );
        }

        if (reactivating) {
          enforceCadence(effectiveCron, effectiveTimezone);
        }
        const movingActiveProject =
          current.status === "active" && targetProjectId !== current.projectId;
        if (reactivating || movingActiveProject) {
          enforceQuotas({
            targetProjectId,
            becomingActive: true,
            creatingNew: false,
            excludeScheduleId: current.id,
          });
        }

        const updated = await deps.schedules.updateSchedule(patch);
        return `Updated schedule.\n\n${formatSummary(updated)}`;
      } catch (error) {
        return failure(error);
      }
    },
  };

  const pauseScheduleTool: HostTool = {
    name: "pause_schedule",
    description:
      "Pause an active schedule so it stops firing until resumed. In-flight runs are not " +
      "interrupted, and the schedule remains visible in Yuki's Schedules page.",
    inputSchema: schema(
      {
        id: { type: "string", description: "The schedule id to pause." },
      },
      ["id"],
    ),
    async handler(input) {
      try {
        const current = requireAuthorizedSchedule(stringOf(input, "id") ?? "");
        const updated = await deps.schedules.pauseSchedule(current.id);
        return `Paused schedule.\n\n${formatSummary(updated)}`;
      } catch (error) {
        return failure(error);
      }
    },
  };

  const resumeScheduleTool: HostTool = {
    name: "resume_schedule",
    description:
      "Resume a paused schedule and compute its next upcoming run time. Enforces the " +
      "5-minute minimum cadence and active schedule limits.",
    inputSchema: schema(
      {
        id: { type: "string", description: "The schedule id to resume." },
      },
      ["id"],
    ),
    async handler(input) {
      try {
        const current = requireAuthorizedSchedule(stringOf(input, "id") ?? "");
        if (current.status === "paused") {
          enforceCadence(current.cron, current.timezone);
          enforceQuotas({
            targetProjectId: current.projectId,
            becomingActive: true,
            creatingNew: false,
            excludeScheduleId: current.id,
          });
        }
        const updated = await deps.schedules.resumeSchedule(current.id);
        return `Resumed schedule.\n\n${formatSummary(updated)}`;
      } catch (error) {
        return failure(error);
      }
    },
  };

  const deleteScheduleTool: HostTool = {
    name: "delete_schedule",
    description:
      "Permanently delete a schedule by its exact id (also removes it from the SSH remote " +
      "daemon when hosted on an SSH machine). Call only when the user asks to delete it.",
    inputSchema: schema(
      {
        id: {
          type: "string",
          description: "Exact schedule id to delete (from list_schedules).",
        },
      },
      ["id"],
    ),
    async handler(input) {
      try {
        const current = requireAuthorizedSchedule(stringOf(input, "id") ?? "");
        const deleted = await deps.schedules.deleteSchedule(current.id);
        if (!deleted) {
          throw new Error(`Schedule '${current.id}' was already deleted.`);
        }
        const isRemote = current.machineId !== deps.primaryId;
        const remoteNote =
          isRemote && !(deps.machineOnline?.(current.machineId) ?? true)
            ? ` Note: SSH host "${deps.machineName(current.machineId)}" is currently offline; it will be removed there automatically on reconnect.`
            : "";
        return `Deleted schedule "${current.name || current.id}" (id: ${current.id}) in project "${projectName(current.projectId)}".${remoteNote}`;
      } catch (error) {
        return failure(error);
      }
    },
  };

  return [
    listSchedulesTool,
    createScheduleTool,
    updateScheduleTool,
    pauseScheduleTool,
    resumeScheduleTool,
    deleteScheduleTool,
  ];
}

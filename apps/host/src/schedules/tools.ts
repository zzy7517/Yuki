/*
 * Agent MCP tools for autonomous schedule management (`yuki` MCP server):
 * - `list_schedules`: read-only list in scope, or inspect one schedule (`id`) with full prompt,
 *   creator provenance, next 5 upcoming runs, and recent runs.
 * - `manage_schedule`: `action: "create" | "update" | "pause" | "resume" | "delete"` backed
 *   directly by `HostSchedules` (100% reusing local/SSH scheduling, SQLite store, Inbox, and UI).
 */
import type { HostTool, HostToolResult } from "@botiverse/oar/mcp";
import {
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

export const SCHEDULE_TOOLS_INSTRUCTIONS =
  "Recurring automations (`list_schedules`, `manage_schedule`): run a self-contained prompt in " +
  "an isolated headless session on a 5-field Cron cadence (local or SSH) and deliver results to " +
  "the user's Inbox. Only create, update, pause, resume, or delete schedules when asked; minimum " +
  "cadence is 5 minutes. Always report the name, id, project, cron, timezone, and next run time.";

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

const str = (input: Readonly<Record<string, unknown>>, key: string) => {
  const v = input[key];
  if (v !== undefined && typeof v !== "string") {
    throw new Error(`${key} must be a string`);
  }
  return v;
};

const optNullStr = (input: Readonly<Record<string, unknown>>, key: string) => {
  const v = input[key];
  if (v !== undefined && v !== null && typeof v !== "string") {
    throw new Error(`${key} must be a string or null`);
  }
  return v;
};

const optBool = (input: Readonly<Record<string, unknown>>, key: string) => {
  const v = input[key];
  if (v !== undefined && typeof v !== "boolean") {
    throw new Error(`${key} must be a boolean`);
  }
  return v;
};

function boundedText(raw: string, label: string, maxChars: number): string {
  const s = raw.trim();
  if (s === "") throw new Error(`${label} is required`);
  if (s.length > maxChars) {
    throw new Error(`${label} must be at most ${maxChars} characters`);
  }
  return s;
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
      `max_runs must be an integer 1..${AGENT_MAX_SCHEDULE_MAX_RUNS}, or null`,
    );
  }
  return v;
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

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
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

  const projectName = (id: string) => deps.projects.get(id)?.name ?? id;

  const executorLabel = (s: ScheduleView) => {
    const agent = s.agentId ? deps.agents.get(s.agentId) : undefined;
    if (!agent) return s.runtimeId ?? "default";
    return deps.runtimeOnly?.(agent.id)
      ? `runtime ${s.runtimeId ?? agent.runtime}`
      : `${agent.name} (${agent.runtime})`;
  };

  const creatorLabel = (s: ScheduleView) => {
    if (s.createdByKind !== "agent") return "user";
    const name = s.createdByAgentId
      ? deps.agents.get(s.createdByAgentId)?.name
      : undefined;
    return name ? `agent:${name}` : "agent";
  };

  const getScope = () => {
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
        throw new Error(`project "${bound.name}" is archived`);
      }
      return { bound, led, conversation: at.conversation };
    }
    return { bound: undefined, led, conversation: at.conversation };
  };

  const inScope = (s: ScheduleView, scope: ReturnType<typeof getScope>) => {
    const p = deps.projects.get(s.projectId);
    if (!p || p.kind === "agent_home" || p.archived) return false;
    if (scope.bound) return s.projectId === scope.bound.id;
    return !scope.led || scope.led.some((one) => one.id === s.projectId);
  };

  const requireSchedule = (id: string): ScheduleView => {
    const scope = getScope();
    const trimmed = id.trim();
    if (!trimmed) throw new Error("id is required");
    const s = deps.schedules.getView(trimmed);
    const p = s ? deps.projects.get(s.projectId) : undefined;
    if (!s || !p || p.kind === "agent_home") {
      throw new Error(`Schedule '${trimmed}' not found`);
    }
    if (p.archived) {
      throw new Error(`Project "${p.name}" is archived`);
    }
    if (scope.bound && s.projectId !== scope.bound.id) {
      throw new Error(
        `In this project chat you can only manage schedules for "${scope.bound.name}", not "${p.name}".`,
      );
    }
    if (scope.led && !scope.led.some((one) => one.id === s.projectId)) {
      throw new Error(
        "Outside the active code projects you manage in this turn",
      );
    }
    return s;
  };

  const resolveProject = (
    asked: string | undefined,
    scope: ReturnType<typeof getScope>,
  ): ProjectRecord => {
    const wanted = asked?.trim() ?? "";
    if (scope.bound) {
      if (!wanted) return scope.bound;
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
    if (!wanted) {
      throw new Error(
        "this chat is not bound to a project; call list_projects and pass `project`.",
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
    const dir = wanted
      ? dirs.find((d) => d.id === wanted || d.path === wanted)
      : project.mode === "git"
        ? dirs[0]
        : (project.primary ?? dirs[0]);
    if (!dir) {
      throw new Error(
        wanted
          ? `Directory "${wanted}" not in "${project.name}". Available: ${dirs.map((d) => d.path).join(", ")}`
          : `Project "${project.name}" has no bound working directory`,
      );
    }
    return dir;
  };

  const resolveAgent = (asked: string, targetMachineId: string): string => {
    const wanted = asked.trim();
    const regular = deps.agents.list().filter((a) => a.systemRole === null);
    let found = regular.find((a) => a.id === wanted);
    if (!found) {
      const lower = wanted.toLowerCase();
      const hits = regular.filter(
        (a) => !deps.runtimeOnly?.(a.id) && a.name.toLowerCase() === lower,
      );
      if (hits.length > 1) {
        throw new Error(
          `Agent "${wanted}" is ambiguous; pass its id: ${hits.map((a) => a.id).join(", ")}`,
        );
      }
      found = hits[0];
    }
    if (!found) {
      throw new Error(
        `No regular agent matches "${wanted}"; call list_agents.`,
      );
    }
    const m = found.machineId ?? deps.primaryId;
    if (m !== targetMachineId) {
      throw new Error(
        `Agent "${found.name}" runs on ${deps.machineName(m)}, not ${deps.machineName(targetMachineId)}.`,
      );
    }
    return found.id;
  };

  const enforceCadence = (cron: string, timezone: string) => {
    const expr = cron.trim();
    const cronErr = validateCronExpression(expr);
    if (cronErr) throw new Error(cronErr);
    const tzErr = validateScheduleTimezone(timezone);
    if (tzErr) throw new Error(tzErr);
    const gap = minCronIntervalMinutes(expr);
    if (gap === null) throw new Error(`Cron '${expr}' never matches any date`);
    if (gap < minInterval) {
      throw new Error(
        `Cron '${expr}' fires every ${gap} min, below the ${minInterval}-minute minimum for agent-managed schedules.`,
      );
    }
    if (previewNextCronRuns(expr, timezone, now(), 1).length === 0) {
      throw new Error(`Cron '${expr}' has no upcoming runs in '${timezone}'`);
    }
  };

  const enforceQuotas = (opts: {
    projectId: string;
    becomingActive: boolean;
    creatingNew: boolean;
    excludeId?: string;
  }) => {
    const others = deps.schedules
      .listViews()
      .filter((s) => s.id !== opts.excludeId);
    if (
      opts.creatingNew &&
      others.filter((s) => s.status !== "completed").length >=
        maxNonCompletedTotal
    ) {
      throw new Error(
        `Schedule limit reached: max ${maxNonCompletedTotal} non-completed schedules on host.`,
      );
    }
    if (!opts.becomingActive) return;
    if (others.filter((s) => s.status === "active").length >= maxActiveTotal) {
      throw new Error(
        `Active schedule limit reached: max ${maxActiveTotal} active on host.`,
      );
    }
    if (
      others.filter(
        (s) => s.status === "active" && s.projectId === opts.projectId,
      ).length >= maxActivePerProject
    ) {
      throw new Error(
        `Active schedule limit reached for "${projectName(opts.projectId)}" (max ${maxActivePerProject}).`,
      );
    }
  };

  const formatSummary = (s: ScheduleView, previewCount = 3): string => {
    const isRemote = s.machineId !== deps.primaryId;
    const host = isRemote
      ? `${deps.machineName(s.machineId)} (${s.remoteSyncedAt !== null ? "synced" : "pending SSH sync"})`
      : deps.machineName(s.machineId);
    const lines = [
      `Schedule: ${s.name || "(unnamed)"} (id: ${s.id}) [${s.status}]`,
      `Created by: ${creatorLabel(s)} | Project: ${projectName(s.projectId)} (${s.cwd}) on ${host}`,
      `Executor: ${executorLabel(s)}${s.model ? ` | Model: ${s.model}` : ""}${s.thinkingLevel ? ` | Thinking: ${s.thinkingLevel}` : ""}`,
      `Cadence: ${s.cron} (${s.timezone}) | Isolation: ${s.isolation} | Runs: ${s.runCount}/${s.maxRuns ?? "∞"}`,
    ];
    if (s.status === "active") {
      const next = previewNextCronRuns(s.cron, s.timezone, now(), previewCount);
      if (next.length > 0) {
        lines.push(
          `Upcoming runs: ${next.map((ts) => new Date(ts).toISOString()).join(", ")}`,
        );
      }
    }
    if (s.lastError) lines.push(`Last error: ${s.lastError}`);
    if (
      isRemote &&
      s.remoteSyncedAt === null &&
      !deps.machineOnline?.(s.machineId)
    ) {
      lines.push(
        `Note: SSH host "${deps.machineName(s.machineId)}" is currently offline; saved locally and will sync on reconnect.`,
      );
    }
    return lines.join("\n");
  };

  const listSchedulesTool: HostTool = {
    name: "list_schedules",
    description:
      "List recurring schedules in scope, or pass `id` to inspect one (full prompt, next 5 runs, recent runs).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        project: { type: "string" },
        status: { type: "string", enum: [...SCHEDULE_STATUSES] },
        query: { type: "string" },
        include_completed: { type: "boolean" },
        runs_limit: { type: "integer" },
      },
      additionalProperties: false,
    },
    handler(input) {
      try {
        const id = str(input, "id")?.trim();
        if (id) {
          const s = requireSchedule(id);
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
                    throw new Error("runs_limit must be 1..20");
                  })();
          const runs = deps.schedules.listRuns(s.id, limit);
          const runsText =
            runs.length === 0
              ? "Recent runs: none."
              : `Recent runs (${runs.length}):\n${runs
                  .map(
                    (r) =>
                      `  - [${r.status}, ${r.trigger}] ${new Date(r.startedAt).toISOString()} — ${r.error ? `error: ${clip(r.error, 120)}` : clip(r.output ?? "(no output)", 120)}`,
                  )
                  .join("\n")}`;
          return [formatSummary(s, 5), `Prompt:\n${s.prompt}`, runsText].join(
            "\n\n",
          );
        }

        const scope = getScope();
        const filterProj = str(input, "project")?.trim()
          ? resolveProject(str(input, "project"), scope)
          : undefined;
        const status = str(input, "status")?.trim() as
          | ScheduleStatus
          | undefined;
        const includeCompleted =
          optBool(input, "include_completed") === true ||
          status === "completed";
        const query = (str(input, "query") ?? "").trim().toLowerCase();

        const rows = deps.schedules
          .listViews()
          .filter(
            (s) =>
              inScope(s, scope) &&
              (!filterProj || s.projectId === filterProj.id) &&
              (includeCompleted || s.status !== "completed") &&
              (!status || s.status === status) &&
              (!query ||
                s.name.toLowerCase().includes(query) ||
                s.prompt.toLowerCase().includes(query)),
          );
        if (rows.length === 0) return "No matching schedules found.";
        return `${rows.length} schedule${rows.length === 1 ? "" : "s"}:\n${rows
          .map(
            (s) =>
              `- ${s.name || "(unnamed)"} (id: ${s.id}) [${s.status}] — ${projectName(s.projectId)}, ${executorLabel(s)}, ${s.cron} (${s.timezone}), by: ${creatorLabel(s)} — "${clip(s.prompt, 80)}"`,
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
      "Create, update, pause, resume, or delete a recurring schedule on Yuki's unified local/SSH scheduler " +
      "(>= 5m cadence). Only call when the user asks.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...MANAGE_ACTIONS] },
        id: { type: "string" },
        name: { type: "string" },
        prompt: { type: "string" },
        cron: { type: "string" },
        timezone: { type: "string" },
        project: { type: "string" },
        directory: { type: "string" },
        agent: { type: ["string", "null"] },
        runtime: { type: ["string", "null"] },
        model: { type: ["string", "null"] },
        thinking_level: { type: ["string", "null"] },
        isolation: { type: "string", enum: [...SCHEDULE_ISOLATIONS] },
        archive_on_finish: { type: "boolean" },
        max_runs: { type: ["integer", "null"] },
        paused: { type: "boolean" },
        allow_duplicate: { type: "boolean" },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async handler(input) {
      try {
        const action = str(input, "action");
        if (
          !action ||
          !(MANAGE_ACTIONS as readonly string[]).includes(action)
        ) {
          throw new Error(`action must be ${MANAGE_ACTIONS.join(", ")}`);
        }

        if (action === "pause") {
          const cur = requireSchedule(str(input, "id") ?? "");
          return `Paused schedule.\n\n${formatSummary(await deps.schedules.pauseSchedule(cur.id))}`;
        }
        if (action === "resume") {
          const cur = requireSchedule(str(input, "id") ?? "");
          if (cur.status === "paused") {
            enforceCadence(cur.cron, cur.timezone);
            enforceQuotas({
              projectId: cur.projectId,
              becomingActive: true,
              creatingNew: false,
              excludeId: cur.id,
            });
          }
          return `Resumed schedule.\n\n${formatSummary(await deps.schedules.resumeSchedule(cur.id))}`;
        }
        if (action === "delete") {
          const cur = requireSchedule(str(input, "id") ?? "");
          if (!(await deps.schedules.deleteSchedule(cur.id))) {
            throw new Error(`Schedule '${cur.id}' was already deleted.`);
          }
          return `Deleted schedule "${cur.name || cur.id}" (id: ${cur.id}).`;
        }

        const rawAgent = optNullStr(input, "agent");
        const rawRuntime = optNullStr(input, "runtime");
        const hasAgent = typeof rawAgent === "string" && rawAgent.trim() !== "";
        const hasRuntime =
          typeof rawRuntime === "string" && rawRuntime.trim() !== "";
        if (hasAgent && hasRuntime) {
          throw new Error("Pass either `agent` or `runtime`, not both.");
        }

        if (action === "create") {
          const scope = getScope();
          const name = boundedText(
            str(input, "name") ?? "",
            "name",
            AGENT_MAX_SCHEDULE_NAME_CHARS,
          );
          const prompt = boundedText(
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
          const dir = resolveDirectory(project, str(input, "directory"));
          const self = deps.agents.get(ctx.agentId);
          const agentId = hasAgent
            ? resolveAgent(rawAgent, dir.machineId)
            : !hasRuntime &&
                self?.systemRole === null &&
                (self.machineId ?? deps.primaryId) === dir.machineId
              ? self.id
              : null;

          const paused = optBool(input, "paused") === true;
          enforceQuotas({
            projectId: project.id,
            becomingActive: !paused,
            creatingNew: true,
          });
          if (optBool(input, "allow_duplicate") !== true) {
            const normCron = cron.replace(/\s+/g, " ");
            const hit = deps.schedules
              .listViews()
              .find(
                (s) =>
                  s.status !== "completed" &&
                  s.projectId === project.id &&
                  s.directoryId === dir.id &&
                  s.cron.trim().replace(/\s+/g, " ") === normCron &&
                  (s.name.trim().toLowerCase() === name.toLowerCase() ||
                    s.prompt.trim() === prompt),
              );
            if (hit) {
              throw new Error(
                `A non-completed schedule already exists: "${hit.name || hit.id}" (id: ${hit.id}). Use action "update" or allow_duplicate: true.`,
              );
            }
          }

          const created = await deps.schedules.createSchedule({
            name,
            prompt,
            projectId: project.id,
            directoryId: dir.id,
            agentId,
            runtimeId: hasRuntime ? rawRuntime.trim() : null,
            model: optNullStr(input, "model")?.trim() || null,
            thinkingLevel: optNullStr(input, "thinking_level")?.trim() || null,
            cron,
            timezone,
            isolation: (str(input, "isolation") ??
              "local") as ScheduleIsolation,
            archiveOnFinish: optBool(input, "archive_on_finish") ?? true,
            maxRuns: parseMaxRuns(input) ?? null,
            initialStatus: paused ? "paused" : "active",
            createdByKind: "agent",
            createdByAgentId: ctx.agentId,
            createdByConversationId: scope.conversation?.id ?? null,
          });
          return `Created schedule.\n\n${formatSummary(created)}`;
        }

        // action === "update"
        const cur = requireSchedule(str(input, "id") ?? "");
        const scope = getScope();
        const patch: ScheduleUpdateInput = { id: cur.id };
        const nextName = str(input, "name");
        if (nextName !== undefined) {
          patch.name = boundedText(
            nextName,
            "name",
            AGENT_MAX_SCHEDULE_NAME_CHARS,
          );
        }
        const nextPrompt = str(input, "prompt");
        if (nextPrompt !== undefined) {
          patch.prompt = boundedText(
            nextPrompt,
            "prompt",
            AGENT_MAX_SCHEDULE_PROMPT_CHARS,
          );
        }
        let targetProjectId = cur.projectId;
        let targetMachineId = cur.machineId;
        if (
          str(input, "project") !== undefined ||
          str(input, "directory") !== undefined
        ) {
          const project =
            str(input, "project") !== undefined
              ? resolveProject(str(input, "project"), scope)
              : deps.projects.get(cur.projectId)!;
          const dir = resolveDirectory(
            project,
            str(input, "directory") ??
              (project.id === cur.projectId ? cur.directoryId : undefined),
          );
          patch.projectId = project.id;
          patch.directoryId = dir.id;
          targetProjectId = project.id;
          targetMachineId = dir.machineId;
        }
        const effectiveCron = str(input, "cron")?.trim() ?? cur.cron;
        const effectiveTz = str(input, "timezone")?.trim() ?? cur.timezone;
        if (str(input, "cron") !== undefined) {
          enforceCadence(effectiveCron, effectiveTz);
          patch.cron = effectiveCron;
        }
        if (str(input, "timezone") !== undefined) patch.timezone = effectiveTz;
        if (rawAgent !== undefined) {
          patch.agentId = hasAgent
            ? resolveAgent(rawAgent, targetMachineId)
            : null;
          if (hasAgent && rawRuntime === undefined) patch.runtimeId = null;
        }
        if (rawRuntime !== undefined) {
          patch.runtimeId = hasRuntime ? rawRuntime.trim() : null;
          if (hasRuntime && rawAgent === undefined) patch.agentId = null;
        }
        const rawModel = optNullStr(input, "model");
        if (rawModel !== undefined) patch.model = rawModel?.trim() || null;
        const rawThinking = optNullStr(input, "thinking_level");
        if (rawThinking !== undefined) {
          patch.thinkingLevel = rawThinking?.trim() || null;
        }
        const rawIsolation = str(input, "isolation");
        if (rawIsolation !== undefined) {
          patch.isolation = rawIsolation as ScheduleIsolation;
        }
        const rawArchive = optBool(input, "archive_on_finish");
        if (rawArchive !== undefined) patch.archiveOnFinish = rawArchive;
        const rawMaxRuns = parseMaxRuns(input);
        const reactivating =
          rawMaxRuns !== undefined &&
          cur.status === "completed" &&
          (rawMaxRuns === null || cur.runCount < rawMaxRuns);
        if (rawMaxRuns !== undefined) patch.maxRuns = rawMaxRuns;
        if (Object.keys(patch).length === 1) {
          throw new Error("Pass at least one field to update.");
        }
        if (reactivating) enforceCadence(effectiveCron, effectiveTz);
        if (
          reactivating ||
          (cur.status === "active" && targetProjectId !== cur.projectId)
        ) {
          enforceQuotas({
            projectId: targetProjectId,
            becomingActive: true,
            creatingNew: false,
            excludeId: cur.id,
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

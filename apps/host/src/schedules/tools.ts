/*
 * Agent MCP tools for autonomous schedule management (`yuki` MCP server):
 * - `list_schedules`: read-only list in scope, or inspect one schedule (`id`) with full prompt,
 *   creator provenance, next 5 upcoming runs, and recent runs.
 * - `manage_schedule`: `action: "create" | "update" | "pause" | "resume" | "delete"` backed
 *   by the same schedule operations as the client.
 */
import type { HostTool, HostToolResult } from "@botiverse/oar/mcp";
import {
  previewNextCronRuns,
  SCHEDULE_ISOLATIONS,
  SCHEDULE_STATUSES,
  validateScheduleTimezone,
  type ScheduleUpdateInput,
  type ScheduleView,
} from "@yuki/client-contracts";
import { parseIsolation } from "./definition";
import {
  scheduleAccess,
  type ScheduleToolsDeps,
  type ScheduleToolContext,
} from "./agent-access";

export type { ScheduleToolsDeps, ScheduleToolContext } from "./agent-access";
export type { ScheduleGuardrailLimits } from "./agent-policy";

type ToolInput = Readonly<Record<string, unknown>>;
type Access = ReturnType<typeof scheduleAccess>;

export { AGENT_MIN_SCHEDULE_INTERVAL_MINUTES } from "./agent-policy";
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

const failure = (error: unknown): HostToolResult => ({
  content: [
    {
      type: "text",
      text: error instanceof Error ? error.message : String(error),
    },
  ],
  isError: true,
});

const str = (input: ToolInput, key: string): string | undefined => {
  const v = input[key];
  if (v !== undefined && typeof v !== "string") {
    throw new Error(`${key} must be a string`);
  }
  return v;
};

const optNullStr = (
  input: ToolInput,
  key: string,
): string | null | undefined => {
  const v = input[key];
  if (v !== undefined && v !== null && typeof v !== "string") {
    throw new Error(`${key} must be a string or null`);
  }
  return v;
};

const optBool = (input: ToolInput, key: string): boolean | undefined => {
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
    const tz = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && validateScheduleTimezone(tz) === null) return tz;
  } catch {
    // Fall back to UTC.
  }
  return "UTC";
}

function clip(text: string, max: number): string {
  const one = text.replaceAll(/\s+/gu, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

export function sessionScheduleTools(
  deps: ScheduleToolsDeps,
  ctx: ScheduleToolContext,
): HostTool[] {
  const now = deps.now ?? Date.now;
  const access = scheduleAccess(deps, ctx);
  const { getScope, requireSchedule, inScope, resolveProject } = access;

  const projectName = (id: string): string => deps.projects.get(id)?.name ?? id;

  const executorLabel = (s: ScheduleView): string => {
    const agent = s.agentId ? deps.agents.get(s.agentId) : undefined;
    if (!agent) return s.runtimeId ?? "default";
    return deps.runtimeOnly?.(agent.id)
      ? `runtime ${s.runtimeId ?? agent.runtime}`
      : `${agent.name} (${agent.runtime})`;
  };

  const creatorLabel = (s: ScheduleView): string => {
    if (s.createdByKind !== "agent") return "user";
    const name = s.createdByAgentId
      ? deps.agents.get(s.createdByAgentId)?.name
      : undefined;
    return name ? `agent:${name}` : "agent";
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
          const limit = input.runs_limit === undefined ? 5 : input.runs_limit;
          if (
            typeof limit !== "number" ||
            !Number.isInteger(limit) ||
            limit < 1 ||
            limit > 20
          )
            throw new Error("runs_limit must be 1..20");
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
        const project = str(input, "project")?.trim();
        const filterProj = project ? resolveProject(project, scope) : undefined;
        const status = str(input, "status")?.trim();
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
        if (!action || !MANAGE_ACTIONS.some((item) => item === action)) {
          throw new Error(`action must be ${MANAGE_ACTIONS.join(", ")}`);
        }

        if (action === "pause") {
          const cur = requireSchedule(str(input, "id") ?? "");
          return `Paused schedule.\n\n${formatSummary(await deps.schedules.pauseSchedule(cur.id))}`;
        }
        if (action === "resume") {
          const cur = requireSchedule(str(input, "id") ?? "");
          return `Resumed schedule.\n\n${formatSummary(await deps.schedules.resumeSchedule(cur.id, { limits: deps.limits }))}`;
        }
        if (action === "delete") {
          const cur = requireSchedule(str(input, "id") ?? "");
          if (!(await deps.schedules.deleteSchedule(cur.id))) {
            throw new Error(`Schedule '${cur.id}' was already deleted.`);
          }
          return `Deleted schedule "${cur.name || cur.id}" (id: ${cur.id}).`;
        }

        const plan = await savePlan(input, action, deps, ctx, access);
        return `${action === "create" ? "Created" : "Updated"} schedule.\n\n${formatSummary(plan)}`;
      } catch (error) {
        return failure(error);
      }
    },
  };

  return [listSchedulesTool, manageScheduleTool];
}

function savePlan(
  input: ToolInput,
  action: string,
  deps: ScheduleToolsDeps,
  ctx: ScheduleToolContext,
  access: Access,
): Promise<ScheduleView> {
  const {
    getScope,
    requireSchedule,
    resolveProject,
    resolveDirectory,
    resolveAgent,
  } = access;
  const rawAgent = optNullStr(input, "agent");
  const rawRuntime = optNullStr(input, "runtime");
  const hasAgent = typeof rawAgent === "string" && rawAgent.trim() !== "";
  const hasRuntime = typeof rawRuntime === "string" && rawRuntime.trim() !== "";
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
    const timezone = str(input, "timezone")?.trim() || hostTimezone();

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
    return deps.schedules.createSchedule(
      {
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
        isolation: parseIsolation(str(input, "isolation")),
        archiveOnFinish: optBool(input, "archive_on_finish") ?? true,
        maxRuns: parseMaxRuns(input) ?? null,
        initialStatus: paused ? "paused" : "active",
        createdByKind: "agent",
        createdByAgentId: ctx.agentId,
        createdByConversationId: scope.conversation?.id ?? null,
      },
      {
        limits: deps.limits,
        allowDuplicate: optBool(input, "allow_duplicate") === true,
      },
    );
  }

  // action === "update"
  const cur = requireSchedule(str(input, "id") ?? "");
  const scope = getScope();
  const patch: ScheduleUpdateInput = { id: cur.id };
  const nextName = str(input, "name");
  if (nextName !== undefined) {
    patch.name = boundedText(nextName, "name", AGENT_MAX_SCHEDULE_NAME_CHARS);
  }
  const nextPrompt = str(input, "prompt");
  if (nextPrompt !== undefined) {
    patch.prompt = boundedText(
      nextPrompt,
      "prompt",
      AGENT_MAX_SCHEDULE_PROMPT_CHARS,
    );
  }
  let targetMachineId = cur.machineId;
  const projectName = str(input, "project");
  const directory = str(input, "directory");
  if (projectName !== undefined || directory !== undefined) {
    const project =
      projectName !== undefined
        ? resolveProject(projectName, scope)
        : deps.projects.get(cur.projectId);
    if (!project) throw new Error(`Project '${cur.projectId}' not found`);
    const dir = resolveDirectory(
      project,
      directory ?? (project.id === cur.projectId ? cur.directoryId : undefined),
    );
    patch.projectId = project.id;
    patch.directoryId = dir.id;
    targetMachineId = dir.machineId;
  }
  const cron = str(input, "cron");
  if (cron !== undefined) patch.cron = cron.trim();
  const timezone = str(input, "timezone");
  if (timezone !== undefined) patch.timezone = timezone.trim();
  if (rawAgent !== undefined) {
    patch.agentId = hasAgent ? resolveAgent(rawAgent, targetMachineId) : null;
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
    patch.isolation = parseIsolation(rawIsolation);
  }
  const rawArchive = optBool(input, "archive_on_finish");
  if (rawArchive !== undefined) patch.archiveOnFinish = rawArchive;
  const rawMaxRuns = parseMaxRuns(input);
  if (rawMaxRuns !== undefined) patch.maxRuns = rawMaxRuns;
  if (Object.keys(patch).length === 1) {
    throw new Error("Pass at least one field to update.");
  }
  return deps.schedules.updateSchedule(patch, { limits: deps.limits });
}

import {
  SUBSCRIPTION_SOURCES,
  type AgentView,
  type BoardTaskView,
  type ConversationSummary,
  type MachineView,
  type ProjectView,
  type SubscriptionMachine,
  type SubscriptionPool,
  type SubscriptionReading,
  type SubscriptionSource,
  type SubscriptionWindow,
} from "@yuki/client-contracts";
import { uiText } from "../i18n";

const hour = 3_600_000;

export const subscriptionNames: Record<SubscriptionSource, string> = {
  antigravity: "Antigravity",
  cursor: "Cursor",
  codex: "Codex",
  claude: "Claude Code",
  vibe: "Mistral Vibe",
  magpie: "Magpie",
};

export interface SubscriptionSummary {
  /** Stable key across default-home (`source`) and isolated-profile (`source:profileId`) readings. */
  key: string;
  reading: SubscriptionReading;
  peak: number;
  label: string;
}

export function readingKey(
  reading: Pick<SubscriptionReading, "source" | "profileId">,
): string {
  return reading.profileId !== undefined && reading.profileId !== ""
    ? `${reading.source}:${reading.profileId}`
    : reading.source;
}

export function subscriptionDisplayName(
  reading: Pick<SubscriptionReading, "source" | "profileLabel">,
): string {
  const base = subscriptionNames[reading.source];
  return reading.profileLabel !== undefined && reading.profileLabel !== ""
    ? `${base} · ${reading.profileLabel}`
    : base;
}

export interface SubscriptionHostEntry {
  machine: MachineView;
  subscription: SubscriptionMachine | undefined;
  summaries: SubscriptionSummary[];
  online: boolean;
  pending: boolean;
}

export interface SubscriptionContextInput {
  taskId?: string | null | undefined;
  conversationId?: string | null | undefined;
  projectId?: string | null | undefined;
  primaryId: string | undefined;
  tasks: readonly BoardTaskView[];
  conversations: readonly ConversationSummary[];
  projects: readonly ProjectView[];
  agents: readonly AgentView[];
  machines: readonly MachineView[];
  eligibleMachineIds: ReadonlySet<string>;
  hostOpen: boolean;
}

export function windowDuration(w: SubscriptionWindow): string {
  const ms = w.durationMs;
  if (ms === undefined || ms === 0) {
    return w.label;
  }
  if (ms === 168 * hour) {
    return uiText("subWeek");
  }
  if (ms % (24 * hour) === 0) {
    return uiText("subDays", { n: ms / (24 * hour) });
  }
  if (ms % hour === 0) {
    return uiText("subHours", { n: ms / hour });
  }
  return uiText("subMinutes", { n: Math.round(ms / 60_000) });
}

export function poolName(pool: SubscriptionPool): string {
  const name = pool.name ?? "";
  if (/^gemini( models)?$/iu.test(name)) {
    return "Gemini";
  }
  if (/claude.*gpt/iu.test(name)) {
    return "Claude/GPT";
  }
  if (name === "Cursor Models") {
    return uiText("subCursor");
  }
  return name;
}

export function windowUsedRatio(
  w: SubscriptionWindow,
  now: number,
): number | undefined {
  if (w.resetsAt !== undefined && w.resetsAt <= now) {
    return undefined;
  }
  return Number.isFinite(w.usedRatio) && w.usedRatio >= 0 && w.usedRatio <= 1
    ? w.usedRatio
    : undefined;
}

export function readingProblem(reading: SubscriptionReading): string {
  switch (reading.reason) {
    case "machine_offline":
      return uiText("subOffline");
    case "not_installed":
      return uiText("subNotInstalled");
    case "credentials_rejected":
    case "credentials_expired":
    case "not_signed_in":
    case "credentials_missing":
      return uiText("subSignIn");
    case "no_subscription":
      return uiText("subNoPlan");
    case "rate_limited":
      return uiText("subLimit");
    case "timeout":
      return uiText("subTimeout");
    case "usage_unsupported":
    case "scope_missing":
      return uiText("subUnsupported");
    case "provider_error":
    case "unknown":
    case "unreadable":
    case undefined:
      break;
  }
  return uiText(reading.status === "error" ? "subFailed" : "subNoData");
}

export function windowName(
  source: SubscriptionSource,
  pool: SubscriptionPool,
  w: SubscriptionWindow,
): string {
  if (source === "cursor") {
    return uiText("subBilling");
  }
  if (source === "vibe") {
    return `Vibe ${uiText("subBilling")}`;
  }
  return pool.scope === "unknown" ? w.label : windowDuration(w);
}

export function readingSummary(
  reading: SubscriptionReading,
  now: number,
): SubscriptionSummary | undefined {
  let peak: number | undefined = undefined;
  let label = "";
  for (const pool of reading.pools) {
    for (const w of pool.windows) {
      const used = windowUsedRatio(w, now);
      if (used === undefined || (peak !== undefined && used <= peak)) {
        continue;
      }
      peak = used;
      label = [poolName(pool), windowName(reading.source, pool, w)]
        .filter(Boolean)
        .join(" ");
    }
  }
  return peak === undefined
    ? undefined
    : { key: readingKey(reading), reading, peak, label };
}

export function machineSummaries(
  subscription: SubscriptionMachine | undefined,
  now: number,
): SubscriptionSummary[] {
  const readings = subscription?.readings ?? [];
  const profileReadings = subscription?.profileReadings ?? [];
  if (readings.length === 0 && profileReadings.length === 0) {
    return [];
  }
  const base = SUBSCRIPTION_SOURCES.flatMap((source) => {
    const reading = readings.find((r) => r.source === source);
    if (
      !reading ||
      reading.status === "idle" ||
      reading.status === "unavailable"
    ) {
      return [];
    }
    return readingSummary(reading, now) ?? [];
  });
  const profiles = profileReadings.flatMap((reading) => {
    if (reading.status === "idle" || reading.status === "unavailable") {
      return [];
    }
    return readingSummary(reading, now) ?? [];
  });
  return [...base, ...profiles];
}

const rank = (entry: SubscriptionHostEntry): 1 | 3 | 2 | 0 => {
  if (entry.machine.kind === "primary") {
    return 0;
  }
  if (entry.online) {
    return 1;
  }
  if (entry.pending) {
    return 2;
  }
  return 3;
};

/**
 * Stable host ordering across both the bottom carousel and the all-hosts overview popover:
 * primary machine first, then online machines in host order, then offline/pending machines.
 */
export function orderSubscriptionHosts(
  machines: readonly MachineView[],
  subscriptions: readonly SubscriptionMachine[],
  hostOpen: boolean,
  now: number,
): SubscriptionHostEntry[] {
  const subById = new Map<string, SubscriptionMachine>();
  for (const sub of subscriptions) {
    subById.set(sub.machineId, sub);
  }
  const indexed = machines.map((machine, index) => {
    const subscription = subById.get(machine.id);
    const summaries = machineSummaries(subscription, now);
    const online = hostOpen && machine.status === "online";
    const pending = hostOpen && machine.status === "pending";
    return {
      entry: { machine, subscription, summaries, online, pending },
      index,
    };
  });
  indexed.sort((a, b) => {
    const diff = rank(a.entry) - rank(b.entry);
    return diff !== 0 ? diff : a.index - b.index;
  });
  return indexed.map((item) => item.entry);
}

/**
 * Resolve the preferred initial host for the current task, conversation, or project.
 * Never returns a dead-end for cross-machine Git projects (`project.machineId === null`):
 * prefers task/session executor machine, then bound online checkout host with valid readings,
 * then primary host.
 */
export function resolvePreferredSubscriptionMachine(
  input: SubscriptionContextInput,
): string | undefined {
  const task =
    input.taskId !== undefined && input.taskId !== null && input.taskId !== ""
      ? input.tasks.find((one) => one.id === input.taskId)
      : undefined;
  if (
    task?.machineId !== undefined &&
    task.machineId !== null &&
    task.machineId !== ""
  ) {
    return task.machineId;
  }
  const taskExecutorId =
    task?.assigneeAgentId ??
    (task?.createdBy.kind === "agent" ? task.createdBy.agentId : null);
  if (taskExecutorId !== null && taskExecutorId !== "") {
    const executor = input.agents.find((one) => one.id === taskExecutorId);
    if (
      executor?.machineId !== undefined &&
      executor.machineId !== null &&
      executor.machineId !== ""
    ) {
      return executor.machineId;
    }
  }

  const conversation =
    input.conversationId !== undefined &&
    input.conversationId !== null &&
    input.conversationId !== ""
      ? input.conversations.find((one) => one.id === input.conversationId)
      : undefined;
  const workspaceTaskId = conversation?.workspaceTask?.taskId;
  if (workspaceTaskId !== undefined && workspaceTaskId !== "") {
    const wsTask = input.tasks.find((one) => one.id === workspaceTaskId);
    if (
      wsTask?.machineId !== undefined &&
      wsTask.machineId !== null &&
      wsTask.machineId !== ""
    ) {
      return wsTask.machineId;
    }
  }
  const convAgentId =
    conversation?.directAgentId ??
    conversation?.leaderId ??
    conversation?.stewardId ??
    conversation?.participants[0]?.agentId;
  if (convAgentId !== undefined && convAgentId !== "") {
    const agent = input.agents.find((one) => one.id === convAgentId);
    if (
      agent?.machineId !== undefined &&
      agent.machineId !== null &&
      agent.machineId !== ""
    ) {
      return agent.machineId;
    }
  }

  const projectId =
    input.projectId ?? task?.projectId ?? conversation?.projectId;
  const project =
    projectId !== undefined && projectId !== ""
      ? input.projects.find((one) => one.id === projectId)
      : undefined;
  if (project) {
    if (project.machineId !== null && project.machineId !== "") {
      return project.machineId;
    }
    const checkoutIds = collectGitProjectMachines(project);
    if (checkoutIds.length > 0) {
      const onlineIds = new Set(
        input.machines
          .filter((m) => input.hostOpen && m.status === "online")
          .map((m) => m.id),
      );
      const lastUsed = new Map<string, number>();
      for (const config of project.machineConfigs ?? []) {
        if (config.lastUsedAt !== null) {
          lastUsed.set(config.machineId, config.lastUsedAt);
        }
      }
      const ranked = checkoutIds.map((id, index) => ({
        id,
        index,
        online: onlineIds.has(id),
        eligible: input.eligibleMachineIds.has(id),
        usedAt: lastUsed.get(id) ?? -1,
        primary: id === input.primaryId,
      }));
      const sorted = ranked.toSorted((a, b) => {
        const tierDiff = checkoutTier(a) - checkoutTier(b);
        if (tierDiff !== 0) {
          return tierDiff;
        }
        if (a.usedAt !== b.usedAt) {
          return b.usedAt - a.usedAt;
        }
        if (a.primary !== b.primary) {
          return a.primary ? -1 : 1;
        }
        return a.index - b.index;
      });
      const best = sorted.at(0);
      if (best && (best.online || best.eligible)) {
        return best.id;
      }
    }
  }

  return input.primaryId;
}

function checkoutTier(item: {
  online: boolean;
  eligible: boolean;
}): 0 | 1 | 2 | 3 {
  if (item.online && item.eligible) {
    return 0;
  }
  if (item.online) {
    return 1;
  }
  if (item.eligible) {
    return 2;
  }
  return 3;
}

function collectGitProjectMachines(project: ProjectView): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const checkout of project.checkouts ?? []) {
    if (checkout.machineId && !seen.has(checkout.machineId)) {
      seen.add(checkout.machineId);
      ids.push(checkout.machineId);
    }
  }
  for (const dir of project.directories ?? []) {
    if (dir.machineId && !seen.has(dir.machineId)) {
      seen.add(dir.machineId);
      ids.push(dir.machineId);
    }
  }
  return ids;
}

/** Pick the next machine id in the carousel order, wrapping around to the start. */
export function nextCarouselMachineId(
  eligibleIds: readonly string[],
  currentId: string | undefined,
): string | undefined {
  if (eligibleIds.length === 0) {
    return undefined;
  }
  if (eligibleIds.length === 1) {
    return eligibleIds[0];
  }
  const index =
    currentId !== undefined && currentId !== ""
      ? eligibleIds.indexOf(currentId)
      : -1;
  return eligibleIds[(index + 1) % eligibleIds.length];
}

/**
 * Host-side context source inventory and cached runtime breakdown helpers.
 *
 * Keeps persistence parsing, baseline derivation for cold/pre-upgrade sessions, and view assembly
 * in one pure module so `sessions/index.ts` stays focused on session lifecycle.
 */
import type { ContextBreakdown } from "@botiverse/oar";
import type {
  HostContextSourceDetail,
  HostContextSourceItem,
  SessionHostContextSources,
} from "@yuki/client-contracts";

const MAX_DETAIL_ITEMS = 32;
const MAX_ITEM_NAME_CHARS = 200;

export interface StoredLaunchContextSources {
  readonly observedAt: number;
  readonly runtime: string;
  readonly supportsBreakdown?: boolean | undefined;
  readonly instructions?:
    | {
        readonly chars: number;
        readonly mode: "appendSystemPrompt" | "firstTurn" | "keptOnResume";
        readonly hasProjectStyle?: boolean | undefined;
      }
    | undefined;
  readonly rustAcceleration?: { readonly chars: number } | undefined;
  readonly mcpServers?: readonly string[] | undefined;
  readonly additionalDirectories?: readonly string[] | undefined;
  readonly disallowedTools?: readonly string[] | undefined;
  readonly restriction?: "leader" | "bug_review" | undefined;
}

export interface StoredTurnContextSources {
  readonly observedAt: number;
  readonly memory?: { readonly chars: number } | undefined;
  readonly leaderOverview?: { readonly chars: number } | undefined;
  readonly sharedReports?:
    | { readonly chars: number; readonly count: number }
    | undefined;
  readonly briefing?:
    | {
        readonly chars: number;
        readonly mode:
          | "briefing"
          | "transfer"
          | "task_briefing"
          | "review_prompt"
          | "slash";
      }
    | undefined;
  readonly attachments?:
    | {
        readonly files: number;
        readonly images: number;
        readonly artifacts: number;
        readonly items: readonly HostContextSourceDetail[];
      }
    | undefined;
}

export interface StoredSessionContextSources {
  readonly launch?: StoredLaunchContextSources | undefined;
  readonly lastTurn?: StoredTurnContextSources | undefined;
}

export interface BaselineLaunchSources {
  readonly instructionsChars: number;
  readonly hasProjectStyle: boolean;
  readonly mcpServers: readonly string[];
  readonly additionalDirectories: readonly string[];
  readonly disallowedTools: readonly string[];
  readonly restriction?: "leader" | "bug_review" | undefined;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeNames(values: readonly string[] | undefined): string[] {
  if (!values?.length) return [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const clipped =
      trimmed.length > MAX_ITEM_NAME_CHARS
        ? `${trimmed.slice(0, MAX_ITEM_NAME_CHARS - 1)}…`
        : trimmed;
    if (seen.has(clipped)) continue;
    seen.add(clipped);
    unique.push(clipped);
    if (unique.length >= MAX_DETAIL_ITEMS) break;
  }
  return unique;
}

export function sanitizeDetailItems(
  items: readonly HostContextSourceDetail[] | undefined,
): HostContextSourceDetail[] {
  if (!items?.length) return [];
  const out: HostContextSourceDetail[] = [];
  for (const entry of items) {
    const name = entry.name.trim();
    if (!name) continue;
    const clipped =
      name.length > MAX_ITEM_NAME_CHARS
        ? `${name.slice(0, MAX_ITEM_NAME_CHARS - 1)}…`
        : name;
    out.push({
      name: clipped,
      ...(entry.chars !== undefined && isNonNegativeInt(entry.chars)
        ? { chars: entry.chars }
        : {}),
      ...(entry.meta !== undefined && entry.meta.trim() !== ""
        ? { meta: entry.meta.trim().slice(0, 64) }
        : {}),
    });
    if (out.length >= MAX_DETAIL_ITEMS) break;
  }
  return out;
}

/** Parse persisted host context source JSON; corrupt or invalid data returns null (unknown). */
export function parseStoredContextSources(
  raw: unknown,
): StoredSessionContextSources | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const launch = parseLaunch(parsed.launch);
  const lastTurn = parseTurn(parsed.lastTurn);
  if (launch === undefined && lastTurn === undefined) return null;
  return {
    ...(launch === undefined ? {} : { launch }),
    ...(lastTurn === undefined ? {} : { lastTurn }),
  };
}

function parseLaunch(raw: unknown): StoredLaunchContextSources | undefined {
  if (!isRecord(raw)) return undefined;
  if (!isNonNegativeInt(raw.observedAt) || typeof raw.runtime !== "string")
    return undefined;
  const instr = isRecord(raw.instructions) ? raw.instructions : undefined;
  const instrMode =
    instr?.mode === "appendSystemPrompt" ||
    instr?.mode === "firstTurn" ||
    instr?.mode === "keptOnResume"
      ? instr.mode
      : undefined;
  const instructions: StoredLaunchContextSources["instructions"] =
    instr !== undefined &&
    isNonNegativeInt(instr.chars) &&
    instrMode !== undefined
      ? {
          chars: instr.chars,
          mode: instrMode,
          ...(instr.hasProjectStyle === true ? { hasProjectStyle: true } : {}),
        }
      : undefined;
  const rust =
    isRecord(raw.rustAcceleration) &&
    isNonNegativeInt(raw.rustAcceleration.chars)
      ? { chars: raw.rustAcceleration.chars }
      : undefined;
  const mcpServers = Array.isArray(raw.mcpServers)
    ? sanitizeNames(
        raw.mcpServers.filter((v): v is string => typeof v === "string"),
      )
    : undefined;
  const additionalDirectories = Array.isArray(raw.additionalDirectories)
    ? sanitizeNames(
        raw.additionalDirectories.filter(
          (v): v is string => typeof v === "string",
        ),
      )
    : undefined;
  const disallowedTools = Array.isArray(raw.disallowedTools)
    ? sanitizeNames(
        raw.disallowedTools.filter((v): v is string => typeof v === "string"),
      )
    : undefined;
  const restriction =
    raw.restriction === "leader" || raw.restriction === "bug_review"
      ? raw.restriction
      : undefined;
  return {
    observedAt: raw.observedAt,
    runtime: raw.runtime,
    ...(typeof raw.supportsBreakdown === "boolean"
      ? { supportsBreakdown: raw.supportsBreakdown }
      : {}),
    ...(instructions === undefined ? {} : { instructions }),
    ...(rust === undefined ? {} : { rustAcceleration: rust }),
    ...(mcpServers && mcpServers.length > 0 ? { mcpServers } : {}),
    ...(additionalDirectories && additionalDirectories.length > 0
      ? { additionalDirectories }
      : {}),
    ...(disallowedTools && disallowedTools.length > 0
      ? { disallowedTools }
      : {}),
    ...(restriction === undefined ? {} : { restriction }),
  };
}

function parseTurn(raw: unknown): StoredTurnContextSources | undefined {
  if (!isRecord(raw) || !isNonNegativeInt(raw.observedAt)) return undefined;
  const memory =
    isRecord(raw.memory) && isNonNegativeInt(raw.memory.chars)
      ? { chars: raw.memory.chars }
      : undefined;
  const leaderOverview =
    isRecord(raw.leaderOverview) && isNonNegativeInt(raw.leaderOverview.chars)
      ? { chars: raw.leaderOverview.chars }
      : undefined;
  const sharedReports =
    isRecord(raw.sharedReports) &&
    isNonNegativeInt(raw.sharedReports.chars) &&
    isNonNegativeInt(raw.sharedReports.count)
      ? { chars: raw.sharedReports.chars, count: raw.sharedReports.count }
      : undefined;
  const rawBrief = isRecord(raw.briefing) ? raw.briefing : undefined;
  const briefMode =
    rawBrief?.mode === "briefing" ||
    rawBrief?.mode === "transfer" ||
    rawBrief?.mode === "task_briefing" ||
    rawBrief?.mode === "review_prompt" ||
    rawBrief?.mode === "slash"
      ? rawBrief.mode
      : undefined;
  const briefing: StoredTurnContextSources["briefing"] =
    rawBrief !== undefined &&
    isNonNegativeInt(rawBrief.chars) &&
    briefMode !== undefined
      ? { chars: rawBrief.chars, mode: briefMode }
      : undefined;
  const rawAtt = isRecord(raw.attachments) ? raw.attachments : undefined;
  const attachments =
    rawAtt !== undefined &&
    isNonNegativeInt(rawAtt.files) &&
    isNonNegativeInt(rawAtt.images) &&
    isNonNegativeInt(rawAtt.artifacts)
      ? {
          files: rawAtt.files,
          images: rawAtt.images,
          artifacts: rawAtt.artifacts,
          items: Array.isArray(rawAtt.items)
            ? sanitizeDetailItems(
                rawAtt.items.filter(
                  (entry): entry is HostContextSourceDetail =>
                    isRecord(entry) && typeof entry.name === "string",
                ),
              )
            : [],
        }
      : undefined;
  return {
    observedAt: raw.observedAt,
    ...(memory === undefined ? {} : { memory }),
    ...(leaderOverview === undefined ? {} : { leaderOverview }),
    ...(sharedReports === undefined ? {} : { sharedReports }),
    ...(briefing === undefined ? {} : { briefing }),
    ...(attachments === undefined ? {} : { attachments }),
  };
}

const VALID_BREAKDOWN_KINDS = new Set([
  "used",
  "deferred",
  "reserved",
  "free",
  "unknown",
]);

function isBreakdownItem(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    isNonNegativeInt(value.tokens)
  );
}

/** Validate an OAR `ContextBreakdown` object before caching or serving it. */
export function isValidContextBreakdown(
  value: unknown,
): value is ContextBreakdown {
  if (!isRecord(value)) return false;
  if (
    !isNonNegativeInt(value.tokens) ||
    !isNonNegativeInt(value.contextWindow) ||
    value.contextWindow <= 0 ||
    !Array.isArray(value.categories)
  )
    return false;
  return value.categories.every(
    (entry) =>
      isBreakdownItem(entry) &&
      isRecord(entry) &&
      typeof entry.kind === "string" &&
      VALID_BREAKDOWN_KINDS.has(entry.kind) &&
      (entry.items === undefined ||
        (Array.isArray(entry.items) && entry.items.every(isBreakdownItem))),
  );
}

/** Parse persisted runtime breakdown JSON; corrupt or invalid data returns null. */
export function parseStoredBreakdown(raw: unknown): ContextBreakdown | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isValidContextBreakdown(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Fallback capability knowledge for cold sessions that have never been observed open and have no
 * cached breakdown. Once a session is opened, `liveFacts.contextBreakdown` and persisted
 * `supportsBreakdown` are authoritative for any runtime (including custom/future adapters).
 */
export function defaultRuntimeSupportsBreakdown(runtime: string): boolean {
  return runtime === "claude";
}

/** Assemble the client-facing host-injected context inventory from stored observations or baseline config. */
export function buildHostContextSources(input: {
  runtime: string;
  stored: StoredSessionContextSources | null;
  baseline: BaselineLaunchSources;
  now: number;
}): SessionHostContextSources {
  const sources: HostContextSourceItem[] = [];
  const launch = input.stored?.launch;
  const lastTurn = input.stored?.lastTurn;
  const basis: "observed" | "configured" =
    launch !== undefined ? "observed" : "configured";
  const launchStatus = basis === "observed" ? "injected" : "configured";

  // 1. Launch-level sources (observed when opened, or derived from session configuration when cold).
  if (launch !== undefined) {
    if (launch.instructions && launch.instructions.chars > 0) {
      sources.push({
        kind: "instructions",
        status: "injected",
        chars: launch.instructions.chars,
        mode: launch.instructions.mode,
        ...(launch.instructions.hasProjectStyle
          ? { items: [{ name: "Project style (ADHD)" }] }
          : {}),
      });
    }
    if (launch.rustAcceleration && launch.rustAcceleration.chars > 0) {
      sources.push({
        kind: "rust_acceleration",
        status: "injected",
        chars: launch.rustAcceleration.chars,
      });
    }
    if (launch.mcpServers && launch.mcpServers.length > 0) {
      sources.push({
        kind: "mcp_servers",
        status: "injected",
        count: launch.mcpServers.length,
        items: launch.mcpServers.map((name) => ({ name })),
      });
    }
    if (
      launch.additionalDirectories &&
      launch.additionalDirectories.length > 0
    ) {
      sources.push({
        kind: "additional_directories",
        status: "injected",
        count: launch.additionalDirectories.length,
        items: launch.additionalDirectories.map((name) => ({ name })),
      });
    }
    if (
      (launch.disallowedTools && launch.disallowedTools.length > 0) ||
      launch.restriction !== undefined
    ) {
      const tools = launch.disallowedTools ?? [];
      sources.push({
        kind: "disallowed_tools",
        status: "injected",
        ...(tools.length > 0
          ? {
              count: tools.length,
              items: tools.map((name) => ({ name })),
            }
          : {}),
        ...(launch.restriction === undefined
          ? {}
          : { mode: launch.restriction }),
      });
    }
  } else {
    if (input.baseline.instructionsChars > 0) {
      sources.push({
        kind: "instructions",
        status: launchStatus,
        chars: input.baseline.instructionsChars,
        ...(input.baseline.hasProjectStyle
          ? { items: [{ name: "Project style (ADHD)" }] }
          : {}),
      });
    }
    const mcp = sanitizeNames(input.baseline.mcpServers);
    if (mcp.length > 0) {
      sources.push({
        kind: "mcp_servers",
        status: launchStatus,
        count: mcp.length,
        items: mcp.map((name) => ({ name })),
      });
    }
    const dirs = sanitizeNames(input.baseline.additionalDirectories);
    if (dirs.length > 0) {
      sources.push({
        kind: "additional_directories",
        status: launchStatus,
        count: dirs.length,
        items: dirs.map((name) => ({ name })),
      });
    }
    const disallowed = sanitizeNames(input.baseline.disallowedTools);
    if (disallowed.length > 0 || input.baseline.restriction !== undefined) {
      sources.push({
        kind: "disallowed_tools",
        status: launchStatus,
        ...(disallowed.length > 0
          ? {
              count: disallowed.length,
              items: disallowed.map((name) => ({ name })),
            }
          : {}),
        ...(input.baseline.restriction === undefined
          ? {}
          : { mode: input.baseline.restriction }),
      });
    }
  }

  // 2. Last-turn injected sources (memory, leader overview, shared reports, briefing, attachments).
  if (lastTurn !== undefined) {
    if (lastTurn.memory && lastTurn.memory.chars > 0) {
      sources.push({
        kind: "memory",
        status: "injected",
        chars: lastTurn.memory.chars,
      });
    }
    if (lastTurn.leaderOverview && lastTurn.leaderOverview.chars > 0) {
      sources.push({
        kind: "leader_overview",
        status: "injected",
        chars: lastTurn.leaderOverview.chars,
      });
    }
    if (lastTurn.sharedReports && lastTurn.sharedReports.chars > 0) {
      sources.push({
        kind: "shared_reports",
        status: "injected",
        chars: lastTurn.sharedReports.chars,
        count: lastTurn.sharedReports.count,
      });
    }
    if (lastTurn.briefing && lastTurn.briefing.chars > 0) {
      sources.push({
        kind: "briefing",
        status: "injected",
        chars: lastTurn.briefing.chars,
        mode: lastTurn.briefing.mode,
      });
    }
    if (lastTurn.attachments) {
      const total =
        lastTurn.attachments.files +
        lastTurn.attachments.images +
        lastTurn.attachments.artifacts;
      if (total > 0) {
        sources.push({
          kind: "attachments",
          status: "injected",
          count: total,
          ...(lastTurn.attachments.items.length > 0
            ? { items: lastTurn.attachments.items }
            : {}),
        });
      }
    }
  }

  let totalChars = 0;
  for (const item of sources) {
    if (item.chars !== undefined) totalChars += item.chars;
  }

  const observedAt = Math.max(
    launch?.observedAt ?? 0,
    lastTurn?.observedAt ?? 0,
  );

  return {
    basis,
    runtime: launch?.runtime ?? input.runtime,
    observedAt: observedAt > 0 ? observedAt : input.now,
    totalChars,
    sources,
  };
}

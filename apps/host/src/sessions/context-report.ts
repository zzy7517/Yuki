/** Combine host-provided context with an optional runtime reading. A report
 * must never reopen a process or create an MCP server to answer a query. */
import type { AgentSnapshot } from "../agents";
import type {
  SessionBreakdownResult,
  RuntimeBreakdownStatus,
} from "@yuki/client-contracts";
import { bugReviewRuntimeOptions } from "@yuki/runtimes";
import {
  messageOf,
  type Store,
  sqlNullableText,
  sqlText,
  rowOf,
} from "@yuki/host-core/store";
import { replyStyle } from "../reply-style";
import { Settings } from "../settings";
import {
  buildHostContextSources,
  defaultRuntimeSupportsBreakdown,
  isValidContextBreakdown,
  type BaselineLaunchSources,
} from "./context-sources";
import { disallowedToolsFor, sessionInstructions } from "./launch";
import type { SessionToolServers } from "./tool-servers";
import type { Live } from "./live";
import type { SessionStore, SessionRecord } from "./store";

export async function contextReport(
  record: SessionRecord,
  live: Live | undefined,
  records: SessionStore,
  options: {
    includeRuntime: boolean;
    now: () => number;
    baseline: () => BaselineLaunchSources;
  },
): Promise<SessionBreakdownResult> {
  const persisted = records.readPersistedContext(record.id);
  const hostSources = buildHostContextSources({
    runtime: record.runtime,
    stored: persisted.sources,
    baseline: options.baseline,
    now: options.now(),
  });
  const cached = persisted.breakdown;

  function fallback(
    status: Exclude<RuntimeBreakdownStatus, "live" | "cached">,
    error?: string,
  ): SessionBreakdownResult {
    // A live adapter's explicit lack of support supersedes an older reading.
    const breakdown = live && !live.session.contextBreakdown ? null : cached;
    const hasCache = breakdown !== null;
    return {
      breakdown,
      hostSources,
      runtimeBreakdown: {
        status: hasCache ? "cached" : status,
        live: live !== undefined,
        supported: hasCache || status !== "unsupported",
        cached: hasCache,
        observedAt: hasCache ? persisted.breakdownAt : null,
        ...(error === undefined ? {} : { error }),
      },
    };
  }

  if (!live) {
    const supports =
      persisted.sources?.launch?.supportsBreakdown ??
      defaultRuntimeSupportsBreakdown(record.runtime);
    return fallback(supports ? "dormant" : "unsupported");
  }
  if (live.session.contextBreakdown === undefined) {
    return fallback("unsupported");
  }
  if (!options.includeRuntime) {
    return fallback("available");
  }
  try {
    const fresh = await live.breakdown();
    if (!fresh || !isValidContextBreakdown(fresh)) {
      return fallback("unsupported");
    }
    const observedAt = options.now();
    records.saveBreakdownSnapshot(record.id, fresh, observedAt);
    return {
      breakdown: fresh,
      hostSources,
      runtimeBreakdown: {
        status: "live",
        live: true,
        supported: true,
        cached: false,
        observedAt,
      },
    };
  } catch (error) {
    return fallback("failed", messageOf(error));
  }
}

/** Reconstruct configured sources for records that predate launch snapshots. */
export function baselineContextSources(
  record: SessionRecord,
  store: Store,
  agent: AgentSnapshot | undefined,
  tools: SessionToolServers,
): BaselineLaunchSources {
  const leader = tools.isLeader(record);
  const bugReview = tools.bugReview(record);
  let projectId = record.projectId;
  if (projectId === null && record.conversationId !== null) {
    projectId =
      store.readValue(
        sqlNullableText,
        "SELECT project_id FROM conversation WHERE id = ?",
        record.conversationId,
      ) ?? null;
  }
  if (projectId === null && record.taskId !== null) {
    projectId =
      store.readValue(
        sqlNullableText,
        "SELECT project_id FROM task WHERE id = ?",
        record.taskId,
      ) ?? null;
  }
  const style = replyStyle(new Settings(store), record.purpose, bugReview);
  const instructions =
    record.purpose === "naming" || agent === undefined
      ? ""
      : sessionInstructions(agent, style);

  const mcpServers = tools.baselineNames(
    record,
    agent?.id,
    leader || bugReview,
  );
  const additionalDirectories: string[] = [];
  if (projectId !== null) {
    const dirs = store.readAll(
      rowOf({ path: sqlText }),
      "SELECT d.path FROM project_directory link JOIN directory d ON d.id = link.directory_id WHERE link.project_id = ? ORDER BY link.position ASC",
      projectId,
    );
    for (const dir of dirs) {
      if (dir.path !== record.cwd) {
        additionalDirectories.push(dir.path);
      }
    }
  }

  const restrictions = bugReview
    ? bugReviewRuntimeOptions(record.runtime)
    : undefined;
  const disallowedTools =
    restrictions?.disallowedTools ??
    disallowedToolsFor(record.runtime, {}, false) ??
    [];

  return {
    instructionsChars: instructions.length,
    hasReplyStyle: style !== "",
    mcpServers,
    additionalDirectories,
    disallowedTools,
    ...(bugReview
      ? { restriction: "bug_review" as const }
      : leader
        ? { restriction: "leader" as const }
        : {}),
  };
}

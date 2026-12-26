/*
 * Per-turn soft reminder for the global Leader's read-only survey tool budget.
 *
 * Inspired by MiniMax Bunny's `round-budget.ts`, adapted to Yuki's pure-dispatch global Leader:
 * - Only applies to the global Leader session (`leaderRole(...) === "global"`).
 * - Only counts read-only discovery/lookup tools (board/inbox/artifact/memory queries);
 *   coordination writes, dispatches, and UI renderers are exempt and stay unwrapped.
 * - Overlapping read-only calls share one round. On Antigravity, calls from the same
 *   model response also share a round when the CLI delivers them one at a time.
 * - Strictly soft and fail-open: after exceeding `maxSurveyRounds` (default 3) in a single turn,
 *   attaches one concise reminder suggesting `draft_task` delegation, never blocks or throws,
 *   preserves non-text and JSON structured tool outputs, and resets automatically on a new turn.
 */
import type { HostTool, HostToolResult } from "@botiverse/oar/mcp";

/** Default maximum read-only survey rounds per global Leader turn before reminding once. */
export const DEFAULT_SURVEY_ROUND_THRESHOLD = 3;

/**
 * Read-only lookup/survey tools mounted on the global Leader that count toward the per-turn
 * survey wave budget. Coordination writes (`draft_task`, `comment_task`, `mark_inbox_read`,
 * `archive_inbox`, `write_artifact`, `manage_schedule`, `request_agent`, `answer_request`,
 * `cancel_request`, `memory_cache_set`, `memory_cache_invalidate`) and inline display tools (`render_ui`,
 * `show_widget`, `read_widget_guide`) are intentionally excluded.
 */
export const GLOBAL_LEADER_SURVEY_TOOLS: ReadonlySet<string> = new Set([
  "list_projects",
  "list_host_runtimes",
  "list_agents",
  "list_tasks",
  "get_task",
  "locate_task_session",
  "list_inbox",
  "inbox_unread",
  "list_schedules",
  "read_artifact",
  "check_artifact",
  "list_artifacts",
  "memory_overview",
  "memory_sessions_list",
  "memory_search",
  "memory_read",
  "memory_file_history",
  "memory_failures",
  "memory_query",
]);

/** Whether `toolName` is a read-only survey call counted for the global Leader round budget. */
export function isGlobalLeaderSurveyTool(toolName: string): boolean {
  return GLOBAL_LEADER_SURVEY_TOOLS.has(toolName);
}

/** Gentle, non-blocking tail note reminding the global Leader to delegate deep investigation. */
export function formatSurveyRoundReminder(rounds: number): string {
  return `[Note: You have run ${String(rounds)} read-only lookup rounds in this turn. If broader investigation, log/history digging, or code analysis is needed, consider delegating it to a Worker via draft_task to keep the main Leader conversation clean.]`;
}

export interface LeaderRoundBudgetOptions {
  /** Active turn identifier (e.g. reply message id). Changing values reset the turn budget. */
  readonly turnId: () => string | undefined;
  /** Stable across one model response even if its MCP calls reach us serially. */
  readonly waveSeq?: () => number | undefined;
  /** Optional dynamic guard checked on every call (e.g. global Leader role still active). */
  readonly isActive?: () => boolean;
  /** Counted read-only rounds allowed before injecting one soft reminder. Default: 3. */
  readonly maxSurveyRounds?: number;
  /** Optional custom reminder formatter (mainly for tests). */
  readonly formatReminder?: (rounds: number) => string;
}

interface TurnBudgetState {
  readonly turnId: string;
  lastWaveSeq: number | undefined;
  rounds: number;
  inFlight: number;
  reminded: boolean;
}

function isJsonContainerText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 2) {
    return false;
  }
  const first = trimmed[0];
  const last = trimmed.at(-1);
  if (!((first === "{" && last === "}") || (first === "[" && last === "]"))) {
    return false;
  }
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Attach a trailing reminder without corrupting errors, non-text content, or JSON payloads.
 * Returns `undefined` when the result is not eligible so the reminder stays available for a
 * subsequent plain-text or structured-text survey call in the same turn.
 */
function attachReminder(
  result: HostToolResult,
  reminder: string,
): HostToolResult | undefined {
  if (typeof result === "string") {
    if (isJsonContainerText(result)) {
      return {
        content: [
          { type: "text", text: result },
          { type: "text", text: reminder },
        ],
      };
    }
    return result.length === 0 ? reminder : `${result}\n\n${reminder}`;
  }
  if (result.isError === true) {
    return undefined;
  }
  const hasText = result.content.some((part) => part.type === "text");
  if (!hasText) {
    return undefined;
  }
  return {
    ...result,
    content: [...result.content, { type: "text", text: reminder }],
  };
}

/**
 * Per-session wave counter and soft-reminder wrapper for global Leader MCP tools.
 * One instance backs a global Leader's `serveMcpTools` server so built-in conversation tools
 * and plugin memory tools share the same wave counter even across `setTools()` refreshes.
 */
export class LeaderRoundBudget {
  readonly #turnId: () => string | undefined;
  readonly #waveSeq: LeaderRoundBudgetOptions["waveSeq"];
  readonly #isActive: (() => boolean) | undefined;
  readonly #maxSurveyRounds: number;
  readonly #formatReminder: (rounds: number) => string;
  #state: TurnBudgetState | undefined;

  constructor(options: LeaderRoundBudgetOptions) {
    this.#turnId = options.turnId;
    this.#isActive = options.isActive;
    this.#waveSeq = options.waveSeq;
    const rawLimit = options.maxSurveyRounds;
    this.#maxSurveyRounds =
      rawLimit !== undefined && Number.isFinite(rawLimit) && rawLimit >= 0
        ? Math.floor(rawLimit)
        : DEFAULT_SURVEY_ROUND_THRESHOLD;
    this.#formatReminder = options.formatReminder ?? formatSurveyRoundReminder;
  }

  /** Wrap read-only survey tools while leaving exempt coordination/UI tools untouched. */
  wrapTools(tools: readonly HostTool[]): HostTool[] {
    return tools.map((tool) =>
      isGlobalLeaderSurveyTool(tool.name) ? this.#wrapTool(tool) : tool,
    );
  }

  #wrapTool(tool: HostTool): HostTool {
    return {
      ...tool,
      handler: async (input, context): Promise<HostToolResult> => {
        const state = this.#enterCall();
        let result: HostToolResult | undefined = undefined;
        try {
          result = await tool.handler(input, context);
        } finally {
          this.#leaveCall(state);
        }
        return this.#maybeRemind(state, result);
      },
    };
  }

  #enterCall(): TurnBudgetState | undefined {
    try {
      if (this.#isActive !== undefined && !this.#isActive()) {
        return undefined;
      }
      const turnId = this.#turnId();
      if (turnId === undefined || turnId === "") {
        return undefined;
      }
      if (this.#state === undefined || this.#state.turnId !== turnId) {
        this.#state = {
          turnId,
          lastWaveSeq: undefined,
          rounds: 0,
          inFlight: 0,
          reminded: false,
        };
      }
      const state = this.#state;
      const seq = this.#waveSeq?.();
      if (
        state.inFlight === 0 &&
        (seq === undefined || state.lastWaveSeq !== seq)
      ) {
        state.rounds += 1;
      }
      state.lastWaveSeq = seq;
      state.inFlight += 1;
      return state;
    } catch {
      return undefined;
    }
  }

  #leaveCall(state: TurnBudgetState | undefined): void {
    if (state === undefined) {
      return;
    }
    try {
      if (state.inFlight > 0) {
        state.inFlight -= 1;
      }
    } catch {
      // fail-open
    }
  }

  #maybeRemind(
    state: TurnBudgetState | undefined,
    result: HostToolResult,
  ): HostToolResult {
    if (state === undefined) {
      return result;
    }
    try {
      if (this.#isActive !== undefined && !this.#isActive()) {
        return result;
      }
      if (state.reminded || state.rounds <= this.#maxSurveyRounds) {
        return result;
      }
      const reminder = this.#formatReminder(state.rounds);
      if (reminder === "") {
        return result;
      }
      const updated = attachReminder(result, reminder);
      if (updated === undefined) {
        return result;
      }
      state.reminded = true;
      return updated;
    } catch {
      return result;
    }
  }
}

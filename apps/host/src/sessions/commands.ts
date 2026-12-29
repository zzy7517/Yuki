import type {
  CommandEntry,
  GoalSetOptions,
  RawEvent,
} from "./runtime-contracts";
import { UnavailableError } from "./failure";

const MAX_SESSION_COMMANDS = 512;

function object(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function cleanCommandName(value: unknown): string | undefined {
  const raw = cleanText(value);
  if (raw === undefined || /[\r\n]/u.test(raw)) {
    return undefined;
  }
  const name = raw.replace(/^\/+/u, "");
  return name.length > 0 ? name : undefined;
}

function parseAcpCommand(raw: unknown): CommandEntry | undefined {
  const entry = object(raw);
  if (!entry) {
    return undefined;
  }
  const name = cleanCommandName(entry.name);
  if (name === undefined) {
    return undefined;
  }
  const description = cleanText(entry.description);
  const input = object(entry.input);
  const argumentHint = cleanText(entry.inputHint) ?? cleanText(input?.hint);
  const kind = cleanText(entry.kind);
  const source = kind === "command" || kind === "skill" ? kind : undefined;
  return {
    name,
    ...(description === undefined ? {} : { description }),
    ...(argumentHint === undefined ? {} : { argumentHint }),
    ...(source === undefined ? {} : { source }),
  };
}

function parseList<T>(
  raw: unknown,
  parse: (entry: unknown) => T | undefined,
): readonly T[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const items: T[] = [];
  for (const entry of raw) {
    if (items.length >= MAX_SESSION_COMMANDS) {
      break;
    }
    const parsed = parse(entry);
    if (parsed !== undefined) {
      items.push(parsed);
    }
  }
  // Explicit `[]` means zero commands; a non-empty array with zero parseable entries is unknown.
  return raw.length > 0 && items.length === 0 ? undefined : items;
}

/**
 * Executable slash commands advertised on the root session's raw frame stream:
 * - ACP `available_commands_update` notifications and `session/new|resume|load` responses
 *   (including explicit `[]`, which means the session reported no commands).
 * - Claude `stream-json` `system/init` `slash_commands` as a live fallback.
 *
 * Returns `undefined` when the frame carries no command catalog or fails validation.
 */
export function sessionCommands(
  runtime: string,
  sessionId: string,
  record: RawEvent,
): readonly CommandEntry[] | undefined {
  if (
    record.kind !== "frame" ||
    record.agentPath.length > 0 ||
    record.sessionId !== sessionId
  ) {
    return undefined;
  }
  const { type, native } = record.body;
  const data = object(native);
  if (!data) {
    return undefined;
  }

  if (runtime === "claude") {
    if (
      (type === "system/init" ||
        (data.type === "system" && data.subtype === "init")) &&
      (data.session_id === undefined || data.session_id === sessionId)
    ) {
      return parseList(data.slash_commands, (entry) => {
        const name = cleanCommandName(entry);
        return name === undefined ? undefined : { name };
      });
    }
    return undefined;
  }

  if (type === "available_commands_update") {
    if (data.sessionId !== undefined && data.sessionId !== sessionId) {
      return undefined;
    }
    const update = object(data.update);
    if (update?.sessionUpdate !== "available_commands_update") {
      return undefined;
    }
    return parseList(update.availableCommands, parseAcpCommand);
  }

  if (
    type === "session/new" ||
    type === "session/resume" ||
    type === "session/load"
  ) {
    return parseList(data.availableCommands, parseAcpCommand);
  }

  return undefined;
}

/**
 * Parse executable slash commands emitted by Blood `SessionContextState`
 * (`session.commandsUpdated` / `session.attach.commands` / `session.commands`).
 * Preserves explicit `[]` (zero commands) vs `undefined` (unknown / invalid).
 */
export function parseBloodCommands(
  raw: unknown,
): readonly CommandEntry[] | undefined {
  return parseList(raw, parseAcpCommand);
}

/** Only an accepted new objective can start a prompt. Other goal commands stay local. */
export async function executeGoalCommand(
  argument: string,
  goal: {
    read(): Promise<{
      objective: string;
      status?: string | undefined;
      tokenBudget?: number | null | undefined;
    } | null>;
    set(options: GoalSetOptions): Promise<void>;
    clear(): Promise<void>;
  },
  emptyMessage = "No goal set",
): Promise<{ objective: string } | { controlText: string }> {
  const command = argument.toLowerCase();
  if (command === "clear") {
    await goal.clear();
    return { controlText: "Goal cleared" };
  }
  if (!command || command === "pause" || command === "resume") {
    const current = await goal.read();
    if (!current) {
      return { controlText: emptyMessage };
    }
    const tokenBudget = current.tokenBudget ?? 0;
    let status = current.status;
    if (command) {
      status = command === "pause" ? "paused" : "active";
      await goal.set({
        objective: current.objective,
        status,
        ...(tokenBudget > 0 ? { tokenBudget } : {}),
      });
    }
    const budget = tokenBudget > 0 ? ` · ${tokenBudget} tokens` : "";
    const state = status === undefined ? "" : ` · ${status}`;
    return { controlText: `${current.objective}${state}${budget}` };
  }
  const options = parseGoalObjective(argument);
  await goal.set({ ...options, status: "active" });
  return { objective: options.objective };
}

export function parseGoalObjective(argument: string): {
  objective: string;
  tokenBudget?: number;
} {
  const budget = /^--tokens\s+(\d+)\s+(.+)$/iu.exec(argument);
  if (
    /^--tokens(?:\s|$)/iu.test(argument) &&
    (!budget ||
      !Number.isSafeInteger(Number(budget[1])) ||
      Number(budget[1]) < 1)
  ) {
    throw new UnavailableError(
      "Use /goal --tokens <positive integer> <objective>",
    );
  }
  const objective = budget?.[2] ?? argument;
  return budget ? { objective, tokenBudget: Number(budget[1]) } : { objective };
}

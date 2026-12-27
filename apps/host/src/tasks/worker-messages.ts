/*
 * Host-level guardrails for Worker-to-Worker `message_worker` traffic and automated delegation
 * chains: stops duplicate spam, rapid sender bursts, two-way/same-turn reverse ping-pong loops,
 * and runaway multi-hop delegation chains deterministically across projects and hosts.
 */
import {
  HAS_JOINED_REPLIES_SQL,
  LAST_RUN_REPLY_SQL,
} from "../conversations/message-queries";
import {
  taskMessageMeta,
  type WorkerMessageKind,
} from "@yuki/client-contracts";
import { joinedReplyOf } from "../conversations/joined-replies";
import type { Timeline } from "../conversations/store";
import {
  type Store,
  sqlText,
  sqlNumber,
  rowOf,
  sqlNullableText,
} from "@yuki/host-core/store";
import type { TaskRunStore } from "./runs";

/** Rolling window for per-sender burst limits. */
export const WORKER_MESSAGE_BURST_WINDOW_MS = 60_000;
/** Rolling window for duplicate and pair ping-pong loop limits. */
export const WORKER_MESSAGE_PAIR_WINDOW_MS = 5 * 60_000;
/** Maximum messages one Worker may send to the same target within the burst window. */
export const WORKER_MESSAGE_MAX_PER_TARGET = 3;
/** Maximum messages one Worker may send across all targets within the burst window. */
export const WORKER_MESSAGE_MAX_PER_SENDER = 6;
/** Maximum total messages one target Worker may receive from all senders within the burst window. */
export const WORKER_MESSAGE_MAX_INBOUND_PER_TARGET = 8;
/** Maximum total messages exchanged between any pair of Workers within the pair window (2 round trips). */
export const WORKER_MESSAGE_MAX_PAIR_EXCHANGES = 4;
/** Maximum UTF-8 byte length for a single Worker-to-Worker message body (16 KiB). */
export const WORKER_MESSAGE_MAX_BODY_BYTES = 16 * 1024;
/** Hop number (inclusive) at which automated dispatch/messaging responses include a chain-budget note. */
export const CHAIN_DEPTH_SOFT_THRESHOLD = 8;
/** Maximum automated dispatch/messaging hops allowed since the last human message. */
export const CHAIN_DEPTH_HARD_LIMIT = 16;

export interface TurnOrchestrationInput {
  author: string;
  data: Record<string, unknown>;
}

export interface TurnOrchestrationState {
  /** Automated hops since the last human message (0 for a direct human turn). */
  chainDepth: number;
  /**
   * Sender `taskId`s whose `message_worker` call drove the current active turn (since the last
   * human message). Excludes legitimate `report_to_leader` and `ask_leader` messages.
   */
  messageWorkerSenders: ReadonlySet<string>;
}

export interface ChainDepthBudgetCheck {
  nextDepth: number;
  hardLimit: number;
  remaining: number;
  /** Objective budget notice appended to the tool response once `nextDepth >= softThreshold`. */
  reminder: string | undefined;
}

/** Read a persisted non-negative integer `chainDepth` from a message/activity `data` bag. */
export function readChainDepth(
  data: Record<string, unknown> | undefined,
): number | undefined {
  if (data === undefined) {
    return undefined;
  }
  const raw = data.chainDepth;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    return undefined;
  }
  return raw;
}

/** Read the Worker message subtype (`message`, `report`, `question`) from `message.data`. */
export function readWorkerMessageKind(
  data: Record<string, unknown> | undefined,
): WorkerMessageKind | undefined {
  if (data === undefined) {
    return undefined;
  }
  const raw = data.workerMessageKind;
  if (raw === "message" || raw === "report" || raw === "question") {
    return raw;
  }
  return undefined;
}

/**
 * Derive a turn's orchestration provenance (chain depth and `message_worker` senders driving
 * the active turn) from its baseline creation depth and ordered turn inputs.
 *
 * A human message (`author === "user"`) always resets `chainDepth` to `0` and clears any
 * reverse `message_worker` restriction. Legitimate `report_to_leader` / `ask_leader` inputs
 * carry `chainDepth` without activating the reverse `message_worker` block.
 */
export function deriveTurnOrchestrationState(
  initialDepth: number,
  inputs: readonly TurnOrchestrationInput[],
): TurnOrchestrationState {
  let chainDepth =
    Number.isInteger(initialDepth) && initialDepth > 0 ? initialDepth : 0;
  const messageWorkerSenders = new Set<string>();

  for (const input of inputs) {
    if (input.author === "user") {
      chainDepth = 0;
      messageWorkerSenders.clear();
      continue;
    }
    const inputDepth = readChainDepth(input.data);
    if (inputDepth !== undefined) {
      chainDepth = Math.max(chainDepth, inputDepth);
    }
    if (input.author === "agent") {
      const meta = taskMessageMeta(input.data);
      const kind = readWorkerMessageKind(input.data);
      if (
        meta.taskRole === "worker" &&
        meta.sourceTaskId !== null &&
        kind === "message"
      ) {
        messageWorkerSenders.add(meta.sourceTaskId);
      }
    }
  }

  return { chainDepth, messageWorkerSenders };
}

/**
 * Refuse same-turn reverse `message_worker` calls back to a Worker whose `message_worker`
 * triggered the current turn (preventing same-turn ping-pong loops).
 */
export function assertNoReverseMessageWorker(
  state: TurnOrchestrationState,
  targetTaskId: string,
  targetTaskNumber: number,
): void {
  if (!state.messageWorkerSenders.has(targetTaskId)) {
    return;
  }
  throw new Error(
    `Reverse message_worker to #${targetTaskNumber} is forbidden in this turn because #${targetTaskNumber} triggered your current turn via message_worker (prevents same-turn ping-pong loops). Record your result with finish_task or comment_task, use report_to_leader if #${targetTaskNumber} is your parent task, or wait for a new human message.`,
  );
}

/**
 * Validate and compute the next automated delegation/messaging hop depth.
 * Throws when `currentDepth + 1 > hardLimit`; returns an objective budget notice once
 * `currentDepth + 1 >= softThreshold`.
 */
export function checkChainDepthBudget(
  currentDepth: number,
  options?: {
    softThreshold?: number | undefined;
    hardLimit?: number | undefined;
  },
): ChainDepthBudgetCheck {
  const safeCurrent =
    Number.isInteger(currentDepth) && currentDepth > 0 ? currentDepth : 0;
  const hardLimit = Math.max(
    1,
    Math.floor(options?.hardLimit ?? CHAIN_DEPTH_HARD_LIMIT),
  );
  const softThreshold = Math.max(
    1,
    Math.min(
      hardLimit,
      Math.floor(options?.softThreshold ?? CHAIN_DEPTH_SOFT_THRESHOLD),
    ),
  );
  const nextDepth = safeCurrent + 1;
  if (nextDepth > hardLimit) {
    throw new Error(
      `Delegation chain depth limit (${hardLimit}/${hardLimit}) reached since the last human message. Automatic dispatch and Worker messaging are paused to prevent runaway chains; summarize your state and wait for the human user to send a new message to reset the chain budget.`,
    );
  }
  const remaining = hardLimit - nextDepth;
  const reminder =
    nextDepth >= softThreshold
      ? remaining === 0
        ? `[Chain budget: hop ${nextDepth}/${hardLimit} (0 remaining since the last human message). Further automatic delegation or Worker messaging will be blocked until the human sends a new message.]`
        : `[Chain budget: hop ${nextDepth}/${hardLimit} (${remaining} remaining since the last human message).]`
      : undefined;
  return { nextDepth, hardLimit, remaining, reminder };
}

interface SentMessage {
  id: number;
  from: string;
  to: string;
  pair: string;
  normalizedBody: string;
  at: number;
}

const normalizeBody = (body: string): string =>
  body.trim().replaceAll(/\s+/gu, " ");

const pairKey = (a: string, b: string): string =>
  a < b ? `${a}\0${b}` : `${b}\0${a}`;

/**
 * Tracks recent Worker-to-Worker messages across the host and deterministically refuses
 * duplicates, rapid bursts, and ping-pong loops.
 */
export class WorkerMessageGuard {
  readonly #now: () => number;
  readonly #records: SentMessage[] = [];
  #nextId = 1;

  constructor(now: () => number = (): number => Date.now()) {
    this.#now = now;
  }

  /**
   * Check limits and reserve a send slot synchronously before posting.
   * Returns a rollback callback if posting subsequently fails.
   */
  claim(
    sourceTaskId: string,
    targetTaskId: string,
    body: string,
    targetNumber: number,
  ): () => void {
    if (Buffer.byteLength(body, "utf8") > WORKER_MESSAGE_MAX_BODY_BYTES) {
      throw new Error(
        `Worker message is too long (maximum ${WORKER_MESSAGE_MAX_BODY_BYTES} bytes). Keep messages concise.`,
      );
    }

    const at = this.#now();
    this.#prune(at);

    const normalizedBody = normalizeBody(body);
    const pair = pairKey(sourceTaskId, targetTaskId);
    const burstCutoff = at - WORKER_MESSAGE_BURST_WINDOW_MS;
    const pairCutoff = at - WORKER_MESSAGE_PAIR_WINDOW_MS;

    let senderTotal = 0;
    let senderToTarget = 0;
    let targetInbound = 0;
    let pairCount = 0;
    let duplicateFound = false;

    for (const entry of this.#records) {
      if (entry.at >= burstCutoff) {
        if (entry.from === sourceTaskId) {
          senderTotal += 1;
          if (entry.to === targetTaskId) {
            senderToTarget += 1;
          }
        }
        if (entry.to === targetTaskId) {
          targetInbound += 1;
        }
      }
      if (entry.at >= pairCutoff && entry.pair === pair) {
        pairCount += 1;
        if (
          entry.from === sourceTaskId &&
          entry.to === targetTaskId &&
          entry.normalizedBody === normalizedBody
        ) {
          duplicateFound = true;
        }
      }
    }

    if (duplicateFound) {
      throw new Error(
        `Duplicate message to #${targetNumber} was already sent recently; wait for a reply instead of resending.`,
      );
    }

    if (senderToTarget >= WORKER_MESSAGE_MAX_PER_TARGET) {
      throw new Error(
        `Rate limit reached: too many messages sent to #${targetNumber} in a short time. Wait before sending another.`,
      );
    }

    if (senderTotal >= WORKER_MESSAGE_MAX_PER_SENDER) {
      throw new Error(
        "Rate limit reached: too many Worker messages sent in a short time. Wait before sending another.",
      );
    }

    if (targetInbound >= WORKER_MESSAGE_MAX_INBOUND_PER_TARGET) {
      throw new Error(
        `Rate limit reached: #${targetNumber} has received too many messages in a short time. Wait before sending another.`,
      );
    }

    if (pairCount >= WORKER_MESSAGE_MAX_PAIR_EXCHANGES) {
      throw new Error(
        `Ping-pong limit reached between this task and #${targetNumber}. Pause messaging to avoid a loop; use get_task or ask_user if coordination is still needed.`,
      );
    }

    const id = this.#nextId++;
    this.#records.push({
      id,
      from: sourceTaskId,
      to: targetTaskId,
      pair,
      normalizedBody,
      at,
    });

    return () => {
      const index = this.#records.findIndex((entry) => entry.id === id);
      if (index !== -1) {
        this.#records.splice(index, 1);
      }
    };
  }

  #prune(now: number): void {
    const cutoff =
      now -
      Math.max(WORKER_MESSAGE_BURST_WINDOW_MS, WORKER_MESSAGE_PAIR_WINDOW_MS);
    while (this.#records.length > 0 && this.#records[0]!.at < cutoff) {
      this.#records.shift();
    }
  }
}

function parseJsonRecord(raw: string | undefined): Record<string, unknown> {
  if (raw === undefined || raw === "") {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

interface SequencedInput {
  id: string;
  seq: number;
  author: string;
  data: Record<string, unknown>;
}

/** Collect initial + steered messages for one reply in ascending `seq` order. */
function collectTurnInputs(
  store: Store,
  conversationId: string,
  agentId: string | null,
  replyId: string,
  minSeq: number,
  initial: readonly SequencedInput[],
): TurnOrchestrationInput[] {
  const byId = new Map(initial.map((entry) => [entry.id, entry] as const));
  if (agentId !== null) {
    for (const row of store.readAll(
      rowOf({ id: sqlText, seq: sqlNumber, author: sqlText, data: sqlText }),
      `SELECT id, seq, author, data FROM message
        WHERE conversation_id = ? AND seq >= ?
          AND ${HAS_JOINED_REPLIES_SQL}
        ORDER BY seq ASC`,
      conversationId,
      minSeq,
    )) {
      const data = parseJsonRecord(row.data);
      if (joinedReplyOf(data, agentId) === replyId) {
        byId.set(row.id, {
          id: row.id,
          seq: Number(row.seq),
          author: row.author,
          data,
        });
      }
    }
  }
  return [...byId.values()]
    .sort((left, right) => left.seq - right.seq)
    .map(({ author, data }) => ({ author, data }));
}

/**
 * Resolve a task Worker run's live orchestration state (chain depth + same-turn `message_worker`
 * senders) from persisted reply inputs, steered messages, and initial task creation provenance.
 */
export function resolveTaskTurnOrchestration(
  deps: {
    store: Store;
    timeline: Pick<Timeline, "get">;
    runs: Pick<TaskRunStore, "get" | "ofTask">;
    taskChatId: (taskId: string) => string | undefined;
  },
  taskId: string,
  runId: string,
  visited: Set<string> = new Set(),
): TurnOrchestrationState {
  const chatId = deps.taskChatId(taskId);
  let ordered: TurnOrchestrationInput[] = [];

  if (chatId !== undefined) {
    const replyRow = deps.store.readOne(
      rowOf({
        id: sqlText,
        seq: sqlNumber,
        agent_id: sqlNullableText,
        data: sqlText,
      }),
      `SELECT id, seq, agent_id, data ${LAST_RUN_REPLY_SQL}`,
      chatId,
      runId,
    );
    if (replyRow !== undefined) {
      const initial: SequencedInput[] = [];
      for (const inputId of taskMessageMeta(parseJsonRecord(replyRow.data))
        .inputIds) {
        const msg = deps.timeline.get(inputId);
        if (msg !== undefined && msg.conversationId === chatId) {
          initial.push({
            id: msg.id,
            seq: msg.seq,
            author: msg.author,
            data: msg.data,
          });
        }
      }
      ordered = collectTurnInputs(
        deps.store,
        chatId,
        replyRow.agent_id,
        replyRow.id,
        Number(replyRow.seq),
        initial,
      );
    }
  }

  let baselineDepth = 0;
  const executorRuns = deps.runs
    .ofTask(taskId)
    .filter((entry) => entry.role === "executor");
  if (executorRuns[0]?.id === runId) {
    const created = deps.store.readOne(
      rowOf({ data: sqlText }),
      `SELECT data FROM task_activity
        WHERE task_id = ? AND kind = 'created'
        ORDER BY created_at ASC, rowid ASC LIMIT 1`,
      taskId,
    );
    baselineDepth = readChainDepth(parseJsonRecord(created?.data)) ?? 0;
  } else if (ordered.length === 0) {
    const currentRun = deps.runs.get(runId);
    if (
      currentRun?.continuesRunId != null &&
      !visited.has(currentRun.continuesRunId)
    ) {
      visited.add(runId);
      baselineDepth = resolveTaskTurnOrchestration(
        deps,
        taskId,
        currentRun.continuesRunId,
        visited,
      ).chainDepth;
    }
  }

  return deriveTurnOrchestrationState(baselineDepth, ordered);
}

/**
 * Resolve a conversation turn's automated chain depth (0 for human-authored or human-steered
 * turns; inherited max `chainDepth` for turns woken by `LeaderReportBatcher`).
 */
export function resolveConversationTurnChainDepth(
  deps: {
    store: Store;
    timeline: Pick<Timeline, "get">;
    turnOf?:
      | ((agentId: string, conversationId: string) => string | undefined)
      | undefined;
  },
  agentId: string,
  conversationId: string,
): number {
  const replyId = deps.turnOf?.(agentId, conversationId);
  const reply = replyId === undefined ? undefined : deps.timeline.get(replyId);
  if (reply === undefined) {
    return 0;
  }

  const trigger =
    reply.replyToId === null ? undefined : deps.timeline.get(reply.replyToId);
  const ordered = collectTurnInputs(
    deps.store,
    conversationId,
    agentId,
    reply.id,
    reply.seq,
    trigger === undefined
      ? []
      : [
          {
            id: trigger.id,
            seq: trigger.seq,
            author: trigger.author,
            data: trigger.data,
          },
        ],
  );
  return deriveTurnOrchestrationState(0, ordered).chainDepth;
}

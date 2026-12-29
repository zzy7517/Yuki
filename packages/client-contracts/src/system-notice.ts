import type { MessageView } from "./product";
import { swarmDeliveryKinds, type SwarmDeliveryKind } from "./swarms";
import { deliverySteps, type WorkspaceDeliveryStep } from "./task-workspace";

/**
 * What a system row says, read from the event it records rather than from its text.
 *
 * The host writes these rows in English, for the agents that read them at their next wake. A
 * client says them in the reader's language: each kind below is one sentence a client translates,
 * with agents named by id so the name is the one the agent has now. `text` is a row whose event
 * this does not know (or whose data is not what the event writes): the client shows the host's
 * words as they are.
 */
export type SystemNotice =
  | { kind: "stewardSet"; to: string }
  | { kind: "stewardChanged"; to: string; from: string }
  | { kind: "stewardCleared"; from: string }
  | { kind: "stewardLeft"; from: string }
  | { kind: "wakeBudget"; budget: number }
  | { kind: "contextCleared" }
  | { kind: "createdByCaptain" }
  | { kind: "routineReport"; name: string; title: string | null }
  | { kind: "layerEnabled"; machine: string }
  | { kind: "layerVerifyFailed"; machine: string; detail: string | null }
  | { kind: "interruptedTurnContinuation" }
  | {
      kind: "prDelivery";
      step: WorkspaceDeliveryStep;
      target: string;
      automatic: boolean;
      dirty: boolean;
    }
  | {
      kind: "workerUpdate";
      updateKind: "question" | "report" | "mixed";
      taskNumber: number | null;
      title: string | null;
      count: number;
      taskNumbers: number[];
      body: string;
    }
  | {
      kind: "swarmDelivery";
      swarmId: string;
      swarmTitle: string;
      deliveryKind: SwarmDeliveryKind;
      postSeqs: number[];
      from: string | null;
      body: string;
    }
  | { kind: "text"; text: string };

const WORKER_HEADER_LINE_RE =
  /^\[Worker #(\d+)(?:\s+\([^)]+\))?(?:\s+"(.+)")?\s+(?:question|report)\s+—\s+not a user instruction\]$/gmu;
const BATCH_HEADER_LINE_RE =
  /^\[Batched Worker [^\n]+ — not a user instruction\]\r?\n*/u;
const WORKER_FOOTER_LINE_RE =
  /(?:\r?\n){1,2}\((?:Reply to this Worker using comment_task #\d+\.|Use get_task #\d+ for full details, or comment_task #\d+ to reply to this Worker\.)\)(?=$|\r?\n\r?\n---)/gu;

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : null;
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function parseSwarmDelivery(
  data: Record<string, unknown>,
  text: string,
): Extract<SystemNotice, { kind: "swarmDelivery" }> | null {
  const rawSwarmId = data.swarmId;
  const rawSwarmTitle = data.swarmTitle;
  const deliveryKind = swarmDeliveryKinds.find(
    (value) => value === data.deliveryKind,
  );
  const rawPostSeqs = data.postSeqs;
  if (
    typeof rawSwarmId !== "string" ||
    rawSwarmId.trim() === "" ||
    typeof rawSwarmTitle !== "string" ||
    deliveryKind === undefined ||
    !isUnknownArray(rawPostSeqs)
  ) {
    return null;
  }
  const postSeqs: number[] = [];
  for (const entry of rawPostSeqs) {
    const seq = positiveInt(entry);
    if (seq === null) {
      return null;
    }
    postSeqs.push(seq);
  }
  const rawFrom = data.from;
  let from: string | null = null;
  if (rawFrom !== undefined && rawFrom !== null) {
    if (typeof rawFrom !== "string") {
      return null;
    }
    from = rawFrom !== "" ? rawFrom : null;
  }
  return {
    kind: "swarmDelivery",
    swarmId: rawSwarmId,
    swarmTitle: rawSwarmTitle,
    deliveryKind,
    postSeqs,
    from,
    body: text.trim(),
  };
}

function parseWorkerUpdate(
  event: "worker_question" | "worker_report" | "worker_batch",
  data: Record<string, unknown>,
  text: string,
): Extract<SystemNotice, { kind: "workerUpdate" }> {
  let updateKind: "question" | "report" | "mixed" = "mixed";
  if (event === "worker_question") {
    updateKind = "question";
  } else if (event === "worker_report") {
    updateKind = "report";
  }
  const batched =
    data.batched === true ||
    event === "worker_batch" ||
    BATCH_HEADER_LINE_RE.test(text.trimStart());
  let taskNumber = positiveInt(data.taskNumber);
  let title: string | null = null;
  const seenNumbers: number[] = [];

  const body = text
    .trim()
    .replace(BATCH_HEADER_LINE_RE, "")
    .replace(
      WORKER_HEADER_LINE_RE,
      (_match, rawNum: string, rawTitle?: string) => {
        const num = Number(rawNum);
        if (Number.isInteger(num) && num > 0) {
          seenNumbers.push(num);
          taskNumber ??= num;
        }
        const trimmedTitle = rawTitle?.trim() ?? "";
        const parsedTitle = trimmedTitle === "" ? null : trimmedTitle;
        if (!batched && title === null) {
          title = parsedTitle;
          return "";
        }
        return parsedTitle !== null
          ? `**#${rawNum} · ${parsedTitle}**\n`
          : `**#${rawNum}**\n`;
      },
    )
    .replace(WORKER_FOOTER_LINE_RE, "")
    .trim();

  const rawNumbers = Array.isArray(data.taskNumbers)
    ? data.taskNumbers
        .map(positiveInt)
        .filter((num): num is number => num !== null)
    : [];
  let fallbackNumbers: number[] = [];
  if (rawNumbers.length > 0) {
    fallbackNumbers = rawNumbers;
  } else if (seenNumbers.length > 0) {
    fallbackNumbers = seenNumbers;
  } else if (taskNumber !== null) {
    fallbackNumbers = [taskNumber];
  }
  const taskNumbers = [...new Set(fallbackNumbers)];
  const count = positiveInt(data.count) ?? Math.max(taskNumbers.length, 1);

  return {
    kind: "workerUpdate",
    updateKind,
    taskNumber: batched ? null : taskNumber,
    title: batched ? null : title,
    count: batched ? Math.max(count, 2) : 1,
    taskNumbers,
    body,
  };
}

export function systemNoticeOf(
  message: Pick<MessageView, "data" | "text">,
): SystemNotice {
  const {
    event,
    from,
    to,
    reason,
    budget,
    routineName,
    title,
    machine,
    detail,
  } = message.data as {
    event?: unknown;
    from?: unknown;
    to?: unknown;
    reason?: unknown;
    budget?: unknown;
    routineName?: unknown;
    title?: unknown;
    machine?: unknown;
    detail?: unknown;
  };
  if (event === "steward") {
    if (typeof to === "string" && typeof from === "string") {
      return { kind: "stewardChanged", to, from };
    }
    if (typeof to === "string") {
      return { kind: "stewardSet", to };
    }
    if (typeof from === "string") {
      return reason === "left"
        ? { kind: "stewardLeft", from }
        : { kind: "stewardCleared", from };
    }
  }
  if (event === "wake_budget" && typeof budget === "number") {
    return { kind: "wakeBudget", budget };
  }
  if (event === "context_cleared") {
    return { kind: "contextCleared" };
  }
  if (event === "captain_created") {
    return { kind: "createdByCaptain" };
  }
  if (event === "routine_report" && typeof routineName === "string") {
    return {
      kind: "routineReport",
      name: routineName,
      title: typeof title === "string" && title !== "" ? title : null,
    };
  }
  if (event === "layerfs_enabled" && typeof machine === "string") {
    return { kind: "layerEnabled", machine };
  }
  if (event === "layerfs_verify_failed" && typeof machine === "string") {
    return {
      kind: "layerVerifyFailed",
      machine,
      detail: typeof detail === "string" && detail !== "" ? detail : null,
    };
  }
  if (event === "interrupted_turn_continuation") {
    return { kind: "interruptedTurnContinuation" };
  }
  if (event === "pr_delivery") {
    const { target, automatic, dirty } = message.data;
    const step = deliverySteps.find((value) => value === message.data.step);
    if (
      step &&
      typeof target === "string" &&
      target !== "" &&
      typeof automatic === "boolean" &&
      typeof dirty === "boolean"
    ) {
      return { kind: "prDelivery", step, target, automatic, dirty };
    }
  }
  if (
    event === "worker_question" ||
    event === "worker_report" ||
    event === "worker_batch"
  ) {
    return parseWorkerUpdate(event, message.data, message.text);
  }
  if (event === "swarm_delivery") {
    const parsed = parseSwarmDelivery(message.data, message.text);
    if (parsed !== null) {
      return parsed;
    }
  }
  return { kind: "text", text: message.text };
}

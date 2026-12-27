import type { InteractionView } from "@yuki/client-contracts";
import type { useHost } from "../../services/host";

/** Parked tasks keep their questions on the task itself, away from the source chat's shortcuts. */
export function sourceQuestions(
  host: Pick<ReturnType<typeof useHost>, "pending" | "tasks">,
  id: string,
): InteractionView[] {
  const items = host.pending().filter((entry) => entry.conversationId === id);
  if (!items.some((entry) => Boolean(entry.taskId))) {
    return items;
  }
  const parked = new Set(
    host
      .tasks()
      .filter((task) => task.status === "later")
      .map((task) => task.id),
  );
  return items.filter(
    (entry) => entry.taskId === undefined || !parked.has(entry.taskId),
  );
}

/** Where the transcript row that carries a question is, or undefined when the question is not on a
 * loaded row (it has no reply, or the reply is older than what is loaded). */
export function questionRowIndex(
  rows: readonly { id: string }[],
  replyId: string | null,
): number | undefined {
  if (replyId === null) {
    return undefined;
  }
  const index = rows.findIndex((row) => row.id === replyId);
  return index < 0 ? undefined : index;
}

/** Where a question came from, when the client can take the user there. */
type QuestionSource =
  | { kind: "row"; index: number }
  | { kind: "task"; taskId: string };

/**
 * Prefer the native reply, then the owning task. Only older hosts need a session match.
 */
export function questionSource(
  question: { replyId: string | null; sessionId: string; taskId?: string },
  rows: readonly { id: string }[],
  tasks: readonly {
    id: string;
    runs: readonly { sessionId: string | null }[];
  }[],
): QuestionSource | undefined {
  const index = questionRowIndex(rows, question.replyId);
  if (index !== undefined) {
    return { kind: "row", index };
  }
  if (question.taskId !== undefined && question.taskId !== "") {
    return { kind: "task", taskId: question.taskId };
  }
  if (question.sessionId === "") {
    return undefined;
  }
  const task = tasks.find((entry) =>
    entry.runs.some((run) => run.sessionId === question.sessionId),
  );
  return task && { kind: "task", taskId: task.id };
}

/** Native questions already have a reply card. A durable question from
 * a task run may be addressed to its source chat and has no reply. */
export function conversationQuestions<
  T extends {
    id: string;
    sessionId: string;
    taskId?: string;
    replyId: string | null;
    conversationId: string | null;
    createdAt: number;
  },
>(
  pending: readonly T[],
  conversationId: string,
  runs: readonly { sessionId: string | null }[] = [],
  taskId?: string,
): { strip: T[]; standalone: T[]; first: T | undefined } {
  const strip: T[] = [];
  const standalone: T[] = [];
  let first: T | undefined;
  const seen = new Set<string>();
  for (const item of [...pending].sort((a, b) => a.createdAt - b.createdAt)) {
    if (seen.has(item.id)) {
      continue;
    }
    seen.add(item.id);
    if (
      item.replyId === null &&
      (item.taskId !== undefined && item.taskId !== ""
        ? item.taskId === taskId
        : item.sessionId !== "" &&
          runs.some((run) => run.sessionId === item.sessionId))
    ) {
      standalone.push(item);
    } else if (item.conversationId === conversationId) {
      strip.push(item);
    } else {
      continue;
    }
    first ??= item;
  }
  return { strip, standalone, first };
}

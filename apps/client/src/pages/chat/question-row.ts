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
 * The reply row that carries the question when it is loaded, else the task whose run asked it
 * (a run's session is the question's session), else nothing.
 */
export function questionSource(
  question: { replyId: string | null; sessionId: string },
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
    replyId: string | null;
    conversationId: string | null;
    createdAt: number;
  },
>(
  pending: readonly T[],
  conversationId: string,
  runs: readonly { sessionId: string | null }[] = [],
): { strip: T[]; standalone: T[]; first: T | undefined } {
  const sessions = new Set(
    runs.flatMap((run) => (run.sessionId ? [run.sessionId] : [])),
  );
  const strip: T[] = [];
  const standalone: T[] = [];
  let first: T | undefined;
  const seen = new Set<string>();
  for (const item of [...pending].sort((a, b) => a.createdAt - b.createdAt)) {
    if (seen.has(item.id)) {
      continue;
    }
    seen.add(item.id);
    if (item.replyId === null && sessions.has(item.sessionId)) {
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

import type { UserQuestionAnswer } from "@botiverse/oar";
import type {
  ChatAnswer,
  ChatAsk,
  InboxResponse,
  InteractionView,
} from "@yuki/client-contracts";
import type { Sessions } from "../sessions";
import { Refusal } from "@yuki/host-core/wire";
import { ENDED } from "./message-queries";
import type { Conversations, MessageRecord, Timeline } from "./store";

export interface QuestionDeps {
  timeline: Pick<Timeline, "get" | "setData" | "transition">;
  conversations: Pick<Conversations, "get">;
  sessions: Pick<Sessions, "answerQuestion">;
  sessionId(conversationId: string, agentId: string): string | undefined;
  changed(conversationIds: readonly string[]): void;
  onAsks: (() => void) | undefined;
  onAnswered?: ((conversationId: string) => void) | undefined;
  taskIdOfConversation?:
    | ((conversationId: string) => string | undefined)
    | undefined;
}

/** The chat and inbox answer the same runtime request. Only its reply owns the pending state. */
export class ConversationQuestions {
  readonly #pending = new Map<
    string,
    { view: InteractionView; ask: ChatAsk }
  >();
  readonly #answering = new Set<string>();

  constructor(private readonly deps: QuestionDeps) {}

  /** Native questions waiting in a direct or task chat, alongside durable task questions. */
  pending(): InteractionView[] {
    return [...this.#pending.values()].map((one) => one.view);
  }

  /**
   * Answer one of those, when `id` is one. Undefined when the id is a task's question instead.
   * The runtime is told with `Session.answerQuestion`, and the turn goes on.
   */
  async answerListed(
    id: string,
    response: InboxResponse,
  ): Promise<{ interaction: InteractionView; answered: boolean } | undefined> {
    const held = [...this.#pending.entries()].find(
      ([, one]) => one.view.id === id,
    );
    if (held === undefined) {
      return undefined;
    }
    const [messageId, one] = held;
    const row = this.deps.timeline.get(messageId);
    const answered = await this.#answer(
      row?.conversationId ?? one.view.conversationId ?? "",
      messageId,
      inboxAnswer(one.ask, response),
    );
    return {
      interaction: {
        ...one.view,
        status: answered
          ? response.kind === "none"
            ? "canceled"
            : "answered"
          : one.view.status,
        answer: answered ? response : null,
        revision: one.view.revision + 1,
        updatedAt: Date.now(),
      },
      answered,
    };
  }

  /** Answer the question on a reply. False when that question is no longer waiting. */
  async answerReply(input: {
    conversationId: string;
    messageId: string;
    requestId: string;
    answer: ChatAnswer;
  }): Promise<{ answered: boolean }> {
    const held = this.#pending.get(input.messageId);
    const row = this.deps.timeline.get(input.messageId);
    if (
      held === undefined ||
      held.ask.requestId !== input.requestId ||
      row?.conversationId !== input.conversationId
    ) {
      return { answered: false };
    }
    return {
      answered: await this.#answer(
        input.conversationId,
        input.messageId,
        runtimeAnswer(held.ask, input.answer),
      ),
    };
  }

  /** The runtime asked something during this reply, or took the question back. */
  observe(conversationId: string, replyId: string, ask: ChatAsk | null): void {
    if (ask === null) {
      this.#clearWaiting(replyId);
      return;
    }
    const row = this.deps.timeline.get(replyId);
    if (row === undefined || ENDED.has(row.status)) {
      return;
    }
    const previous = this.#pending.get(replyId);
    const createdAt =
      previous?.ask.requestId === ask.requestId
        ? previous.view.createdAt
        : Date.now();
    const revision = (previous?.view.revision ?? 0) + 1;
    const sessionId =
      row.agentId === null
        ? ""
        : (this.deps.sessionId(conversationId, row.agentId) ?? "");
    this.deps.timeline.setData(replyId, { ...row.data, ask });
    if (row.status === "working") {
      this.deps.timeline.transition(replyId, ["working"], "waiting_for_input");
    }
    this.#pending.set(replyId, {
      ask,
      view: askView(row, ask, {
        sessionId,
        createdAt,
        revision,
        taskId:
          this.deps.taskIdOfConversation?.(conversationId) ??
          this.deps.conversations.get(conversationId)?.taskId,
      }),
    });
    this.deps.changed([conversationId]);
    this.deps.onAsks?.();
  }

  /** Give the runtime the person's answer. False when nothing is waiting on it any more. */
  async #answer(
    conversationId: string,
    messageId: string,
    answer: UserQuestionAnswer,
  ): Promise<boolean> {
    const row = this.deps.timeline.get(messageId);
    const held = this.#pending.get(messageId);
    if (
      row === undefined ||
      held === undefined ||
      row.conversationId !== conversationId ||
      row.status !== "waiting_for_input"
    ) {
      return false;
    }
    const requestId = held.ask.requestId;
    const sessionId =
      row.agentId === null
        ? undefined
        : this.deps.sessionId(row.conversationId, row.agentId);
    // A fresh snapshot of the same native request can replace held during the await.
    if (this.#answering.has(held.view.id)) {
      return false;
    }
    this.#answering.add(held.view.id);
    let outcome = null;
    try {
      outcome =
        sessionId === undefined
          ? null
          : await this.deps.sessions.answerQuestion(
              sessionId,
              requestId,
              answer,
            );
    } finally {
      this.#answering.delete(held.view.id);
    }
    if (outcome === null) {
      throw new Refusal("unavailable", "the session cannot take an answer now");
    }
    if (outcome.kind === "rejected") {
      if (
        outcome.code === "already_resolved" ||
        outcome.code === "unknown_request"
      ) {
        this.#clearWaiting(messageId, requestId);
        return false;
      }
      throw new Refusal(outcome.code, outcome.reason);
    }
    this.#clearWaiting(messageId, requestId);
    this.deps.onAnswered?.(conversationId);
    return true;
  }

  /** The question is over: the reply goes back to working, and the inbox drops it. */
  #clearWaiting(messageId: string, expectedRequestId?: string): void {
    const current = this.#pending.get(messageId);
    if (
      expectedRequestId !== undefined &&
      current !== undefined &&
      current.ask.requestId !== expectedRequestId
    ) {
      return;
    }
    const row = this.deps.timeline.get(messageId);
    if (
      expectedRequestId !== undefined &&
      current === undefined &&
      row?.data.ask !== undefined &&
      typeof row.data.ask === "object" &&
      row.data.ask !== null &&
      "requestId" in row.data.ask &&
      row.data.ask.requestId !== expectedRequestId
    ) {
      return;
    }
    const had = this.#pending.delete(messageId);
    if (row !== undefined && row.data.ask !== undefined) {
      const data = { ...row.data };
      delete data.ask;
      this.deps.timeline.setData(messageId, data);
    }
    if (row?.status === "waiting_for_input") {
      this.deps.timeline.transition(
        messageId,
        ["waiting_for_input"],
        "working",
      );
    }
    if (row !== undefined && (had || row.data.ask !== undefined)) {
      this.deps.changed([row.conversationId]);
    }
    if (had) {
      this.deps.onAsks?.();
    }
  }

  /** The turn ended with a question still up: the inbox drops it. The row's own write drops `ask`. */
  drop(messageId: string): void {
    if (!this.#pending.delete(messageId)) {
      return;
    }
    this.deps.onAsks?.();
  }
}

/** The person's answer, limited to the questions the runtime actually asked. */
function runtimeAnswer(ask: ChatAsk, answer: ChatAnswer): UserQuestionAnswer {
  if (answer.kind === "declined") {
    return answer.reason === undefined
      ? { kind: "declined" }
      : { kind: "declined", reason: answer.reason };
  }
  const ids = new Set(ask.questions.map((question) => question.id));
  return {
    kind: "answered",
    answers: Object.fromEntries(
      Object.entries(answer.answers).filter(([id]) => ids.has(id)),
    ),
  };
}

/** What the inbox's card sends, as the one answer `Session.answerQuestion` takes. */
function inboxAnswer(
  ask: ChatAsk,
  response: InboxResponse,
): UserQuestionAnswer {
  if (response.kind === "none") {
    return { kind: "declined" };
  }
  const target =
    ask.questions.find((question) => (question.options?.length ?? 0) > 0) ??
    ask.questions[0];
  if (target === undefined) {
    return { kind: "declined" };
  }
  if (response.kind === "freeform") {
    return {
      kind: "answered",
      answers: { [target.id]: { text: response.text } },
    };
  }
  const comment = response.comment?.trim() ?? "";
  return {
    kind: "answered",
    answers: {
      [target.id]: {
        selected: response.selections,
        ...(comment === "" ? {} : { text: comment }),
      },
    },
  };
}

function askView(
  { id: messageId, conversationId, agentId }: MessageRecord,
  ask: ChatAsk,
  {
    sessionId,
    createdAt,
    revision,
    taskId,
  }: {
    sessionId: string;
    createdAt: number;
    revision: number;
    taskId: string | undefined;
  },
): InteractionView {
  const only = ask.questions.length === 1 ? ask.questions[0] : undefined;
  return {
    id: `ask:${messageId}:${ask.requestId}`,
    ask,
    ...(taskId !== undefined && taskId !== "" ? { taskId } : {}),
    sessionId,
    questionId: ask.requestId,
    agentId,
    conversationId,
    replyId: messageId,
    prompt: ask.questions
      .map((question) =>
        question.header === undefined
          ? question.question
          : `${question.header}\n${question.question}`,
      )
      .join("\n\n"),
    ...(only?.header === undefined ? {} : { context: only.header }),
    options: only?.options?.map((option) => option.label) ?? [],
    multi: only?.multiSelect === true,
    status: "pending",
    answer: null,
    revision,
    createdAt,
    updatedAt: Date.now(),
  };
}

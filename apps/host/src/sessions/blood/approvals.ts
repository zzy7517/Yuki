import type { AnswerQuestionOutcome, UserQuestionAnswer } from "@yuki/runtimes";
import type { ChatAsk } from "@yuki/client-contracts";
import type { RemoteProgram } from "../../ssh/remote";
import type { SessionRecord } from "../store";
import { isPlainRecord, readNum, readStr } from "./wire";

export interface BloodApprovalRequest {
  readonly connGen: number;
  readonly sessionId: string;
  readonly nativeId: string;
  readonly turnId: string;
  readonly requestId: string;
  readonly kind: string;
  readonly callId: string;
  readonly title: string;
  readonly form?: ChatAsk | undefined;
}

function parseBloodApprovalRequest(
  raw: unknown,
  generation: number,
): BloodApprovalRequest | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const connGen = readNum(raw, "connGen");
  const sessionId = readStr(raw, "sessionId");
  const nativeId = readStr(raw, "nativeId");
  const turnId = readStr(raw, "turnId");
  const requestId = readStr(raw, "requestId");
  if (
    connGen === null ||
    (generation > 0 && connGen !== generation) ||
    sessionId === null ||
    nativeId === null ||
    turnId === null ||
    requestId === null
  ) {
    return null;
  }
  return {
    connGen,
    sessionId,
    nativeId,
    turnId,
    requestId,
    kind: readStr(raw, "kind") ?? "approval",
    form: inputForm(requestId, raw.form),
    callId: readStr(raw, "callId") ?? "",
    title: readStr(raw, "title") ?? "approval",
  };
}

function inputForm(requestId: string, value: unknown): ChatAsk | undefined {
  if (!isPlainRecord(value) || !isPlainRecord(value.requestedSchema)) {
    return undefined;
  }
  const { properties: fields, required } = value.requestedSchema;
  if (!isPlainRecord(fields)) {
    return undefined;
  }
  const questions: ChatAsk["questions"] = [];
  for (const [id, field] of Object.entries(fields)) {
    if (!isPlainRecord(field)) {
      return undefined;
    }
    const multiSelect = field.type === "array";
    const choices =
      multiSelect && isPlainRecord(field.items)
        ? (field.items.anyOf ?? field.items.oneOf ?? field.items.enum)
        : (field.oneOf ?? field.enum);
    const options = [];
    if (Array.isArray(choices)) {
      for (const entry of choices) {
        if (typeof entry === "string") {
          options.push({ label: entry });
        } else if (isPlainRecord(entry) && typeof entry.const === "string") {
          const description = readStr(entry, "description");
          options.push({
            label: entry.const,
            ...(description === null ? {} : { description }),
          });
        }
      }
    }
    const optional = Array.isArray(required)
      ? !required.includes(id)
      : isPlainRecord(field.elicitation) &&
        typeof field.elicitation.noteFor === "string";
    questions.push({
      id,
      ...(optional ? { optional: true } : {}),
      header: readStr(field, "title") ?? id,
      question:
        readStr(field, "description") ?? readStr(value, "message") ?? id,
      multiSelect,
      options,
      allowOther: options.length === 0,
      secret:
        (isPlainRecord(field.elicitation) &&
          field.elicitation.secret === true) ||
        field.format === "password",
    });
  }
  return { requestId, questions };
}

function bloodApprovalToChatAsk(req: BloodApprovalRequest): ChatAsk {
  if (req.form !== undefined) {
    return req.form;
  }
  return {
    requestId: req.requestId,
    questions: [
      {
        id: "decision",
        header: req.kind,
        question: req.title,
        multiSelect: false,
        allowOther: false,
        secret: false,
        options: [
          { label: "allow_once", description: "Allow this tool call once" },
          { label: "reject_once", description: "Reject this tool call" },
        ],
      },
    ],
  };
}

type Handler = (req: BloodApprovalRequest) => void | Promise<void>;

interface AnswerArgs {
  requestId: string;
  turnId: string;
  answer: UserQuestionAnswer;
  action?: "accept" | "decline";
  content?: Record<string, string | readonly string[]>;
}

function answerArgs(
  req: BloodApprovalRequest,
  answer: UserQuestionAnswer,
): AnswerArgs {
  const { requestId, turnId, form } = req;
  if (form === undefined) {
    // The radio button uses selected, broker v1 reads decision.text.
    if (answer.kind === "answered") {
      const pick = answer.answers.decision;
      const text = pick?.selected?.[0] ?? pick?.text ?? "";
      return {
        requestId,
        turnId,
        answer: { kind: "answered", answers: { decision: { text } } },
      };
    }
    return { requestId, turnId, answer };
  }
  if (answer.kind === "declined") {
    return { requestId, turnId, answer, action: "decline" };
  }
  const content = new Map<string, string | readonly string[]>();
  for (const field of form.questions) {
    const given = answer.answers[field.id];
    const value = field.multiSelect
      ? given?.selected
      : (given?.selected?.[0] ?? given?.text);
    if (value !== undefined) {
      content.set(field.id, value);
    }
  }
  return {
    requestId,
    turnId,
    answer,
    action: "accept",
    content: Object.fromEntries(content),
  };
}

/** Interactive cards mirror the owning Broker's requests. Only the Broker decides an answer. */
export class BloodApprovals {
  readonly #pending = new Map<string, Map<string, BloodApprovalRequest>>();
  readonly #handlers = new Map<string, Handler[]>();
  constructor(
    private readonly program: () => RemoteProgram,
    private readonly nativeIdOf: (record: SessionRecord) => string | null,
    private readonly changed?: (sessionId: string) => void,
    private readonly warn?: (message: string) => void,
  ) {}

  clear(sessionId?: string): void {
    if (sessionId === undefined) {
      this.#pending.clear();
    } else {
      this.#pending.delete(sessionId);
    }
  }

  restore(sessionId: string, raw: unknown, generation: number): void {
    if (!Array.isArray(raw)) {
      return;
    }
    const requests = new Map<string, BloodApprovalRequest>();
    for (const item of raw) {
      const req = parseBloodApprovalRequest(item, generation);
      if (req?.sessionId === sessionId) {
        requests.set(req.requestId, req);
      }
    }
    this.#pending.set(sessionId, requests);
  }

  receive(raw: unknown, generation: number): void {
    const req = parseBloodApprovalRequest(raw, generation);
    if (req === null) {
      return;
    }
    const requests =
      this.#pending.get(req.sessionId) ??
      new Map<string, BloodApprovalRequest>();
    requests.set(req.requestId, req);
    this.#pending.set(req.sessionId, requests);
    this.changed?.(req.sessionId);
    const handler = this.#handlers.get(req.sessionId)?.at(-1);
    if (handler !== undefined) {
      void this.#invoke(handler, req);
    }
  }

  /** Read-only projection of currently pending interactive approvals for `sessionId`. */
  pendingApprovals(sessionId: string): readonly BloodApprovalRequest[] {
    const map = this.#pending.get(sessionId);
    return map === undefined ? [] : [...map.values()];
  }

  /** Register an interactive approval callback for a session (stacked so prompt-scoped handlers restore prior handlers). */
  onApproval(sessionId: string, handler: Handler): () => void {
    const stack = this.#handlers.get(sessionId) ?? [];
    stack.push(handler);
    this.#handlers.set(sessionId, stack);
    return () => {
      const idx = stack.lastIndexOf(handler);
      if (idx === -1) {
        return;
      }
      stack.splice(idx, 1);
      if (stack.length === 0) {
        this.#handlers.delete(sessionId);
      }
    };
  }

  async #invoke(handler: Handler, req: BloodApprovalRequest): Promise<void> {
    try {
      await handler(req);
    } catch (error: unknown) {
      this.warn?.(
        `[blood-engine] approval handler failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  listen(
    sessionId: string,
    onAsk?: (ask: ChatAsk | null) => void,
    replay = false,
  ): () => void {
    const show = (req: BloodApprovalRequest): void =>
      onAsk?.(bloodApprovalToChatAsk(req));
    const off = this.onApproval(sessionId, show);
    if (replay) {
      for (const req of this.pendingApprovals(sessionId)) {
        void this.#invoke(show, req);
      }
    }
    return off;
  }

  async #send(
    record: SessionRecord,
    args: AnswerArgs,
  ): Promise<Record<string, unknown>> {
    const sessionId = this.nativeIdOf(record);
    if (sessionId === null) {
      throw new Error(`Session ${record.id} has no nativeId`);
    }
    const pending = this.#pending.get(record.id)?.get(args.requestId);
    const reply: unknown = await this.program().control({
      sessionId,
      op: "answerQuestion",
      args,
    });
    if (
      !isPlainRecord(reply) ||
      (reply.kind !== "answered" && reply.kind !== "rejected")
    ) {
      throw new Error("Invalid approval acknowledgement");
    }
    if (
      reply.kind === "answered" &&
      pending !== undefined &&
      this.#pending.get(record.id)?.get(args.requestId) === pending
    ) {
      this.#pending.get(record.id)?.delete(args.requestId);
      this.changed?.(record.id);
    }
    return reply;
  }

  /** Answer an interactive tool/permission approval scoped to `(sessionId, turnId, requestId)`. */
  async answerApproval(
    record: SessionRecord,
    requestId: string,
    turnId: string,
    decision: "allow_once" | "reject_once" | "cancel",
  ): Promise<Record<string, unknown>> {
    const reply = await this.#send(record, {
      requestId,
      turnId,
      answer: { kind: "answered", answers: { decision: { text: decision } } },
    });
    return reply;
  }

  /** Answer a user question/approval arriving through `Conversations` -> `SessionControls.answerQuestion`. */
  async answerQuestion(
    record: SessionRecord,
    requestId: string,
    answer: UserQuestionAnswer,
  ): Promise<AnswerQuestionOutcome> {
    const pending = this.#pending.get(record.id)?.get(requestId);
    if (pending === undefined) {
      return {
        kind: "rejected",
        requestId,
        code: "unknown_request",
        reason: `approval '${requestId}' is not pending`,
      };
    }

    const reply = await this.#send(record, answerArgs(pending, answer));
    if (reply.kind === "rejected") {
      const stale =
        reply.code === "unknown_request"
          ? "unknown_request"
          : "already_resolved";
      return {
        kind: "rejected",
        requestId,
        code: reply.code === "invalid_approval" ? "error" : stale,
        reason: readStr(reply, "reason") ?? "approval rejected",
      };
    }
    const seq = readNum(reply, "seq") ?? 0;
    return {
      kind: "answered",
      requestId,
      seq,
      response: {
        sessionId: record.id,
        agentPath: [],
        seq,
        receivedAt: Date.now(),
        kind: "response",
        requestId,
        body: { kind: "accepted" },
      },
    };
  }
}

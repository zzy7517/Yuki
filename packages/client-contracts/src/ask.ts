/**
 * A question a direct chat's runtime asked the person (`SessionOptions.userQuestions`),
 * kept on the reply that was running (`data.ask`) until it is answered or the turn ends.
 * The shape is OAR's `UserQuestionPrompt`, so the answer can be `Session.answerQuestion`.
 */

export interface ChatAskOption {
  label: string;
  description?: string;
}

export interface ChatAskQuestion {
  /** Keys the answer. The runtime's own id; Claude uses the question text. */
  id: string;
  question: string;
  header?: string;
  options?: ChatAskOption[];
  multiSelect: boolean;
  /** Free text is an answer too, beside the options when there are some. */
  allowOther: boolean;
  /** The answer is sensitive: OAR sends it and records it redacted. */
  secret: boolean;
}

export interface ChatAsk {
  /** The runtime→app request `Session.answerQuestion` takes. */
  requestId: string;
  questions: ChatAskQuestion[];
}

/** What the person says back. The same two kinds OAR's `UserQuestionAnswer` has. */
export type ChatAnswer =
  | {
      kind: "answered";
      answers: Record<string, { selected?: string[]; text?: string }>;
    }
  | { kind: "declined"; reason?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function questionOf(value: unknown): ChatAskQuestion | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (typeof value.id !== "string" || typeof value.question !== "string") {
    return undefined;
  }
  if (typeof value.multiSelect !== "boolean") {
    return undefined;
  }
  if (typeof value.allowOther !== "boolean") {
    return undefined;
  }
  if (typeof value.secret !== "boolean") {
    return undefined;
  }
  const header = value.header;
  if (header !== undefined && typeof header !== "string") {
    return undefined;
  }
  let options: ChatAskOption[] | undefined;
  if (value.options !== undefined) {
    if (!Array.isArray(value.options)) {
      return undefined;
    }
    options = [];
    for (const option of value.options) {
      if (!isRecord(option) || typeof option.label !== "string") {
        return undefined;
      }
      const description = option.description;
      if (description !== undefined && typeof description !== "string") {
        return undefined;
      }
      options.push({
        label: option.label,
        ...(description === undefined ? {} : { description }),
      });
    }
  }
  return {
    id: value.id,
    question: value.question,
    ...(header === undefined ? {} : { header }),
    ...(options === undefined ? {} : { options }),
    multiSelect: value.multiSelect,
    allowOther: value.allowOther,
    secret: value.secret,
  };
}

/** The question on a reply row, when the row is waiting on one the runtime asked. */
export function askOf(data: Record<string, unknown>): ChatAsk | undefined {
  const ask = data.ask;
  if (!isRecord(ask) || typeof ask.requestId !== "string") {
    return undefined;
  }
  if (!Array.isArray(ask.questions) || ask.questions.length === 0) {
    return undefined;
  }
  const questions: ChatAskQuestion[] = [];
  for (const question of ask.questions) {
    const read = questionOf(question);
    if (read === undefined) {
      return undefined;
    }
    questions.push(read);
  }
  return { requestId: ask.requestId, questions };
}

/** `conversations.answerAsk`'s answer, or undefined when it is not one. */
export function parseChatAnswer(value: unknown): ChatAnswer | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (value.kind === "declined") {
    if (value.reason !== undefined && typeof value.reason !== "string") {
      return undefined;
    }
    return {
      kind: "declined",
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
    };
  }
  if (value.kind !== "answered" || !isRecord(value.answers)) {
    return undefined;
  }
  const answers: Record<string, { selected?: string[]; text?: string }> = {};
  for (const [id, given] of Object.entries(value.answers)) {
    if (!isRecord(given)) {
      return undefined;
    }
    const selected = given.selected;
    const text = given.text;
    if (
      selected !== undefined &&
      (!Array.isArray(selected) ||
        !selected.every((one) => typeof one === "string"))
    ) {
      return undefined;
    }
    if (text !== undefined && typeof text !== "string") {
      return undefined;
    }
    answers[id] = {
      ...(selected === undefined ? {} : { selected: selected as string[] }),
      ...(text === undefined ? {} : { text }),
    };
  }
  return { kind: "answered", answers };
}

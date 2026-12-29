import type { UserQuestionAnswer } from "@yuki/runtimes";
import type { Event, Session } from "../world";

export const SHIP = {
  request: {
    tool_name: "AskUserQuestion",
    input: {
      questions: [
        {
          question: "Ship it?",
          header: "Ship",
          options: [{ label: "Yes" }, { label: "No" }],
          multiSelect: false,
        },
      ],
    },
  },
};

/** The session, plus a way for its script to ask the host one question. */
export function hostQuestions<T extends Session>(
  session: T,
): {
  session: T;
  ask: (body: unknown) => Promise<UserQuestionAnswer>;
} {
  const observers = new Set<(event: Event) => void>();
  let pending: {
    requestId: string;
    body: unknown;
    resolve: (answer: UserQuestionAnswer) => void;
  } | null = null;
  const wrapped = new Proxy(session, {
    get(target, prop, receiver) {
      if (prop === "answerQuestion") {
        return async (requestId: string, answer: UserQuestionAnswer) => {
          if (pending?.requestId !== requestId)
            return {
              kind: "rejected" as const,
              requestId,
              code: "unknown_request" as const,
              reason: "no question is waiting",
            };
          const resolve = pending.resolve;
          pending = null;
          resolve(answer);
          return {
            kind: "answered" as const,
            requestId,
            seq: 1,
            response: {
              kind: "response" as const,
              requestId,
              sessionId: target.id,
              agentPath: [] as string[],
              seq: 1,
              receivedAt: Date.now(),
              body: { kind: "answered" as const },
            },
          };
        };
      }
      if (prop === "records") {
        return () => {
          const rows = target.records();
          if (pending === null) return rows;
          return [
            ...rows,
            {
              kind: "request" as const,
              id: pending.requestId,
              direction: "toApp" as const,
              sessionId: target.id,
              agentPath: [] as string[],
              seq: 1,
              receivedAt: Date.now(),
              body: {
                kind: "native" as const,
                type: "can_use_tool",
                native: pending.body,
              },
            },
          ];
        };
      }
      if (prop === "events") {
        return (
          observer: (event: Event) => void,
          options?: Parameters<Session["events"]>[1],
        ) => {
          observers.add(observer);
          const off = target.events(observer, options);
          return () => {
            observers.delete(observer);
            off();
          };
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
  return {
    session: wrapped,
    ask: (body) =>
      new Promise((resolve) => {
        pending = { requestId: "q-1", body, resolve };
        const event = {
          kind: "app_request",
          requestId: "q-1",
          type: "can_use_tool",
          sessionId: session.id,
          agentPath: [],
          seq: 1,
          receivedAt: Date.now(),
        } as Event;
        for (const observer of observers) {
          observer(event);
        }
      }),
  };
}

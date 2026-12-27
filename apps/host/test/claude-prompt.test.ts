import type { Event, EventObserver, Session } from "@botiverse/oar";
import { expect, it } from "vitest";
import { promptEvents } from "../src/sessions/prompt-events";

const envelope = { sessionId: "root", receivedAt: 1, agentPath: [] };
const queued = {
  ...envelope,
  seq: 0,
  kind: "input_queued",
  inputId: "own",
} as const;
const result = {
  ...envelope,
  seq: 1,
  kind: "turn_ended",
  outcome: { kind: "completed" },
} as const;
const started = {
  ...envelope,
  seq: 2,
  kind: "turn_active",
  inputId: "own",
} as const;

function stream(prefix: Event[] = [], runtime = "claude") {
  const observed: Event[] = [];
  const seen: Event[] = [];
  let emit: EventObserver = () => undefined;
  const session: Pick<Session, "id" | "events"> = {
    id: "root",
    events(observer, options) {
      emit = observer;
      for (const event of prefix) {
        if (options?.cursor && event.seq > options.cursor.afterSeq)
          observer(event);
      }
      return () => undefined;
    },
  };
  promptEvents(
    session,
    runtime,
    (event) => {
      seen.push(event);
    },
    prefix.length ? { sessionId: "root", afterSeq: 0 } : undefined,
    (event) => {
      observed.push(event);
    },
  );
  return { seen, emit, observed };
}

it("keeps a queued Claude input across a replay cursor and a notification result", () => {
  const { seen, emit, observed } = stream([queued, result]);
  expect(observed).toEqual([queued, result]);
  emit({ ...started, inputId: "other" });
  emit({ ...result, seq: 3, inputId: "other" });
  emit({ ...envelope, seq: 4, kind: "text_delta", text: "background" });
  expect(seen).toEqual([]);
  emit({ ...started, seq: 5 });
  emit({ ...envelope, seq: 6, kind: "text_delta", text: "answer" });
  emit({ ...result, seq: 7 });
  expect(seen.map((event) => event.kind)).toEqual([
    "turn_active",
    "text_delta",
    "turn_ended",
  ]);
});
it("recognises a result explicitly covering a queued input and leaves legacy turns alone", () => {
  const { seen, emit } = stream();
  emit(result);
  emit({ ...queued, seq: 2 });
  emit({ ...result, seq: 3, inputId: "other", inputIds: ["own", "other"] });
  expect(seen.map((event) => event.seq)).toEqual([1, 2, 3]);
  expect(stream([queued, result], "codex").seen).toEqual([result]);
});
it("settles a cancelled queued prompt or process exit without waiting for a start", () => {
  const { seen, emit } = stream([queued]);
  emit({
    ...envelope,
    seq: 1,
    kind: "input_dropped",
    inputId: "own",
    reason: "turn_interrupted",
  });
  expect(seen).toMatchObject([
    { kind: "turn_ended", outcome: { kind: "aborted" } },
  ]);
  const exiting = stream([queued]);
  exiting.emit({ ...envelope, seq: 1, kind: "exited", code: 143 });
  expect(exiting.seen).toMatchObject([{ kind: "exited", code: 143 }]);
});

it("rebuilds observed work from the prefix without replaying it as a new reply", () => {
  const observed: Event[] = [];
  const seen: Event[] = [];
  const events: Session["events"] = (observer, options) => {
    if (options?.cursor?.afterSeq === -1) {
      observer(result);
    }
    return () => undefined;
  };
  promptEvents(
    { id: "root", events },
    "codex",
    (event) => {
      seen.push(event);
    },
    undefined,
    (event) => {
      observed.push(event);
    },
  );
  expect(observed).toEqual([result]);
  expect(seen).toEqual([]);
});

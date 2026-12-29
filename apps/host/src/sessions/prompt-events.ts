import type { Cursor, EventObserver, Session } from "./runtime-contracts";

/**
 * Claude can run a background notification before a prompt it has accepted.
 * OAR reports input_queued only for a prompt it wrote, never for a steer.
 * While that input waits, the intervening output and result belong to the
 * notification. Older CLIs without a queue receipt keep their usual behavior.
 *
 * Rebuild the pending id from the retained prefix on SSH resume: the receipt
 * can precede the saved cursor even though the notification's result follows it.
 */
export function promptEvents(
  session: Pick<Session, "id" | "events">,
  runtime: string,
  observe: EventObserver,
  cursor?: Cursor,
  onObserved?: EventObserver,
): () => void {
  if (runtime !== "claude" && !onObserved) {
    return session.events(observe, cursor ? { cursor } : undefined);
  }
  let waiting: string | undefined;
  // The initial replay runs synchronously. Without a cursor the transcript
  // consumes only future events, but the work observer needs the entire prefix.
  let replaying = true;
  const off = session.events(
    (event) => {
      onObserved?.(event);
      const publish = cursor ? event.seq > cursor.afterSeq : !replaying;
      if (
        runtime === "claude" &&
        event.sessionId === session.id &&
        !event.agentPath.length
      ) {
        if (event.kind === "input_queued") {
          waiting ??= event.inputId;
        }
        if (waiting !== undefined) {
          if (event.kind === "input_dropped" && event.inputId === waiting) {
            // A cancelled input never gets a native turn. Settle the host's
            // pending turn just as OAR's input-scoped awaitTurnEnd does.
            waiting = undefined;
            if (publish) {
              observe({
                ...event,
                kind: "turn_ended",
                outcome:
                  event.reason === "turn_interrupted"
                    ? { kind: "aborted" }
                    : {
                        kind: "failed",
                        failure: event.failure ?? "unknown",
                        reason:
                          event.message ??
                          "Claude Code refused the queued input.",
                      },
              });
            }
            return;
          }
          if (
            event.kind === "exited" ||
            (event.kind === "turn_active" && event.inputId === waiting) ||
            (event.kind === "turn_ended" &&
              (event.inputIds?.includes(waiting) === true ||
                event.inputId === waiting))
          ) {
            waiting = undefined;
          }
          // Session observers still need background task updates, approvals
          // and model changes while this prompt is waiting its turn.
          else if (
            event.kind !== "task_started" &&
            event.kind !== "task_updated" &&
            event.kind !== "task_ended" &&
            event.kind !== "app_request" &&
            event.kind !== "app_request_cancelled" &&
            event.kind !== "app_answered" &&
            event.kind !== "goal_changed" &&
            event.kind !== "model" &&
            event.kind !== "input_queued"
          ) {
            return;
          }
        }
      }
      if (publish) {
        observe(event);
      }
    },
    cursor || onObserved
      ? { cursor: { sessionId: session.id, afterSeq: -1 } }
      : undefined,
  );
  replaying = false;
  return off;
}

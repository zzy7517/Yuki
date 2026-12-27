import type { RawEvent } from "@botiverse/oar";
import { encodeJson, ErrorCode } from "@yuki/remote-protocol";
import type { Client, Entry, DaemonLog } from "./daemon-state";
import type { RefusalShape } from "./errors";
import { leftOut } from "./records";
import type { Transport } from "./rpc";

export interface Delivery extends Transport {
  readonly pump: (client: Client) => void;
  readonly notify: (
    client: Client,
    method: string,
    params: Record<string, unknown>,
  ) => void;
  readonly reject: (client: Client, id: number, error: RefusalShape) => void;
  readonly nextId: () => number;
}

/** A deferred callback may remove its cursor. Ready replies preserve insertion order. */
function flush(
  client: Client,
  failed?: { sessionId: string; gap: RefusalShape },
): boolean {
  let progress = false;
  const pending = [...client.deferred];
  for (const waiting of pending) {
    const sent = client.attached.get(waiting.sessionId);
    if (
      failed
        ? waiting.sessionId !== failed.sessionId
        : sent !== undefined && sent < waiting.targetSeq
    ) {
      continue;
    }
    client.deferred.splice(client.deferred.indexOf(waiting), 1);
    waiting.run(failed?.gap);
    progress = true;
  }
  return progress;
}

/** The ring is the only replay buffer. A reply waits until the corresponding records have been delivered. */
export function createDelivery(
  entries: ReadonlyMap<string, Entry>,
  ackWindow: number,
  log: DaemonLog,
): Delivery {
  /** A record to a host as the frame that says it; one too large for a frame goes as one left out. */
  const frameOf = (sessionId: string, record: RawEvent): Buffer => {
    const frame = (kept: RawEvent): Buffer =>
      encodeJson(
        {
          jsonrpc: "2.0",
          method: "session.record",
          params: { sessionId, seq: kept.seq, record: kept },
        },
        nextId(),
        0,
      );
    try {
      return frame(record);
    } catch {
      // The ring takes no such record now; one kept before it did is passed on as left out, and
      // the pump goes on with what follows it, where before it stopped there for good.
      log("session", "a record too large for the connection was left out", {
        sessionId,
        seq: record.seq,
      });
      return frame(leftOut(record, 0));
    }
  };

  const pump = (client: Client): void => {
    if (client.closed) {
      return;
    }
    for (;;) {
      let progress = false;
      for (const [sessionId, sent] of client.attached) {
        const entry = entries.get(sessionId);
        if (entry === undefined) {
          continue;
        }
        if (!client.writer.writable) {
          return;
        }
        if (ackWindow > 0 && client.sentRecords - client.acked >= ackWindow) {
          break;
        }
        const next = sent + 1;
        if (next > entry.ring.lastSeq) {
          continue;
        }
        if (!entry.ring.has(sent)) {
          // The client fell behind what the ring keeps: it must attach again from further on.
          client.attached.delete(sessionId);
          const data = {
            sessionId,
            sentSeq: sent,
            earliestSeq: entry.ring.firstSeq,
            lastSeq: entry.ring.lastSeq,
          };
          const gap = {
            code: ErrorCode.gap,
            message:
              "The session advanced past the replay window. Attach again from the available records.",
            data,
          };
          entry.gaps.set(client, gap);
          notify(client, "session.gap", data);
          // Refuse pending replies before a new attach can clear the gap.
          flush(client, { sessionId, gap });
          continue;
        }
        const record = entry.ring.next(sent);
        if (record === undefined) {
          continue;
        }
        client.writer.write(frameOf(sessionId, record));
        client.attached.set(sessionId, record.seq);
        if (record.seq > entry.readTo) {
          entry.readTo = record.seq;
        }
        client.sentRecords += 1;
        progress = true;
      }
      // Replies wait for the records that precede them.
      if (!flush(client) && !progress) {
        return;
      }
    }
  };

  let frameCounter = 0;
  const nextId = (): number => {
    frameCounter = (frameCounter + 1) >>> 0;
    return frameCounter;
  };

  const respond = (client: Client, id: number, result: unknown): void => {
    client.writer.write(
      encodeJson({ jsonrpc: "2.0", id, result }, nextId(), 0),
    );
    pump(client);
  };
  const respondAfter = (
    client: Client,
    id: number,
    result: unknown,
    sessionId: string,
    targetSeq: number,
  ): void => {
    if (client.closed) {
      return;
    }
    const gap = entries.get(sessionId)?.gaps.get(client);
    if (gap) {
      reject(client, id, gap);
      return;
    }
    const frame = encodeJson({ jsonrpc: "2.0", id, result }, nextId(), 0);
    const sent = client.attached.get(sessionId);
    if (sent === undefined || sent >= targetSeq) {
      client.writer.write(frame);
    } else {
      client.deferred.push({
        sessionId,
        targetSeq,
        run: (missed) => {
          if (missed) {
            reject(client, id, missed);
          } else {
            client.writer.write(frame);
          }
        },
      });
    }
    pump(client);
  };
  const reject = (client: Client, id: number, error: RefusalShape): void => {
    if (!client.closed) {
      client.writer.write(
        encodeJson({ jsonrpc: "2.0", id, error }, nextId(), 0),
      );
    }
  };
  const notify = (
    client: Client,
    method: string,
    params: Record<string, unknown>,
  ): void => {
    if (client.closed) {
      return;
    }
    client.writer.write(
      encodeJson({ jsonrpc: "2.0", method, params }, nextId(), 0),
    );
  };

  return { pump, respond, respondAfter, reject, notify, nextId };
}

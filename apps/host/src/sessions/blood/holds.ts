import type { InputImage } from "@yuki/runtimes";
import type { ChatAsk } from "@yuki/client-contracts";
import type { RemoteProgram } from "../../ssh/remote";
import type { HeldLanding, HeldTurn, RunOutcome } from "../live";
import type { SessionRecord, SessionStore } from "../store";
import type { BloodApprovals } from "./approvals";
import { isPlainRecord, readStr } from "./wire";

interface Hooks {
  readonly holdOnly?: boolean | undefined;
  readonly onStart?:
    | ((start: { runFrom: number; sessionId: string }) => void)
    | undefined;
  readonly onAsk?: ((ask: ChatAsk | null) => void) | undefined;
}
interface Hold {
  readonly hooks: Hooks;
  readonly done: Promise<RunOutcome>;
  readonly resolve: (outcome: RunOutcome) => void;
  started?: { turnId: string; runFrom: number; off?: (() => void) | undefined };
}

/** Blood schedules the queue. Host owns only the callers waiting for a result. */
export class HeldInputs {
  readonly #waiting = new Map<string, Map<string, Hold>>();
  constructor(
    private readonly records: SessionStore,
    private readonly target: (
      record: SessionRecord,
    ) => { program: RemoteProgram; nativeId: string } | null,
    private readonly approvals: BloodApprovals,
    private readonly running: (sessionId: string, turnId: string) => void,
  ) {}

  async enqueue(
    record: SessionRecord,
    text: string,
    holdId: string,
    hooks: Hooks = {},
    images: readonly InputImage[] = [],
  ): Promise<HeldTurn | undefined> {
    if (images.length > 0 || !text.trim()) {
      return undefined;
    }
    const target = this.target(record);
    if (!target) {
      return undefined;
    }
    const id = record.id;
    const map = this.#waiting.get(id) ?? new Map<string, Hold>();
    const existing = map.get(holdId);
    if (existing) {
      return { done: existing.done };
    }
    const { promise: done, resolve } = Promise.withResolvers<RunOutcome>();
    const hold: Hold = { hooks, done, resolve };
    map.set(holdId, hold);
    this.#waiting.set(id, map);
    try {
      const reply = await target.program.requestBlood("session.control", {
        sessionId: target.nativeId,
        op: "queue",
        args: {
          input: text,
          options: {
            inputId: holdId,
            ...(hooks.holdOnly === true ? { holdOnly: true } : {}),
          },
        },
      });
      if (isPlainRecord(reply) && reply.kind === "accepted") {
        const turnId = readStr(reply, "turnId");
        if (
          reply.started === true &&
          turnId !== null &&
          this.#waiting.get(id)?.get(holdId) === hold
        ) {
          this.started(id, holdId, turnId);
        }
        return { done };
      }
    } catch {
      // An unavailable queue leaves the caller in charge of the input.
    }
    this.#settle(id, holdId, hold);
    return undefined;
  }

  started(id: string, holdId: string, turnId: string): void {
    const hold = this.#waiting.get(id)?.get(holdId);
    if (hold?.started) {
      return;
    }
    this.running(id, turnId);
    if (!hold) {
      return;
    }
    const runFrom = this.records.get(id)?.lastSeq ?? 0;
    const off = hold.hooks.onAsk && this.approvals.listen(id, hold.hooks.onAsk);
    hold.started = { turnId, runFrom, off };
    hold.hooks.onStart?.({ sessionId: id, runFrom });
  }

  async withdrawHold(record: SessionRecord, holdId: string): Promise<boolean> {
    const target = this.target(record);
    if (!target) {
      return false;
    }
    const hold = this.#waiting.get(record.id)?.get(holdId);
    try {
      const reply = await target.program.control({
        sessionId: target.nativeId,
        op: "withdraw",
        args: { value: holdId },
      });
      if (reply.kind !== "accepted") {
        return false;
      }
      this.#settle(record.id, holdId, hold);
      return true;
    } catch {
      return false;
    }
  }

  async sendHeld(record: SessionRecord, holdId: string): Promise<HeldLanding> {
    const target = this.target(record);
    if (!target) {
      return "rejected";
    }
    const hold = this.#waiting.get(record.id)?.get(holdId);
    try {
      const reply = await target.program.requestBlood("session.control", {
        sessionId: target.nativeId,
        op: "sendHeld",
        args: { value: holdId },
      });
      if (!isPlainRecord(reply)) {
        return "rejected";
      }
      if (reply.landed === "steered") {
        this.#settle(record.id, holdId, hold);
        return "steered";
      }
      return reply.landed === "prompted" || reply.landed === "queued"
        ? reply.landed
        : "rejected";
    } catch {
      return "rejected";
    }
  }

  #settle(
    id: string,
    holdId: string,
    hold: Hold | undefined,
    outcome?: RunOutcome,
  ): void {
    const map = this.#waiting.get(id);
    if (!hold || map?.get(holdId) !== hold) {
      return;
    }
    map.delete(holdId);
    if (map.size === 0) {
      this.#waiting.delete(id);
    }
    hold.started?.off?.();
    hold.hooks.onAsk?.(null);
    hold.resolve(outcome ?? { end: { status: "aborted" }, rows: [] });
  }

  failed(id: string, holdId: string, error: string): void {
    this.#settle(id, holdId, this.#waiting.get(id)?.get(holdId), {
      end: { status: "failed", error },
      rows: [],
    });
  }

  committed(id: string, turnId: string, end: RunOutcome["end"]): void {
    for (const [key, hold] of this.#waiting.get(id) ?? []) {
      const start = hold.started;
      if (start?.turnId !== turnId) {
        continue;
      }
      const record = this.records.get(id);
      const rows = record
        ? this.records
            .transcript(record)
            .messages.filter((entry) => entry.seq > start.runFrom)
            .map((entry) => entry.message)
        : [];
      this.#settle(id, key, hold, { end, rows });
      return;
    }
  }

  close(id: string, outcome: RunOutcome): void {
    for (const [key, hold] of this.#waiting.get(id) ?? []) {
      this.#settle(id, key, hold, outcome);
    }
  }

  disconnect(detached: boolean): void {
    for (const id of this.#waiting.keys()) {
      this.close(id, { end: { status: "aborted" }, detached, rows: [] });
    }
  }
}

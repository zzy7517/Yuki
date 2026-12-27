/** A successful remote guard names the exact connected process and its durable
 * schedule root. Keep all network waits outside the synchronous local commit. */
import { randomUUID } from "node:crypto";
import {
  SCHEDULE_BIND_METHOD,
  SCHEDULE_GUARD_METHOD,
  type ParamsOf,
} from "@yuki/remote-protocol";
import type { ScheduleProgram } from "./transport";
import { Refusal } from "@yuki/host-core/wire";
import type { ScheduleRecord } from "./store";

type ChangeRequest = ParamsOf<"schedules.guard">;
type Prepare = Extract<ChangeRequest, { phase: "prepare" }>;

interface Participant {
  readonly machineId: string;
  readonly program: ScheduleProgram;
  readonly prepare: Prepare;
}

export interface ScheduleChange {
  readonly operation: Prepare["operation"];
  readonly records: () => readonly ScheduleRecord[];
  readonly busyCode?: "agent_in_use" | "project_in_use" | "profile_in_use";
  // A previous agent binding may still use this account on the daemon.
  readonly profile?: { readonly machineId: string; readonly id: string };
}

interface Transport {
  readonly primaryMachineId: string;
  readonly program: (machineId: string) => ScheduleProgram | null;
  readonly bind: (program: ScheduleProgram, machineId: string) => Promise<void>;
  readonly sync: (machineId: string) => Promise<void>;
  readonly warn: (message: string) => void;
}

function changed(): Refusal {
  return new Refusal(
    "version_conflict",
    "The schedule changed during verification. Try again.",
  );
}

function unavailable(machineId: string): Refusal {
  return new Refusal(
    "machine_offline",
    "Reconnect this SSH machine to verify its scheduled work before trying again.",
    { machineId },
  );
}

function snapshot(records: readonly ScheduleRecord[]): string {
  // Multiple writes in the same millisecond can share updatedAt. A completed
  // publication alone has no effect on the plan's binding or definition.
  return JSON.stringify(
    records.map((one) => ({ ...one, remoteSyncedAt: null })),
  );
}

export class RemoteScheduleChanges {
  readonly #held = new Map<string, { resync: boolean }>();

  constructor(private readonly transport: Transport) {}

  /** A concurrent publish must read the latest committed snapshot after release. */
  defer(machineId: string): boolean {
    const guard = this.#held.get(machineId);
    if (!guard) {
      return false;
    }
    guard.resync = true;
    return true;
  }

  #participants(
    change: ScheduleChange,
    records: readonly ScheduleRecord[],
  ): Participant[] {
    const byMachine = new Map<string, string[]>();
    for (const record of records) {
      if (record.machineId === this.transport.primaryMachineId) {
        continue;
      }
      const ids = byMachine.get(record.machineId) ?? [];
      ids.push(record.id);
      byMachine.set(record.machineId, ids);
    }
    if (change.profile && !byMachine.has(change.profile.machineId)) {
      byMachine.set(change.profile.machineId, []);
    }
    const token = randomUUID();
    return [...byMachine].map(([machineId, ids]) => {
      if (this.#held.has(machineId)) {
        throw changed();
      }
      const program = this.transport.program(machineId);
      if (!program) {
        throw unavailable(machineId);
      }
      const { capabilities } = program.hello;
      if (
        !capabilities.includes(SCHEDULE_BIND_METHOD) ||
        !capabilities.includes(SCHEDULE_GUARD_METHOD)
      ) {
        throw new Refusal(
          "remote_upgrade_required",
          "This daemon cannot verify scheduled work. Reconnect to upgrade it before trying again.",
          { machineId },
        );
      }
      return {
        machineId,
        program,
        prepare: {
          phase: "prepare",
          token,
          operation: change.operation,
          ids,
          ...(change.profile ? { profileId: change.profile.id } : {}),
        },
      };
    });
  }

  #current({ machineId, program }: Participant): void {
    if (this.transport.program(machineId) !== program) {
      throw unavailable(machineId);
    }
  }

  async #check(
    part: Participant,
    request: ChangeRequest,
    busyCode: ScheduleChange["busyCode"],
  ): Promise<void> {
    this.#current(part);
    const reply: unknown = await part.program.request(
      SCHEDULE_GUARD_METHOD,
      request,
    );
    this.#current(part);
    if (
      typeof reply !== "object" ||
      reply === null ||
      !("token" in reply) ||
      reply.token !== request.token ||
      !("status" in reply)
    ) {
      throw unavailable(part.machineId);
    }
    if (reply.status === "busy") {
      throw new Refusal(
        busyCode ?? "busy",
        "A remote schedule is running. Wait for it to finish and try again.",
        { machineId: part.machineId, reason: "busy" },
      );
    }
    if (reply.status !== (request.phase === "prepare" ? "ready" : "applied")) {
      throw unavailable(part.machineId);
    }
  }

  async #release(part: Participant): Promise<void> {
    const { program, machineId, prepare } = part;
    try {
      await program.request(SCHEDULE_GUARD_METHOD, {
        phase: "release",
        token: prepare.token,
      });
    } catch {
      // Closing the connection also releases its reservations on the daemon.
      this.transport.warn(
        `[schedules] could not release remote guard on ${machineId}`,
      );
    }
  }

  async protect<T>(change: ScheduleChange, commit: () => T): Promise<T> {
    const records = change.records();
    const parts = this.#participants(change, records);
    if (parts.length === 0) {
      return commit();
    }
    const before = snapshot(records);
    const verify = (): void => {
      for (const part of parts) {
        this.#current(part);
      }
      if (snapshot(change.records()) !== before) {
        throw changed();
      }
    };
    for (const part of parts) {
      this.#held.set(part.machineId, { resync: false });
    }
    let applying = false;
    let committing = false;
    let committed = false;
    let checking = "";
    const prepared: Participant[] = [];
    try {
      for (const part of parts) {
        checking = part.machineId;
        await this.transport.bind(part.program, part.machineId);
        prepared.push(part);
        await this.#check(part, part.prepare, change.busyCode);
      }
      verify();
      applying = true;
      for (const part of parts) {
        checking = part.machineId;
        await this.#check(
          part,
          { phase: "apply", token: part.prepare.token },
          change.busyCode,
        );
      }
      verify();
      committing = true;
      const result = commit();
      committed = true;
      return result;
    } catch (error) {
      if (committing || error instanceof Refusal) {
        throw error;
      }
      throw unavailable(checking);
    } finally {
      await Promise.all(prepared.map(async (part) => this.#release(part)));
      const pending: Promise<void>[] = [];
      for (const { machineId } of parts) {
        const flush = this.#held.get(machineId)?.resync === true;
        this.#held.delete(machineId);
        if (flush || (applying && !committed)) {
          pending.push(this.transport.sync(machineId));
        }
      }
      await Promise.all(pending);
    }
  }
}

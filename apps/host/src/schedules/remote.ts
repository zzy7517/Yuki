import type {
  RemoteScheduleSpec,
  ScheduleRunView,
} from "@yuki/client-contracts";
import {
  errorMessage,
  SCHEDULE_BIND_METHOD,
  SCHEDULE_RUN_UPDATED,
  type ScheduleRunUpdated,
} from "@yuki/remote-protocol";
import { effectiveDirectoriesOf } from "../projects";
import type { RemoteProgram } from "../ssh/remote";
import { Refusal } from "../wire";
import { runtimeIdFor, type ScheduleContext } from "./context";
import { isLocalOwner, LegacyScheduleSnapshot } from "./legacy-snapshot";
import type { ScheduleResults } from "./results";
import type { ScheduleRecord } from "./store";

type RemoteScheduleDeps = Pick<
  ScheduleContext,
  | "store"
  | "ssh"
  | "primaryMachineId"
  | "projects"
  | "agents"
  | "runtimeProfiles"
  | "now"
  | "push"
  | "warn"
>;

/** Replicate this host's plans to each SSH daemon and collect its completed runs. */
export class RemoteSchedules {
  readonly #deps: RemoteScheduleDeps;
  readonly #results: ScheduleResults;
  readonly #watches = new Map<string, () => void>();
  readonly #bindings = new WeakMap<RemoteProgram, Promise<void>>();
  readonly #syncInFlight = new Map<
    string,
    { requested: boolean; done: Promise<void> }
  >();
  #offChange: (() => void) | undefined;
  #stopped = false;

  constructor(deps: RemoteScheduleDeps, results: ScheduleResults) {
    this.#deps = deps;
    this.#results = results;
  }

  register(): void {
    if (this.#offChange || this.#stopped) return;
    const { ssh } = this.#deps;
    this.#offChange = ssh.onChange((machineId) => this.#refresh(machineId));
    for (const { machineId } of ssh.list()) this.#watch(machineId);
  }

  recover(): void {
    for (const { machineId } of this.#deps.ssh.list()) this.#refresh(machineId);
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#offChange?.();
    this.#offChange = undefined;
    for (const off of this.#watches.values()) off();
    this.#watches.clear();
  }

  #refresh(machineId: string): void {
    if (this.#stopped) return;
    this.#watch(machineId);
    if (this.#deps.ssh.program(machineId)) void this.syncMachine(machineId);
  }

  #watch(machineId: string): void {
    if (
      machineId === this.#deps.primaryMachineId ||
      this.#watches.has(machineId)
    )
      return;
    try {
      const off = this.#deps.ssh.watch(machineId, (method, params) => {
        if (method !== SCHEDULE_RUN_UPDATED || this.#stopped) return;
        const run = params.run as ScheduleRunUpdated["run"] | undefined;
        if (!run || typeof run.id !== "string" || run.status === "running")
          return;
        const program = this.#deps.ssh.program(machineId);
        const scoped =
          program?.hello.capabilities.includes(SCHEDULE_BIND_METHOD);
        if (
          (scoped || params.scope !== undefined) &&
          params.scope !== this.#scope(machineId)
        )
          return;
        if (
          !scoped &&
          !isLocalOwner(this.#deps.projects, machineId, run.definition?.owner)
        )
          return;

        const ingested = this.#results.ingestRemoteRun(machineId, run);
        if (ingested === null && !scoped) return;
        if (program?.hello.capabilities.includes("schedules.pullRuns")) {
          this.#ackReceipt(program, run.id);
        }
      });
      this.#watches.set(machineId, off);
    } catch {
      // The host may have been removed between listing it and subscribing.
    }
  }

  async runNow(record: ScheduleRecord): Promise<ScheduleRunView | null> {
    const { id, machineId } = record;
    const program = this.#deps.ssh.program(machineId);
    if (!program)
      throw new Refusal(
        "machine_offline",
        "Remote SSH machine is offline; connect it to trigger a manual run.",
      );
    if (!program.hello.capabilities.includes("schedules.runNow"))
      throw new Refusal(
        "remote_upgrade_required",
        "Remote daemon needs reconnect/upgrade before running schedules.",
      );
    if (!(await this.#write(record, program)))
      throw new Refusal(
        "bad_state",
        "Could not verify the remote schedule before running it.",
      );
    const { run } = await program.request(
      "schedules.runNow",
      { id },
      10 * 60_000,
    );
    const scoped = program.hello.capabilities.includes(SCHEDULE_BIND_METHOD);
    const owner = run.definition?.owner;
    if (
      run.scheduleId !== id ||
      (!scoped && owner && !isLocalOwner(this.#deps.projects, machineId, owner))
    )
      throw new Refusal("bad_state", "Unexpected remote schedule receipt.");
    const ingested = this.#results.ingestRemoteRun(machineId, run);
    if (scoped || ingested !== null) this.#ackReceipt(program, run.id);
    return ingested;
  }

  #ackReceipt(program: RemoteProgram, runId: string): void {
    // A lost ACK is retried by pulling the same idempotent receipt on reconnect.
    void program
      .request("schedules.pullRuns", { ackRunIds: [runId] })
      .catch(() => undefined);
  }

  async upsert(record: ScheduleRecord): Promise<boolean> {
    const program = this.#deps.ssh.program(record.machineId);
    return program ? this.#write(record, program) : false;
  }

  async remove(machineId: string, id: string): Promise<void> {
    const program = this.#deps.ssh.program(machineId);
    if (!program || !program.hello.capabilities.includes("schedules.delete"))
      return;
    try {
      await this.#checkWrite(program, machineId, id);
      if (this.#deps.store.get(id)?.machineId === machineId) return;
      await program.request("schedules.delete", { id });
    } catch (error) {
      this.#deps.warn(
        `[schedules] remote delete failed for ${id}: ${errorMessage(error)}`,
      );
    }
  }

  async syncMachine(machineId: string): Promise<void> {
    if (machineId === this.#deps.primaryMachineId) return;
    const active = this.#syncInFlight.get(machineId);
    if (active) {
      active.requested = true;
      return active.done;
    }
    // Changes after a snapshot was sent need a fresh pass. Requests during
    // the same pass share the next one, even if the SSH connection changed.
    const sync = {
      requested: true,
      done: Promise.resolve().then(async () => {
        try {
          while (sync.requested && !this.#stopped) {
            sync.requested = false;
            await this.#syncSnapshot(machineId);
          }
        } finally {
          this.#syncInFlight.delete(machineId);
        }
      }),
    };
    this.#syncInFlight.set(machineId, sync);
    return sync.done;
  }

  async #syncSnapshot(machineId: string): Promise<void> {
    const program = this.#deps.ssh.program(machineId);
    if (!program || !program.hello.capabilities.includes("schedules.sync"))
      return;

    try {
      const scoped = program.hello.capabilities.includes(SCHEDULE_BIND_METHOD);
      if (scoped) await this.#bind(program, machineId);
      // Ingest offline runs first so the snapshot includes the latest progress.
      const pulled = await program.request("schedules.pullRuns", {});
      const legacy = scoped
        ? undefined
        : new LegacyScheduleSnapshot(this.#deps.projects, machineId, pulled);
      const ackIds: string[] = [];
      for (const remoteRun of pulled.runs) {
        if (
          remoteRun.status === "running" ||
          (legacy && !legacy.canUpdate(remoteRun.scheduleId))
        )
          continue;
        const ingested = this.#results.ingestRemoteRun(machineId, remoteRun);
        // Only the bound daemon can identify receipts for a schedule deleted offline.
        if (scoped || ingested !== null) ackIds.push(remoteRun.id);
      }
      if (ackIds.length > 0) {
        await program.request("schedules.pullRuns", { ackRunIds: ackIds });
      }

      const records = this.#deps.store.listByMachine(machineId);
      if (legacy) {
        for (const record of records)
          await this.#write(record, program, legacy);
        return;
      }
      const specs: RemoteScheduleSpec[] = [];
      for (const record of records) {
        const spec = this.#toSpec(record, program);
        if (spec) specs.push(spec);
      }
      await program.request("schedules.sync", { schedules: specs });
      const syncedAt = this.#deps.now();
      for (const spec of specs) this.#markSynced(machineId, spec, syncedAt);
      this.#deps.push();
    } catch (error) {
      this.#deps.warn(
        `[schedules] remote sync failed for ${machineId}: ${errorMessage(error)}`,
      );
    }
  }

  async #write(
    { id, machineId }: ScheduleRecord,
    program: RemoteProgram,
    legacy?: LegacyScheduleSnapshot,
  ): Promise<boolean> {
    const canUpsert = program.hello.capabilities.includes("schedules.upsert");
    try {
      if (!legacy) {
        if (!canUpsert || this.#deps.store.get(id)?.machineId !== machineId)
          return false;
        await this.#checkWrite(program, machineId, id);
      }
      // Binding or an earlier write may have yielded to a move or deletion.
      const current = this.#deps.store.get(id);
      if (current?.machineId !== machineId) return false;
      const spec = this.#toSpec(current, program);
      if (!spec) {
        if (
          legacy?.shouldRemove(current) &&
          program.hello.capabilities.includes("schedules.delete")
        )
          await program.request("schedules.delete", { id });
        return false;
      }
      if (!canUpsert || (legacy && !legacy.canUpdate(id))) return false;
      await program.request("schedules.upsert", { schedule: spec });
      this.#markSynced(machineId, spec, this.#deps.now());
      this.#deps.push();
      return true;
    } catch (error) {
      this.#deps.warn(
        `[schedules] remote sync failed for ${id}: ${errorMessage(error)}`,
      );
      return false;
    }
  }

  #scope(machineId: string): string {
    // Machines.seed persists a UUID per host database. Keep SSH aliases distinct.
    return `${this.#deps.primaryMachineId}:${machineId}`;
  }

  async #checkWrite(
    program: RemoteProgram,
    machineId: string,
    id: string,
  ): Promise<void> {
    if (program.hello.capabilities.includes(SCHEDULE_BIND_METHOD))
      return this.#bind(program, machineId, id);
    if (!program.hello.capabilities.includes("schedules.pullRuns"))
      throw new Error("Remote daemon cannot verify schedule ownership");
    const legacy = new LegacyScheduleSnapshot(
      this.#deps.projects,
      machineId,
      await program.request("schedules.pullRuns", {}),
    );
    if (!legacy.canUpdate(id))
      throw new Error("Cannot verify legacy schedule ownership");
  }

  async #bind(
    program: RemoteProgram,
    machineId: string,
    deletedId?: string,
  ): Promise<void> {
    const binding = this.#bindings.get(program);
    if (binding) return binding;
    const localIds = this.#deps.store
      .listByMachine(machineId)
      .map((record) => record.id);
    if (deletedId !== undefined && !localIds.includes(deletedId))
      localIds.push(deletedId);
    const request = program
      .request(SCHEDULE_BIND_METHOD, {
        scope: this.#scope(machineId),
        localIds,
      })
      .then((reply) => {
        if (reply.bound !== true)
          throw new Error("Remote schedule binding failed");
      })
      .catch((error: unknown) => {
        this.#bindings.delete(program);
        throw error;
      });
    this.#bindings.set(program, request);
    return request;
  }

  #toSpec(
    schedule: ScheduleRecord,
    program: RemoteProgram,
  ): RemoteScheduleSpec | null {
    const project = this.#deps.projects.get(schedule.projectId);
    if (!project || project.archived) return null;
    const directory = effectiveDirectoriesOf(project).find(
      (entry) => entry.id === schedule.directoryId,
    );
    const runtimeId = runtimeIdFor(schedule, this.#deps.agents);
    if (!directory || !runtimeId) return null;
    const agent = schedule.agentId
      ? this.#deps.agents.get(schedule.agentId)
      : undefined;
    let profileRef: RemoteScheduleSpec["profile"];
    if (agent?.profileId) {
      if (!program.hello.capabilities.includes("runtime.profilePrepare")) {
        this.#deps.warn(
          `[schedules] skipping remote sync for ${schedule.id}: remote daemon lacks isolated account profile support`,
        );
        return null;
      }
      if (!this.#deps.runtimeProfiles) return null;
      const profile = this.#deps.runtimeProfiles.get(agent.profileId);
      if (
        !profile ||
        profile.machineId !== schedule.machineId ||
        profile.runtime !== runtimeId
      ) {
        return null;
      }
      profileRef = {
        id: profile.id,
        sharedHostAssets: profile.sharedHostAssets,
      };
    }
    return {
      owner: {
        projectId: schedule.projectId,
        directoryId: schedule.directoryId,
        agentId: schedule.agentId,
      },
      id: schedule.id,
      name: schedule.name,
      prompt: schedule.prompt,
      cwd: directory.path,
      runtimeId,
      model: schedule.model,
      thinkingLevel: schedule.thinkingLevel,
      ...(profileRef === undefined ? {} : { profile: profileRef }),
      cron: schedule.cron,
      timezone: schedule.timezone,
      isolation: schedule.isolation,
      archiveOnFinish: schedule.archiveOnFinish,
      maxRuns: schedule.maxRuns,
      status: schedule.status,
      nextRunAt: schedule.nextRunAt,
      runCount: this.#deps.store.countCompletedRuns(schedule.id),
      updatedAt: schedule.updatedAt,
    };
  }

  #markSynced(
    machineId: string,
    spec: RemoteScheduleSpec,
    syncedAt: number,
  ): void {
    const latest = this.#deps.store.get(spec.id);
    if (
      latest?.machineId === machineId &&
      latest.updatedAt === spec.updatedAt
    ) {
      this.#deps.store.update(spec.id, { remoteSyncedAt: syncedAt });
    }
  }
}

import type {
  RemoteScheduleRun,
  RemoteScheduleSpec,
  ScheduleRunView,
} from "@yuki/client-contracts";
import {
  errorMessage,
  SCHEDULE_BIND_METHOD,
  SCHEDULE_RUN_DISCARDED,
  SCHEDULE_RUN_UPDATED,
} from "@yuki/remote-protocol";
import { isRemoteScheduleRun } from "@yuki/remote-protocol/schedule-run";
import { effectiveDirectoriesOf } from "../projects";
import type { RemoteProgram } from "../ssh/remote";
import type { ScheduleWork } from "../work-in-flight";
import { Refusal } from "../wire";
import { executionFor, type ScheduleContext } from "./context";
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
  readonly #running = new Map<
    string,
    { program: RemoteProgram; runs: Map<string, ScheduleWork> }
  >();
  readonly #watches = new Map<string, () => void>();
  readonly #bindings = new WeakMap<RemoteProgram, Promise<void>>();
  readonly #syncInFlight = new Map<
    string,
    { requested: boolean; done: Promise<void>; discarded: Set<string> }
  >();
  #offChange: (() => void) | undefined;
  #stopped = false;

  constructor(deps: RemoteScheduleDeps, results: ScheduleResults) {
    this.#deps = deps;
    this.#results = results;
  }

  register(): void {
    if (this.#offChange || this.#stopped) {
      return;
    }
    const { ssh } = this.#deps;
    this.#offChange = ssh.onChange((machineId) => {
      this.#refresh(machineId);
    });
    for (const { machineId } of ssh.list()) {
      this.#watch(machineId);
    }
  }

  recover(): void {
    for (const { machineId } of this.#deps.ssh.list()) {
      this.#refresh(machineId);
    }
  }

  stop(): void {
    if (this.#stopped) {
      return;
    }
    this.#stopped = true;
    this.#offChange?.();
    this.#offChange = undefined;
    for (const off of this.#watches.values()) {
      off();
    }
    this.#watches.clear();
    this.#running.clear();
  }

  running(): ScheduleWork[] {
    const active: ScheduleWork[] = [];
    for (const [machineId, observed] of this.#running) {
      if (this.#deps.ssh.program(machineId) === observed.program) {
        active.push(...observed.runs.values());
      }
    }
    return active;
  }

  #observe(
    machineId: string,
    program: RemoteProgram,
    run: RemoteScheduleRun,
  ): void {
    const current = this.#running.get(machineId);
    if (run.status !== "running") {
      if (current?.program === program) {
        current.runs.delete(run.id);
      }
      return;
    }
    const owner = run.definition?.owner;
    if (
      !owner ||
      !isLocalOwner(this.#deps.projects, machineId, owner) ||
      this.#deps.store.get(run.scheduleId)?.machineId !== machineId ||
      this.#deps.store.getRun(run.id) !== undefined
    ) {
      return;
    }
    const agent =
      owner.agentId === null ? undefined : this.#deps.agents.get(owner.agentId);
    const runs =
      current?.program === program
        ? current.runs
        : new Map<string, ScheduleWork>();
    const localAgent = agent?.machineId === machineId ? agent : undefined;
    // Legacy daemons do not send the profile. Keep the first observation
    // stable across pulls, including when it was the default account.
    const previous = runs.get(run.id);
    let profileId = previous
      ? previous.profileId
      : (localAgent?.profileId ?? null);
    if (run.profileId !== undefined) {
      const profile =
        run.profileId === null
          ? undefined
          : this.#deps.runtimeProfiles?.get(run.profileId);
      profileId =
        profile?.machineId === machineId && profile.runtime === run.runtimeId
          ? profile.id
          : null;
    }
    runs.set(run.id, {
      projectId: owner.projectId,
      agentId: localAgent?.id ?? null,
      profileId,
    });
    this.#running.set(machineId, { program, runs });
  }

  #refresh(machineId: string): void {
    if (this.#stopped) {
      return;
    }
    this.#watch(machineId);
    const program = this.#deps.ssh.program(machineId);
    if (this.#running.get(machineId)?.program !== program) {
      this.#running.delete(machineId);
    }
    if (program) {
      void this.syncMachine(machineId);
    }
  }

  #watch(machineId: string): void {
    if (
      machineId === this.#deps.primaryMachineId ||
      this.#watches.has(machineId)
    ) {
      return;
    }
    try {
      const off = this.#deps.ssh.watch(machineId, (method, params) => {
        if (this.#stopped) {
          return;
        }
        if (method === SCHEDULE_RUN_DISCARDED) {
          const { runId, scope } = params;
          const program = this.#deps.ssh.program(machineId);
          if (
            !program ||
            scope !== this.#scope(machineId) ||
            typeof runId !== "string"
          ) {
            return;
          }
          // A pull in transit can still contain the withdrawn claim.
          this.#syncInFlight.get(machineId)?.discarded.add(runId);
          const active = this.#running.get(machineId);
          if (active?.program === program) {
            active.runs.delete(runId);
          }
          return;
        }
        if (method !== SCHEDULE_RUN_UPDATED) {
          return;
        }
        const { run } = params;
        if (!isRemoteScheduleRun(run)) {
          return;
        }
        const program = this.#deps.ssh.program(machineId);
        const scoped =
          program?.hello.capabilities.includes(SCHEDULE_BIND_METHOD) ?? false;
        if (
          (scoped || params.scope !== undefined) &&
          params.scope !== this.#scope(machineId)
        ) {
          return;
        }
        if (
          !scoped &&
          !isLocalOwner(this.#deps.projects, machineId, run.definition?.owner)
        ) {
          return;
        }

        if (program) {
          this.#observe(machineId, program, run);
        }
        if (run.status === "running") {
          return;
        }
        const ingested = this.#results.ingestRemoteRun(machineId, run);
        if (ingested === null && !scoped) {
          return;
        }
        if (
          program &&
          program.hello.capabilities.includes("schedules.pullRuns")
        ) {
          void this.#ackReceipt(program, run.id);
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
    if (!program) {
      throw new Refusal(
        "machine_offline",
        "Remote SSH machine is offline; connect it to trigger a manual run.",
      );
    }
    if (!program.hello.capabilities.includes("schedules.runNow")) {
      throw new Refusal(
        "remote_upgrade_required",
        "Remote daemon needs reconnect/upgrade before running schedules.",
      );
    }
    if (!(await this.#write(record, program))) {
      throw new Refusal(
        "bad_state",
        "Could not verify the remote schedule before running it.",
      );
    }
    const { run } = await program.request(
      "schedules.runNow",
      { id },
      10 * 60_000,
    );
    if (!isRemoteScheduleRun(run) || run.status === "running") {
      throw new Refusal(
        "bad_state",
        "Expected a finished remote schedule receipt.",
      );
    }
    const scoped = program.hello.capabilities.includes(SCHEDULE_BIND_METHOD);
    const owner = run.definition?.owner;
    if (
      run.scheduleId !== id ||
      (!scoped && owner && !isLocalOwner(this.#deps.projects, machineId, owner))
    ) {
      throw new Refusal("bad_state", "Unexpected remote schedule receipt.");
    }
    this.#observe(machineId, program, run);
    const ingested = this.#results.ingestRemoteRun(machineId, run);
    if (scoped || ingested !== null) {
      void this.#ackReceipt(program, run.id);
    }
    return ingested;
  }

  async #ackReceipt(program: RemoteProgram, runId: string): Promise<void> {
    try {
      await program.request("schedules.pullRuns", { ackRunIds: [runId] });
    } catch {
      // A lost ACK is retried by pulling the same idempotent receipt on reconnect.
    }
  }

  async upsert(record: ScheduleRecord): Promise<boolean> {
    const program = this.#deps.ssh.program(record.machineId);
    if (!program) {
      return false;
    }
    const synced = await this.#write(record, program);
    return synced;
  }

  async remove(machineId: string, id: string): Promise<void> {
    const program = this.#deps.ssh.program(machineId);
    if (!program || !program.hello.capabilities.includes("schedules.delete")) {
      return;
    }
    try {
      await this.#checkWrite(program, machineId, id);
      if (this.#deps.store.get(id)?.machineId === machineId) {
        return;
      }
      await program.request("schedules.delete", { id });
    } catch (error) {
      this.#deps.warn(
        `[schedules] remote delete failed for ${id}: ${errorMessage(error)}`,
      );
    }
  }

  async syncMachine(machineId: string): Promise<void> {
    if (machineId === this.#deps.primaryMachineId) {
      return;
    }
    const active = this.#syncInFlight.get(machineId);
    if (active) {
      active.requested = true;
      return active.done;
    }
    // Changes after a snapshot was sent need a fresh pass. Requests during
    // the same pass share the next one, even if the SSH connection changed.
    const flush = async (): Promise<void> => {
      // Publish the pending sync before reading a snapshot, coalescing same-turn changes.
      await Promise.resolve();
      try {
        while (sync.requested && !this.#stopped) {
          sync.requested = false;
          sync.discarded.clear();
          await this.#syncSnapshot(machineId, sync.discarded);
        }
      } finally {
        this.#syncInFlight.delete(machineId);
      }
    };
    const sync = {
      requested: true,
      done: flush(),
      discarded: new Set<string>(),
    };
    this.#syncInFlight.set(machineId, sync);
    await sync.done;
  }

  async #syncSnapshot(
    machineId: string,
    discarded: ReadonlySet<string>,
  ): Promise<void> {
    const program = this.#deps.ssh.program(machineId);
    if (!program || !program.hello.capabilities.includes("schedules.sync")) {
      return;
    }

    try {
      const scoped = program.hello.capabilities.includes(SCHEDULE_BIND_METHOD);
      if (scoped) {
        await this.#bind(program, machineId);
      }
      // Ingest offline runs first so the snapshot includes the latest progress.
      // Only retire observations that predate this pull. A start notification
      // can arrive while an older snapshot is in transit.
      const previous = new Map(this.#running.get(machineId)?.runs);
      const pulled = await program.request("schedules.pullRuns", {});
      if (this.#stopped || this.#deps.ssh.program(machineId) !== program) {
        return;
      }
      const legacy = scoped
        ? undefined
        : new LegacyScheduleSnapshot(this.#deps.projects, machineId, pulled);
      const ackIds: string[] = [];
      for (const remoteRun of pulled.runs) {
        if (
          !isRemoteScheduleRun(remoteRun) ||
          discarded.has(remoteRun.id) ||
          (legacy && !legacy.canUpdate(remoteRun.scheduleId))
        ) {
          continue;
        }
        previous.delete(remoteRun.id);
        this.#observe(machineId, program, remoteRun);
        if (remoteRun.status === "running") {
          continue;
        }
        const ingested = this.#results.ingestRemoteRun(machineId, remoteRun);
        // Only the bound daemon can identify receipts for a schedule deleted offline.
        if (scoped || ingested !== null) {
          ackIds.push(remoteRun.id);
        }
      }
      const active = this.#running.get(machineId)?.runs;
      for (const [id, observed] of previous) {
        if (active?.get(id) === observed) {
          active.delete(id);
        }
      }
      if (ackIds.length > 0) {
        await program.request("schedules.pullRuns", { ackRunIds: ackIds });
      }

      const records = this.#deps.store.listByMachine(machineId);
      if (legacy) {
        for (const record of records) {
          await this.#write(record, program, legacy);
        }
        return;
      }
      const specs: RemoteScheduleSpec[] = [];
      for (const record of records) {
        const spec = this.#toSpec(record, program);
        if (spec) {
          specs.push(spec);
        }
      }
      await program.request("schedules.sync", { schedules: specs });
      const syncedAt = this.#deps.now();
      for (const spec of specs) {
        this.#markSynced(machineId, spec, syncedAt);
      }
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
        if (!canUpsert || this.#deps.store.get(id)?.machineId !== machineId) {
          return false;
        }
        await this.#checkWrite(program, machineId, id);
      }
      // Binding or an earlier write may have yielded to a move or deletion.
      const current = this.#deps.store.get(id);
      if (current?.machineId !== machineId) {
        return false;
      }
      const spec = this.#toSpec(current, program);
      if (!spec) {
        if (
          legacy &&
          legacy.shouldRemove(current) &&
          program.hello.capabilities.includes("schedules.delete")
        ) {
          await program.request("schedules.delete", { id });
        }
        return false;
      }
      if (!canUpsert || (legacy && !legacy.canUpdate(id))) {
        return false;
      }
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
    if (program.hello.capabilities.includes(SCHEDULE_BIND_METHOD)) {
      return this.#bind(program, machineId, id);
    }
    if (!program.hello.capabilities.includes("schedules.pullRuns")) {
      throw new Error("Remote daemon cannot verify schedule ownership");
    }
    const legacy = new LegacyScheduleSnapshot(
      this.#deps.projects,
      machineId,
      await program.request("schedules.pullRuns", {}),
    );
    if (!legacy.canUpdate(id)) {
      throw new Error("Cannot verify legacy schedule ownership");
    }
  }

  async #bind(
    program: RemoteProgram,
    machineId: string,
    deletedId?: string,
  ): Promise<void> {
    const binding = this.#bindings.get(program);
    if (binding) {
      return binding;
    }
    const localIds = this.#deps.store
      .listByMachine(machineId)
      .map((record) => record.id);
    if (deletedId !== undefined && !localIds.includes(deletedId)) {
      localIds.push(deletedId);
    }
    const request = this.#bindConnection(program, machineId, localIds);
    this.#bindings.set(program, request);
    try {
      await request;
    } catch (error) {
      this.#bindings.delete(program);
      throw error;
    }
  }

  async #bindConnection(
    program: RemoteProgram,
    machineId: string,
    localIds: string[],
  ): Promise<void> {
    const reply: unknown = await program.request(SCHEDULE_BIND_METHOD, {
      scope: this.#scope(machineId),
      localIds,
    });
    if (
      reply === null ||
      typeof reply !== "object" ||
      !("bound" in reply) ||
      reply.bound !== true
    ) {
      throw new Error("Remote schedule binding failed");
    }
  }

  #toSpec(
    schedule: ScheduleRecord,
    program: RemoteProgram,
  ): RemoteScheduleSpec | null {
    const project = this.#deps.projects.get(schedule.projectId);
    if (!project || project.archived) {
      return null;
    }
    const directory = effectiveDirectoriesOf(project).find(
      (entry) => entry.id === schedule.directoryId,
    );
    const { runtimeId, profileId } = executionFor(schedule, this.#deps.agents);
    if (!directory || runtimeId === null || runtimeId === "") {
      return null;
    }
    let profileRef: RemoteScheduleSpec["profile"] = undefined;
    if (profileId !== null) {
      if (!program.hello.capabilities.includes("runtime.profilePrepare")) {
        this.#deps.warn(
          `[schedules] skipping remote sync for ${schedule.id}: remote daemon lacks isolated account profile support`,
        );
        return null;
      }
      if (!this.#deps.runtimeProfiles) {
        return null;
      }
      const profile = this.#deps.runtimeProfiles.get(profileId);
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

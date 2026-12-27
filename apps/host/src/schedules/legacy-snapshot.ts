import { isRemoteScheduleRun } from "@yuki/remote-protocol/schedule-run";
import { isObject, type PulledSchedules } from "./transport";
import { effectiveDirectoriesOf, type Projects } from "../projects";
import type { ScheduleRecord } from "./store";

interface Owner {
  readonly projectId: string;
  readonly directoryId: string;
}

function ownerOf(raw: unknown): Owner | undefined {
  if (
    !isObject(raw) ||
    typeof raw.projectId !== "string" ||
    typeof raw.directoryId !== "string"
  ) {
    return undefined;
  }
  return { projectId: raw.projectId, directoryId: raw.directoryId };
}

export function isLocalOwner(
  projects: Projects,
  machineId: string,
  owner: Owner | undefined,
): boolean {
  if (!owner || typeof owner.projectId !== "string") {
    return false;
  }
  return effectiveDirectoriesOf(projects.get(owner.projectId)).some(
    (dir) => dir.machineId === machineId && dir.id === owner.directoryId,
  );
}

/** Old daemons expose every host's plans and receipts in one snapshot. */
export class LegacyScheduleSnapshot {
  readonly #blocked = new Set<string>();
  readonly #owners = new Map<string, Owner>();
  readonly #machineId: string;
  readonly #projects: Projects;

  constructor(
    projects: Projects,
    machineId: string,
    snapshot: PulledSchedules,
  ) {
    this.#machineId = machineId;
    this.#projects = projects;
    for (const spec of snapshot.schedules) {
      if (!isObject(spec) || typeof spec.id !== "string") {
        throw new Error("Unidentified legacy schedule");
      }
      const owner = ownerOf(spec.owner);
      if (
        this.#owners.has(spec.id) ||
        !owner ||
        !isLocalOwner(projects, machineId, owner)
      ) {
        this.#blocked.add(spec.id);
      }
      if (owner) {
        this.#owners.set(spec.id, owner);
      }
    }
    for (const run of snapshot.runs) {
      if (!isRemoteScheduleRun(run)) {
        if (!isObject(run) || typeof run.scheduleId !== "string") {
          throw new Error("Unidentified legacy schedule receipt");
        }
        this.#blocked.add(run.scheduleId);
        this.#owners.delete(run.scheduleId);
        continue;
      }
      const plan = this.#owners.get(run.scheduleId);
      const owner = run.definition?.owner ?? plan;
      if (!isLocalOwner(projects, machineId, owner)) {
        this.#blocked.add(run.scheduleId);
      }
      if (
        owner?.projectId !== plan?.projectId ||
        owner?.directoryId !== plan?.directoryId
      ) {
        this.#owners.delete(run.scheduleId);
      }
    }
  }

  canUpdate(id: string): boolean {
    return !this.#blocked.has(id);
  }

  // Soft deletion hides the project from Projects.get. Its retained schedule
  // can prove the exact target for removal, without authorizing receipt ACKs.
  shouldRemove(record: ScheduleRecord): boolean {
    const owner = this.#owners.get(record.id);
    return (
      record.machineId === this.#machineId &&
      owner?.projectId === record.projectId &&
      owner.directoryId === record.directoryId &&
      (this.#projects.isDeleted(record.projectId) ||
        (!this.#blocked.has(record.id) &&
          this.#projects.get(record.projectId)?.archived === true))
    );
  }
}

import type { RemoteScheduleSpec } from "@yuki/client-contracts";
import type { ReplyOf } from "@yuki/remote-protocol";
import { effectiveDirectoriesOf, type Projects } from "../projects";
import type { ScheduleRecord } from "./store";

type Owner = RemoteScheduleSpec["owner"];

export function isLocalOwner(
  projects: Projects,
  machineId: string,
  owner: Owner,
): boolean {
  if (!owner || typeof owner.projectId !== "string") return false;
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
    snapshot: ReplyOf<"schedules.pullRuns">,
  ) {
    this.#machineId = machineId;
    this.#projects = projects;
    for (const spec of snapshot.schedules) {
      if (!isLocalOwner(projects, machineId, spec.owner))
        this.#blocked.add(spec.id);
      this.#owners.set(spec.id, spec.owner);
    }
    for (const run of snapshot.runs) {
      const plan = this.#owners.get(run.scheduleId);
      const owner = run.definition?.owner ?? plan;
      if (!isLocalOwner(projects, machineId, owner))
        this.#blocked.add(run.scheduleId);
      if (
        owner?.projectId !== plan?.projectId ||
        owner?.directoryId !== plan?.directoryId
      )
        this.#owners.delete(run.scheduleId);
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

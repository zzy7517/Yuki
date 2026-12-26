/*
 * Isolated per-account runtime profiles stored on the host and materialized on
 * the execution machine (`<dataDir>/agent-profiles/<runtime>/<profileId>/` on
 * the primary host, or `~/.yuki-remote/agent-profiles/<runtime>/<profileId>/`
 * on an SSH host).
 *
 * The database stores only opaque IDs, display labels, and the read-only shared
 * host assets flag — never credentials or filesystem paths.
 */
import {
  isIsolatedProfileRuntime,
  isMultiAccountRestrictedRuntime,
  RUNTIME_PROFILE_MAX_LABEL,
  type IsolatedProfileRuntime,
  type RuntimeProfileView,
} from "@yuki/client-contracts";
import {
  AgentProfileStore,
  ProfileRemovedError,
  ProfileStorageError,
  type Offering,
  type PreparedAgentProfile,
} from "@yuki/runtimes";
import type { RemoteRuntimes } from "./ssh/runtimes";
import { join } from "node:path";
import type { MachineRecord } from "./machines";
import type { Row, Store } from "./store";
import { newId } from "./store";
import { Refusal } from "./wire";

export interface RuntimeProfileRecord {
  id: string;
  machineId: string;
  runtime: IsolatedProfileRuntime;
  label: string;
  sharedHostAssets: boolean;
  createdAt: number;
  updatedAt: number;
}

const COLUMNS =
  "id, machine_id, runtime, label, shared_host_assets, created_at, updated_at";

function recordOf(row: Row): RuntimeProfileRecord {
  return {
    id: row.id as string,
    machineId: row.machine_id as string,
    runtime: row.runtime as IsolatedProfileRuntime,
    label: row.label as string,
    sharedHostAssets: Number(row.shared_host_assets) === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export interface RuntimeProfilesDeps {
  readonly primary: MachineRecord;
  readonly dataDir: string;
  readonly runtimes?: Offering | undefined;
  readonly ssh?:
    | {
        isMachine(machineId: string): boolean;
        requireRuntimes(machineId: string): RemoteRuntimes;
      }
    | undefined;
  readonly hostHomeDir?: string | undefined;
  readonly now?: (() => number) | undefined;
}

export class RuntimeProfiles {
  readonly #store: Store;
  readonly #primary: MachineRecord;
  readonly #local: AgentProfileStore;
  readonly #runtimes: Offering | undefined;
  readonly #ssh: RuntimeProfilesDeps["ssh"];
  readonly #now: () => number;

  constructor(store: Store, deps: RuntimeProfilesDeps) {
    this.#store = store;
    this.#primary = deps.primary;
    this.#local = new AgentProfileStore(join(deps.dataDir, "agent-profiles"), {
      ...(deps.hostHomeDir === undefined
        ? {}
        : { hostHomeDir: deps.hostHomeDir }),
    });
    this.#runtimes = deps.runtimes;
    this.#ssh = deps.ssh;
    this.#now = deps.now ?? Date.now;
  }

  get localStore(): AgentProfileStore {
    return this.#local;
  }

  get(profileId: string): RuntimeProfileRecord | undefined {
    const row = this.#store.get<Row>(
      `SELECT ${COLUMNS} FROM runtime_profile WHERE id = ? AND deleted_at IS NULL`,
      profileId,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  require(profileId: string): RuntimeProfileRecord {
    const record = this.get(profileId);
    if (record !== undefined) return record;
    const deleted = this.#store.value<number>(
      "SELECT 1 FROM runtime_profile WHERE id = ? AND deleted_at IS NOT NULL",
      profileId,
    );
    if (deleted === 1) {
      throw new Refusal(
        "profile_removed",
        "This isolated account was removed. Choose another account or runtime configuration before continuing.",
        { profileId },
      );
    }
    throw new Refusal("unknown_profile", `No account profile ${profileId}`, {
      profileId,
    });
  }

  /** Verify `profileId` exists, is active, and belongs to `(machineId, runtime)`. */
  requireFor(
    profileId: string,
    machineId: string,
    runtime: string,
  ): RuntimeProfileRecord {
    const record = this.require(profileId);
    if (record.machineId !== machineId || record.runtime !== runtime) {
      throw new Refusal(
        "profile_mismatch",
        "Selected account profile does not belong to this machine and runtime.",
        { profileId, machineId, runtime },
      );
    }
    return record;
  }

  list(filter?: {
    readonly machineId?: string;
    readonly runtime?: string;
  }): RuntimeProfileView[] {
    const clauses = ["deleted_at IS NULL"];
    const params: string[] = [];
    if (filter?.machineId !== undefined) {
      clauses.push("machine_id = ?");
      params.push(filter.machineId);
    }
    if (filter?.runtime !== undefined) {
      clauses.push("runtime = ?");
      params.push(filter.runtime);
    }
    return this.#store
      .all<Row>(
        `SELECT ${COLUMNS} FROM runtime_profile WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC`,
        ...params,
      )
      .map((row) => this.view(recordOf(row)));
  }

  view(record: RuntimeProfileRecord): RuntimeProfileView {
    return {
      id: record.id,
      machineId: record.machineId,
      runtime: record.runtime,
      label: record.label,
      sharedHostAssets: record.sharedHostAssets,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  /** Prepare a primary-machine profile on disk and return its isolated env overlay. */
  async prepareLocal(
    record: RuntimeProfileRecord,
    options?: {
      readonly syncSharedAssets?: boolean;
      readonly scrubProcessInjection?: boolean;
    },
  ): Promise<PreparedAgentProfile> {
    try {
      return await this.#local.prepare(record.runtime, record.id, {
        sharedHostAssets: record.sharedHostAssets,
        ...(options?.syncSharedAssets === undefined
          ? {}
          : { syncSharedAssets: options.syncSharedAssets }),
        ...(options?.scrubProcessInjection === undefined
          ? {}
          : { scrubProcessInjection: options.scrubProcessInjection }),
      });
    } catch (error) {
      if (
        error instanceof ProfileStorageError ||
        error instanceof ProfileRemovedError
      ) {
        throw new Refusal("profile_storage_error", error.message, {
          profileId: record.id,
        });
      }
      throw error;
    }
  }

  #assertLabel(
    raw: string,
    machineId: string,
    runtime: IsolatedProfileRuntime,
    excludeId?: string,
  ): string {
    const label = raw.trim();
    if (!label) {
      throw new Refusal("label_required", "Account name cannot be empty.");
    }
    if (label.length > RUNTIME_PROFILE_MAX_LABEL) {
      throw new Refusal(
        "label_long",
        `Account name must be at most ${RUNTIME_PROFILE_MAX_LABEL} characters.`,
      );
    }
    if (label.includes("\0")) {
      throw new Refusal(
        "invalid_label",
        "Account name contains invalid characters.",
      );
    }
    const existing = this.#store.get<Row>(
      "SELECT id FROM runtime_profile WHERE machine_id = ? AND runtime = ? AND lower(label) = lower(?) AND id <> ? AND deleted_at IS NULL",
      machineId,
      runtime,
      label,
      excludeId ?? "",
    );
    if (existing !== undefined) {
      throw new Refusal(
        "profile_label_taken",
        `An account named "${label}" already exists for ${runtime} on this machine.`,
        { label, runtime, machineId },
      );
    }
    return label;
  }

  #requireRemoteCapable(machineId: string): RemoteRuntimes {
    if (!this.#ssh || !this.#ssh.isMachine(machineId)) {
      throw new Refusal("unknown_machine", `Unknown machine ${machineId}`, {
        machineId,
      });
    }
    const remote = this.#ssh.requireRuntimes(machineId);
    if (!remote.hasCapability("runtime.profilePrepare")) {
      throw new Refusal(
        "remote_upgrade_required",
        "Reconnect this SSH machine to upgrade the remote daemon before using isolated account profiles.",
        { machineId },
      );
    }
    return remote;
  }

  async create(input: {
    readonly machineId?: string | null;
    readonly runtime: string;
    readonly label: string;
    readonly sharedHostAssets?: boolean;
  }): Promise<RuntimeProfileView> {
    if (isMultiAccountRestrictedRuntime(input.runtime)) {
      throw new Refusal(
        "runtime_profile_restricted",
        `${input.runtime} is excluded from isolated multi-account profiles per vendor Terms of Service.`,
        { runtime: input.runtime },
      );
    }
    if (!isIsolatedProfileRuntime(input.runtime)) {
      throw new Refusal(
        "runtime_profile_unsupported",
        `${input.runtime} does not support isolated account profiles.`,
        { runtime: input.runtime },
      );
    }
    const machineId = input.machineId ?? this.#primary.id;
    const label = this.#assertLabel(input.label, machineId, input.runtime);
    const sharedHostAssets = input.sharedHostAssets === true;
    const id = newId();

    if (machineId === this.#primary.id) {
      await this.prepareLocal({
        id,
        machineId,
        runtime: input.runtime,
        label,
        sharedHostAssets,
        createdAt: 0,
        updatedAt: 0,
      });
    } else {
      const remote = this.#requireRemoteCapable(machineId);
      if (!remote.get(input.runtime)) {
        throw new Refusal(
          "unknown_runtime",
          `Machine ${machineId} does not offer runtime ${input.runtime}.`,
          { machineId, runtime: input.runtime },
        );
      }
      await remote.rpc(
        "runtime.profilePrepare",
        {
          runtimeId: input.runtime,
          profileId: id,
          sharedHostAssets,
        },
        30_000,
      );
    }

    const now = this.#now();
    this.#store.run(
      "INSERT INTO runtime_profile (id, machine_id, runtime, label, shared_host_assets, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id,
      machineId,
      input.runtime,
      label,
      sharedHostAssets ? 1 : 0,
      now,
      now,
    );
    return this.view(this.require(id));
  }

  async update(input: {
    readonly profileId: string;
    readonly label?: string;
    readonly sharedHostAssets?: boolean;
  }): Promise<RuntimeProfileView> {
    const current = this.require(input.profileId);
    const label =
      input.label === undefined
        ? current.label
        : this.#assertLabel(
            input.label,
            current.machineId,
            current.runtime,
            current.id,
          );
    const sharedHostAssets =
      input.sharedHostAssets === undefined
        ? current.sharedHostAssets
        : input.sharedHostAssets;

    if (sharedHostAssets !== current.sharedHostAssets) {
      const updated = { ...current, label, sharedHostAssets };
      if (current.machineId === this.#primary.id) {
        await this.prepareLocal(updated, { syncSharedAssets: true });
      } else {
        const remote = this.#requireRemoteCapable(current.machineId);
        await remote.rpc(
          "runtime.profilePrepare",
          {
            runtimeId: current.runtime,
            profileId: current.id,
            sharedHostAssets,
          },
          30_000,
        );
      }
    }

    const now = this.#now();
    this.#store.run(
      "UPDATE runtime_profile SET label = ?, shared_host_assets = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
      label,
      sharedHostAssets ? 1 : 0,
      now,
      current.id,
    );
    return this.view(this.require(current.id));
  }

  /**
   * Remove an isolated account profile: refuse while actively used by an
   * in-flight reply/task or a named custom agent, run native logout and wipe
   * `<profileDir>/home` on the execution machine, then soft-delete the metadata
   * row while preserving historical conversations, sessions, and usage.
   */
  async delete(
    profileId: string,
    options?: {
      readonly isRuntimeOnlyAgent?: (agentId: string) => boolean;
      readonly releaseBoundAgents?: (
        agentIds: readonly string[],
      ) => Promise<void>;
      readonly beforeLocalRemove?: (record: RuntimeProfileRecord) => void;
    },
  ): Promise<{
    readonly record: RuntimeProfileRecord;
    readonly credentialsCleared: boolean;
  }> {
    const record = this.require(profileId);
    const boundAgents = this.#store.all<{ id: string; name: string }>(
      "SELECT id, name FROM agent WHERE profile_id = ? AND deleted_at IS NULL",
      profileId,
    );
    const namedAgents = boundAgents.filter(
      (one) => !(options?.isRuntimeOnlyAgent?.(one.id) ?? false),
    );
    if (namedAgents.length > 0) {
      throw new Refusal(
        "profile_in_use",
        `This account is used by ${namedAgents.map((one) => one.name).join(", ")}. Switch or delete those agents first.`,
        {
          reason: "agent",
          profileId,
          agents: namedAgents.map((one) => one.name).join(","),
        },
      );
    }

    const busy = this.#store.value<number>(
      `SELECT 1 FROM agent a WHERE a.profile_id = ? AND (
        EXISTS (
          SELECT 1 FROM message m
           WHERE m.agent_id = a.id
             AND m.status IN ('queued', 'working', 'waiting_for_input', 'stopping')
        )
        OR EXISTS (
          SELECT 1 FROM task_run r JOIN task t ON t.id = r.task_id
           WHERE r.status IN ('queued', 'starting', 'running')
             AND (
               r.agent_id = a.id
               OR (r.agent_id IS NULL AND COALESCE(t.assignee_agent, t.created_by_agent) = a.id)
             )
        )
        OR EXISTS (
          SELECT 1 FROM schedule_run sr
           WHERE sr.agent_id = a.id AND sr.status = 'running'
        )
      )`,
      profileId,
    );
    if (busy) {
      throw new Refusal(
        "profile_in_use",
        "This account has active sessions or tasks running. Stop them first.",
        { reason: "busy", profileId },
      );
    }

    // Release any idle live CLI processes bound to runtime-only agents for this
    // profile before running logout and deleting `<profileDir>/home`.
    if (boundAgents.length > 0 && options?.releaseBoundAgents !== undefined) {
      await options.releaseBoundAgents(boundAgents.map((one) => one.id));
    }

    let credentialsCleared = true;
    if (record.machineId === this.#primary.id) {
      options?.beforeLocalRemove?.(record);
      const runtimeImpl = this.#runtimes?.seats.get(record.runtime)?.runtime;
      const result = await this.#local.remove(record.runtime, record.id, {
        ...(runtimeImpl === undefined ? {} : { runtimeImpl }),
      });
      credentialsCleared = result.credentialsCleared;
    } else {
      const remote = this.#requireRemoteCapable(record.machineId);
      const result = await remote.rpc(
        "runtime.profileRemove",
        {
          runtimeId: record.runtime,
          profileId: record.id,
        },
        60_000,
      );
      credentialsCleared = result.credentialsCleared;
    }

    const now = this.#now();
    this.#store.run(
      "UPDATE runtime_profile SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
      now,
      now,
      profileId,
    );
    return { record, credentialsCleared };
  }
}

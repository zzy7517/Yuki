/*
 * Isolated per-account runtime profiles stored on the host and materialized on
 * the execution machine (`<dataDir>/agent-profiles/<runtime>/<profileId>/` on
 * the primary host, or `~/.yuki-remote/agent-profiles/<runtime>/<profileId>/`
 * on an SSH host).
 *
 * The database stores only opaque IDs, display labels, and the read-only shared
 * host assets flag — never credentials or filesystem paths.
 */
import { profileHasWork, protectProfileRemoval } from "./work-in-flight";
import {
  isIsolatedProfileRuntime,
  isMultiAccountRestrictedRuntime,
  RUNTIME_PROFILE_MAX_LABEL,
  type IsolatedProfileRuntime,
  type RuntimeProfileCleanupStatus,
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
import {
  type Row,
  type Store,
  newId,
  sqlNumber,
  sqlText,
  rowOf,
} from "@yuki/host-core/store";

import { Refusal } from "@yuki/host-core/wire";

const COLUMNS =
  "id, machine_id, runtime, label, shared_host_assets, deleting_at, cleanup_status, created_at, updated_at";

function recordOf(row: Row): RuntimeProfileView {
  const deletingAt = row.deleting_at as number | null;
  const cleanupStatus = row.cleanup_status as string | null;
  const cleanupState: RuntimeProfileView["cleanupState"] =
    deletingAt === null
      ? undefined
      : cleanupStatus === "failed" || cleanupStatus === "unverified"
        ? cleanupStatus
        : "deleting";
  return {
    id: row.id as string,
    machineId: row.machine_id as string,
    runtime: row.runtime as IsolatedProfileRuntime,
    label: row.label as string,
    sharedHostAssets: Number(row.shared_host_assets) === 1,
    ...(cleanupState === undefined ? {} : { cleanupState }),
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

/** Each release unblocks the next waiter, including after a failed update. */
function profileLock(): <T>(key: string, task: () => Promise<T>) => Promise<T> {
  const chains = new Map<string, Promise<void>>();
  return async <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const previous = chains.get(key) ?? Promise.resolve();
    const release = Promise.withResolvers<void>();
    chains.set(key, release.promise);
    try {
      await previous;
      return await task();
    } finally {
      release.resolve();
      if (chains.get(key) === release.promise) {
        chains.delete(key);
      }
    }
  };
}

export class RuntimeProfiles {
  readonly #store: Store;
  readonly #primary: MachineRecord;
  readonly #local: AgentProfileStore;
  readonly #runtimes: Offering | undefined;
  readonly #ssh: RuntimeProfilesDeps["ssh"];
  readonly #now: () => number;
  readonly #lock = profileLock();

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

  /** Return an active (non-deleted, non-deleting) profile by id. */
  get(profileId: string): RuntimeProfileView | undefined {
    const row = this.#store.get(
      `SELECT ${COLUMNS} FROM runtime_profile WHERE id = ? AND deleted_at IS NULL AND deleting_at IS NULL`,
      profileId,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  /** Return any non-deleted profile row, including one awaiting cleanup retry. */
  #getLiving(profileId: string): RuntimeProfileView | undefined {
    const row = this.#store.get(
      `SELECT ${COLUMNS} FROM runtime_profile WHERE id = ? AND deleted_at IS NULL`,
      profileId,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  require(profileId: string): RuntimeProfileView {
    const record = this.#getLiving(profileId);
    if (record !== undefined) {
      if (record.cleanupState !== undefined) {
        throw new Refusal(
          "profile_deleting",
          "This isolated account is being removed or waiting for credential cleanup retry.",
          { profileId, cleanupState: record.cleanupState },
        );
      }
      return record;
    }
    const deleted = this.#store.readValue(
      sqlNumber,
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
  ): RuntimeProfileView {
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
    /** Include profiles awaiting cleanup retry (default false; true for UI management lists). */
    readonly includeDeleting?: boolean;
  }): RuntimeProfileView[] {
    const clauses = ["deleted_at IS NULL"];
    if (filter?.includeDeleting !== true) {
      clauses.push("deleting_at IS NULL");
    }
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
      .all(
        `SELECT ${COLUMNS} FROM runtime_profile WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC`,
        ...params,
      )
      .map(recordOf);
  }

  /** Resolve an existing local isolated home without mutating disk (for read-only usage queries). */
  async existingLocalHome(
    runtime: IsolatedProfileRuntime,
    profileId: string,
  ): Promise<string | undefined> {
    return this.#local.existingHome(runtime, profileId);
  }

  /** Prepare a primary-machine profile on disk and return its isolated env overlay. */
  async prepareLocal(
    record: RuntimeProfileView,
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
    const existing = this.#store.get(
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

  #requireRemoteCapable(
    machineId: string,
    capability:
      | "runtime.profilePrepare"
      | "runtime.profileRemove" = "runtime.profilePrepare",
  ): RemoteRuntimes {
    if (!this.#ssh || !this.#ssh.isMachine(machineId)) {
      throw new Refusal("unknown_machine", `Unknown machine ${machineId}`, {
        machineId,
      });
    }
    const remote = this.#ssh.requireRuntimes(machineId);
    if (!remote.hasCapability(capability)) {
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
    const runtime = input.runtime;
    const machineId = input.machineId ?? this.#primary.id;
    const sharedHostAssets = input.sharedHostAssets === true;

    return this.#lock(`create:${machineId}:${runtime}`, async () => {
      const label = this.#assertLabel(input.label, machineId, runtime);
      const id = newId();

      if (machineId === this.#primary.id) {
        await this.prepareLocal({
          id,
          machineId,
          runtime,
          label,
          sharedHostAssets,
          createdAt: 0,
          updatedAt: 0,
        });
      } else {
        const remote = this.#requireRemoteCapable(
          machineId,
          "runtime.profilePrepare",
        );
        if (!remote.get(runtime)) {
          throw new Refusal(
            "unknown_runtime",
            `Machine ${machineId} does not offer runtime ${runtime}.`,
            { machineId, runtime },
          );
        }
        await remote.rpc(
          "runtime.profilePrepare",
          {
            runtimeId: runtime,
            profileId: id,
            sharedHostAssets,
          },
          30_000,
        );
      }

      const now = this.#now();
      try {
        this.#store.run(
          "INSERT INTO runtime_profile (id, machine_id, runtime, label, shared_host_assets, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          id,
          machineId,
          runtime,
          label,
          sharedHostAssets ? 1 : 0,
          now,
          now,
        );
      } catch (error) {
        // Reclaim prepared directory if DB insert hit a unique constraint or failure.
        if (machineId === this.#primary.id) {
          await this.#local
            .remove(runtime, id, { force: true })
            .catch(() => undefined);
        } else {
          const remote = this.#ssh?.requireRuntimes(machineId);
          await remote
            ?.rpc(
              "runtime.profileRemove",
              { runtimeId: runtime, profileId: id, force: true },
              15_000,
            )
            .catch(() => undefined);
        }
        if (
          error instanceof Error &&
          /UNIQUE constraint failed/iu.test(error.message)
        ) {
          throw new Refusal(
            "profile_label_taken",
            `An account named "${label}" already exists for ${runtime} on this machine.`,
            { label, runtime, machineId },
          );
        }
        throw error;
      }
      return this.require(id);
    });
  }

  async update(input: {
    readonly profileId: string;
    readonly label?: string;
    readonly sharedHostAssets?: boolean;
  }): Promise<RuntimeProfileView> {
    return this.#lock(`profile:${input.profileId}`, async () => {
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
          const remote = this.#requireRemoteCapable(
            current.machineId,
            "runtime.profilePrepare",
          );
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
      const setClauses = ["updated_at = ?"];
      const params: (string | number)[] = [now];
      if (input.label !== undefined) {
        setClauses.push("label = ?");
        params.push(label);
      }
      if (input.sharedHostAssets !== undefined) {
        setClauses.push("shared_host_assets = ?");
        params.push(sharedHostAssets ? 1 : 0);
      }
      params.push(current.id);
      this.#store.run(
        `UPDATE runtime_profile SET ${setClauses.join(", ")} WHERE id = ? AND deleted_at IS NULL AND deleting_at IS NULL`,
        ...params,
      );
      return this.require(current.id);
    });
  }

  /**
   * Remove an isolated account profile:
   * 1. Atomically validate no named agent, active setting/default binding, or
   *    in-flight run uses this profile and mark `deleting_at` so no concurrent
   *    binding, session, or login can start.
   * 2. Release idle runtime-only sessions and cancel+await in-flight logins.
   * 3. Run native logout on the execution machine; soft-delete only once
   *    credential cleanup is verified (or `force` is requested), leaving
   *    unverified/failed removals retryable with honest status.
   */
  async delete(
    profileId: string,
    options?: {
      readonly force?: boolean;
      readonly isRuntimeOnlyAgent?: (agentId: string) => boolean;
      readonly checkDefaultReferences?: (
        agentIds: readonly string[],
      ) => string | undefined;
      readonly releaseBoundAgents?: (
        agentIds: readonly string[],
      ) => Promise<void>;
      readonly beforeLocalRemove?: (
        record: RuntimeProfileView,
      ) => Promise<void> | void;
    },
  ): Promise<{
    readonly record: RuntimeProfileView;
    readonly credentialsCleared: boolean;
    readonly cleanupStatus: RuntimeProfileCleanupStatus;
  }> {
    return this.#lock(`profile:${profileId}`, async () => {
      const record = this.#getLiving(profileId);
      if (record === undefined) {
        // Delegate to `require` so removed vs unknown error semantics stay consistent.
        this.require(profileId);
        throw new Refusal(
          "unknown_profile",
          `No account profile ${profileId}`,
          {
            profileId,
          },
        );
      }

      const checkUsage = (): string[] => {
        const boundAgents = this.#store.readAll(
          rowOf({ id: sqlText, name: sqlText }),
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

        if (boundAgents.length > 0 && options?.checkDefaultReferences) {
          const refError = options.checkDefaultReferences(
            boundAgents.map((one) => one.id),
          );
          if (refError !== undefined && refError !== "") {
            throw new Refusal("profile_in_use", refError, {
              reason: "default",
              profileId,
            });
          }
        }

        if (profileHasWork(this.#store, profileId)) {
          throw new Refusal(
            "profile_in_use",
            "This account has active sessions or tasks running. Stop them first.",
            { reason: "busy", profileId },
          );
        }

        return boundAgents.map((one) => one.id);
      };
      checkUsage();
      // Never retire a session or disable the profile on the strength of an
      // offline snapshot. Also pin the transport for the eventual logout.
      const remote =
        record.machineId === this.#primary.id
          ? undefined
          : this.#requireRemoteCapable(
              record.machineId,
              "runtime.profileRemove",
            );
      const program = remote?.joined;
      const verifyConnection = (): void => {
        if (remote && (program === null || remote.joined !== program)) {
          throw new Refusal(
            "machine_offline",
            "Reconnect the original SSH machine and try again.",
            {
              machineId: record.machineId,
            },
          );
        }
      };
      const markDeleting = (): string[] => {
        verifyConnection();
        const ids = checkUsage();
        // Atomically lock the row in deleting state before any async work so no
        // concurrent create/update/bind/login/session can acquire this profile.
        const deletingNow = this.#now();
        this.#store.run(
          "UPDATE runtime_profile SET deleting_at = COALESCE(deleting_at, ?), updated_at = ? WHERE id = ? AND deleted_at IS NULL",
          deletingNow,
          deletingNow,
          profileId,
        );

        return ids;
      };
      const boundAgents = remote
        ? await protectProfileRemoval(this.#store, record, markDeleting)
        : markDeleting();

      // Release any idle live CLI processes bound to runtime-only agents for this
      // profile before running logout and deleting `<profileDir>/home`.
      if (boundAgents.length > 0 && options?.releaseBoundAgents !== undefined) {
        await options.releaseBoundAgents(boundAgents);
      }

      let credentialsCleared = false;
      let cleanupStatus: RuntimeProfileCleanupStatus = "unverified";
      const force = options?.force === true;

      if (!remote) {
        await options?.beforeLocalRemove?.(record);
        const runtimeImpl = this.#runtimes?.seats.get(record.runtime)?.runtime;
        const result = await this.#local.remove(record.runtime, record.id, {
          ...(runtimeImpl === undefined ? {} : { runtimeImpl }),
          force,
        });
        credentialsCleared = result.credentialsCleared;
        cleanupStatus = result.cleanupStatus;
      } else {
        verifyConnection();
        const result = await remote.rpc(
          "runtime.profileRemove",
          {
            runtimeId: record.runtime,
            profileId: record.id,
            ...(force ? { force: true } : {}),
          },
          60_000,
        );
        credentialsCleared = result.credentialsCleared;
        cleanupStatus =
          result.cleanupStatus ??
          (result.credentialsCleared ? "cleared" : "unverified");
      }

      const doneNow = this.#now();
      if (credentialsCleared || force) {
        this.#store.run(
          "UPDATE runtime_profile SET deleted_at = ?, deleting_at = NULL, cleanup_status = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
          doneNow,
          cleanupStatus,
          doneNow,
          profileId,
        );
      } else {
        // Keep row disabled (deleting_at set) with honest status so user can retry or force-delete.
        this.#store.run(
          "UPDATE runtime_profile SET cleanup_status = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
          cleanupStatus,
          doneNow,
          profileId,
        );
      }
      return { record, credentialsCleared, cleanupStatus };
    });
  }
}

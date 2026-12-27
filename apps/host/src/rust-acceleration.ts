/*
 * Host-side orchestration for optional Rust cross-worktree build acceleration (huacnlee/cargo).
 *
 * Each host (local primary machine or an SSH host) keeps its own isolated enabled flag in the
 * `setting` table (default OFF) and its own private binary directory (`<dataDir>/tools/cargo-fork`
 * locally, `<remoteRoot>/tools/cargo-fork` on SSH machines).
 *
 * Project settings (`inherit` | `enabled` | `disabled`) combine with the execution machine's host
 * setting when opening or resuming a session, without mutating process-global environment variables.
 */
import type {
  MachineView,
  RustHostEffectiveStatus,
  RustHostProbe,
  RustHostStatusView,
} from "@yuki/client-contracts";
import {
  detectRustAcceleration,
  installRustAcceleration,
  resolveRustSessionEnv,
  rollbackRustAcceleration,
  RustAccelerationError,
  uninstallRustAcceleration,
  updateRustAcceleration,
  type RustManagerOptions,
  type RustSessionEnvResolution,
} from "@yuki/remote/rust-acceleration";
import { join } from "node:path";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import type { ProjectRecord } from "./projects";
import type { Settings } from "./settings";
import type { SshHosts } from "./ssh/hosts";
import { RemoteRefusal, type RemoteProgram } from "./ssh/remote";
import { offline } from "./ssh/runtimes";
import { publish, Refusal } from "@yuki/host-core/wire";

export type LocalRustOptions = Omit<RustManagerOptions, "toolRoot">;

export interface ProjectRustResolution {
  readonly desired: boolean;
  /** Changes whenever host/project config, active version, or installation changes. */
  readonly signature: string;
  /** Resolved directly on the local host when `project.machineId === primary.id`. */
  readonly local?: RustSessionEnvResolution;
}

const settingKey = (machineId: string): string =>
  `rustAcceleration.host.${machineId}`;

function effectiveStatusOf(
  online: boolean,
  enabled: boolean,
  probe: RustHostProbe | null,
): RustHostEffectiveStatus {
  if (!online) {
    return "offline";
  }
  if (probe === null) {
    return "unsupported";
  }
  if (!probe.supported) {
    return "unsupported";
  }
  if (!probe.installed) {
    return "not_installed";
  }
  return enabled ? "active" : "disabled";
}

function mapError(error: unknown, fallbackCode: string): never {
  if (error instanceof Refusal) {
    throw error;
  }
  if (error instanceof RustAccelerationError) {
    throw new Refusal(error.code, error.message, { code: error.code });
  }
  if (error instanceof RemoteRefusal) {
    const code =
      typeof (error.data as { code?: unknown } | undefined)?.code === "string"
        ? String((error.data as { code?: unknown }).code)
        : fallbackCode;
    throw new Refusal(code, error.message, { detail: error.message });
  }
  throw new Refusal(
    fallbackCode,
    error instanceof Error ? error.message : String(error),
  );
}

export class RustAccelerationService {
  readonly #localToolRoot: string;
  readonly #primary: Pick<MachineView, "id" | "name">;
  readonly #settings: Settings;
  readonly #ssh: SshHosts;
  readonly #wire: Wire;
  readonly #localOptions: LocalRustOptions;
  readonly #cache = new Map<string, RustHostStatusView>();
  readonly #generations = new Map<string, number>();

  constructor(deps: {
    dataDir: string;
    primary: Pick<MachineView, "id" | "name">;
    settings: Settings;
    ssh: SshHosts;
    wire: Wire;
    localOptions?: LocalRustOptions | undefined;
  }) {
    this.#localToolRoot = join(deps.dataDir, "tools", "cargo-fork");
    this.#primary = deps.primary;
    this.#settings = deps.settings;
    this.#ssh = deps.ssh;
    this.#wire = deps.wire;
    this.#localOptions = deps.localOptions ?? {};
  }

  get localToolRoot(): string {
    return this.#localToolRoot;
  }

  /** Host-level toggle for `machineId`; always defaults to OFF (`false`). */
  isEnabled(machineId: string): boolean {
    return this.#settings.get(settingKey(machineId)) === true;
  }

  /** Register the `rustAcceleration` target on the wire; call once during startup. */
  register(): () => void {
    return publish(this.#wire, "rustAcceleration", {
      hosts: () => {
        const hosts: Record<string, RustHostStatusView> = {};
        for (const [id, view] of this.#cache) {
          hosts[id] = view;
        }
        return hosts;
      },
    });
  }

  /** Notify subscribed clients that cached host views changed. */
  publish(): void {
    this.#wire.push("rustAcceleration");
  }

  /** Cached status for `machineId`, if probed already. */
  cached(machineId: string): RustHostStatusView | undefined {
    return this.#cache.get(machineId);
  }

  /** Resolve machine identity or refuse with `unknown_machine`. */
  #machine(machineId?: string | null): {
    id: string;
    name: string;
    local: boolean;
  } {
    const id = machineId ?? this.#primary.id;
    if (id === this.#primary.id) {
      return { id: this.#primary.id, name: this.#primary.name, local: true };
    }
    const ssh = this.#ssh.byMachine(id);
    if (ssh === undefined) {
      throw new Refusal("unknown_machine", `no machine is ${id}`, {
        machineId: id,
      });
    }
    return {
      id: ssh.machineId,
      name: ssh.label || ssh.host,
      local: false,
    };
  }

  #bump(machineId: string): void {
    this.#generations.set(
      machineId,
      (this.#generations.get(machineId) ?? 0) + 1,
    );
  }

  #record(view: RustHostStatusView, forceBump = false): RustHostStatusView {
    const prev = this.#cache.get(view.machineId);
    const changed =
      prev !== undefined &&
      (prev.enabled !== view.enabled ||
        prev.online !== view.online ||
        prev.effectiveStatus !== view.effectiveStatus ||
        prev.probe?.installed !== view.probe?.installed ||
        prev.probe?.activeVersion !== view.probe?.activeVersion);
    if (forceBump || changed) {
      this.#bump(view.machineId);
    }
    this.#cache.set(view.machineId, view);
    this.publish();
    return view;
  }

  #buildView(
    machine: { id: string; name: string },
    online: boolean,
    probe: RustHostProbe | null,
    error: string | null = null,
  ): RustHostStatusView {
    const enabled = this.isEnabled(machine.id);
    return {
      machineId: machine.id,
      machineName: machine.name,
      online,
      enabled,
      effectiveStatus: effectiveStatusOf(online, enabled, probe),
      probe,
      error,
    };
  }

  async status(
    machineId?: string | null,
    options?: { checkLatest?: boolean },
  ): Promise<RustHostStatusView> {
    const machine = this.#machine(machineId);
    if (machine.local) {
      const probe = await detectRustAcceleration({
        ...this.#localOptions,
        toolRoot: this.#localToolRoot,
        checkLatest: options?.checkLatest === true,
      });
      return this.#record(this.#buildView(machine, true, probe));
    }
    if (!this.#ssh.online(machine.id)) {
      return this.#record(this.#buildView(machine, false, null));
    }
    const program = this.#ssh.runtimes(machine.id).joined;
    if (program === null) {
      return this.#record(this.#buildView(machine, false, null));
    }
    if (!program.hello.capabilities.includes("rust.status")) {
      return this.#record(
        this.#buildView(
          machine,
          true,
          null,
          "Remote daemon does not support Rust build acceleration yet; reconnect to deploy the updated remote program.",
        ),
      );
    }
    try {
      const probe = await program.request(
        "rust.status",
        { checkLatest: options?.checkLatest === true },
        30_000,
      );
      return this.#record(this.#buildView(machine, true, probe));
    } catch (error) {
      return this.#record(
        this.#buildView(
          machine,
          true,
          null,
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
  }

  async setEnabled(
    machineId: string | null | undefined,
    enabled: boolean,
  ): Promise<RustHostStatusView> {
    const machine = this.#machine(machineId);
    if (enabled) {
      const current = await this.status(machine.id);
      if (!current.online) {
        throw offline(machine.id);
      }
      if (current.probe?.supported !== true) {
        throw new Refusal(
          "unsupported_platform",
          current.probe?.unsupportedReason ??
            current.error ??
            "This host does not support huacnlee/cargo.",
        );
      }
      if (!current.probe.installed) {
        throw new Refusal(
          "not_installed",
          "Install huacnlee/cargo on this host before enabling Rust build acceleration.",
        );
      }
      this.#settings.set(settingKey(machine.id), true);
      return this.#record(this.#buildView(machine, true, current.probe), true);
    }
    this.#settings.set(settingKey(machine.id), false);
    const existing = this.#cache.get(machine.id);
    if (existing !== undefined) {
      return this.#record(
        this.#buildView(
          machine,
          existing.online,
          existing.probe,
          existing.error,
        ),
        true,
      );
    }
    this.#bump(machine.id);
    return this.status(machine.id);
  }

  async install(
    machineId?: string | null,
    version?: string,
  ): Promise<RustHostStatusView> {
    const machine = this.#machine(machineId);
    try {
      let probe: RustHostProbe;
      if (machine.local) {
        probe = await installRustAcceleration({
          ...this.#localOptions,
          toolRoot: this.#localToolRoot,
          version,
        });
      } else {
        const program = this.#requireRemoteCapability(
          machine.id,
          "rust.install",
        );
        probe = await program.request(
          "rust.install",
          { ...(version === undefined ? {} : { version }) },
          180_000,
        );
      }
      return this.#record(this.#buildView(machine, true, probe), true);
    } catch (error) {
      // Refresh status so UI reflects the preserved previous version if verification failed.
      await this.status(machine.id).catch(() => undefined);
      mapError(error, "rust_install_failed");
    }
  }

  async update(
    machineId?: string | null,
    version?: string,
  ): Promise<{ host: RustHostStatusView; changed: boolean }> {
    const machine = this.#machine(machineId);
    try {
      let result: { probe: RustHostProbe; changed: boolean };
      if (machine.local) {
        result = await updateRustAcceleration({
          ...this.#localOptions,
          toolRoot: this.#localToolRoot,
          version,
        });
      } else {
        const program = this.#requireRemoteCapability(
          machine.id,
          "rust.update",
        );
        result = await program.request(
          "rust.update",
          { ...(version === undefined ? {} : { version }) },
          180_000,
        );
      }
      const host = this.#record(
        this.#buildView(machine, true, result.probe),
        result.changed,
      );
      return { host, changed: result.changed };
    } catch (error) {
      await this.status(machine.id).catch(() => undefined);
      mapError(error, "rust_update_failed");
    }
  }

  async rollback(
    machineId?: string | null,
    version?: string,
  ): Promise<RustHostStatusView> {
    const machine = this.#machine(machineId);
    try {
      let probe: RustHostProbe;
      if (machine.local) {
        probe = await rollbackRustAcceleration({
          ...this.#localOptions,
          toolRoot: this.#localToolRoot,
          version,
        });
      } else {
        const program = this.#requireRemoteCapability(
          machine.id,
          "rust.rollback",
        );
        probe = await program.request(
          "rust.rollback",
          { ...(version === undefined ? {} : { version }) },
          30_000,
        );
      }
      return this.#record(this.#buildView(machine, true, probe), true);
    } catch (error) {
      mapError(error, "rust_rollback_failed");
    }
  }

  async uninstall(
    machineId?: string | null,
    removeCache?: boolean,
  ): Promise<RustHostStatusView> {
    const machine = this.#machine(machineId);
    try {
      let probe: RustHostProbe;
      if (machine.local) {
        probe = await uninstallRustAcceleration({
          ...this.#localOptions,
          toolRoot: this.#localToolRoot,
          removeCache,
        });
      } else {
        const program = this.#requireRemoteCapability(
          machine.id,
          "rust.uninstall",
        );
        probe = await program.request(
          "rust.uninstall",
          { removeCache: removeCache === true },
          60_000,
        );
      }
      // Disabling on uninstall ensures restoring the stock toolchain and avoids stale enabled flags.
      this.#settings.set(settingKey(machine.id), false);
      return this.#record(this.#buildView(machine, true, probe), true);
    } catch (error) {
      mapError(error, "rust_uninstall_failed");
    }
  }

  /**
   * Decide whether a project's session should request Rust acceleration and compute
   * a signature that changes whenever host/project settings or active binaries change.
   */
  async resolveForProject(
    project: Pick<
      ProjectRecord,
      | "id"
      | "kind"
      | "mode"
      | "machineId"
      | "rustAcceleration"
      | "machineConfigs"
    > | null,
    targetMachineId?: string | null,
  ): Promise<ProjectRustResolution> {
    if (project === null || project.kind !== "project") {
      return { desired: false, signature: "off" };
    }
    const machineId = targetMachineId ?? project.machineId;
    if (machineId === null) {
      return { desired: false, signature: "off" };
    }
    const machineMode =
      project.mode === "git"
        ? project.machineConfigs.find((one) => one.machineId === machineId)
            ?.rustAcceleration
        : undefined;
    const mode =
      machineMode !== undefined && machineMode !== "inherit"
        ? machineMode
        : project.rustAcceleration;
    const desired =
      mode === "enabled"
        ? true
        : mode === "disabled"
          ? false
          : this.isEnabled(machineId);
    if (!desired) {
      return { desired: false, signature: "off" };
    }
    const gen = this.#generations.get(machineId) ?? 0;
    if (machineId === this.#primary.id) {
      const local = await resolveRustSessionEnv({
        ...this.#localOptions,
        toolRoot: this.#localToolRoot,
      });
      return {
        desired: true,
        signature: local.ok
          ? `local:${gen}:${local.version}:${local.binaryPath}`
          : `local:${gen}:missing`,
        local,
      };
    }
    const cachedVersion =
      this.#cache.get(machineId)?.probe?.activeVersion ?? "unknown";
    return {
      desired: true,
      signature: `remote:${gen}:${cachedVersion}`,
    };
  }

  #requireRemoteCapability(
    machineId: string,
    capability: string,
  ): RemoteProgram {
    const program = this.#ssh.requireProgram(machineId);
    if (!program.hello.capabilities.includes(capability)) {
      throw new Refusal(
        "unsupported_remote",
        "Remote daemon does not support Rust build acceleration yet; reconnect to deploy the updated remote program.",
      );
    }
    return program;
  }
}

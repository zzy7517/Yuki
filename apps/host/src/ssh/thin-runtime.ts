import { randomUUID } from "node:crypto";
import type { RustSessionActivation } from "@yuki/client-contracts";
import type {
  Inventory,
  MethodName,
  ParamsOf,
  RemoteProfileRef,
  ReplyOf,
} from "@yuki/remote-protocol";
import type {
  AuthStatus,
  AuthStatusOptions,
  AvailableInstallation,
  CommandEntry,
  InventoryReader,
  InventoryResult,
  SkillEntry,
  ToolEntry,
  McpServerEntry,
  InstallationProbeOptions,
  InstallationSnapshot,
  InventoryOptions,
  ListModelsOptions,
  ListModelsResult,
  McpToolsListChanged,
  ManualCompaction,
  ModelLister,
  PlacementRequest,
  ResumedSessionOptions,
  Runtime,
  RuntimeBrand,
  RuntimePlatform,
  Session,
  SessionCapabilityDeclaration,
  SessionOptions,
} from "../sessions/runtime-contracts";

export interface SessionLaunch {
  readonly rustSignature?: string;
  readonly runtimeLibrary?: boolean;
  readonly profile?: RemoteProfileRef;
  readonly profileId?: string;
  readonly rustAcceleration?: {
    readonly enabled: boolean;
    readonly includePromptHint?: boolean;
  };
}

interface RuntimeAccess {
  readonly machineId: string;
  ask(
    runtimeId: string,
    options?: InstallationProbeOptions,
  ): Promise<Inventory>;
  inventory(id: string): Inventory | undefined;
  rpc<M extends MethodName>(
    method: M,
    params: ParamsOf<M>,
    limitMs?: number,
  ): Promise<ReplyOf<M>>;
  rustActivationOf(sessionId: string): RustSessionActivation | undefined;
  open(
    runtime: ThinRuntime,
    installation: AvailableInstallation,
    given: SessionOptions,
    hostId: string,
    extra?: SessionLaunch,
  ): Promise<Session>;
}

type CatalogMethod =
  | "runtime.skills"
  | "runtime.mcpServers"
  | "runtime.tools"
  | "runtime.commands";
type Unsupported = Extract<InventoryResult<never>, { kind: "unsupported" }>;

interface LaunchBinding {
  readonly hostId: string;
  readonly extra: SessionLaunch | undefined;
}

/** One remote runtime, as thin as the `Runtime` contract allows. */
export class ThinRuntime implements Runtime {
  /**
   * The machine's own command or skill list, its CLI asked there. An older daemon, or a failed
   * ask, is unsupported.
   */
  #catalog<M extends CatalogMethod>(
    method: M,
  ): (
    installation: AvailableInstallation,
    options?: InventoryOptions,
  ) => Promise<ReplyOf<M> | Unsupported> {
    return async (installation, options): Promise<ReplyOf<M> | Unsupported> => {
      try {
        return await this.runtimes.rpc(
          method,
          {
            runtimeId: this.id,
            installation,
            ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
          },
          120_000,
        );
      } catch (error) {
        return {
          kind: "unsupported",
          code: "transport_unavailable",
          reason:
            error instanceof Error
              ? error.message
              : "the machine did not return this list",
        };
      }
    };
  }

  readonly skills: InventoryReader<SkillEntry> =
    this.#catalog("runtime.skills");
  readonly mcpServers: InventoryReader<McpServerEntry> =
    this.#catalog("runtime.mcpServers");
  readonly tools: InventoryReader<ToolEntry> = this.#catalog("runtime.tools");
  readonly commands: InventoryReader<CommandEntry> =
    this.#catalog("runtime.commands");

  constructor(
    readonly runtimes: RuntimeAccess,
    readonly id: string,
    private readonly declared: PlacementRequest = "auto",
    private readonly binding?: LaunchBinding,
  ) {
    // The Runtime contract uses optional properties. Read them lazily so
    // every view reflects later inventory refreshes without inventing defaults.
    for (const key of [
      "minVersion",
      "verifiedPlatforms",
      "refusedSessionOptions",
      "resumedSessionOptions",
      "mcpToolsListChanged",
      "manualCompaction",
    ] as const) {
      Object.defineProperty(this, key, { get: () => this.#inventory?.[key] });
    }
  }

  declare readonly minVersion?: string;
  declare readonly verifiedPlatforms?: readonly RuntimePlatform[];
  declare readonly refusedSessionOptions?: Record<string, string>;
  declare readonly resumedSessionOptions?: ResumedSessionOptions;
  declare readonly mcpToolsListChanged?: McpToolsListChanged;
  declare readonly manualCompaction?: ManualCompaction;

  get placement(): PlacementRequest {
    return this.declared;
  }

  withPlacement(placement: PlacementRequest): Runtime {
    return new ThinRuntime(this.runtimes, this.id, placement, this.binding);
  }

  /** What the machine declared; unknown until the first inventory. */
  get #inventory(): Inventory | undefined {
    return this.runtimes.inventory(this.id);
  }

  get brand(): RuntimeBrand {
    return this.#inventory?.brand ?? { name: this.id, icon: null };
  }

  get execution(): "process" | "in_process" | null {
    return this.#inventory?.execution ?? null;
  }

  /** Pure and synchronous, as the contract asks: what the last inventory said for this runtime. */
  sessionCapabilities(
    installation: AvailableInstallation,
  ): SessionCapabilityDeclaration {
    void installation;
    return this.#inventory?.capabilities ?? {};
  }

  /** What the machine has installed of it: asked there, and kept a minute. */
  readonly installation = async (
    options?: InstallationProbeOptions,
  ): Promise<InstallationSnapshot> => {
    const inventory = await this.runtimes.ask(this.id, options);
    return inventory.installation ?? { kind: "not_found" };
  };

  readonly listModels: ModelLister = async (
    installation: AvailableInstallation,
    options?: ListModelsOptions,
  ): Promise<ListModelsResult> => {
    const models = await this.runtimes.rpc("runtime.models", {
      runtimeId: this.id,
      installation,
      options,
    });
    return models;
  };

  async authStatus(
    installation: AvailableInstallation,
    options?: AuthStatusOptions,
  ): Promise<AuthStatus> {
    const status = await this.runtimes.rpc("runtime.authStatus", {
      runtimeId: this.id,
      installation,
      options,
    });
    return status;
  }

  /** Open a session on the machine for whoever asks by name; the host opens through `RemoteRuntimes.open`. */
  readonly session = async (
    installation: AvailableInstallation,
    options: SessionOptions,
  ): Promise<Session> => {
    const session = await this.runtimes.open(
      this,
      installation,
      options,
      this.binding?.hostId ?? randomUUID(),
      this.binding?.extra,
    );
    return session;
  };

  /** Return a ThinRuntime view that opens sessions under a deterministic `hostId` (used for tracked manual subagents). */
  forHostId(
    hostId: string,
    extra?: {
      readonly profile?: RemoteProfileRef;
      readonly profileId?: string;
    },
  ): Runtime {
    return new ThinRuntime(this.runtimes, this.id, this.declared, {
      hostId,
      extra,
    });
  }
}

import { fileURLToPath } from "node:url";
import type { CommandEntry } from "@yuki/runtimes";
import { parseBloodCommands } from "../commands";
import { ErrorCode, type RemoteProfileRef } from "@yuki/remote-protocol";
import { RemoteRefusal, type RemoteProgram } from "../../ssh/remote";
import type { SessionRecord, SessionStore } from "../store";
import {
  BLOOD_ACP_ENV_CAPABILITY,
  isPlainRecord,
  readStr,
  readNum,
  readBool,
  parseBloodRecoveryPlan,
  type BloodRecoveryPlan,
  parseBloodCapabilities,
  type BloodSessionCapabilities,
} from "./wire";

export function isUnknownSession(error: unknown): error is RemoteRefusal {
  return (
    error instanceof RemoteRefusal &&
    error.remoteCode === ErrorCode.unknown_session
  );
}

const BLOOD_DRIVER_CONFIG = "session.driverConfigV1";
export interface BloodSessionStartOptions {
  readonly driverProtocol?: "acp" | "oar" | undefined;
  readonly acpCommand?: string | undefined;
  readonly acpArgs?: readonly string[] | undefined;
  readonly hasProfileEnv?: boolean | undefined;
  readonly envPairs?: readonly string[] | undefined;
  readonly leaderEnforcement?: "unverified" | "verified" | undefined;
  readonly oarCommand?: string | undefined;
  readonly oarArgs?: readonly string[] | undefined;
  readonly model?: string | undefined;
  readonly modelOverride?: string | null;
  readonly effort?: string | undefined;
  readonly resumeNativeId?: string | undefined;
  readonly restricted?: boolean | undefined;
  readonly profile?: RemoteProfileRef | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface BloodSessionStartResult {
  readonly nativeId: string;
  readonly lastSeq: number;
  readonly driverKind: string;
  readonly childPid: number | null;
  readonly oarAdapterPid: number | null;
}

interface TaskBridge {
  readonly endpoint: string;
  close(): Promise<void>;
}

export type AcquireTaskBridge = (
  record: SessionRecord,
  restricted: boolean,
) => Promise<TaskBridge | undefined>;

export interface BloodManagedSession {
  readonly sessionId: string;
  readonly nativeId: string;
  readonly agentId: string;
  readonly runtime: string;
  readonly purpose: SessionRecord["purpose"];
  readonly projectId: string | null;
  readonly conversationId: string | null;
  readonly taskId: string | null;
  readonly profileId: string | null;
  readonly model: string | null;
  readonly restricted: boolean;
}

interface Driver {
  scope: BloodManagedSession;
  modelOverride: string | null;
  bridge: TaskBridge | undefined;
  capabilities: BloodSessionCapabilities;
}

function scope(
  record: SessionRecord,
  nativeId: string,
  model: string | null,
  profileId: string | null,
  restricted: boolean,
): BloodManagedSession {
  const {
    id: sessionId,
    agentId,
    runtime,
    purpose,
    projectId,
    conversationId,
    taskId,
  } = record;
  return {
    sessionId,
    nativeId,
    agentId,
    runtime,
    purpose,
    projectId,
    conversationId,
    taskId,
    model,
    profileId,
    restricted,
  };
}

/** Owns driver launch identity and task-tool leases even after the SQLite row is deleted. */
export class BloodDrivers {
  readonly #closingBridges = new Set<Promise<void>>();
  readonly #managed = new Map<string, Driver>();
  readonly #nativeToHost = new Map<string, string>();
  constructor(
    private readonly records: SessionStore,
    private readonly program: () => RemoteProgram,
    private readonly acquireTaskBridge?: AcquireTaskBridge,
  ) {}

  has(id: string): boolean {
    return this.#managed.has(id);
  }
  get(id: string): BloodManagedSession | undefined {
    return this.#managed.get(id)?.scope;
  }
  list(): readonly BloodManagedSession[] {
    return Array.from(this.#managed.values(), (d) => d.scope);
  }
  hostId(nativeId: string): string | undefined {
    return this.#nativeToHost.get(nativeId);
  }
  bind(nativeId: string, id: string): void {
    this.#nativeToHost.set(nativeId, id);
  }
  committed(id: string): void {
    const driver = this.#managed.get(id);
    if (!driver) {
      return;
    }
    const model = this.records.get(id)?.model;
    if (model !== undefined && driver.scope.model !== model) {
      driver.scope = { ...driver.scope, model };
    }
  }
  disconnect(): void {
    for (const id of this.#managed.keys()) {
      void this.release(id);
    }
    this.#nativeToHost.clear();
  }
  takeBridge(id: string): { bridge: TaskBridge; nativeId: string } | undefined {
    const driver = this.#managed.get(id);
    if (!driver?.bridge) {
      return undefined;
    }
    const bridge = driver.bridge;
    driver.bridge = undefined;
    return { bridge, nativeId: driver.scope.nativeId };
  }
  /** Whether a managed Blood session was opened in restricted/Leader mode. */
  isRestricted(sessionId: string): boolean {
    return this.#managed.get(sessionId)?.scope.restricted === true;
  }

  /** Read-only projection of negotiated Blood session capabilities. */
  capabilitiesOf(sessionId: string): BloodSessionCapabilities | undefined {
    return this.#managed.get(sessionId)?.capabilities;
  }

  async release(id: string, nativeId?: string): Promise<void> {
    if (nativeId !== undefined) {
      this.#nativeToHost.delete(nativeId);
    }
    const session = this.#managed.get(id);
    this.#managed.delete(id);
    if (session?.bridge !== undefined) {
      const closing = session.bridge.close();
      this.#closingBridges.add(closing);
      try {
        await closing;
      } finally {
        this.#closingBridges.delete(closing);
      }
    }
  }

  async drainTaskBridges(): Promise<void> {
    await Promise.allSettled(this.#closingBridges);
  }

  canReuse(record: SessionRecord, launch: BloodSessionStartOptions): boolean {
    const live = this.#managed.get(record.id);
    return (
      live !== undefined &&
      live.scope.nativeId === record.nativeId &&
      // Production supplies the override snapshot, including null for a cleared
      // choice. A model reported by the runtime is not a configuration change.
      (launch.modelOverride !== undefined ||
        live.scope.model === (launch.model ?? null)) &&
      live.modelOverride === (launch.modelOverride ?? null) &&
      (record.taskId === null ||
        this.acquireTaskBridge === undefined ||
        live.bridge !== undefined) &&
      live.scope.profileId === (launch.profile?.id ?? null) &&
      live.scope.restricted === (launch.restricted === true)
    );
  }

  /** Start a Blood-backed ACP or on-demand OAR session and persist its launch metadata. */
  async start(
    record: SessionRecord,
    options: BloodSessionStartOptions,
  ): Promise<BloodSessionStartResult> {
    const program = this.program();
    if (
      (options.profile !== undefined || options.restricted === true) &&
      !program.hello.capabilities.includes(BLOOD_DRIVER_CONFIG)
    ) {
      throw new Error("Blood broker cannot enforce account or Leader options");
    }
    const isAcpLaunch =
      options.driverProtocol === "acp" ||
      (options.driverProtocol === undefined &&
        (record.runtime === "acp" ||
          record.runtime.startsWith("acp.") ||
          (options.acpCommand !== undefined && options.acpCommand !== "")));
    if (isAcpLaunch) {
      const hasEnvPairs =
        options.envPairs !== undefined && options.envPairs.length > 0;
      const needsAcpEnv =
        options.profile !== undefined ||
        options.hasProfileEnv === true ||
        hasEnvPairs ||
        options.restricted === true;
      if (
        needsAcpEnv &&
        !program.hello.capabilities.includes(BLOOD_ACP_ENV_CAPABILITY)
      ) {
        throw new Error(
          "Blood broker lacks session.acpEnvV1 capability required for Native ACP Leader restrictions or isolated profiles",
        );
      }
      if (
        (options.profile !== undefined || options.hasProfileEnv === true) &&
        (options.hasProfileEnv !== true || !hasEnvPairs)
      ) {
        throw new Error(
          "Native ACP isolated profiles require verified hasProfileEnv=true and non-empty envPairs",
        );
      }
      if (
        options.restricted === true &&
        options.leaderEnforcement !== "verified"
      ) {
        throw new Error(
          "Native ACP Leader restrictions require verified leaderEnforcement (refusing unrestricted launch)",
        );
      }
    }
    const bridge = await this.acquireTaskBridge?.(
      record,
      options.restricted === true,
    );
    try {
      if (
        bridge !== undefined &&
        !program.hello.capabilities.includes(
          isAcpLaunch ? "session.acpTaskMcpV1" : "session.taskMcpV1",
        )
      ) {
        throw new Error("Blood broker cannot provide task tools");
      }
      if (program !== this.program()) {
        throw new Error("Connection changed while preparing task tools");
      }
      const rawStarted: unknown = await program.request("session.start", {
        ...(options.profile === undefined ? {} : { profile: options.profile }),
        hostId: record.id,
        runtimeId: record.runtime,
        installation: null,
        options: {
          cwd: record.cwd,
          ...(options.model === undefined ? {} : { model: options.model }),
          ...(options.effort === undefined ? {} : { effort: options.effort }),
        },
        blood: {
          ...(bridge === undefined ? {} : { taskMcpSocket: bridge.endpoint }),
          ...(isAcpLaunch && bridge !== undefined
            ? {
                taskMcpShim: [
                  process.execPath,
                  fileURLToPath(new URL("task-shim.mjs", import.meta.url)),
                ],
              }
            : {}),
          purpose: record.purpose,
          ...(options.driverProtocol === undefined
            ? {}
            : { driverProtocol: options.driverProtocol }),
          ...(options.acpCommand === undefined
            ? {}
            : { acpCommand: options.acpCommand }),
          ...(options.acpArgs === undefined
            ? {}
            : { acpArgs: options.acpArgs }),
          ...(options.hasProfileEnv === true ? { hasProfileEnv: true } : {}),
          ...(options.envPairs !== undefined && options.envPairs.length > 0
            ? { envPairs: options.envPairs }
            : {}),
          ...(options.leaderEnforcement === undefined
            ? {}
            : { leaderEnforcement: options.leaderEnforcement }),
          ...(options.oarCommand === undefined
            ? {}
            : { oarCommand: options.oarCommand }),
          ...(options.oarArgs === undefined
            ? {}
            : { oarArgs: options.oarArgs }),
          ...(options.resumeNativeId === undefined
            ? {}
            : { resumeNativeId: options.resumeNativeId }),
          ...(options.restricted === true ? { restricted: true } : {}),
          // Resuming OAR opens a new stream whose ring starts at zero.
          ...(options.driverProtocol === "oar" ||
          record.remoteSeq === null ||
          options.resumeNativeId === undefined
            ? {}
            : { persistedRemoteSeq: record.remoteSeq }),
          ...(options.timeoutMs === undefined
            ? {}
            : { timeoutMs: options.timeoutMs }),
        },
      });
      if (program !== this.program()) {
        throw new Error("Connection changed during session.start");
      }
      if (!isPlainRecord(rawStarted)) {
        throw new Error("Blood broker returned invalid session.start response");
      }
      const nativeId = readStr(rawStarted, "sessionId");
      const lastSeq = readNum(rawStarted, "lastSeq") ?? 0;
      if (nativeId === null || nativeId === "") {
        throw new Error("Blood broker session.start missing sessionId");
      }
      const caps = parseBloodCapabilities(rawStarted.capabilities);
      this.records.saveLaunch(
        record,
        nativeId,
        lastSeq,
        {
          profileId: options.profile?.id ?? null,
          runtime: record.runtime,
          supportsResume: caps.resume,
          ...(bridge === undefined ? {} : { mcpServers: ["yuki"] }),
          additionalDirectories: [],
          disallowedTools: [],
          ...(options.restricted === true ? { restriction: "leader" } : {}),
        },
        options.modelOverride === undefined
          ? undefined
          : {
              model: options.model ?? null,
              modelOverride: options.modelOverride,
            },
      );
      this.#nativeToHost.set(nativeId, record.id);
      this.#managed.set(record.id, {
        scope: scope(
          record,
          nativeId,
          options.model ?? null,
          options.profile?.id ?? null,
          options.restricted === true,
        ),
        bridge,
        modelOverride: options.modelOverride ?? null,
        capabilities: caps,
      });
      return {
        nativeId,
        lastSeq,
        driverKind: readStr(rawStarted, "driverKind") ?? "acp",
        childPid: readNum(rawStarted, "childPid"),
        oarAdapterPid: readNum(rawStarted, "oarAdapterPid"),
      };
    } catch (error) {
      await bridge?.close();
      throw error;
    }
  }

  async attach(persisted: SessionRecord): Promise<Record<string, unknown>> {
    const program = this.program();
    const nativeId = persisted.nativeId;
    if (nativeId === null || nativeId === "") {
      throw new Error(`Session ${persisted.id} has no persisted nativeId`);
    }
    const saved = this.records.readPersistedContext(persisted.id).sources
      ?.launch;
    if (
      saved?.profileId === undefined ||
      !program.hello.capabilities.includes(BLOOD_DRIVER_CONFIG)
    ) {
      throw new Error("Cannot verify Blood session launch identity");
    }
    const previous = this.#managed.get(persisted.id);
    const bridge =
      saved.mcpServers?.includes("yuki") === true
        ? (previous?.bridge ??
          (await this.acquireTaskBridge?.(
            persisted,
            saved.restriction === "leader",
          )))
        : undefined;
    let attached: Record<string, unknown> = {};
    try {
      if (this.program() !== program) {
        throw new Error("Connection changed while preparing task tools");
      }
      const reply: unknown = await program.request("session.attach", {
        ...(bridge === undefined ? {} : { taskMcpSocket: bridge.endpoint }),
        sessionId: nativeId,
        hostId: persisted.id,
        runtimeId: persisted.runtime,
        afterSeq: persisted.remoteSeq ?? -1,
        expectedLaunch: {
          restricted: saved.restriction === "leader",
          ...(saved.profileId === null ? {} : { profileId: saved.profileId }),
        },
      });
      if (
        this.program() !== program ||
        this.records.get(persisted.id)?.nativeId !== nativeId ||
        !isPlainRecord(reply) ||
        reply.hostId !== persisted.id ||
        reply.sessionId !== nativeId ||
        reply.runtimeId !== persisted.runtime
      ) {
        throw new Error("Session changed or closed during session.attach");
      }
      if (reply.dead !== false && reply.pendingFinal !== true) {
        throw new RemoteRefusal(
          ErrorCode.unknown_session,
          "Session is dead on broker",
          { dead: true },
        );
      }
      attached = reply;
    } catch (error) {
      if (previous?.bridge !== bridge) {
        await bridge?.close();
      }
      throw error;
    }
    const isDead = attached.dead !== false;
    this.#nativeToHost.set(nativeId, persisted.id);
    if (isDead) {
      await this.release(persisted.id);
      if (previous?.bridge !== bridge) {
        await bridge?.close();
      }
    } else {
      this.#managed.set(persisted.id, {
        scope: scope(
          persisted,
          nativeId,
          persisted.model,
          saved.profileId,
          saved.restriction === "leader",
        ),
        bridge,
        modelOverride: persisted.modelOverride ?? null,
        capabilities: parseBloodCapabilities(attached.capabilities),
      });
    }

    return attached;
  }
  async queryCommands(options: {
    readonly sessionId?: string | null | undefined;
    readonly runtimeId: string;
    readonly cwd: string;
  }): Promise<
    | {
        readonly commands: readonly CommandEntry[];
        readonly live: boolean;
        readonly observedAt: string;
      }
    | undefined
  > {
    const program = this.program();
    const nativeId =
      options.sessionId !== undefined && options.sessionId !== null
        ? (this.records.get(options.sessionId)?.nativeId ?? null)
        : null;
    const raw: unknown = await program.requestBlood("session.commands", {
      ...(nativeId === null ? {} : { sessionId: nativeId }),
      machineId: "local",
      runtimeId: options.runtimeId,
      cwd: options.cwd,
    });
    if (!isPlainRecord(raw) || this.program() !== program) {
      return undefined;
    }
    const commands = parseBloodCommands(raw.commands);
    if (!commands) {
      return undefined;
    }
    return {
      commands,
      observedAt: new Date(
        readNum(raw, "observedAt") ?? Date.now(),
      ).toISOString(),
      live: readBool(raw, "live") === true,
    };
  }

  /** Ask Blood `session_plan_recovery` to classify live reattach, replay gap, run resumption, or log-only interrupted state. */
  async planRecovery(
    record: SessionRecord,
    options?: {
      readonly runtimeSupportsResume?: boolean | undefined;
      readonly persistedRemoteSeq?: number | null | undefined;
    },
  ): Promise<BloodRecoveryPlan> {
    const program = this.program();
    const persisted = this.records.get(record.id);
    const saved = this.records.readPersistedContext(record.id).sources?.launch;
    const supportsResume =
      options?.runtimeSupportsResume ?? saved?.supportsResume === true;
    const nativeId = record.nativeId;
    const remoteSeq =
      options?.persistedRemoteSeq !== undefined
        ? options.persistedRemoteSeq
        : (record.remoteSeq ?? persisted?.remoteSeq ?? null);
    const raw: unknown = await program.requestBlood("session.planRecovery", {
      ...(nativeId === null ? {} : { nativeId }),
      ...(remoteSeq === null ? {} : { persistedRemoteSeq: remoteSeq }),
      runtimeSupportsResume: supportsResume,
    });
    return parseBloodRecoveryPlan(raw);
  }
}

/**
 * Host-side machine and active-session resource monitoring service.
 *
 * - Primary machine: runs a low-frequency `MachinePresenceResourceSampler` on a non-blocking
 *   periodic timer (disabled when `timer: false` in tests) so `machines.list` carries fresh CPU,
 *   memory, and disk readings without high-frequency churn.
 * - On-demand `sampleMachine(machineId)` (`machines.resources` op):
 *   * Primary machine: prefers live `LocalDaemon` broker(s) via `machine.resources`, merges any
 *     direct in-process sessions, and falls back to local `SessionResourceMonitor` when no
 *     broker is connected.
 *   * SSH machine: delegates to the remote daemon's `machine.resources` RPC when connected and
 *     advertised in `hello.capabilities`, gracefully degrading to `sessionsSupported: false`
 *     for offline hosts or older remote daemons without ever failing or disturbing running work.
 *   * Enriches every session entry with host-side agent, task, and conversation labels from SQLite.
 */
import type {
  MachineResourcesResult,
  MachineResourcesView,
  MachineSessionResourceView,
} from "@yuki/client-contracts";
import {
  MachinePresenceResourceSampler,
  MAX_SESSION_RESOURCE_ROWS,
  resourcesMeaningfullyChanged,
  SessionResourceMonitor,
  type MonitoredSessionInput,
  type RemoteMachineResourceSnapshot,
  type RemoteSessionResourceEntry,
} from "@yuki/remote/monitor";
import type { LocalDaemon } from "./local-daemon";
import type { Sessions } from "./sessions";
import type { SshHosts } from "./ssh/hosts";
import type { Store } from "./store";

const DEFAULT_PRIMARY_POLL_MS = 15_000;
const REMOTE_RESOURCES_TIMEOUT_MS = 8_000;

export interface MachineResourceServiceDeps {
  readonly primaryId: string;
  readonly store: Store;
  readonly ssh: SshHosts;
  readonly sessions: Sessions;
  readonly localDaemon?: LocalDaemon | undefined;
  readonly diskPath: string;
  readonly timer?: boolean | undefined;
  readonly pollMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly sampler?: MachinePresenceResourceSampler | undefined;
  readonly onPrimaryChanged?: (() => void) | undefined;
}

interface SessionMetadata {
  readonly agentId: string;
  readonly agentName: string | null;
  readonly taskId: string | null;
  readonly taskNumber: number | null;
  readonly taskTitle: string | null;
  readonly conversationId: string | null;
  readonly conversationTitle: string | null;
}

function compareSessions(
  a: MachineSessionResourceView,
  b: MachineSessionResourceView,
): number {
  if (a.running !== b.running) return a.running ? -1 : 1;
  const memDiff = (b.memoryBytes ?? -1) - (a.memoryBytes ?? -1);
  if (memDiff !== 0) return memDiff;
  const cpuDiff = (b.cpuCores ?? -1) - (a.cpuCores ?? -1);
  if (cpuDiff !== 0) return cpuDiff;
  return b.startedAt - a.startedAt;
}

export class MachineResourceService {
  readonly #primaryId: string;
  readonly #store: Store;
  readonly #ssh: SshHosts;
  readonly #sessions: Sessions;
  readonly #localDaemon: LocalDaemon | undefined;
  readonly #now: () => number;
  readonly #sampler: MachinePresenceResourceSampler;
  readonly #directMonitor: SessionResourceMonitor;
  readonly #onPrimaryChanged: (() => void) | undefined;
  #latestPrimary: MachineResourcesView | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(deps: MachineResourceServiceDeps) {
    this.#primaryId = deps.primaryId;
    this.#store = deps.store;
    this.#ssh = deps.ssh;
    this.#sessions = deps.sessions;
    this.#localDaemon = deps.localDaemon;
    this.#now = deps.now ?? (() => Date.now());
    this.#onPrimaryChanged = deps.onPrimaryChanged;
    this.#sampler =
      deps.sampler ??
      new MachinePresenceResourceSampler({
        diskPath: deps.diskPath,
        now: this.#now,
      });
    this.#directMonitor = new SessionResourceMonitor({
      sampler: this.#sampler,
      listSessions: () => this.#directLocalSessions(),
      now: this.#now,
    });

    // Seed CPU baseline and kick off background memory/disk warm-up when periodic polling is enabled.
    if (deps.timer !== false) {
      this.#latestPrimary = this.#sampler.read();
      void this.#sampler
        .warm()
        .then((warmed) => {
          if (resourcesMeaningfullyChanged(this.#latestPrimary, warmed)) {
            this.#latestPrimary = warmed;
            this.#onPrimaryChanged?.();
          }
        })
        .catch(() => undefined);

      const intervalMs = deps.pollMs ?? DEFAULT_PRIMARY_POLL_MS;
      this.#timer = setInterval(() => {
        const next = this.#sampler.read();
        if (resourcesMeaningfullyChanged(this.#latestPrimary, next)) {
          this.#latestPrimary = next;
          this.#onPrimaryChanged?.();
        }
      }, intervalMs);
      this.#timer.unref?.();
    }
  }

  /** Latest low-frequency snapshot for the primary machine (`machines.list`). */
  latestPrimary(): MachineResourcesView | undefined {
    return this.#latestPrimary;
  }

  stop(): void {
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }

  /** On-demand machine + active-session resource snapshot for primary or SSH machines. */
  async sampleMachine(machineId: string): Promise<MachineResourcesResult> {
    if (machineId === this.#primaryId) {
      return await this.#samplePrimary();
    }
    return await this.#sampleSsh(machineId);
  }

  async #samplePrimary(): Promise<MachineResourcesResult> {
    const brokerPrograms = this.#localDaemon?.allPrograms() ?? [];
    const supportingBrokers = brokerPrograms.filter((program) =>
      program.hello.capabilities.includes("machine.resources"),
    );

    if (supportingBrokers.length > 0) {
      const replies = await Promise.all(
        supportingBrokers.map((program) =>
          program
            .request("machine.resources", {}, REMOTE_RESOURCES_TIMEOUT_MS)
            .catch(() => null),
        ),
      );
      const valid = replies.filter(
        (reply): reply is RemoteMachineResourceSnapshot => reply !== null,
      );
      if (valid.length > 0) {
        const primarySnapshot = valid[0]!;
        this.#latestPrimary = primarySnapshot.machine;
        const warnings = new Set<string>();
        const merged = new Map<string, RemoteSessionResourceEntry>();
        let totalLiveSessions = 0;
        let truncated = false;
        for (const snapshot of valid) {
          for (const warning of snapshot.warnings) warnings.add(warning);
          totalLiveSessions += snapshot.totalLiveSessions;
          if (snapshot.sessionsTruncated) truncated = true;
          for (const entry of snapshot.sessions) {
            if (!merged.has(entry.sessionId)) {
              merged.set(entry.sessionId, entry);
            }
          }
        }
        // Include any direct in-process local sessions not hosted inside the broker.
        const brokerHostIds = new Set(
          [...merged.values()].map((entry) => entry.hostId),
        );
        const directOnly = this.#directLocalSessions().filter(
          (item) => !brokerHostIds.has(item.hostId),
        );
        if (directOnly.length > 0) {
          const direct = await this.#directMonitor.sample();
          for (const entry of direct.sessions) {
            if (
              !brokerHostIds.has(entry.hostId) &&
              !merged.has(entry.sessionId)
            ) {
              merged.set(entry.sessionId, entry);
              totalLiveSessions += 1;
            }
          }
        }
        const enriched = [...merged.values()]
          .map((entry) => this.#enrichSession(entry))
          .sort(compareSessions);
        const sessionsTruncated =
          truncated || enriched.length > MAX_SESSION_RESOURCE_ROWS;
        return {
          machineId: this.#primaryId,
          sampledAt: primarySnapshot.sampledAt,
          platform: primarySnapshot.platform,
          machine: primarySnapshot.machine,
          sessionsSupported: true,
          sessions: enriched.slice(0, MAX_SESSION_RESOURCE_ROWS),
          sessionsTruncated,
          totalLiveSessions,
          warnings: [...warnings],
        };
      }
    }

    const direct = await this.#directMonitor.sample();
    this.#latestPrimary = direct.machine;
    const enriched = direct.sessions
      .map((entry) => this.#enrichSession(entry))
      .sort(compareSessions);
    return {
      machineId: this.#primaryId,
      sampledAt: direct.sampledAt,
      platform: direct.platform,
      machine: direct.machine,
      sessionsSupported: true,
      sessions: enriched,
      sessionsTruncated: direct.sessionsTruncated,
      totalLiveSessions: direct.totalLiveSessions,
      warnings: direct.warnings,
    };
  }

  async #sampleSsh(machineId: string): Promise<MachineResourcesResult> {
    this.#ssh.requireMachine(machineId);
    const program = this.#ssh.program(machineId);
    if (program === null) {
      return {
        machineId,
        sampledAt: this.#now(),
        platform: null,
        machine: null,
        sessionsSupported: false,
        sessions: [],
        sessionsTruncated: false,
        totalLiveSessions: 0,
        warnings: ["machine_offline"],
      };
    }
    if (!program.hello.capabilities.includes("machine.resources")) {
      return {
        machineId,
        sampledAt: this.#now(),
        platform: program.hello.platform,
        machine: this.#ssh.cachedResources(machineId) ?? null,
        sessionsSupported: false,
        sessions: [],
        sessionsTruncated: false,
        totalLiveSessions: 0,
        warnings: ["remote_unsupported"],
      };
    }
    try {
      const snapshot = await program.request(
        "machine.resources",
        {},
        REMOTE_RESOURCES_TIMEOUT_MS,
      );
      this.#ssh.updateResources(machineId, snapshot.machine);
      const enriched = snapshot.sessions
        .map((entry) => this.#enrichSession(entry))
        .sort(compareSessions);
      return {
        machineId,
        sampledAt: snapshot.sampledAt,
        platform: snapshot.platform,
        machine: snapshot.machine,
        sessionsSupported: true,
        sessions: enriched,
        sessionsTruncated: snapshot.sessionsTruncated,
        totalLiveSessions: snapshot.totalLiveSessions,
        warnings: snapshot.warnings,
      };
    } catch {
      return {
        machineId,
        sampledAt: this.#now(),
        platform: program.hello.platform,
        machine: this.#ssh.cachedResources(machineId) ?? null,
        sessionsSupported: false,
        sessions: [],
        sessionsTruncated: false,
        totalLiveSessions: 0,
        warnings: ["probe_failed"],
      };
    }
  }

  #directLocalSessions(): readonly MonitoredSessionInput[] {
    return this.#sessions.liveLocalSessionInputs(this.#primaryId);
  }

  #enrichSession(
    entry: RemoteSessionResourceEntry,
  ): MachineSessionResourceView {
    const meta = this.#metadataOf(entry.hostId);
    return {
      sessionId: entry.sessionId,
      runtimeId: entry.runtimeId,
      ...(meta === undefined
        ? {}
        : {
            agentId: meta.agentId,
            agentName: meta.agentName,
            taskId: meta.taskId,
            taskNumber: meta.taskNumber,
            taskTitle: meta.taskTitle,
            conversationId: meta.taskId === null ? meta.conversationId : null,
            conversationTitle:
              meta.taskId === null ? meta.conversationTitle : null,
          }),
      cwd: entry.cwd,
      running: entry.running,
      startedAt: entry.startedAt,
      memoryBytes: entry.memoryBytes,
      cpuCores: entry.cpuCores,
      cpuPercentOfMachine: entry.cpuPercentOfMachine,
      processCount: entry.processCount,
      memoryKind: entry.memoryKind,
      quality: entry.quality,
      ...(entry.shared === true ? { shared: true } : {}),
    };
  }

  #metadataOf(hostId: string | null | undefined): SessionMetadata | undefined {
    if (hostId === null || hostId === undefined || hostId === "") {
      return undefined;
    }
    const row = this.#store.get<{
      agent_id: string;
      agent_name: string | null;
      task_id: string | null;
      task_number: number | null;
      task_title: string | null;
      conversation_id: string | null;
      conversation_title: string | null;
    }>(
      `SELECT s.agent_id,
              a.name AS agent_name,
              COALESCE(c.task_id, c.workspace_task_id, s.task_id) AS task_id,
              t.number AS task_number,
              t.title AS task_title,
              COALESCE(
                CASE
                  WHEN c.id IS NOT NULL AND c.workspace_task_id IS NULL THEN c.id
                  ELSE NULL
                END,
                (
                  SELECT p.conversation_id FROM participant p
                    JOIN conversation own ON own.id = p.conversation_id
                   WHERE p.session_id = s.id
                     AND own.scope != 'task'
                     AND own.workspace_task_id IS NULL
                     AND own.deleted_at IS NULL
                   ORDER BY own.main DESC, own.archived, own.created_at LIMIT 1
                )
              ) AS conversation_id,
              COALESCE(
                CASE
                  WHEN c.id IS NOT NULL AND c.workspace_task_id IS NULL THEN c.name
                  ELSE NULL
                END,
                (
                  SELECT own.name FROM participant p
                    JOIN conversation own ON own.id = p.conversation_id
                   WHERE p.session_id = s.id
                     AND own.scope != 'task'
                     AND own.workspace_task_id IS NULL
                     AND own.deleted_at IS NULL
                   ORDER BY own.main DESC, own.archived, own.created_at LIMIT 1
                )
              ) AS conversation_title
         FROM session s
         LEFT JOIN agent a ON a.id = s.agent_id
         LEFT JOIN conversation c ON c.id = s.conversation_id AND c.deleted_at IS NULL
         LEFT JOIN task t ON t.id = COALESCE(c.task_id, c.workspace_task_id, s.task_id)
        WHERE s.id = ?`,
      hostId,
    );
    if (row === undefined) return undefined;
    return {
      agentId: row.agent_id,
      agentName: row.agent_name,
      taskId: row.task_id,
      taskNumber: row.task_number === null ? null : Number(row.task_number),
      taskTitle: row.task_title,
      conversationId: row.conversation_id,
      conversationTitle: row.conversation_title,
    };
  }
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function isValidMachineResources(
  value: unknown,
): value is MachineResourcesView {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (!isFiniteNonNegative(record.sampledAt)) return false;
  const cpu = record.cpu as Record<string, unknown> | undefined;
  const memory = record.memory as Record<string, unknown> | undefined;
  if (
    typeof cpu !== "object" ||
    cpu === null ||
    !isFiniteNonNegative(cpu.logicalCores) ||
    cpu.logicalCores < 1
  ) {
    return false;
  }
  if (
    typeof memory !== "object" ||
    memory === null ||
    !isFiniteNonNegative(memory.usedBytes) ||
    !isFiniteNonNegative(memory.totalBytes) ||
    memory.totalBytes <= 0 ||
    !isFiniteNonNegative(memory.availableBytes) ||
    !isFiniteNonNegative(memory.usedPercent)
  ) {
    return false;
  }
  if (record.disk !== undefined && record.disk !== null) {
    const disk = record.disk as Record<string, unknown>;
    if (
      typeof disk !== "object" ||
      !isFiniteNonNegative(disk.freeBytes) ||
      !isFiniteNonNegative(disk.totalBytes) ||
      disk.totalBytes <= 0 ||
      !isFiniteNonNegative(disk.usedPercent)
    ) {
      return false;
    }
  }
  return true;
}

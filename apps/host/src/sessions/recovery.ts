import type { ChatAsk } from "@yuki/client-contracts";
import type { SessionConnections } from "./connections";
import type { SessionRecord } from "./store";
import type { AgentSnapshot } from "../agents";
import type { RemoteRuntimes } from "../ssh/runtimes";
import { Unavailable, type Live, type RunOutcome } from "./live";
import { type ResumeOptions, resumeStream } from "./rejoin";

type Attachment =
  | { live: Live; outcome: Promise<RunOutcome> | null }
  | { gone: true; why: string };

export class SessionRecovery {
  readonly #connections: SessionConnections;
  readonly #state;

  constructor(connections: SessionConnections) {
    this.#connections = connections;
    this.#state = connections.state;
  }

  /**
   * Take up a task session on a daemon-hosted machine after host restart.
   */
  async resumeTask(
    record: SessionRecord,
    agent: AgentSnapshot,
    runId: string,
    onAsk?: (ask: ChatAsk | null) => void,
  ): Promise<Attachment | { outcome: Promise<RunOutcome> | null }> {
    const useBlood =
      this.#state.blood.ready &&
      (this.#state.options.isBloodSession !== undefined
        ? this.#state.options.isBloodSession(record, agent)
        : Boolean(await this.#state.options.bloodLaunch?.(record, agent)));
    if (useBlood) {
      return this.#state.blood.resume(record, runId, onAsk);
    }
    const result = await this.#attach(record, agent, {
      taskRunId: runId,
      observe: false,
    });
    return result;
  }

  /**
   * Take up an ordinary chat session on a daemon-hosted machine after host restart.
   */
  async resumeChat(
    record: SessionRecord,
    agent: AgentSnapshot,
    onAsk?: (ask: ChatAsk | null) => void,
  ): Promise<Attachment | { outcome: Promise<RunOutcome> | null }> {
    const useBlood =
      this.#state.blood.ready &&
      (this.#state.options.isBloodSession !== undefined
        ? this.#state.options.isBloodSession(record, agent)
        : Boolean(await this.#state.options.bloodLaunch?.(record, agent)));
    if (useBlood) {
      return this.#state.blood.resume(record, null, onAsk);
    }
    const result = await this.#attach(record, agent, {
      taskRunId: null,
      observe: false,
    });
    return result;
  }

  /** Restore only processes this host still owns. Active runs and chats have their own
   * reader. Merely observing a child must not create a turn, run or message. */
  async rejoinBackground(machineId: string): Promise<void> {
    const sshId = this.#connections.runtimes.machineNamed(machineId);
    const targets: readonly RemoteRuntimes[] =
      sshId !== null
        ? [this.#state.options.remote(sshId)]
        : (this.#state.options.localDaemon?.allRuntimes() ?? []);
    for (const remote of targets) {
      await this.#rejoinBackgroundOn(machineId, remote);
    }
  }

  async #rejoinBackgroundOn(
    machineId: string,
    remote: RemoteRuntimes,
  ): Promise<void> {
    const program = remote.joined;
    if (program === null) {
      return;
    }
    const entries = await remote.sessionsOf();
    for (const entry of entries) {
      if (this.#state.lifecycle.stopping || remote.joined !== program) {
        return;
      }
      if (
        !entry.live ||
        entry.nativeWork !== true ||
        !entry.hostId ||
        this.#state.live.has(entry.hostId) ||
        this.#state.lifecycle.pending(entry.hostId)
      ) {
        continue;
      }
      const record = this.#state.get(entry.hostId);
      if (
        !record ||
        record.retired ||
        record.purpose !== "chat" ||
        record.nativeId !== entry.sessionId ||
        record.runtime !== entry.runtimeId ||
        this.#state.records.hasActivePersistedTurn(record)
      ) {
        continue;
      }
      const agent = this.#state.options.agentOf(record.agentId);
      const agentMachine = agent?.machineId ?? this.#state.options.primary.id;
      if (
        !agent ||
        agentMachine !== machineId ||
        agent.runtime !== record.runtime ||
        entry.restricted !== this.#state.isLeader(record) ||
        record.cwd !== entry.cwd
      ) {
        continue;
      }
      const opening = this.#observe(record, agent);
      void this.#state.monitor(opening, "[sessions] rejoining background work");
    }
  }

  async #observe(record: SessionRecord, agent: AgentSnapshot): Promise<void> {
    const result = await this.#attach(record, agent, { observe: true });
    if ("gone" in result) {
      throw new Unavailable(result.why);
    }
  }

  async #attach(
    record: SessionRecord,
    agent: AgentSnapshot,
    options?: {
      readonly taskRunId?: string | null | undefined;
      readonly observe?: boolean | undefined;
    },
  ): Promise<Attachment> {
    const result = await this.#state.lifecycle.rejoin(
      record,
      async (signal) => {
        const acquired = await this.#state.tools.acquire(record, signal);
        let attached = false;
        try {
          signal.throwIfAborted();
          const taken = await this.#rejoin(record, agent, signal, {
            tools: acquired.tools,
            browserServer: acquired.browserServer,
            taskRunId: options?.taskRunId,
            observing: options?.observe === true,
          });
          attached = !("gone" in taken);
          return taken;
        } finally {
          acquired.detach();
          if (!attached) {
            await acquired.tools?.close();
          }
        }
      },
    );
    return result;
  }

  async #rejoin(
    record: SessionRecord,
    agent: AgentSnapshot,
    signal: AbortSignal,
    options: ResumeOptions,
  ): Promise<Attachment> {
    const sshId = this.#connections.runtimes.machineNamed(agent.machineId);
    if (
      sshId === null &&
      this.#state.options.localDaemon !== undefined &&
      !this.#state.options.localDaemon.connected &&
      !(await this.#state.options.localDaemon.tryConnectExisting())
    ) {
      return {
        gone: true,
        why: "the local session broker is no longer running",
      };
    }
    signal.throwIfAborted();
    const remote = this.#connections.runtimes.daemonFor(
      agent.machineId,
      record.nativeId,
    );
    if (remote === null || record.nativeId === null) {
      return { gone: true, why: "the session is not on a daemon machine" };
    }

    const taken = await resumeStream(
      record,
      remote,
      {
        records: this.#state.records,
        mcp: this.#state.tools.mcp,
        closing: () => signal.aborted,
        isLeader: () => this.#state.isLeader(record),
        bugReview: () => this.#state.tools.bugReview(record),
        reconcile: async (session) => {
          await this.#connections.accounting.reconcile(
            record,
            options.taskRunId ?? null,
            remote,
            session,
          );
        },
        stopped: () => {
          this.#connections.children.settlePersisted(
            record.id,
            "stopped",
            "all",
          );
        },
      },
      options,
    );
    if ("gone" in taken) {
      return taken;
    }
    // Shutdown or a replacement may have won while the usage ledger was reconciled.
    if (
      signal.aborted ||
      this.#state.get(record.id)?.nativeId !== record.nativeId
    ) {
      return { gone: true, why: "the owner of the session changed" };
    }
    const live = this.#connections.makeLive(record, remote, taken.start);
    this.#state.lifecycle.register(live, signal);
    if (taken.closed === undefined) {
      void this.#connections.accounting.captureNativeFile(live);
    }
    // The replay was at the taking up: what the turn said is in the transcript. The session is
    // over there, and says so here as one ended under a host does.
    if (taken.closed !== undefined) {
      live.closed(taken.closed);
    }
    return { live, outcome: live.rejoined };
  }

  /**
   * Let go of every session of an SSH machine that is open, as the host stops (`Live.detach`):
   * nothing is asked of the machine, the turns go on there, and whoever waited for one is let on
   * his own. A task's run that worked in one knows better than to take that for its end.
   */
  detachRemote(options?: { deferToolClose?: boolean }): () => void {
    this.#state.blood.detachProgram({ hostStopping: true });
    return this.#state.lifecycle.detachRemote(options);
  }
}

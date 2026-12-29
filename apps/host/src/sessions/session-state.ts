import { type Store, messageOf } from "@yuki/host-core/store";
import type {
  SessionHost,
  SessionTitles,
  SessionServices,
} from "./session-host";
import { SessionLifecycle } from "./lifecycle";
import { SessionViews } from "./views";
import { NativeChildWrites } from "./native-child-store";
import { SessionToolServers } from "./tool-servers";
import { SessionStore, type SessionRecord } from "./store";
import { BloodSessionClient } from "./blood-engine";
import { PriceCatalog } from "../usage/pricing";
import type { SessionMcp } from "@yuki/machine-library/mcp/session";

import { cleanSessionTitle } from "../conversations/naming";

export class SessionState {
  readonly store: Store;
  readonly options: SessionHost;

  readonly lifecycle: SessionLifecycle;

  readonly views: SessionViews;

  readonly childWrites: NativeChildWrites;

  readonly tools: SessionToolServers;

  readonly records: SessionStore;

  readonly blood: BloodSessionClient;

  readonly now: () => number;

  // Bound by the product once the conversation store is ready. Shared
  // contexts (including chatless requests) carry their own project id.
  #leader: (record: SessionRecord) => boolean = () => false;

  titles: SessionTitles | undefined;

  #services: Partial<SessionServices>;

  get live(): SessionLifecycle["active"] {
    return this.lifecycle.active;
  }

  constructor(store: Store, options: SessionHost) {
    this.store = store;
    this.options = options;
    this.lifecycle = new SessionLifecycle({
      changed: (id): void => {
        this.views.push(id);
      },
      pushChildren: (id): void => {
        this.views.pushChildStreams(id);
      },
      flush: (live): void => {
        this.childWrites.flush(live);
      },
      warn: options.warn,
      drain: (): void => {
        this.options.localDaemon?.triggerDrain();
      },
    });
    this.tools = new SessionToolServers(
      store,
      () => this.#services,
      (record) => this.isLeader(record),
      options.warn,
    );
    this.now = options.now ?? Date.now;
    this.#services = options;
    this.records = new SessionStore(
      store,
      this.now,
      options.pricing ?? new PriceCatalog(),
      (record) => this.#services.onUsage?.(record),
    );
    this.blood = new BloodSessionClient({
      records: this.records,
      acquireTaskBridge: this.tools.acquireTaskBridge.bind(this.tools),
      onCommitted: (sessionId): void => {
        this.views.push(sessionId);
      },
      onStateChange: (sessionId): void => {
        this.views.push(sessionId);
      },
      warn: options.warn,
    });
    const syncBloodProgram = (): void => {
      const program = options.localDaemon?.program;
      if (program !== null && program !== undefined) {
        this.blood.attachProgram(program);
      } else {
        this.blood.detachProgram();
      }
    };
    syncBloodProgram();
    options.localDaemon?.onChange(syncBloodProgram);
    this.views = new SessionViews(
      options.wire,
      store,
      this.records,
      this.live,
      options.agentOf,
      this.now,
      (sessionId) => this.blood.isRunning(sessionId),
    );
    this.childWrites = new NativeChildWrites(
      store,
      this.records,
      this.live,
      options.warn,
    );
  }

  useLeaderPolicy(resolve: (record: SessionRecord) => boolean): void {
    this.#leader = resolve;
  }

  isLeader(record: SessionRecord): boolean {
    return this.#leader(record);
  }

  useChatTitles(titles: SessionTitles): void {
    this.titles = titles;
  }

  /** Install the product's providers before any work is recovered and release them together. */
  connectProduct(services: SessionServices): () => void {
    const previous = this.#services;
    this.#services = services;
    return () => {
      if (this.#services === services) {
        this.#services = previous;
      }
    };
  }

  /**
   * The catalog a session is opened with, beside the task tools. Set once the router is
   * listening; until then a session is opened with the task tools alone.
   */
  useMcp(mcp: SessionMcp): void {
    this.tools.mcp = mcp;
  }

  /**
   * The host is starting: every session a conversation's member points at is shown, for clients
   * that follow one.
   *
   * A naming turn is over when its host is. One that was under way when the host stopped is left
   * unretired in the row (nobody was there to end it): it is retired here, and shown by nobody.
   */
  showAll(): void {
    for (const record of this.records.restore()) {
      this.views.show(record);
    }
  }

  get(id: string): SessionRecord | undefined {
    return this.records.get(id);
  }

  /**
   * Every instance of an agent's context in a project that is not retired: one for each
   * directory a turn of the agent started in there.
   */
  instancesOf(projectId: string, agentId: string): SessionRecord[] {
    return this.records.instancesOf(projectId, agentId);
  }

  /** The current project context for background collaboration, if any. */
  contextOf(projectId: string, agentId: string): SessionRecord | undefined {
    return this.records.contextOf(projectId, agentId);
  }

  /** The sessions open now that are instances of an agent's context in a project. */
  openOf(projectId: string, agentId: string): string[] {
    const ids = new Set<string>();
    for (const one of this.live.values()) {
      if (
        one.record.projectId === projectId &&
        one.record.agentId === agentId
      ) {
        ids.add(one.record.id);
      }
    }
    for (const managed of this.blood.drivers.list()) {
      if (managed.projectId === projectId && managed.agentId === agentId) {
        ids.add(managed.sessionId);
      }
    }
    return [...ids];
  }

  /**
   * Let go of what is open for a session, if anything is: its process ends and the runtime's
   * conversation stays where the runtime keeps it, to be taken up by the next turn there.
   */
  async letGo(recordId: string): Promise<void> {
    this.lifecycle.cancelWhere((record) => record.id === recordId);
    await this.blood.releaseTaskSession(recordId);
    const live = this.live.get(recordId);
    if (live !== undefined) {
      await this.lifecycle.release(live);
    }
    if (this.blood.ready && this.blood.drivers.has(recordId)) {
      try {
        await this.blood.dispose({ id: recordId });
      } catch {
        // Best-effort cleanup when broker disconnected or session already gone.
      }
    }
  }

  chatOf(record: SessionRecord): string | null {
    return this.tools.chatOf(record);
  }

  requestOf(record: SessionRecord): string | null {
    return this.tools.requestOf(record);
  }

  /** Stop the turn of this session, when one is under way. */
  async stop(recordId: string): Promise<void> {
    if (this.blood.isStarting(recordId)) {
      this.blood.markStopRequested(recordId);
    }
    const record = this.records.get(recordId);
    if (
      record !== undefined &&
      this.blood.ready &&
      this.blood.drivers.has(recordId)
    ) {
      await this.blood.cancel(record);
      return;
    }
    await this.live.get(recordId)?.abort();
  }

  async monitor(
    work: Promise<unknown> | undefined,
    label: string,
  ): Promise<void> {
    try {
      await work;
    } catch (error) {
      this.options.warn(`${label}: ${messageOf(error)}`);
    }
  }

  hide(sessionId: string): void {
    void this.monitor(
      this.blood.releaseTaskSession(sessionId),
      "[sessions] task bridge release failed",
    );
    this.childWrites.forget(sessionId);
    this.views.hide(sessionId);
  }

  readonly onTitle = (record: SessionRecord, raw: string): void => {
    if (record.taskId === null) {
      this.titles?.fromSession(record, raw);
      return;
    }
    // A resumed session can echo the label older hosts supplied.
    if (
      raw.startsWith("#") &&
      raw ===
        this.store.value(
          "SELECT name FROM conversation WHERE id = ?",
          record.conversationId,
        )
    ) {
      return;
    }
    const title = cleanSessionTitle(raw);
    if (title === undefined || title === "") {
      return;
    }
    this.setTaskSessionTitle(record, title, "session");
  };

  /** Claim the one paid attempt for an unnamed executor session, even across continuations. */
  claimTaskTitle(id: string, runId: string): boolean {
    return this.records.claimTaskTitle(id, runId);
  }

  setTaskSessionTitle(
    record: SessionRecord,
    title: string,
    source: "session" | "model",
  ): void {
    const changes = this.records.setTaskSessionTitle(record, title, source);
    if (changes) {
      this.options.wire.push(`tasks.${record.taskId}`);
    }
  }
}

import { randomUUID } from "node:crypto";
import {
  createSubagents,
  formatReport,
  type Subagent,
  type Subagents,
  type SubagentReport,
} from "@botiverse/oar/agents";
import type { Runtime } from "@botiverse/oar";
import type { ChildView } from "@yuki/client-contracts";
import { Refusal } from "@yuki/host-core/wire";

interface Child {
  id: string;
  task: string;
  runtime: string;
  crew?: Subagents;
  agent?: Subagent;
  report?: SubagentReport;
  persistedReport?: ChildView["report"];
  persistedState?: ChildView["state"];
  shared?: number;
}

/** Maximum concurrent subagents per parent session. */
const MAX_SUBAGENTS = 2;
/** Character cap for a subagent report stored in session state. */
const MAX_REPORT_CHARS = 64_000;
/** Character cap for a user follow-up message sent to a subagent. */
const MAX_FOLLOW_UP_CHARS = 64_000;

/** One OAR owner per slot so a closed child and its stream can be released immediately. */
export class Children {
  readonly #slots = new Map<string, Child>();
  readonly #changed: () => void;
  readonly #onPersist: ((views: readonly ChildView[]) => void) | undefined;
  #closed = false;
  constructor(
    changed: () => void,
    options?: {
      readonly persisted?: readonly ChildView[];
      readonly onPersist?: (views: readonly ChildView[]) => void;
    },
  ) {
    this.#changed = changed;
    this.#onPersist = options?.onPersist;
    for (const item of options?.persisted ?? []) {
      this.#slots.set(item.id, {
        id: item.id,
        task: item.task,
        runtime: item.runtime,
        persistedState: item.state === "running" ? "idle" : item.state,
        ...(item.report ? { persistedReport: item.report } : {}),
      });
    }
  }
  get busy(): boolean {
    return [...this.#slots.values()].some(
      (child) =>
        child.crew !== undefined &&
        (!child.agent || child.agent.info().state === "running"),
    );
  }
  view(): ChildView[] {
    return [...this.#slots.values()].map((child) => {
      const report = child.report;
      const persisted = child.persistedReport;
      return {
        id: child.id,
        runtime: child.runtime,
        task: child.task,
        state:
          child.agent?.info().state ??
          child.persistedState ??
          (child.crew ? "opening" : "idle"),
        ...(report
          ? {
              report: {
                turn: report.turn,
                text: report.text,
                outcome: report.outcome.kind,
                shared: child.shared === report.turn,
              },
            }
          : persisted
            ? { report: persisted }
            : {}),
      };
    });
  }
  #notify(): void {
    this.#onPersist?.(this.view());
    if (!this.#closed) {
      this.#changed();
    }
  }
  async spawn(
    runtime: Runtime,
    cwd: string,
    model: string | null,
    task: string,
    options?: {
      readonly forHostId?: (childId: string) => Runtime;
    },
  ): Promise<`${string}-${string}-${string}-${string}-${string}`> {
    if (this.#closed) {
      throw new Refusal("session_closed", "Session closed");
    }
    if (this.#slots.size >= MAX_SUBAGENTS) {
      throw new Refusal(
        "child_limit",
        `Close one of the ${MAX_SUBAGENTS} subagents first`,
      );
    }
    const id = randomUUID();
    const effective = options?.forHostId ? options.forHostId(id) : runtime;
    const crew = createSubagents({
      cwd,
      maxRunning: 1,
      maxDepth: 1,
      runtimes: {
        get: (rid) => (rid === effective.id ? effective : undefined),
      },
    });
    const slot: Child = { id, task, runtime: runtime.id, crew };
    this.#slots.set(id, slot);
    crew.onReport((report) => {
      slot.report = {
        ...report,
        text:
          report.text.length > MAX_REPORT_CHARS
            ? `${report.text.slice(0, MAX_REPORT_CHARS)}…`
            : report.text,
      };
      this.#notify();
    });
    crew.onTask(() => {
      this.#notify();
    });
    this.#notify();
    try {
      const result = await crew.spawn({
        runtime: runtime.id,
        task,
        ...(model !== null && model !== "" ? { model } : {}),
      });
      if (result.kind === "refused") {
        throw new Refusal(result.code, result.reason);
      }
      if (this.#closed) {
        throw new Refusal("session_closed", "Session closed");
      }
      slot.agent = result.agent;
      this.#notify();
      return id;
    } catch (error) {
      this.#slots.delete(id);
      await crew.close().catch(() => undefined);
      this.#notify();
      throw error;
    }
  }
  async control(
    id: string,
    action: string,
    text: string | undefined,
    turn: number | undefined,
    share: (report: string) => Promise<void>,
  ): Promise<void> {
    const child = this.#slots.get(id);
    if (!child || this.#closed) {
      throw new Refusal("unknown_child", "Unknown subagent");
    }
    if (action === "close") {
      await child.agent?.close().catch(() => undefined);
      this.#slots.delete(id);
      await child.crew?.close().catch(() => undefined);
      this.#notify();
      return;
    }
    if (action === "share") {
      const report = child.report;
      const persisted = child.persistedReport;
      if (report) {
        if (report.turn !== turn || child.shared === turn) {
          throw new Refusal(
            "stale_report",
            "Choose the latest unshared report",
          );
        }
        child.shared = turn;
        try {
          await share(formatReport(report));
        } catch (error) {
          if (child.shared === turn) {
            delete child.shared;
          }
          throw error;
        }
        this.#notify();
        return;
      }
      if (persisted && persisted.turn === turn && !persisted.shared) {
        child.persistedReport = { ...persisted, shared: true };
        try {
          await share(persisted.text);
        } catch (error) {
          child.persistedReport = persisted;
          throw error;
        }
        this.#notify();
        return;
      }
      throw new Refusal("stale_report", "Choose the latest unshared report");
    }
    if (!child.agent) {
      throw new Refusal(
        "unknown_child",
        "Subagent is no longer live after restart; close it or spawn a new one",
      );
    }
    switch (action) {
      case "send": {
        if (
          text === undefined ||
          text.trim() === "" ||
          text.length > MAX_FOLLOW_UP_CHARS
        ) {
          throw new Refusal("bad_message", "Enter a follow-up");
        }
        const sent = await child.agent.send(text);
        if (sent.kind === "rejected") {
          throw new Refusal(sent.code, sent.reason);
        }
        break;
      }
      case "stop": {
        const stopped = await child.agent.interrupt();
        if (stopped.kind === "rejected") {
          throw new Refusal(stopped.code, stopped.reason);
        }
        break;
      }
      default:
        throw new Refusal("bad_action", "Unknown subagent action");
    }
    this.#notify();
  }
  /** Stop observing locally during host detach without disposing daemon-hosted subagents. */
  detach(): void {
    this.#closed = true;
    this.#onPersist?.(this.view());
    this.#slots.clear();
  }
  async close(): Promise<void> {
    this.#closed = true;
    const pending = Array.from(this.#slots.values(), (child) =>
      child.crew ? child.crew.close() : Promise.resolve(),
    );
    this.#slots.clear();
    await Promise.allSettled(pending);
  }
}

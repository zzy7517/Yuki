import { randomUUID } from "node:crypto";
import {
  createSubagents,
  formatReport,
  type Subagent,
  type Subagents,
  type SubagentReport,
} from "@botiverse/oar/agents";
import type { Runtime } from "@botiverse/oar";
import type { ChildView } from "@eta/client-contracts";
import { Refusal } from "../wire";

interface Child {
  id: string;
  task: string;
  runtime: string;
  crew: Subagents;
  agent?: Subagent;
  report?: SubagentReport;
  shared?: number;
}

/** One OAR owner per slot so a closed child and its stream can be released immediately. */
export class Children {
  readonly #slots = new Map<string, Child>();
  readonly #changed: () => void;
  #closed = false;
  constructor(changed: () => void) {
    this.#changed = changed;
  }
  get busy(): boolean {
    return [...this.#slots.values()].some(
      (child) => !child.agent || child.agent.info().state === "running",
    );
  }
  view(): ChildView[] {
    return [...this.#slots.values()].map((child) => {
      const report = child.report;
      return {
        id: child.id,
        runtime: child.runtime,
        task: child.task,
        state: child.agent?.info().state ?? "opening",
        ...(report
          ? {
              report: {
                turn: report.turn,
                text: report.text,
                outcome: report.outcome.kind,
                shared: child.shared === report.turn,
              },
            }
          : {}),
      };
    });
  }
  async spawn(
    runtime: Runtime,
    cwd: string,
    model: string | null,
    task: string,
  ): Promise<`${string}-${string}-${string}-${string}-${string}`> {
    if (this.#closed) {
      throw new Refusal("session_closed", "Session closed");
    }
    if (this.#slots.size >= 2) {
      throw new Refusal("child_limit", "Close one of the two subagents first");
    }
    const crew = createSubagents({
      cwd,
      maxRunning: 1,
      maxDepth: 1,
      runtimes: { get: (id) => (id === runtime.id ? runtime : undefined) },
    });
    const id = randomUUID();
    const slot: Child = { id, task, runtime: runtime.id, crew };
    this.#slots.set(id, slot);
    crew.onReport((report) => {
      slot.report = {
        ...report,
        text:
          report.text.length > 64000
            ? report.text.slice(0, 64000) + "…"
            : report.text,
      };
      if (!this.#closed) {
        this.#changed();
      }
    });
    crew.onTask(() => {
      if (!this.#closed) {
        this.#changed();
      }
    });
    this.#changed();
    try {
      const result = await crew.spawn({
        runtime: runtime.id,
        task,
        ...(model ? { model } : {}),
      });
      if (result.kind === "refused") {
        throw new Refusal(result.code, result.reason);
      }
      if (this.#closed) {
        throw new Refusal("session_closed", "Session closed");
      }
      slot.agent = result.agent;
      this.#changed();
      return id;
    } catch (error) {
      this.#slots.delete(id);
      await crew.close().catch(() => undefined);
      if (!this.#closed) {
        this.#changed();
      }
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
    if (!child?.agent || this.#closed) {
      throw new Refusal("unknown_child", "Unknown subagent");
    }
    switch (action) {
      case "send": {
        if (!text?.trim() || text.length > 64000) {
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
      case "close":
        await child.agent.close();
        this.#slots.delete(id);
        await child.crew.close();
        break;
      case "share": {
        const report = child.report;
        if (!report || report.turn !== turn || child.shared === turn) {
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
        break;
      }
      default:
        throw new Refusal("bad_action", "Unknown subagent action");
    }
    if (!this.#closed) {
      this.#changed();
    }
  }
  async close(): Promise<void> {
    this.#closed = true;
    const pending = Array.from(this.#slots.values(), (child) =>
      child.crew.close(),
    );
    this.#slots.clear();
    await Promise.allSettled(pending);
  }
}

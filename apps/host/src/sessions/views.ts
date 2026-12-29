/** Publishes session state for Wire subscribers. Targets survive idle release
 * and resolve the current record and live process on every read. */
import type {
  ContextReading,
  NativeChildDetail,
  NativeChildStep,
  NativeChildView,
  ThinkingLevel,
  ViewCore,
} from "@yuki/client-contracts";
import type { AgentSnapshot } from "../agents";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import { newId, type Store } from "@yuki/host-core/store";
import { publish } from "@yuki/host-core/wire";
import { restored } from "./context";
import type { Live } from "./live";
import { detailFromPersisted } from "./native-children";
import {
  loadNativeChildRecord,
  loadNativeChildViews,
} from "./native-child-store";
import type { SessionRecord, SessionStore } from "./store";

/** Maximum on-demand native subagent wire streams retained per host instance. */
export const MAX_CHILD_STREAMS = 64;

/** Revision token covering every step's `seq` so non-trailing updates are never missed. */
export function childStepsRevision(steps: readonly NativeChildStep[]): string {
  if (steps.length === 0) {
    return "0";
  }
  return `${steps.length}:${steps.map((step) => step.seq).join(",")}`;
}

/** Earlier steps can still change while a parallel tool call is open. */
function splitNativeChildSteps(
  steps: readonly NativeChildStep[],
  live: boolean,
  status: NativeChildView["status"],
): { committed: NativeChildStep[]; tail: NativeChildStep[] } {
  if (!live || status !== "running" || steps.length === 0) {
    return { committed: [...steps], tail: [] };
  }
  const running = steps.findIndex(
    (step) => step.kind === "tool" && step.status === "running",
  );
  const splitAt =
    running >= 0
      ? running
      : steps.at(-1)?.kind === "text"
        ? steps.length - 1
        : steps.length;
  return { committed: steps.slice(0, splitAt), tail: steps.slice(splitAt) };
}

const streamKey = (sessionId: string, childKey: string): string =>
  `${sessionId}\u0000${childKey}`;

export class SessionViews {
  readonly #shown = new Map<
    string,
    { taskId: string | null; off: () => void }
  >();
  readonly #childStreams = new Map<
    string,
    { sessionId: string; target: string; off: () => void }
  >();

  constructor(
    private readonly wire: Wire,
    private readonly store: Store,
    private readonly records: SessionStore,
    private readonly active: ReadonlyMap<string, Live>,
    private readonly agentOf: (id: string) => AgentSnapshot | undefined,
    private readonly now: () => number,
    private readonly isBloodRunning?: (sessionId: string) => boolean,
  ) {}

  show(record: SessionRecord): void {
    const { id, taskId } = record;
    if (this.#shown.has(id)) {
      return;
    }
    const current = (): SessionRecord => this.records.get(id) ?? record;
    const live = (): Live | undefined => this.active.get(id);
    const off = publish(this.wire, `sessions.${id}`, {
      core: () => this.#core(current()),
      transcript: () => this.records.transcript(current()),
      usage: () => this.records.usage(current()),
      model: () => this.#model(current()),
      context: () => this.#context(current()),
      spend: () => this.records.spend(current()),
      rate: () => live()?.rate() ?? null,
      tasks: () => live()?.tasks() ?? [],
      nativeChildren: () =>
        live()?.nativeChildren.view() ?? loadNativeChildViews(this.store, id),
      subagents: () =>
        live()?.children.view() ?? this.records.loadManualChildren(id),
      nativeGoal: () => live()?.nativeGoal() ?? null,
      ledger: () => live()?.ledger() ?? null,
      liveFacts: () => {
        const session = live()?.session;
        if (!session) {
          return null;
        }
        return {
          effort: session.effort().value,
          serviceTier: session.serviceTier().value,
          goals: session.goal !== undefined,
          attribution: session.capabilities.attribution,
          contextBreakdown: session.contextBreakdown !== undefined,
        };
      },
    });
    this.#shown.set(id, { taskId, off });
  }

  sessionsForTask(taskId: string): string[] {
    const ids: string[] = [];
    for (const [id, view] of this.#shown) {
      if (view.taskId === taskId) ids.push(id);
    }
    return ids;
  }

  hide(sessionId: string): void {
    for (const [key, stream] of this.#childStreams) {
      if (stream.sessionId !== sessionId) {
        continue;
      }
      stream.off();
      this.#childStreams.delete(key);
    }
    this.#shown.get(sessionId)?.off();
    this.#shown.delete(sessionId);
  }

  push(sessionId: string): void {
    this.wire.push(`sessions.${sessionId}`);
  }

  pushAllUsage(): void {
    for (const id of this.#shown.keys()) {
      this.push(id);
    }
  }

  #core(record: SessionRecord): ViewCore {
    return (
      this.active.get(record.id)?.core() ?? {
        session: record.id,
        cwd: record.cwd,
        running: this.isBloodRunning?.(record.id) === true,
      }
    );
  }

  /** The model the session runs on, and the thinking level it was asked for. */
  #model(record: SessionRecord): {
    id: string;
    thinkingLevel: ThinkingLevel;
    thinkingAsked: ThinkingLevel | null;
  } {
    const model = this.active.get(record.id)?.model ?? record.model;
    const asked = (this.agentOf(record.agentId)?.thinkingLevel ??
      null) as ThinkingLevel | null;
    return {
      id:
        model === null || model === ""
          ? `${record.runtime}:default`
          : `${record.runtime}:${model}`,
      thinkingLevel: asked ?? "off",
      thinkingAsked: asked,
    };
  }

  /** How full the model's context is (`context.ts`); between runs, and after a restart, the last reading. */
  #context(record: SessionRecord): ContextReading {
    const live = this.active.get(record.id);
    if (live !== undefined) {
      return live.context();
    }
    const saved = restored(
      record.context,
      `${record.runtime}:${record.model ?? "default"}`,
      this.now(),
    );
    return {
      session: record.id,
      source: "oar",
      ...saved,
      runId: null,
      observation: "last-observed",
    };
  }

  /** Allocate the stream only for an existing child. Subsequent projections
   * use its target directly so background updates do not change LRU order. */
  nativeChildDetail(
    sessionId: string,
    childKey: string,
    afterSeq?: number,
    streamTarget?: string,
  ): NativeChildDetail | undefined {
    const live = this.active.get(sessionId);
    if (live?.nativeChildren.has(childKey) === true) {
      return live.nativeChildren.detail(
        sessionId,
        childKey,
        streamTarget ?? this.#ensureChildStream(sessionId, childKey),
        !live.gone && !live.detached,
        afterSeq,
      );
    }
    const persisted = loadNativeChildRecord(this.store, sessionId, childKey);
    if (!persisted) {
      return undefined;
    }
    return detailFromPersisted(
      sessionId,
      persisted,
      streamTarget ?? this.#ensureChildStream(sessionId, childKey),
      afterSeq,
    );
  }

  #evictChildStreams(): void {
    for (const [key, stream] of this.#childStreams) {
      if (this.#childStreams.size < MAX_CHILD_STREAMS) {
        break;
      }
      if (this.wire.watcherCount(stream.target) > 0) {
        continue;
      }
      stream.off();
      this.#childStreams.delete(key);
    }
  }
  #ensureChildStream(sessionId: string, childKey: string): string {
    const key = streamKey(sessionId, childKey);
    const existing = this.#childStreams.get(key);
    if (existing !== undefined) {
      this.#childStreams.delete(key);
      this.#childStreams.set(key, existing);
      return existing.target;
    }
    this.#evictChildStreams();
    const target = `sessions.${sessionId}.nativeChild.${newId()}`;
    const off = this.wire.stateOf(target, {
      project: () => {
        const detail = this.nativeChildDetail(
          sessionId,
          childKey,
          undefined,
          target,
        );
        if (!detail) {
          return { sections: {}, revisions: {} };
        }
        const meta = {
          sessionId: detail.sessionId,
          childKey: detail.childKey,
          child: detail.child,
          seq: detail.seq,
          live: detail.live,
          truncated: detail.truncated,
          truncationReasons: detail.truncationReasons,
        };
        const { committed, tail } = splitNativeChildSteps(
          detail.steps,
          detail.live,
          detail.child.status,
        );
        const committedRev = childStepsRevision(committed);
        const tailRev = childStepsRevision(tail);
        const metaRev = `${detail.seq}:${detail.live ? 1 : 0}:${detail.child.status}:${detail.truncated ? 1 : 0}:${detail.truncationReasons.join(",")}`;
        return {
          sections: { meta, committed, tail },
          revisions: {
            meta: metaRev,
            committed: committedRev,
            tail: tailRev,
          },
        };
      },
    });
    this.#childStreams.set(key, { sessionId, target, off });
    return target;
  }

  pushChildStreams(sessionId: string): void {
    for (const stream of this.#childStreams.values()) {
      if (stream.sessionId === sessionId) {
        this.wire.push(stream.target);
      }
    }
  }

  pushChild(sessionId: string, childKey: string): void {
    const stream = this.#childStreams.get(streamKey(sessionId, childKey));
    if (stream) {
      this.wire.push(stream.target);
    }
  }
  closeChildStreams(): void {
    for (const stream of this.#childStreams.values()) {
      stream.off();
    }
    this.#childStreams.clear();
  }
}

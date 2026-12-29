import type { SessionState } from "./session-state";
import type { SessionTurns } from "./turns";
import type { AgentSnapshot } from "../agents";
import type { ProjectTurn, SessionRecord } from "./store";
import { newId, sqlNullableText } from "@yuki/host-core/store";
import { modelIdOf } from "./model-id";
import type { SessionOptions } from "./runtime-contracts";
import type { RunEnd } from "./fold";
import type { AgentMessage } from "@yuki/client-contracts";

export class SessionContexts {
  readonly #state: SessionState;
  readonly #turns: SessionTurns;

  constructor(state: SessionState, turns: SessionTurns) {
    this.#state = state;
    this.#turns = turns;
  }

  /**
   * The instance of an agent's context in a project that a turn starting in `cwd` works in.
   *
   * A context has one instance for each directory its turns started in, and one of them is the
   * current one (`agent_context`). The turn takes the current one when it starts where that one
   * does; else the instance that starts there, if there is one, and else a new one. Changing
   * which is current moves every chat's mark across with it: each instance keeps, per chat, how
   * far it was shown it (`session_seen`), and the chat's member row says the current one's.
   *
   * `marks` are the member rows of the agent in the project's ordinary chats, read when asked:
   * how far the context got in each, and (`from`) the last row in it that started the agent's
   * context over there. The member row is moved to the instance taken, as far as that instance
   * was shown the chat, and never back past a clearing.
   *
   * What comes back in `carried` is, for each chat the context went on in without this instance
   * (in the instance that left, or before this one was made), the rows the caller hands over as
   * background: from where this instance had got in that chat to as far as the context got there.
   * The caller tells the instance that much, once, and marks it told (`markTold`). Nothing is
   * carried for a chat the context got no further in than this instance was shown.
   *
   * `conversationId` is the chat the turn is in, where the turn is in one. Of two instances that
   * start in the same directory — what a migration leaves of an agent that had a session for each
   * of two chats that start there, and nothing else does — the one that was shown that chat
   * furthest is taken: the chat goes on where it got to in its own session, and nothing of it is
   * told again to the other.
   *
   * `reason` says why an instance other than the current one was taken, for the log.
   */
  forTurn(
    agent: AgentSnapshot,
    projectId: string,
    input: ProjectTurn,
  ): {
    record: SessionRecord;
    carried: ReadonlyMap<string, { from: number; upTo: number }>;
    reason: "current" | "another instance" | "new" | "new runtime";
  } {
    const instances = this.#state.records.projectChats(projectId, agent.id);
    // The agent answers on another runtime now: what it knew is kept as history and not resumed.
    const stale = instances.filter((one) => one.runtime !== agent.runtime);
    if (stale.length > 0) {
      for (const one of stale) {
        this.#state.records.retire(one.id);
        this.#state.hide(one.id);
        this.#state.views.push(one.id);
      }
      const sessions = [...this.#state.live.values()];
      for (const one of sessions) {
        if (stale.some((gone) => gone.id === one.record.id)) {
          void this.#state.lifecycle.release(one);
        }
      }
    }
    const live = instances.filter((one) => one.runtime === agent.runtime);
    const currentId = this.#state.records.currentId(projectId, agent.id);
    const current = live.find((one) => one.id === currentId);
    // How far an instance was shown the chat the turn is in. The current instance's mark on it is
    // in the chat's member row until the instance leaves; another instance keeps it in `session_seen`.
    const shown = (one: SessionRecord): number => {
      const chat = input.conversationId;
      if (chat === undefined) {
        return 0;
      }
      return Math.max(
        this.#state.records.seen(one.id, chat),
        one.id === currentId
          ? (input.marks().find((mark) => mark.conversationId === chat)
              ?.lastSeq ?? 0)
          : 0,
      );
    };
    // The instance for this directory: the one shown the chat furthest, then the current one,
    // then the one last written to.
    const startingHere = live.filter((one) => one.cwd === input.cwd);
    const there = startingHere.toSorted((a, b) => {
      const difference = shown(b) - shown(a);
      if (difference !== 0) {
        return difference;
      }
      if (a.id === currentId) {
        return -1;
      }
      if (b.id === currentId) {
        return 1;
      }
      return b.updatedAt - a.updatedAt;
    })[0];
    if (current !== undefined && current === there) {
      return { record: current, carried: new Map(), reason: "current" };
    }
    const now = this.#state.now();
    const record: SessionRecord = there ?? {
      id: newId(),
      agentId: agent.id,
      conversationId: null,
      projectId,
      taskId: null,
      purpose: "chat",
      runtime: agent.runtime,
      nativeId: null,
      cwd: input.cwd,
      model: modelIdOf(agent.model),
      retired: false,
      createdAt: now,
      updatedAt: now,
      lastSeq: 0,
      context: null,
      remoteSeq: null,
      chargedUsage: null,
    };
    const carried = this.#state.records.activateInstance(
      record,
      there === undefined,
      current,
      input,
    );
    if (there === undefined) {
      this.#state.views.show(record);
    }
    this.#state.options.warn(
      `[sessions] ${agent.name} in ${projectId}: ${there === undefined ? "a new context instance" : "another context instance"} for ${input.cwd}${current === undefined ? "" : ` (was ${current.cwd})`}`,
    );
    const freshReason = stale.length > 0 ? "new runtime" : "new";
    return {
      record,
      carried,
      reason: there === undefined ? freshReason : "another instance",
    };
  }

  /** The session currently linked to this chat member. */
  of(agentId: string, conversationId: string): SessionRecord | undefined {
    return this.#state.records.of(agentId, conversationId);
  }

  #linked(
    agentId: string,
    conversationId: string,
    previous: string | undefined,
  ): SessionRecord | undefined {
    return previous === undefined
      ? this.of(agentId, conversationId)
      : this.#state.get(previous);
  }

  /** Default to the member’s current session. A caller can continue a specific
   * session or explicitly request a fresh one with null. */
  ensure(
    agent: AgentSnapshot,
    conversationId: string,
    cwd: string,
    previous?: string | null,
  ): SessionRecord {
    const selected = previous ?? undefined;
    const existing =
      previous === null
        ? undefined
        : this.#linked(agent.id, conversationId, selected);
    if (
      existing &&
      !existing.retired &&
      existing.agentId === agent.id &&
      existing.purpose === "chat" &&
      existing.conversationId === conversationId &&
      // An instance of a project's context is no chat's side (`AgentContext.forTurn`).
      existing.projectId === null &&
      existing.runtime === agent.runtime
    ) {
      if (existing.taskId !== null && existing.cwd !== cwd) {
        this.#state.records.saveDirectory(existing.id, cwd);
        existing.cwd = cwd;
      }
      return existing;
    }
    const record = this.#newChat(agent, conversationId, cwd);
    this.#state.records.insertForMember(record);
    this.#state.views.show(record);
    return record;
  }

  #newChat(
    agent: AgentSnapshot,
    conversationId: string,
    cwd: string,
  ): SessionRecord {
    const now = this.#state.now();
    return {
      id: newId(),
      agentId: agent.id,
      conversationId,
      projectId: null,
      taskId:
        this.#state.store.readValue(
          sqlNullableText,
          "SELECT COALESCE(task_id,bug_review_task_id) FROM conversation WHERE id = ?",
          conversationId,
        ) ?? null,
      purpose: "chat",
      runtime: agent.runtime,
      nativeId: null,
      cwd,
      model: modelIdOf(agent.model),
      retired: false,
      createdAt: now,
      updatedAt: now,
      lastSeq: 0,
      context: null,
      remoteSeq: null,
      chargedUsage: null,
    };
  }

  /** Open before changing the recipient. A provisional row is retired until
   * commit, so failed launches and interrupted switches can never be resumed. */
  async prepareHandoff(
    agent: AgentSnapshot,
    conversationId: string,
    name: string,
    cwd: string,
    additionalDirectories: readonly string[],
    commit: (id: string) => void,
  ): Promise<void> {
    const record = this.#newChat(agent, conversationId, cwd);
    record.retired = true;
    this.#state.records.insert(record);
    let old: string[] = [];
    try {
      await this.#turns.open(record, agent, name, {
        hostQuestions: true,
        additionalDirectories,
      });
      old = this.#state.records.commitHandoff(record, conversationId, commit);
    } catch (error) {
      const live = this.#state.live.get(record.id);
      if (live) {
        await this.#state.lifecycle.release(live);
      }
      throw error;
    }
    record.retired = false;
    this.#state.views.show(record);
    for (const id of old) {
      const live = this.#state.live.get(id);
      if (live) {
        void this.#state.lifecycle.release(live);
      }
      this.#state.hide(id);
      this.#state.views.push(id);
    }
  }

  /**
   * An instance of a context was shown a chat up to `seq`: from then on it is told only what
   * came after, in that chat as in the one it is working in. The chat's member row says the same
   * while it points at this instance, so a turn in that chat starts from there and not from the
   * beginning.
   */
  markTold(sessionId: string, conversationId: string, seq: number): void {
    this.#state.records.markTold(sessionId, conversationId, seq);
  }

  /**
   * One turn in a session of the host's own: `prompt` given as it is (verbatim, with none of the
   * agent's instructions around it, and with none of the host's tools to call), its answer, and the
   * session retired as soon as it ends.
   *
   * This is how a chat's title is tidied (`conversations/title.ts`) without borrowing the chat's
   * own session: what is asked here never enters the conversation's context. It is no side of any
   * chat (`purpose: "naming"`), so nothing that reads a chat's sessions finds it; what it spends
   * is the chat's all the same, since its row names the conversation. A turn that runs past
   * `timeoutMs` is stopped, and what it had said by then is thrown away. The time is the caller's
   * whatever the runtime does: a runtime session that is still being opened when it runs out is
   * never given the words, and is let go when its opening ends.
   */
  async oneshot(
    agent: AgentSnapshot,
    input: {
      /** Use the tool restrictions of a Leader with no host tools or questions. */
      restricted?: boolean;
      signal?: AbortSignal;
      /** Optional pre-prompt readiness check evaluated right before dispatching the prompt. */
      canStart?: () => boolean;
      /** Receives a promise that settles once any opened live or Blood session is released. */
      onRelease?: (released: Promise<void>) => void;
      /** The chat whose spending this is; null for a turn that belongs to no chat. */
      conversationId: string | null;
      /** Title requests use the agent's own directory. Structured output uses the selected project. */
      cwd: string;
      outputSchema?: SessionOptions["outputSchema"];
      /** What it is asked, word for word. */
      prompt: string;
      /** What the session is called while it is open. */
      name: string;
      /** How long the one turn may take. */
      timeoutMs: number;
    },
  ): Promise<{
    text: string;
    structuredOutput?: unknown;
    end: RunEnd;
    elapsedMs: number;
    /** The turn ran out of time: it was stopped, and `text` is nothing. */
    timedOut: boolean;
  }> {
    const now = this.#state.now();
    const record: SessionRecord = {
      id: newId(),
      agentId: agent.id,
      conversationId: input.conversationId,
      projectId: null,
      taskId: null,
      purpose: "naming",
      runtime: agent.runtime,
      nativeId: null,
      cwd: input.cwd,
      model: modelIdOf(agent.model),
      retired: false,
      createdAt: now,
      updatedAt: now,
      lastSeq: 0,
      context: null,
      remoteSeq: null,
      chargedUsage: null,
    };
    input.signal?.throwIfAborted();
    this.#state.records.insert(record);
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined = undefined;
    // Said by the clock, and never taken back: from then on nothing more is asked of the runtime,
    // wherever its opening stands.
    let timedOut = false;
    const stop = async (): Promise<void> => {
      try {
        await this.#state.stop(record.id);
      } catch {
        // A timed out naming session may already have closed on its own.
      }
    };
    const cancel = (): void => {
      void stop();
    };
    input.signal?.addEventListener("abort", cancel, { once: true });
    const running = this.#turns.run(record, agent, input.prompt, input.name, {
      ...(input.restricted === true ? { restrictFork: true } : {}),
      verbatim: true,
      outputSchema: input.outputSchema,
      // Asked once the runtime session is open and before it is given the words: a turn whose time
      // ran out while its session was still being opened asks nothing of it.
      go: () =>
        !timedOut &&
        input.signal?.aborted !== true &&
        (input.canStart?.() ?? true),
    });
    // What is open for the turn is let go, as soon as there is something to let go of. It may be
    // nobody yet: a runtime session that was still being opened when the turn ran out of time.
    let releasing: Promise<void> | null = null;
    const release = async (): Promise<void> => {
      if (releasing !== null) {
        await releasing;
        return;
      }
      const live = this.#state.live.get(record.id);
      const current = this.#state.records.get(record.id);
      const needsBloodDispose =
        current !== undefined &&
        this.#state.blood.ready &&
        this.#state.blood.drivers.has(record.id);
      if (live === undefined && !needsBloodDispose) {
        return;
      }
      releasing = (async (): Promise<void> => {
        try {
          if (live !== undefined) {
            await this.#state.lifecycle.release(live);
          }
          if (needsBloodDispose) {
            try {
              await this.#state.blood.dispose(current);
            } catch {
              // Broker may already have detached or disposed this naming session.
            }
          }
        } finally {
          releasing = null;
        }
      })();
      await releasing;
    };
    try {
      const late = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          resolve();
        }, input.timeoutMs);
      });
      const outcome = await Promise.race([running, late]);
      if (outcome === undefined) {
        timedOut = true;
        // A turn under way is stopped. A runtime session still being opened is left to finish
        // opening by itself: nothing is asked of it when it does (`go`), and it is let go then,
        // by the watch the end of this method keeps. The answer is not waited for either way.
        await stop();
        return {
          text: "",
          end: { status: "aborted" },
          elapsedMs: Date.now() - started,
          timedOut: true,
        };
      }
      return {
        text:
          input.outputSchema && record.runtime === "codex"
            ? answerOf(
                outcome.rows
                  .filter((row) => row.role === "assistant")
                  .slice(-1),
              )
            : answerOf(outcome.rows),
        ...(outcome.structuredOutput === undefined
          ? {}
          : { structuredOutput: outcome.structuredOutput }),
        end: outcome.end,
        elapsedMs: Date.now() - started,
        timedOut: false,
      };
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", cancel);
      // Over as soon as it answered, or as soon as its time ran out: the row says so, and its
      // process is let go now rather than when it goes idle.
      this.#state.records.retire(record.id);
      void release();
      // The turn may still be ending, stopped, or an opening that outlasted its time: whatever it
      // leaves open is let go when it settles.
      const released = releaseAfterTurn(running, release);
      input.onRelease?.(released);
    }
  }
}

async function releaseAfterTurn(
  running: Promise<unknown>,
  release: () => Promise<void>,
): Promise<void> {
  try {
    await running;
  } catch {
    // The caller of the turn already observes failure.
  } finally {
    await release();
  }
}

/** What a turn answered: the text of its assistant messages, oldest first. */
function answerOf(rows: readonly AgentMessage[]): string {
  const said: string[] = [];
  for (const row of rows) {
    if (row.role !== "assistant") {
      continue;
    }
    for (const block of row.content) {
      if (block.type === "text") {
        said.push(block.text);
      }
    }
  }
  return said.join("\n").trim();
}

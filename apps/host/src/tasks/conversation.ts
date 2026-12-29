import {
  type AgentMessage,
  type ChatAsk,
  type MessageView,
  reviewerCommentData,
  taskMessageMeta,
} from "@yuki/client-contracts";
import type { Where, TaskBriefing, Said } from "./briefing";
import type { Execution, TurnStop } from "../conversations/execution";
import {
  type TaskTurnDeps,
  type Ended,
  failedTaskTurn,
  THE_RUN_FAILED,
} from "./task-turn";
import type { RunRecord } from "./runs";
import type { TaskRecord } from "./store";
import type { AgentSnapshot } from "../agents";
import type { RunOutcome, StoredTurnContextSources } from "../sessions";
import {
  isInterruptedTurnContinuationId,
  INTERRUPTED_TURN_CONTINUATION_TEXT,
} from "../sessions/interrupted-turn-continuation";
import type { InputImage } from "@yuki/runtimes";

/** What the session said last, for a run that did not say it on the task: the words of its last message. */
function lastSaid(rows: readonly AgentMessage[]): string {
  for (let at = rows.length - 1; at >= 0; at--) {
    const row = rows[at];
    if (row === undefined || row.role !== "assistant") {
      continue;
    }
    return row.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("");
  }
  return "";
}

interface TurnInput {
  prompt: string;
  images: readonly InputImage[];
  inputIds: string[];
  through: number | undefined;
}

/** A fixed prompt has no claim on the queue, even if a user writes during startup. */
interface FixedTurn {
  prompt: string;
  inputIds?: string[];
  origin?: "pr-delivery" | "interrupted-turn-continuation";
  current?(): boolean;
}

type Start =
  | { where: Where[]; started: () => void }
  | {
      /** Defer revocable work until the actual session is open. */
      fixed: FixedTurn | (() => Promise<FixedTurn | { ended: Ended }>);
      cwd: string;
      started: () => void;
    }
  | { resume: true };

/** Pi can end normally after a reasoning block without writing an answer. */
function thinkingOnly(rows: readonly AgentMessage[]): boolean {
  const last = rows.at(-1);
  return (
    last?.role === "assistant" &&
    last.stopReason === "stop" &&
    last.content.some(
      (part) => part.type === "thinking" && part.thinking.trim() !== "",
    ) &&
    last.content.every(
      (part) =>
        part.type === "thinking" || (part.type === "text" && !part.text.trim()),
    )
  );
}

export interface TaskConversationSwarmSkill {
  needs(taskId: string): boolean;
  markInjected(taskId: string): void;
}

/** Each scheduled run owns one reply, including any input steered into it. */
export class TaskConversation {
  #execution?: Execution;
  inputStarted = false;
  remote = false;
  resumedGone = false;
  asked: boolean;
  stopped?: TurnStop;
  stopError?: string | undefined;
  /** High-water `conversation_input.seq` captured when this run began or was stopped. */
  clearThroughSeq?: number | undefined;

  constructor(
    private readonly deps: TaskTurnDeps,
    private readonly run: RunRecord,
    private readonly briefing: TaskBriefing,
    private readonly closing: () => boolean,
    resume: boolean,
    private readonly swarmSkill?: TaskConversationSwarmSkill,
  ) {
    this.asked = run.asked;
    this.remote = resume;
    this.inputStarted = resume;
  }

  /** Single source of truth from `task_run.reported` (`TaskRuns.isReported`). */
  get reported(): boolean {
    return this.deps.runs.isReported(this.run.id);
  }

  get nativeId(): string | null | undefined {
    return this.#execution?.session.nativeId;
  }
  get opened(): boolean {
    return !!this.#execution;
  }
  stop(reason: TurnStop, error?: string, throughSeq?: number): void {
    if (this.stopped === undefined && throughSeq !== undefined) {
      this.clearThroughSeq = throughSeq;
    }
    this.stopped ??= reason;
    this.stopError ??= error;
    this.#execution?.active?.stop(this.stopped);
  }
  trySteer(input: MessageView | { text: string }): false | Promise<boolean> {
    const work = this.#execution;
    if (!work?.active || this.reported || this.asked || this.stopped) {
      return false;
    }
    return this.deps.engine.trySteer(work.active, input, work.agent.id);
  }

  async start(
    task: TaskRecord,
    agent: AgentSnapshot,
    source: Start,
  ): Promise<{ ended: Ended }> {
    const { run } = this;
    const { engine, runs } = this.deps;
    const reviewing = run.agentId !== null;
    const legacyReview =
      run.role === "bug_review" &&
      this.deps.reviews.parentOf(task.id) === undefined;
    const conversationId = legacyReview
      ? (this.deps.reviews.row(task.id)?.conversation_id ?? undefined)
      : engine.conversations.taskChatId(task.id);
    if (conversationId === undefined) {
      return {
        ended: {
          status: "failed",
          error: "The execution conversation is gone.",
        },
      };
    }
    const previous =
      run.continuesRunId !== null && run.continuesRunId !== ""
        ? (runs.get(run.continuesRunId)?.sessionId ?? null)
        : null;
    this.deps.sessions.beginRun?.(conversationId);
    let sessionId: string | undefined = undefined;
    try {
      let execution: Execution | undefined = undefined;
      try {
        const taken = await this.#open(
          task,
          !reviewing &&
            task.modelOverride !== undefined &&
            task.modelOverride !== ""
            ? { ...agent, modelOverride: task.modelOverride }
            : agent,
          conversationId,
          source,
          previous,
        );
        if ("gone" in taken) {
          this.resumedGone = true;
          return {
            ended: {
              status: "interrupted",
              error: `The host was restarted, and the run could not be read on from its machine (${taken.gone.replaceAll(/[{}[\]<>]/gu, "").slice(0, 120)}), so it is interrupted.`,
            },
          };
        }
        this.#execution = taken;
        execution = taken;
        sessionId = execution.session.id;
      } catch (error) {
        return {
          ended: failedTaskTurn(
            this.deps.warn,
            error,
            run,
            this.deps.runtimeLabel(agent.runtime, agent.machineId),
          ),
        };
      }
      const openedExecution = execution;
      let through: number | undefined = undefined;
      let injectedSwarmSkill = false;
      let bound = openedExecution.session.id;
      openedExecution.onStart = (session): void => {
        if (!this.inputStarted) {
          this.inputStarted = true;
          if (through !== undefined) {
            engine.queue.consumed(conversationId, run.agentId, through);
          }
          if (injectedSwarmSkill) {
            this.swarmSkill?.markInjected(task.id);
          }
        }
        if (session.id !== bound) {
          bound = session.id;
          runs.setSession(run.id, session.id, session.cwd);
        }
      };
      const turn = this.#turn.bind(
        this,
        openedExecution,
        conversationId,
        "started" in source ? source.started : undefined,
      );
      if ("resume" in source) {
        return await turn({ prompt: "" });
      }
      if (this.stopped) {
        return { ended: { status: "interrupted" } };
      }
      if ("fixed" in source) {
        const fixed =
          typeof source.fixed === "function"
            ? await source.fixed()
            : source.fixed;
        return "ended" in fixed ? fixed : await turn(fixed);
      }
      if (isInterruptedTurnContinuationId(run.id)) {
        const history =
          openedExecution.session.id === previous
            ? ""
            : engine.handoffBefore(
                conversationId,
                engine.timeline.get(run.id)?.seq ?? Number.MAX_SAFE_INTEGER,
              );
        return await turn({
          prompt: history + INTERRUPTED_TURN_CONTINUATION_TEXT,
          inputIds: [run.id],
          origin: "interrupted-turn-continuation",
        });
      }
      const prepare = async (): Promise<TurnInput> => {
        const inputs = engine.queue.inputs(conversationId, run.agentId);
        const inputIds = inputs.flatMap((input) =>
          input.message_id !== null && input.message_id !== ""
            ? [input.message_id]
            : [],
        );
        const nextThrough = inputs.at(-1)?.seq;
        through = nextThrough;
        if (nextThrough !== undefined) {
          this.clearThroughSeq = nextThrough;
        }
        const words: Said[] = [];
        // Reuse the project chat excerpt. Leave the current request to the input queue.
        if (
          !reviewing &&
          previous !== null &&
          previous !== "" &&
          this.deps.sessions.get(previous)?.agentId !== agent.id
        ) {
          const first = inputIds[0];
          const before =
            first !== undefined && first !== ""
              ? engine.timeline.get(first)?.seq
              : undefined;
          const history = engine.handoffBefore(
            conversationId,
            before ?? Number.MAX_SAFE_INTEGER,
          );
          if (history) {
            words.push({ text: history });
          }
        }
        for (const input of inputs) {
          if (input.message_id !== null && input.message_id !== "") {
            const message = engine.timeline.get(input.message_id);
            if (!message || message.conversationId !== conversationId) {
              continue;
            }
            words.push(
              await engine.messageFor(
                engine.conversations.require(conversationId),
                agent.id,
                message,
                {
                  sessionId: openedExecution.session.id,
                  images: openedExecution.live?.takesImages ?? false,
                },
              ),
            );
          } else if (input.note !== null && input.note !== "") {
            words.push({ text: input.note });
          }
        }
        const carriesOn = openedExecution.session.id === previous;
        const needsSwarmSkill =
          !reviewing &&
          run.role !== "bug_review" &&
          task.executionMode === "swarm" &&
          (!carriesOn || this.swarmSkill?.needs(task.id) === true);
        injectedSwarmSkill = needsSwarmSkill;
        const { prompt, images } = await this.briefing.initial(
          task,
          agent,
          source.where,
          reviewing,
          carriesOn,
          words,
          openedExecution.live === undefined
            ? true
            : openedExecution.live.session.answerQuestion !== undefined,
          {
            sessionId: openedExecution.session.id,
            images: openedExecution.live?.takesImages ?? false,
            swarmCoordinatorSkill: needsSwarmSkill,
          },
        );
        return { prompt, images, inputIds, through: nextThrough };
      };
      return await turn(prepare);
    } finally {
      this.deps.sessions.endRun?.(conversationId);
      if (sessionId !== undefined) {
        this.deps.sessions.runOver(sessionId);
      }
    }
  }

  /** A fresh brief depends on which session the runtime could actually
   * open. Never attach a resumed remote run to a different conversation. */
  async #open(
    task: TaskRecord,
    agent: AgentSnapshot,
    conversationId: string,
    source: Start,
    previous: string | null,
  ): Promise<Execution | { gone: string }> {
    const { sessions, runs } = this.deps;
    const { run } = this;
    const name = `#${task.number} ${task.title}`;
    if ("resume" in source) {
      const session =
        run.sessionId !== null && run.sessionId !== ""
          ? sessions.get(run.sessionId)
          : undefined;
      if (
        !session ||
        session.conversationId !== conversationId ||
        session.taskId !== task.id ||
        session.agentId !== agent.id
      ) {
        return { gone: "its session was never opened" };
      }
      const taken = await sessions.resumeTask(
        session,
        agent,
        run.id,
        (ask: ChatAsk | null) => {
          const activeReply = this.deps.engine.timeline
            .active(conversationId)
            .find(
              (row) =>
                row.agentId === agent.id &&
                taskMessageMeta(row.data).taskRunId === run.id,
            );
          if (activeReply !== undefined) {
            this.deps.engine.questions.observe(
              conversationId,
              activeReply.id,
              ask,
            );
          }
        },
      );
      if ("gone" in taken) {
        await sessions.recoverUsage(session.id, run.id, agent.machineId);
        return { gone: taken.why };
      }
      return {
        agent,
        name,
        session,
        ...("live" in taken ? { live: taken.live } : {}),
        resumed: taken.outcome,
      };
    }
    const record = sessions.ensure(
      agent,
      conversationId,
      "cwd" in source ? source.cwd : source.where[0]!.cwd,
      previous,
    );
    const bloodSession = await sessions.ensureBloodSession?.(record, agent);
    if (bloodSession !== null && bloodSession !== undefined) {
      runs.setSession(run.id, bloodSession.id, bloodSession.cwd);
      return { agent, name, session: bloodSession };
    }
    const live = await sessions.open(record, agent, name, {
      hostQuestions: run.agentId === null && run.role !== "bug_review",
    });
    runs.setSession(run.id, live.record.id, live.record.cwd);
    return { agent, name, session: live.record, live };
  }

  async #turn(
    execution: Execution,
    conversationId: string,
    onRunStarted: (() => void) | undefined,
    source: FixedTurn | (() => Promise<TurnInput>),
  ): Promise<{ ended: Ended }> {
    const { board, engine } = this.deps;
    const { agent } = execution;
    const run = this.run;
    let replyId: string | undefined;
    let nudged = run.nudged;
    // A remote turn may have been taken up while a stop was arriving.
    // Let the engine stop and drain it before the run ends here.
    if (this.stopped !== undefined && !execution.resumed) {
      return { ended: { status: "interrupted" } };
    }
    let outcome;
    const readsQueue = typeof source === "function";
    try {
      const remembered = readsQueue
        ? await engine.memoryNote(conversationId, agent.id)
        : "";
      if (this.stopped !== undefined && !execution.resumed) {
        return { ended: { status: "interrupted" } };
      }
      let prepared: TurnInput = readsQueue
        ? await source()
        : {
            prompt: source.prompt,
            images: [],
            inputIds: source.inputIds ?? [],
            through: undefined,
          };
      outcome = await engine.inSequence(
        conversationId,
        agent.id,
        async (): Promise<RunOutcome & { failureText?: string }> => {
          if (this.stopped !== undefined && !execution.resumed) {
            return {
              end: { status: "aborted" as const },
              rows: [],
            };
          }
          // Any pre-start message that arrived while awaiting memory/attachments
          // or the lane queue is folded into this turn before the reply row opens.
          if (readsQueue) {
            for (let attempt = 0; attempt < 3; attempt++) {
              const latest = engine.queue.inputs(conversationId, run.agentId);
              if (latest.at(-1)?.seq === prepared.through) {
                break;
              }
              prepared = await source();
              if (this.stopped !== undefined) {
                return {
                  end: { status: "aborted" as const },
                  rows: [],
                };
              }
            }
          }
          const contextSources: StoredTurnContextSources = {
            observedAt: Date.now(),
            ...(remembered.length > 0
              ? { memory: { chars: remembered.length } }
              : {}),
            ...(prepared.prompt.length > 0
              ? {
                  briefing: {
                    chars: prepared.prompt.length,
                    mode:
                      run.role === "bug_review"
                        ? ("review_prompt" as const)
                        : ("task_briefing" as const),
                  },
                }
              : {}),
            ...(prepared.images.length > 0
              ? {
                  attachments: {
                    files: 0,
                    images: prepared.images.length,
                    artifacts: 0,
                    items: [],
                  },
                }
              : {}),
          };
          const input = {
            prompt: remembered + prepared.prompt,
            images: prepared.images,
            options: {
              taskRunId: run.id,
              hostQuestions: run.agentId === null && run.role !== "bug_review",
              contextSources,
              ...(!readsQueue && source.origin !== undefined
                ? {
                    verbatim: true,
                    origin: {
                      kind: "automation" as const,
                      source: source.origin,
                    },
                  }
                : {}),
            },
            go: (): boolean =>
              this.stopped === undefined &&
              (readsQueue || source.current?.() !== false) &&
              (!this.closing() || execution.resumed !== undefined),
          };
          if (run.role === "reviewer") {
            onRunStarted?.();
            return engine.turn(execution, input, { privateId: run.id });
          }
          const reserved = this.deps.chats.reserveReply(
            conversationId,
            agent.id,
            run.id,
            { inputIds: prepared.inputIds },
          );
          if (!reserved) {
            throw new Error("The execution conversation has no request.");
          }
          replyId = reserved.reply.id;
          return engine.turn(
            execution,
            {
              ...input,
              finalAnswerPrompt: (rows): string | undefined => {
                if (
                  agent.runtime !== "pi" ||
                  nudged ||
                  this.reported ||
                  this.asked ||
                  this.closing() ||
                  !thinkingOnly(rows) ||
                  !this.deps.runs.claimNudge(run.id)
                ) {
                  return undefined;
                }
                nudged = true;
                return "Your last turn ended without a visible answer. Reply in the user's language with a brief summary of progress, what remains and any blockers. Do not use tools, repeat actions, or claim work you have not verified.";
              },
            },
            {
              conversation: engine.conversations.require(conversationId),
              agent,
              ...reserved,
              // Run `run_started` only after `engine.turn` has transitioned the
              // reply to `working` and registered `work.active`, preventing any
              // synchronous torn-frame flicker on `board.onChange` -> `wire.pushNow`.
              onWorking: onRunStarted,
            },
          );
        },
      );
    } catch (error) {
      return {
        ended: failedTaskTurn(
          this.deps.warn,
          error,
          run,
          this.deps.runtimeLabel(agent.runtime, agent.machineId),
        ),
      };
    }
    if (this.stopped !== undefined || outcome.end.status === "aborted") {
      return { ended: { status: "interrupted" } };
    }
    if (outcome.end.status === "failed") {
      return {
        ended: {
          status: "failed",
          error: outcome.failureText ?? THE_RUN_FAILED,
          failure: {
            code: outcome.end.failure ?? "unknown",
            retryable: false,
          },
        },
      };
    }
    if (run.role === "bug_review") {
      return {
        ended: this.reported
          ? { status: "completed" }
          : { status: "failed", error: "Bug Review ended without a verdict." },
      };
    }
    if (run.agentId !== null) {
      const lastAnswer = lastSaid(outcome.rows);
      // An answer that never went to the thread goes there now: what it said last is it.
      if (!this.reported && lastAnswer.trim() !== "") {
        await board.postMessage(
          run.taskId,
          lastAnswer,
          { kind: "agent", agentId: agent.id },
          {
            wake: false,
            data: reviewerCommentData(),
          },
        );
      }
      return { ended: { status: "completed" } };
    }
    if (this.reported || this.asked) {
      return { ended: { status: "completed" } };
    }
    // Swarm Coordinator normal turns (including tool-only turns such as `swarm_add` +
    // `swarm_wait`) stay `in_progress` and never emit `reviewReplyId` (ADR-0014).
    if (
      board.detail(run.taskId)?.executionMode === "swarm" &&
      ((replyId !== undefined &&
        (engine.timeline.get(replyId)?.text.trim() ?? "") !== "") ||
        outcome.rows.length > 0)
    ) {
      return { ended: { status: "completed" } };
    }
    // The runner may still fail while saving the workspace. Pass on only
    // the settled answer so it can enter review after a successful save.
    if (
      replyId !== undefined &&
      (engine.timeline.get(replyId)?.text.trim() ?? "") !== ""
    ) {
      return { ended: { status: "completed", reviewReplyId: replyId } };
    }
    if (nudged && agent.runtime === "pi") {
      return {
        ended: {
          status: "failed",
          error:
            "Pi returned no answer after one follow-up. Check the work already done, then try another model.",
          failure: { code: "pi_no_answer", retryable: false },
        },
      };
    }
    return {
      ended: {
        status: "failed",
        error: "The run ended without a reply or a task report.",
      },
    };
  }
}

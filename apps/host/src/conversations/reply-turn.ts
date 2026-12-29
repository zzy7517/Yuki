import type { InputOrigin } from "@botiverse/oar";
import type { ReplyRuntime } from "./reply-runtime";
import { RESTART_TEXT } from "./store";
import { describeConversation, isSoloChat } from "./scope";
import {
  isInterruptedTurnContinuationMessage,
  INTERRUPTED_TURN_CONTINUATION_TEXT,
} from "../sessions/interrupted-turn-continuation";
import { commandFor, type ReplyPrompt, composeReply } from "./compose-reply";
import { bareCompact } from "./slash";

/** A person typed this. Only a one-seat chat says so (`InputOrigin`). */
export const USER_ORIGIN: InputOrigin = { kind: "user" };
export class ReplyTurn {
  readonly #runtime: ReplyRuntime;

  constructor(runtime: ReplyRuntime) {
    this.#runtime = runtime;
  }

  /** Run one accepted reply: its turn in the instance of the agent's context that works where its chat does. */
  async runReply(replyId: string): Promise<void> {
    const reply = this.#runtime.state.deps.timeline.get(replyId);
    // Stopped before its turn, or gone with its conversation: nothing to run.
    if (reply === undefined || reply.status !== "queued") {
      return;
    }
    const { conversationId } = reply;
    const fail = (code: string, text: string): void => {
      this.#runtime.state.deps.timeline.finish(replyId, {
        status: "failed",
        text,
        data: { ...reply.data, code },
      });
    };
    if (this.#runtime.state.closing) {
      if (this.#runtime.state.queue.pending(replyId)) {
        return;
      }
      fail("restart", RESTART_TEXT);
      return;
    }

    const conversation =
      this.#runtime.state.deps.conversations.get(conversationId);
    const agent =
      reply.agentId === null
        ? undefined
        : this.#runtime.state.deps.agents.get(reply.agentId);
    const participant =
      conversation === undefined || agent === undefined
        ? undefined
        : this.#runtime.state.deps.conversations.participant(
            conversationId,
            agent.id,
          );
    if (
      conversation === undefined ||
      agent === undefined ||
      participant === undefined
    ) {
      fail("gone", "The agent is no longer part of this conversation.");
      return;
    }
    const project = this.#runtime.state.deps.projects.get(
      conversation.projectId,
    );
    if (project === undefined) {
      fail("unavailable", "The conversation's project is gone.");
      return;
    }
    const trigger = this.#runtime.state.deps.timeline.get(
      reply.replyToId ?? "",
    );
    if (trigger === undefined) {
      fail("gone", "The message this reply answers is gone.");
      return;
    }

    const policy = describeConversation(conversation, project);
    const direct = isSoloChat(
      conversation,
      project,
      this.#runtime.state.deps.conversations.participants(conversation.id)
        .length,
    );
    const swarmLocation = this.#runtime.state.deps.swarmLocation?.(
      conversation.id,
    );
    if (conversation.swarmId !== undefined && swarmLocation === undefined) {
      fail("swarm_inactive", "This worker no longer has an active workspace.");
      return;
    }
    const directories = this.#runtime.context.directoriesOf(
      conversation,
      project,
    );
    if (
      swarmLocation === undefined &&
      policy.workspace.kind !== "task_workspace" &&
      directories.length === 0
    ) {
      fail(
        "no_directory",
        "This chat's project works in no directory: add one to the project before sending a message.",
      );
      return;
    }
    try {
      const ws = policy.workspace;
      const location =
        swarmLocation !== undefined
          ? {
              cwd: swarmLocation.cwd,
              additionalDirectories: [...swarmLocation.additionalDirectories],
              note: swarmLocation.note,
            }
          : await (ws.kind === "task_workspace"
              ? this.#runtime.context.taskLocation(
                  ws.taskId,
                  ws.directoryId,
                  agent,
                )
              : this.#runtime.context.location(
                  project,
                  directories,
                  policy.followsProjectDirectories,
                  agent,
                ));
      if (!this.#runtime.state.mayStart(replyId)) {
        return;
      }
      // A changed working directory (project workspace, legacy topic directory change, or task
      // worktree) needs a fresh session at the new cwd.
      if (
        policy.scope !== "task" &&
        participant.sessionId !== null &&
        participant.sessionId !== "" &&
        this.#runtime.state.deps.sessions.get(participant.sessionId)?.cwd !==
          location.cwd
      ) {
        await this.#runtime.state.deps.sessions.clearConversation(
          conversation.id,
        );
      }
      const session = this.#runtime.state.deps.sessions.ensure(
        agent,
        conversation.id,
        location.cwd,
      );
      const pendingFork =
        session.nativeId === null
          ? this.#runtime.state.access.pendingForks.get(conversation.id)
          : undefined;
      if (session.nativeId !== null) {
        this.#runtime.state.access.pendingForks.delete(conversation.id);
      }
      const shown = this.#runtime.state.deps.conversations.participant(
        conversation.id,
        agent.id,
      );
      const fresh =
        shown?.sessionId === undefined ||
        shown.sessionId === null ||
        shown.lastSeq === 0;
      const isContinuation = isInterruptedTurnContinuationMessage(trigger);
      const command = commandFor(direct, isContinuation, trigger);
      // Messages go over on the new session's first turn. A slash command cannot both carry
      // that transcript and be executed, so the messages win until the session holds them.
      const compose = async (images: boolean): Promise<ReplyPrompt> => {
        const prepared = await composeReply(
          this.#runtime,
          {
            conversation,
            trigger,
            reply,
            agent,
            participant: shown ?? participant,
            project,
            direct,
            fresh,
            command,
            receivesSharedReports: policy.receivesSharedReports,
            note: location.note,
          },
          images,
        );
        return prepared;
      };
      // Open the session before preparing ordinary turns so `live.takesImages` is authoritative
      // and the reply is registered before slow open, memory, or upload awaits. Only a slash
      // command needs `verbatim`/`compact` decided before `turn()` dispatches to `compact()`.
      let eager: ReplyPrompt | undefined = undefined;
      if (isContinuation && !fresh) {
        eager = {
          prompt: INTERRUPTED_TURN_CONTINUATION_TEXT,
          images: [],
          contextSources: {
            observedAt: this.#runtime.state.now(),
            briefing: {
              chars: INTERRUPTED_TURN_CONTINUATION_TEXT.length,
              mode: "briefing",
            },
          },
          verbatim: true,
          compact: false,
          accepted: undefined,
          seen: Math.max(trigger.seq, reply.seq),
        };
      } else if (command !== undefined) {
        const hasPrior =
          direct &&
          fresh &&
          this.#runtime.state.deps.timeline
            .after(conversation.id, 0)
            .some((row) => row.seq < trigger.seq);
        if (!hasPrior) {
          eager = {
            prompt: command,
            images: [],
            contextSources: {
              observedAt: this.#runtime.state.now(),
              briefing: { chars: command.length, mode: "slash" },
            },
            verbatim: true,
            compact: bareCompact(command),
            accepted: undefined,
            seen: trigger.seq,
          };
        } else {
          const knownImages =
            await this.#runtime.state.deps.sessions.imageSupport(
              agent.runtime,
              agent.machineId,
              session.id,
            );
          if (knownImages !== undefined) {
            eager = await compose(knownImages);
          }
        }
      }

      const directOrigin = direct ? { origin: USER_ORIGIN } : {};
      await this.#runtime.turns.turn(
        {
          session,
          agent: this.#runtime.context.snapshot(
            conversation.modelOverride !== undefined &&
              conversation.modelOverride !== ""
              ? { ...agent, modelOverride: conversation.modelOverride }
              : agent,
            conversation,
          ),
          name: `${agent.name} · ${conversation.name}`,
        },
        {
          prompt: eager?.prompt ?? "",
          images: eager?.images ?? [],
          ...(eager === undefined
            ? {
                prepare: async (live): Promise<ReplyPrompt> => {
                  const prepared = await compose(live.takesImages);
                  return prepared;
                },
              }
            : {}),
          accepted: eager?.accepted,
          go: () =>
            this.#runtime.state.deps.timeline.get(replyId)?.status ===
            "working",
          compact: eager?.compact === true,
          options: {
            hostQuestions: direct,
            verbatim: eager?.verbatim === true,
            ...(eager?.contextSources === undefined
              ? {}
              : { contextSources: eager.contextSources }),
            ...(pendingFork === undefined
              ? {}
              : {
                  forkFrom: pendingFork.forkFrom,
                  restrictFork: pendingFork.restrictFork,
                  ...(pendingFork.forkThrough === undefined
                    ? {}
                    : { forkThrough: pendingFork.forkThrough }),
                }),
            // The turn is this chat's, whatever chat the session was opened for.
            chat: conversation.id,
            // A row of the host's that woke it may carry a request of another agent it is to
            // act on (`Engine.deliver`): its tools are told which.
            ...(typeof trigger.data.requestId === "string"
              ? { request: trigger.data.requestId }
              : {}),
            ...(isContinuation
              ? {
                  origin: {
                    kind: "automation" as const,
                    source: "interrupted-turn-continuation",
                  },
                }
              : directOrigin),
            additionalDirectories: location.additionalDirectories,
          },
        },
        {
          conversation,
          reply,
          agent,
          seen: eager?.seen,
        },
      );
      if (
        this.#runtime.state.deps.sessions.get(session.id)?.nativeId !== null
      ) {
        this.#runtime.state.access.pendingForks.delete(conversation.id);
      }
    } catch (error) {
      // A failure in the turn is recorded on the reply as it happens. One thrown before the turn
      // began, while its session or its prompt was put together, is recorded here, and the
      // clients are told as a turn's own end tells them.
      this.#runtime.turns.outcomes.failed(reply, error);
      this.#runtime.state.deps.changed([conversationId]);
    }
  }
}

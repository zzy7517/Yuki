import type {
  ConversationRecord,
  MessageRecord,
  ParticipantRecord,
} from "./store";
import type { AgentSnapshot } from "../agents";
import type { ProjectRecord } from "../projects";
import type { InputImage } from "@botiverse/oar";
import type { StoredTurnContextSources } from "../sessions";
import type { ReplyRuntime } from "./reply-runtime";
import { filesOfRow } from "./briefing";
import {
  messageArtifactCitationsOf,
  isPictureType,
} from "@yuki/client-contracts";
import { bareCompact, runtimeSlash, swarmSlash } from "./slash";
import { activeSwarmNote, SWARM_COORDINATOR_SKILL } from "../swarms";

interface PromptInput {
  conversation: ConversationRecord;
  trigger: MessageRecord;
  reply: MessageRecord;
  agent: AgentSnapshot;
  participant: ParticipantRecord;
  project: ProjectRecord;
  direct: boolean;
  fresh: boolean;
  command: string | undefined;
  receivesSharedReports: boolean;
  note: string;
}
export interface ReplyPrompt {
  prompt: string;
  images: readonly InputImage[];
  contextSources: StoredTurnContextSources;
  verbatim: boolean;
  compact: boolean;
  accepted: (() => void) | undefined;
  seen: number;
}

export async function composeReply(
  runtime: ReplyRuntime,
  input: PromptInput,
  images: boolean,
): Promise<ReplyPrompt> {
  const {
    conversation,
    trigger,
    reply,
    agent,
    participant,
    project,
    direct,
    fresh,
    command,
    receivesSharedReports,
    note,
  } = input;

  const transferred =
    direct && fresh
      ? await runtime.briefing.transferFor(conversation, trigger, agent, {
          images,
        })
      : undefined;
  const told =
    transferred ??
    (command !== undefined
      ? {
          text: command,
          // The command itself was delivered, even when it opened the session.
          seen: trigger.seq,
          images: [],
        }
      : await runtime.briefing.briefingFor(
          conversation,
          participant,
          trigger,
          agent,
          false,
          { images },
        ));
  const verbatim = transferred === undefined && command !== undefined;
  const isChannelMessage = Boolean(trigger.data.channel);
  const remembered =
    !verbatim && trigger.author === "user" && !isChannelMessage
      ? await runtime.api.memoryNote(conversation.id, agent.id, trigger.id, {
          fresh,
        })
      : "";
  const swarmMember = runtime.state.deps.swarmMemberContext?.(conversation.id);
  const isSwarmInvocation =
    !verbatim &&
    trigger.author === "user" &&
    (trigger.data.swarmInvocation === true ||
      swarmSlash(trigger.text) !== undefined);
  const swarmPromptPrefix = isSwarmInvocation
    ? `${[
        SWARM_COORDINATOR_SKILL,
        ...(swarmMember !== undefined
          ? [activeSwarmNote(swarmMember.swarmId, swarmMember.swarmTitle)]
          : []),
      ].join("\n\n")}\n\n`
    : "";
  // What the project shares of other agents' task reports, for a turn that is told its words
  // here: never for a slash command, which reaches the runtime as it was written, and never for
  // swarm workers whose context comes strictly from the shared swarm board.
  const reports =
    runtime.state.deps.reports === undefined ||
    verbatim ||
    !receivesSharedReports ||
    swarmMember?.role === "worker"
      ? undefined
      : runtime.state.deps.reports.for(project, agent.id, {
          conversationId: conversation.id,
          upTo: trigger.seq,
        });
  const leaderText = runtime.context.leaderNote(
    agent,
    conversation.id,
    project,
  );
  const factsDelta =
    verbatim || trigger.author !== "user"
      ? undefined
      : runtime.context.factsDeltaFor(
          agent,
          conversation.id,
          project,
          trigger.seq,
        );
  const overviewChars =
    note.length + leaderText.length + (factsDelta?.text.length ?? 0);
  const triggerFiles = filesOfRow(trigger);
  const triggerArtifacts = messageArtifactCitationsOf(trigger.data);
  const attachmentItems = [
    ...triggerFiles.map((file) => ({
      name: file.name,
      meta: isPictureType(file.contentType) ? "image" : "file",
    })),
    ...triggerArtifacts.map((cite) => ({
      name: cite.title ?? cite.artifactId,
      meta: "artifact",
    })),
  ];
  const fileCount = triggerFiles.filter(
    (file) => !isPictureType(file.contentType),
  ).length;
  const imageCount = Math.max(
    told.images.length,
    triggerFiles.filter((file) => isPictureType(file.contentType)).length,
  );
  const artifactCount = triggerArtifacts.length;
  const mode = verbatim ? "slash" : "briefing";
  const contextSources: StoredTurnContextSources = {
    observedAt: runtime.state.now(),
    ...(!verbatim && remembered.length > 0
      ? { memory: { chars: remembered.length } }
      : {}),
    ...(!verbatim && overviewChars > 0
      ? { leaderOverview: { chars: overviewChars } }
      : {}),
    ...(!verbatim && reports && reports.text.length > 0
      ? {
          sharedReports: {
            chars: reports.text.length,
            count: reports.count,
          },
        }
      : {}),
    ...(told.text.length > 0
      ? {
          briefing: {
            chars: told.text.length,
            mode: transferred === undefined ? mode : "transfer",
          },
        }
      : {}),
    ...(fileCount + imageCount + artifactCount > 0
      ? {
          attachments: {
            files: fileCount,
            images: imageCount,
            artifacts: artifactCount,
            items: attachmentItems,
          },
        }
      : {}),
  };
  return {
    prompt: verbatim
      ? told.text
      : `${note}${leaderText}${factsDelta?.text ?? ""}${reports?.text ?? ""}${remembered}${swarmPromptPrefix}${told.text}`,
    images: told.images,
    contextSources,
    verbatim,
    compact: verbatim && bareCompact(command),
    // The runtime took the words: what they told of is not told again.
    accepted:
      (runtime.state.deps.reports === undefined ||
        reports?.seen === undefined) &&
      factsDelta === undefined
        ? undefined
        : (): void => {
            if (
              runtime.state.deps.reports !== undefined &&
              reports?.seen !== undefined
            ) {
              runtime.state.deps.reports.told(
                project.id,
                agent.id,
                reports.seen,
              );
            }
            factsDelta?.commit();
          },
    // A chat told in full was told up to the message that woke it; its own reply to that
    // message is its own too, so the mark stands on that row, as a briefing leaves it.
    seen:
      transferred === undefined
        ? told.seen
        : Math.max(transferred.seen, reply.seq),
  };
}

export function commandFor(
  direct: boolean,
  isContinuation: boolean,
  trigger: MessageRecord,
): string | undefined {
  if (
    trigger.author === "user" &&
    (trigger.data.swarmInvocation === true ||
      swarmSlash(trigger.text) !== undefined)
  ) {
    return undefined;
  }
  return direct && !isContinuation && filesOfRow(trigger).length === 0
    ? runtimeSlash(trigger.text)
    : undefined;
}

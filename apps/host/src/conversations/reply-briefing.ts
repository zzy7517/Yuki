import type { ConversationState } from "./conversation-state";
import { AgentFiles, type Handing } from "../agent-files";
import type { ConversationRecord, MessageRecord } from "./store";
import { type Briefing, filesOfRow, briefing } from "./briefing";
import type { InputImage } from "@yuki/runtimes";
import type { AgentSnapshot } from "../agents";
import {
  messageArtifactCitationsOf,
  isPictureType,
  type MessageView,
} from "@yuki/client-contracts";
import { MAX_IMAGES, fileSize } from "../attachments";
import { SWITCH_HISTORY_ROWS, projectHandoff, messageHandoff } from "./handoff";
import { joinedReplyOf } from "./joined-replies";

export class ReplyBriefing {
  readonly #state: ConversationState;

  /** Whether a member's files are on this host, and what its runtime makes of them (`agent-files.ts`). */
  readonly #files: AgentFiles;

  constructor(state: ConversationState) {
    this.#state = state;
    this.#files = new AgentFiles({
      primary: (): string | undefined => state.deps.machines?.primaryId,
      takesImages: async (
        runtimeId,
        machineId,
        sessionId,
      ): Promise<boolean> => {
        const accepts = await state.deps.sessions.takesImages(
          runtimeId,
          machineId,
          sessionId,
        );
        return accepts;
      },
    });
  }

  /** Prepare an incoming message for a live turn or its next scheduled run. */
  async messageFor(
    conversation: ConversationRecord,
    agentId: string,
    message: MessageRecord,
    options?: {
      sessionId?: string | null | undefined;
      images?: boolean | undefined;
      replyId?: string | undefined;
    },
  ): Promise<Briefing & { images: readonly InputImage[] }> {
    const agent = this.#state.deps.agents.require(agentId);
    const participant = this.#state.deps.conversations.participant(
      conversation.id,
      agentId,
    );
    if (!participant) {
      throw new Error("The agent left this conversation.");
    }
    const result = await this.briefingFor(
      conversation,
      participant,
      message,
      agent,
      true,
      options,
    );
    return result;
  }

  /* ---------------------------------------------------------------- what an agent is told */

  async filesFor(
    conversation: ConversationRecord,
    shown: readonly MessageRecord[],
    me: AgentSnapshot,
    options?: {
      sessionId?: string | null | undefined;
      images?: boolean | undefined;
    },
  ): Promise<
    Map<
      string,
      {
        lines: readonly string[];
        artifactLines: readonly string[];
        images: readonly InputImage[];
      }
    >
  > {
    const handed = new Map<
      string,
      {
        lines: readonly string[];
        artifactLines: readonly string[];
        images: readonly InputImage[];
      }
    >();
    let handing: Handing | undefined = undefined;
    for (const row of shown) {
      const files = filesOfRow(row);
      const citations = messageArtifactCitationsOf(row.data);
      if (files.length === 0 && citations.length === 0) {
        continue;
      }
      handing ??= await this.#files.handedTo(me, options);
      const told =
        files.length > 0
          ? await this.#state.deps.attachments.tell(
              this.#state.access.attachmentOwner(conversation),
              files,
              handing.onThisMachine,
              { machineId: me.machineId, images: handing.images },
            )
          : { lines: [], images: [] };

      const images: InputImage[] = [...told.images];
      const artifactLines =
        citations.length === 0
          ? []
          : await this.#describeArtifacts(citations, handing, me, images);

      handed.set(row.id, {
        lines: told.lines,
        artifactLines,
        images,
      });
    }
    return handed;
  }

  async #describeArtifacts(
    citations: ReturnType<typeof messageArtifactCitationsOf>,
    handing: Handing,
    me: AgentSnapshot,
    images: InputImage[],
  ): Promise<string[]> {
    const artifactLines: string[] = [];
    if (this.#state.deps.artifacts === undefined) {
      return artifactLines;
    }
    for (const cite of citations) {
      const detail = this.#state.deps.artifacts.get(cite.artifactId);
      if (detail === undefined) {
        artifactLines.push(
          `- Artifact ${cite.artifactId}: deleted or unavailable`,
        );
        continue;
      }
      const targetVer = cite.version ?? detail.currentVersion;
      const ver =
        detail.versions.find((entry) => entry.version === targetVer) ??
        detail.versions[0];
      if (ver === undefined) {
        artifactLines.push(
          `- Artifact "${detail.title}" (${detail.id}): version v${targetVer} unavailable`,
        );
        continue;
      }
      const baseMime = (ver.contentType.split(";")[0] ?? "")
        .trim()
        .toLowerCase();
      const isRasterImage =
        isPictureType(baseMime) && baseMime !== "image/svg+xml";
      if (isRasterImage) {
        let placedPath: string | undefined = undefined;
        if (handing.onThisMachine) {
          placedPath = this.#state.deps.artifacts.filePathOf(
            detail.id,
            ver.version,
            ver.filename,
          );
        } else if (
          me.machineId !== null &&
          this.#state.deps.pushArtifactToRemote !== undefined
        ) {
          try {
            const { bytes } = await this.#state.deps.artifacts.readBytes(
              detail.id,
              ver.version,
            );
            placedPath = await this.#state.deps.pushArtifactToRemote(
              me.machineId,
              `${detail.id}-v${ver.version}-${ver.filename}`,
              bytes,
            );
          } catch {
            placedPath = undefined;
          }
        }
        if (
          placedPath !== undefined &&
          handing.images &&
          images.length < MAX_IMAGES
        ) {
          images.push({ path: placedPath, mediaType: baseMime });
          artifactLines.push(
            `- Artifact "${detail.title}" (artifact_id: ${detail.id}, v${ver.version}, ${detail.kind}, ${ver.filename}, ${fileSize(ver.size)}): image attached and readable at ${placedPath}`,
          );
        } else {
          artifactLines.push(
            `- Artifact "${detail.title}" (artifact_id: ${detail.id}, v${ver.version}, ${detail.kind}, ${ver.filename}, ${fileSize(ver.size)})${placedPath !== undefined && placedPath !== "" ? `: open at ${placedPath}` : ""}. Call read_artifact(artifact_id="${detail.id}", version=${ver.version}) if needed.`,
          );
        }
      } else {
        artifactLines.push(
          `- Artifact "${detail.title}" (artifact_id: ${detail.id}, v${ver.version}, ${detail.kind}, ${ver.filename}, ${fileSize(ver.size)}). Call read_artifact(artifact_id="${detail.id}", version=${ver.version}) to read its content.`,
        );
      }
    }

    return artifactLines;
  }

  handoffBefore(id: string, before: number): string {
    const { messages, hasMore } = this.#state.deps.timeline.page(
      id,
      before,
      SWITCH_HISTORY_ROWS,
    );
    return projectHandoff(messages, hasMore, (row) => this.#nameOf(row));
  }

  /**
   * Every message, for a direct chat whose session is new and the conversation is not. Undefined
   * when there is nothing before the message that woke it.
   */
  async transferFor(
    conversation: ConversationRecord,
    trigger: MessageRecord,
    me: AgentSnapshot,
    options?: {
      sessionId?: string | null | undefined;
      images?: boolean | undefined;
    },
  ): Promise<(Briefing & { images: readonly InputImage[] }) | undefined> {
    const handedOff =
      Boolean(conversation.directAgentId) &&
      (conversation.stewardId !== conversation.directAgentId ||
        this.#state.deps.timeline
          .after(conversation.id, 0)
          .some(
            (row) =>
              row.seq < trigger.seq &&
              row.kind === "system" &&
              row.data.event === "agent_switched",
          ));
    if (handedOff) {
      const background = this.handoffBefore(conversation.id, trigger.seq);
      if (!background) {
        return undefined;
      }
      const handed = await this.filesFor(conversation, [trigger], me, options);
      const files = handed.get(trigger.id);
      return {
        text:
          background +
          [
            trigger.text,
            ...(files?.lines ?? []),
            ...(files?.artifactLines ?? []),
          ].join("\n"),
        seen: trigger.seq,
        images: files?.images ?? [],
      };
    }
    // The reserved reply and later queued messages are not prior history.
    const history = this.#state.deps.timeline
      .after(conversation.id, 0)
      .filter((row) => row.seq < trigger.seq);
    if (history.length === 0) {
      return undefined;
    }
    const shown = [...history, trigger];
    const handed = await this.filesFor(conversation, shown, me, options);
    const transferred = messageHandoff({
      meName: me.name,
      me: me.id,
      rows: shown,
      trigger,
      nameOf: (message) => this.#nameOf(message),
      filesOf: (message) => {
        const entry = handed.get(message.id);
        return [...(entry?.lines ?? []), ...(entry?.artifactLines ?? [])];
      },
    });
    if (transferred === undefined) {
      return undefined;
    }
    return {
      ...transferred,
      images: handed.get(trigger.id)?.images ?? [],
    };
  }

  /**
   * What the agent is told for this wake, and how far that brings it: the rows it has not seen,
   * and then the row that woke it.
   */
  async briefingFor(
    conversation: ConversationRecord,
    participant: {
      agentId: string;
      lastSeq: number;
      sessionId: string | null;
    },
    trigger: MessageRecord,
    me: AgentSnapshot,
    joining = false,
    options?: {
      sessionId?: string | null | undefined;
      images?: boolean | undefined;
      replyId?: string | undefined;
    },
  ): Promise<Briefing & { images: readonly InputImage[] }> {
    // The task scheduler delivers each pending message explicitly. Replaying
    // unseen rows here would leak queued messages into an earlier steer.
    const unseen = this.#state.access.scheduleFor(conversation)
      ? [trigger]
      : this.#state.deps.timeline.after(conversation.id, participant.lastSeq);
    // A queued trigger is already on the timeline, but its own turn will
    // deliver it. Exclude its attachments as well as its text from history.
    const deferred = new Set(
      unseen
        .filter(
          (row) =>
            (row.status === "queued" ||
              (row.status === "failed" &&
                row.data.code === "delivery_unknown")) &&
            row.agentId === me.id &&
            row.replyToId !== trigger.id,
        )
        .map((row) => row.replyToId),
    );
    for (const id of this.#state.steers.deferred(conversation.id, me.id)) {
      if (id !== trigger.id) {
        deferred.add(id);
      }
    }
    // Messages slated to steer this turn (later pending steers while a cold session opens, or
    // earlier sibling steers already joining the same reply) are delivered by `trySteer`,
    // never replayed as earlier background of this turn.
    const sameTurnSteer = (row: MessageRecord): boolean => {
      if (row.id === trigger.id) {
        return false;
      }
      if (
        row.seq > trigger.seq &&
        Array.isArray(row.data.joined) &&
        row.data.joined.includes(me.id)
      ) {
        return true;
      }
      if (options?.replyId === undefined) {
        return false;
      }
      return joinedReplyOf(row.data, me.id) === options.replyId;
    };
    const rows = unseen.filter(
      (row) => !deferred.has(row.id) && !sameTurnSteer(row),
    );
    const shown = rows.some((row) => row.id === trigger.id)
      ? rows
      : [...rows, trigger];
    const handed = await this.filesFor(conversation, shown, me, {
      sessionId: options?.sessionId ?? participant.sessionId,
      images: options?.images,
    });
    return {
      ...briefing({
        conversation: conversation.name,
        me: me.id,
        lastSeq: participant.lastSeq,
        rows,
        trigger,
        nameOf: (message) => this.#nameOf(message),
        agentName: (agentId) =>
          this.#state.deps.agents.get(agentId)?.name ?? "another agent",
        // Its own machine's paths, or the ones pushed onto another (`Attachments.tell`).
        filesOf: (message) => handed.get(message.id)?.lines ?? [],
        artifactsOf: (message) => handed.get(message.id)?.artifactLines ?? [],
        // A member holding no session is about to open one; one whose mark is back at the start
        // had its side rebuilt (`retireAgent`, `#replace`, a clearing, a rewind). Either way the
        // session that answers has none of the conversation in it, so it is told all of it again.
        // A steer (`joining`) lands in a live turn and never carries the fresh-session preamble.
        freshSession:
          !joining &&
          (participant.sessionId === null || participant.lastSeq === 0),
      }),
      // The images of the message that woke it: they go with this turn's first prompt.
      images: handed.get(trigger.id)?.images ?? [],
    };
  }

  #nameOf(message: MessageView): string {
    if (message.author === "user") {
      return "the user";
    }
    if (message.author === "system") {
      return "system";
    }
    return (
      this.#state.deps.agents.get(message.agentId ?? "")?.name ??
      "another agent"
    );
  }
}

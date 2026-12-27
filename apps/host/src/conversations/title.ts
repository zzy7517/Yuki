/*
 * Naming a chat after what was said in it.
 *
 * A single-member chat takes a fallback title immediately from its first message. By default
 * it follows the current runtime session's title when one is reported. Explicit first-message
 * and refinement modes keep the host in charge. Refinement runs independently of the reply.
 *
 * Nothing here is in the way of a chat: a failure leaves the title it had, says so in the log, and
 * never reaches the timeline. A name the user typed is never written over (`name_source`), and
 * neither is a title the user asked to take again while a tidy was running (every write asks the
 * chat to still read as it did when what is being written was read).
 *
 * The tidy is asked in a session of its own (`Sessions.oneshot`), never in the chat's: "give this
 * chat a name" is not something the chat's agent should remember, and the chat's own turn is the
 * one that must not wait.
 */
import {
  type ChatNamingMode,
  type ChatNamingSettings,
  CHAT_NAMING_MODES,
} from "@yuki/client-contracts";

import type { AgentSnapshot, Agents } from "../agents";
import type { Projects } from "../projects";
import type { SessionRecord, Sessions } from "../sessions";
import type { RunEnd } from "../sessions/fold";
import { adhdMode, ADHD_MODE_SETTING } from "../reply-style";
import type { Settings } from "../settings";
import { messageOf } from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";
import {
  cleanSessionTitle,
  deriveFromMessage,
  messageWords,
  namingPrompt,
  tidyTitle,
} from "./naming";
import { describeConversation } from "./scope";
import type { ConversationRecord, Conversations, Timeline } from "./store";

/** The setting's key: `ChatNamingSettings`; the default follows the native session. */
const NAMING_SETTING = "conversation.naming";

/** How long one tidy may take before the title it would fix is left as it is (Multica's 20 s). */
const TIDY_TIMEOUT_MS = 20_000;

/** What a try-out from the settings tidies, when the page has no sample of its own. */
const SAMPLE_TEXT =
  "The sidebar shows two chats with the same name after the update; can we tell them apart?";

/** Why there is no tidied title when the agent had its time and took longer: said in `试一次`. */
function outOfTime(timeoutMs: number): string {
  const seconds = timeoutMs / 1000;
  return `it did not answer within ${seconds < 1 ? "under 1" : Math.round(seconds)} s`;
}

/** What a host that was never told otherwise does: the first message until a native title arrives. */
const DEFAULT_NAMING: ChatNamingSettings = {
  mode: "session",
  agentId: null,
  model: null,
};

/** The naming settings as stored; anything unreadable is the default. */
export function namingSettings(
  settings: Pick<Settings, "get">,
): ChatNamingSettings {
  const raw = settings.get(NAMING_SETTING);
  const stored =
    typeof raw === "object" && raw !== null
      ? (raw as Record<string, unknown>)
      : {};
  return {
    mode: (CHAT_NAMING_MODES as readonly unknown[]).includes(stored.mode)
      ? (stored.mode as ChatNamingSettings["mode"])
      : DEFAULT_NAMING.mode,
    agentId:
      typeof stored.agentId === "string" && stored.agentId !== ""
        ? stored.agentId
        : null,
    model:
      typeof stored.model === "string" && stored.model !== ""
        ? stored.model
        : null,
  };
}

/** The conversations.settings section combines two independently stored preferences. */
export function chatSettings(
  settings: Pick<Settings, "get">,
): ChatNamingSettings {
  return { ...namingSettings(settings), adhdMode: adhdMode(settings) };
}

export function saveChatSettings(
  settings: Pick<Settings, "get" | "set" | "transaction">,
  input: {
    mode?: unknown;
    agentId?: unknown;
    model?: unknown;
    adhdMode?: boolean | undefined;
  },
): ChatNamingSettings {
  if (
    input.mode !== undefined &&
    !(CHAT_NAMING_MODES as readonly unknown[]).includes(input.mode)
  ) {
    throw new Error(
      `mode is one of ${CHAT_NAMING_MODES.join(", ")}, not ${JSON.stringify(input.mode)}`,
    );
  }
  for (const key of ["agentId", "model"] as const) {
    const value = input[key];
    if (value !== undefined && value !== null && typeof value !== "string") {
      throw new Error(
        `${key} is an id, or null for none, not ${JSON.stringify(value)}`,
      );
    }
  }
  return settings.transaction(() => {
    if (input.adhdMode !== undefined) {
      settings.set(ADHD_MODE_SETTING, input.adhdMode);
    }
    if (
      input.mode !== undefined ||
      input.agentId !== undefined ||
      input.model !== undefined
    ) {
      const current = namingSettings(settings);
      settings.set(NAMING_SETTING, {
        mode: (input.mode as ChatNamingMode | undefined) ?? current.mode,
        agentId:
          input.agentId === undefined
            ? current.agentId
            : (input.agentId as string | null),
        model:
          input.model === undefined
            ? current.model
            : (input.model as string | null),
      });
    }
    return chatSettings(settings);
  });
}

/**
 * What a tidy came to: a title, an answer with no usable title (`empty`), or a failure of the
 * turn itself (`failed`, with `why`), and how long it took.
 */
type Tidied =
  | { kind: "title"; title: string; elapsedMs: number }
  | { kind: "empty"; elapsedMs: number }
  | { kind: "failed"; why: string; elapsedMs: number };

interface TitleDeps {
  conversations: Conversations;
  timeline: Timeline;
  /** The project each chat is in: what kind of chat it is (`scope.ts`). */
  projects: Pick<Projects, "get">;
  agents: Agents;
  /** A turn of the host's own, for the tidy (`Sessions.oneshot`). */
  sessions: Sessions;
  /** What the user chose in `设置 › 聊天`. */
  settings: Pick<Settings, "get" | "set" | "transaction">;
  /** A chat's lists moved: its row says a new name now. */
  changed: (conversationIds: readonly string[]) => void;
  warn: (message: string) => void;
  now?: () => number;
  /** How long a tidy may take; a test hands in a short one. */
  tidyTimeoutMs?: number;
}

export class ChatTitles {
  readonly #conversations: Conversations;
  readonly #timeline: Timeline;
  readonly #projects: Pick<Projects, "get">;
  readonly #agents: Agents;
  readonly #sessions: Sessions;
  readonly #settings: Pick<Settings, "get" | "set" | "transaction">;
  readonly #changed: (conversationIds: readonly string[]) => void;
  readonly #warn: (message: string) => void;
  readonly #now: () => number;
  readonly #tidyTimeoutMs: number;
  /** The chats a tidy is under way for: one at a time for a chat, however often it is asked for. */
  readonly #tidying = new Set<string>();

  constructor(deps: TitleDeps) {
    this.#conversations = deps.conversations;
    this.#timeline = deps.timeline;
    this.#projects = deps.projects;
    this.#agents = deps.agents;
    this.#sessions = deps.sessions;
    this.#settings = deps.settings;
    this.#changed = deps.changed;
    this.#warn = deps.warn;
    this.#now = deps.now ?? Date.now;
    this.#tidyTimeoutMs = deps.tidyTimeoutMs ?? TIDY_TIMEOUT_MS;
  }

  #canName(chat: ConversationRecord): boolean {
    const policy = describeConversation(
      chat,
      this.#projects.get(chat.projectId),
    );
    if (chat.kind !== "group" || policy.scope === "task") {
      return false;
    }
    return (
      policy.scope === "project" || this.#conversations.directChat(chat.id)
    );
  }

  /**
   * The chat a session's title names. A session is its chat's own; an instance of an agent's
   * context in a project belongs to none (`SessionRecord.projectId`), and the runtime titles it
   * for the turn it was asked in, so the title names the chat of the turn it was titled in.
   */
  static chatOf(record: SessionRecord): string | null {
    return record.conversationId ?? record.spokeIn ?? null;
  }

  /** Leave the runtime free to name a single-member chat when following it. */
  followsSession(record: SessionRecord): boolean {
    if (
      record.purpose !== "chat" ||
      record.taskId !== null ||
      namingSettings(this.#settings).mode !== "session"
    ) {
      return false;
    }
    const id = ChatTitles.chatOf(record);
    // An instance of a project's context that no turn spoke in yet: its titles are read, and
    // name the chat of the turn that makes the runtime give them.
    if (id === null) {
      return record.projectId !== null;
    }
    const chat = this.#conversations.get(id);
    return (
      chat !== undefined && chat.nameSource !== "user" && this.#canName(chat)
    );
  }

  /** Give native titles the whole turn. A later notification still wins over a paid answer. */
  async afterTurn(record: SessionRecord, runId: string | null): Promise<void> {
    const naming = namingSettings(this.#settings);
    if (
      naming.mode !== "session" ||
      naming.agentId === null ||
      naming.agentId === "" ||
      this.#sessions.requestOf(record) !== null
    ) {
      return;
    }
    const id = ChatTitles.chatOf(record);
    if (id === null || id === "") {
      return;
    }
    if (record.taskId === null) {
      if (this.followsSession(record)) {
        await this.#refine(id, "session");
      }
      return;
    }
    if (runId === null || runId === "") {
      return;
    }
    const agent = this.#agents.get(naming.agentId);
    if (!agent) {
      return;
    }
    const first = this.#timeline.firstUserMessage(id);
    const words = first && messageWords(first).trim();
    if (
      words === undefined ||
      words === "" ||
      !this.#sessions.claimTaskTitle(record.id, runId)
    ) {
      return;
    }
    const result = await this.#tidy(agent, id, words);
    if (result.kind !== "title") {
      this.#warn(
        `[naming] task session kept its label: ${result.kind === "failed" ? result.why : "empty title"}`,
      );
      return;
    }
    if (namingSettings(this.#settings).mode === "session") {
      this.#sessions.setTaskSessionTitle(record, result.title, "model");
    }
  }

  fromSession(record: SessionRecord, raw: string): void {
    // A turn woken for a request of another agent answers as a chat of the project, and its
    // tools act for it; a title its runtime gives is not that chat's name to take.
    if (this.#sessions.requestOf(record) !== null) {
      return;
    }
    const id = ChatTitles.chatOf(record);
    if (id === null || !this.followsSession(record)) {
      return;
    }
    // Older hosts gave sessions "Agent · Chat" labels. Resuming can replay that label.
    const agent = this.#agents.get(record.agentId);
    if (agent && raw.trim().startsWith(`${agent.name} · `)) {
      return;
    }
    const title = cleanSessionTitle(raw);
    if (
      title !== undefined &&
      title !== "" &&
      this.#conversations.setSessionTitle(id, record.id, title, this.#now())
    ) {
      this.#changed([id]);
    }
  }

  /**
   * A user message landed, after the row is written and before the reply it started says
   * anything: when it is the first thing said in a chat of one, and nothing has named that chat
   * yet, the chat takes its title from it, and — once an agent was chosen for it — that agent
   * tidies the title. Never awaited by the send; a failure is the log's.
   */
  async afterUserMessage(
    conversationId: string,
    messageId: string,
  ): Promise<void> {
    try {
      const mode = namingSettings(this.#settings).mode;
      if (mode === "off") {
        return;
      }
      const conversation = this.#conversations.get(conversationId);
      if (
        conversation?.nameSource !== "agent" ||
        !this.#canName(conversation)
      ) {
        return;
      }
      const first = this.#timeline.firstUserMessage(conversationId);
      if (first === undefined || first.id !== messageId) {
        return;
      }
      const title = deriveFromMessage(first);
      if (title === undefined) {
        return;
      }
      if (
        !this.#conversations.setDerivedTitle(
          conversationId,
          conversation.name,
          title,
          this.#now(),
        )
      ) {
        return;
      }
      this.#changed([conversationId]);
      if (mode === "refined") {
        await this.#refine(conversationId);
      }
    } catch (error) {
      this.#warn(
        `[naming] naming a chat after its first message failed: ${messageOf(error)}`,
      );
    }
  }

  /**
   * Take a chat's name from its content again, when the user asked for it in the row's menu: the
   * title the first message gives is written at once, over whatever the chat was called (a name
   * the user typed included, since they asked for this one), and the one tidy a derived title
   * gets is asked for after it, out of the call's way. The chat as it reads with the title
   * written; the tidied one, when an agent was chosen and answers, is pushed later.
   *
   * Refused, and nothing changed, for anything but a chat this way names (`#canName`: a chat of
   * one agent's, or any chat of a project) and for a chat whose first message gives no title:
   * nothing said in it yet, or a picture alone. Such a chat keeps the name it has, and where that
   * name came from.
   */
  regenerate(conversationId: string): ConversationRecord {
    const conversation = this.#conversations.require(conversationId);
    if (!this.#canName(conversation)) {
      throw new Refusal(
        "not_a_chat",
        "only a chat of one agent's, or a chat of a project, is named after what is said in it",
      );
    }
    const first = this.#timeline.firstUserMessage(conversationId);
    const title = first === undefined ? undefined : deriveFromMessage(first);
    if (title === undefined) {
      throw new Refusal(
        "nothing_to_name_by",
        "nothing said in this chat gives it a name",
        { conversationId },
      );
    }
    // Asking for it is not automatic, so the title is written whatever the setting says; the
    // tidy stays the setting's to allow, since it is the one that spends something.
    this.#conversations.takeTitleAgain(conversationId, title, this.#now());
    this.#changed([conversationId]);
    // Not waited for. A model takes its time, and the call that asked must not: what a client
    // sends after `regenerateName` stands behind it until it is answered.
    void this.#refineAgain(conversationId);
    return this.#conversations.require(conversationId);
  }

  async #refineAgain(conversationId: string): Promise<void> {
    try {
      await this.#refine(conversationId);
    } catch (error) {
      this.#warn(
        `[naming] tidying the title of a chat again failed: ${messageOf(error)}`,
      );
    }
  }

  /**
   * What an agent answers for a sample, for `试一次` in the settings: the same prompt a title is
   * tidied with, and how long it took. Nothing is written, and the spending belongs to no chat.
   */
  async tryWith(
    agentId: string,
    text?: string,
  ): Promise<{ title: string | null; elapsedMs: number; error?: string }> {
    const agent = this.#agents.get(agentId);
    if (agent === undefined) {
      throw new Refusal("unknown_agent", `no agent is ${agentId}`, { agentId });
    }
    const tried = await this.#tidy(
      agent,
      null,
      text === undefined || text.trim() === "" ? SAMPLE_TEXT : text,
    );
    if (tried.kind === "title") {
      return { title: tried.title, elapsedMs: tried.elapsedMs };
    }
    if (tried.kind === "empty") {
      return { title: null, elapsedMs: tried.elapsedMs };
    }
    return {
      title: null,
      elapsedMs: tried.elapsedMs,
      error: tried.why,
    };
  }

  /**
   * The one tidy a chat gets, either immediately or after a turn without a title: the agent is
   * asked for a title in a session of its own, and the title replaces the derived one only while
   * the chat still reads as it did when it was asked. A failure of any kind leaves the derived
   * title, says so in the log, and is not asked again.
   */
  async #refine(
    conversationId: string,
    mode: "refined" | "session" = "refined",
  ): Promise<void> {
    const naming = namingSettings(this.#settings);
    if (naming.mode !== mode || naming.agentId === null) {
      return;
    }
    const conversation = this.#conversations.get(conversationId);
    if (conversation === undefined || conversation.kind !== "group") {
      return;
    }
    // One tidy a chat: what was tried is kept, whether it answered or not.
    if (
      conversation.nameSource !== "derived" ||
      conversation.nameGeneratedAt !== 0
    ) {
      return;
    }
    // And one at a time: asked for again while the agent is still writing, the answer on its
    // way is the answer. A second ask would be a second spend for the same title.
    if (this.#tidying.has(conversationId)) {
      return;
    }
    const agent = this.#agents.get(naming.agentId);
    if (agent === undefined) {
      return;
    }
    const first = this.#timeline.firstUserMessage(conversationId);
    if (first === undefined) {
      return;
    }
    const words = messageWords(first);
    // A message with no words (a file alone) named the chat after the file. There is nothing in
    // it for a model to make a better title of: asked with no message, it would make one up.
    if (words.trim() === "") {
      return;
    }

    const observed = conversation.name;
    this.#tidying.add(conversationId);
    let tried: Tidied;
    try {
      tried = await this.#tidy(agent, conversationId, words);
    } finally {
      this.#tidying.delete(conversationId);
    }
    if (tried.kind !== "title") {
      this.#conversations.markTitleTried(conversationId, this.#now());
      const why =
        tried.kind === "empty" ? "the answer held no title" : tried.why;
      this.#warn(
        `[naming] ${agent.name} did not tidy the title of a chat (${why}); it keeps the one it had`,
      );
      return;
    }
    if (namingSettings(this.#settings).mode !== mode) {
      return;
    }
    const written = this.#conversations.setRefinedTitle(
      conversationId,
      observed,
      tried.title,
      this.#now(),
    );
    // Somebody renamed the chat, or asked for its title again, while the agent was writing: what
    // it answered is dropped rather than written over what they chose.
    if (written) {
      this.#changed([conversationId]);
    }
  }

  /** One turn of the agent's own, asked to tidy a title; nothing of the chat's session is used. */
  async #tidy(
    agent: AgentSnapshot,
    conversationId: string | null,
    text: string,
  ): Promise<Tidied> {
    const started = Date.now();
    let answer: { text: string; end: RunEnd; timedOut: boolean };
    try {
      answer = await this.#sessions.oneshot(agent, {
        conversationId,
        cwd:
          this.#agents.ensureHome(agent.id).primary?.path ?? this.#agents.home,
        prompt: namingPrompt(text),
        name: `${agent.name} · naming`,
        timeoutMs: this.#tidyTimeoutMs,
      });
    } catch (error) {
      return {
        kind: "failed",
        why: messageOf(error),
        elapsedMs: Date.now() - started,
      };
    }
    if (answer.timedOut) {
      return {
        kind: "failed",
        why: outOfTime(this.#tidyTimeoutMs),
        elapsedMs: Date.now() - started,
      };
    }
    if (answer.end.status !== "completed") {
      return {
        kind: "failed",
        why:
          answer.end.status === "failed"
            ? answer.end.error
            : `it was ${answer.end.status}`,
        elapsedMs: Date.now() - started,
      };
    }
    const title = tidyTitle(answer.text);
    return title === undefined
      ? { kind: "empty", elapsedMs: Date.now() - started }
      : { kind: "title", title, elapsedMs: Date.now() - started };
  }
}

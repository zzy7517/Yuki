/*
 * Naming a chat after what was said in it.
 *
 * A chat of one member used to be called after its agent, and two chats with two agents of the
 * same name read the same in the sidebar. So the first thing the user says names the chat
 * (`deriveFromMessage`, for free), and — once an agent was chosen in `设置 › 聊天` — that agent
 * tidies the title once (`namingPrompt`, `tidyTitle`). Both steps are Multica's behaviour, not its
 * code (`server/internal/handler/chat_title.go`): the derived title is written at once and the
 * tidy runs after it, out of the way of the reply the message started.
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
import type { ChatNamingMode, ChatNamingSettings } from "@eta/client-contracts";
import { CHAT_NAMING_MODES } from "@eta/client-contracts";
import type { AgentSnapshot, Agents } from "../agents";
import type { Sessions } from "../sessions";
import type { RunEnd } from "../sessions/fold";
import type { Settings } from "../settings";
import { messageOf } from "../store";
import { Refusal } from "../wire";
import { deriveFromMessage, namingPrompt, tidyTitle } from "./naming";
import type { Conversations, Timeline } from "./store";

/** The setting's key: `ChatNamingSettings`; a host that never set it derives titles. */
const NAMING_SETTING = "conversation.naming";

/** How long one tidy may take before the title it would fix is left as it is (Multica's 20 s). */
const TIDY_TIMEOUT_MS = 20_000;

/** What a try-out from the settings tidies, when the page has no sample of its own. */
const SAMPLE_TEXT =
  "The sidebar shows two chats with the same name after the update; can we tell them apart?";

/** What a host that was never told otherwise does: a title from the first message, no tidy. */
const DEFAULT_NAMING: ChatNamingSettings = {
  mode: "derived",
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

/**
 * Check and keep what a caller asked for; a value the settings do not offer is refused, and
 * nothing is kept. It is one write of the whole setting, so a refused call changes nothing.
 */
export function saveNamingSettings(
  settings: Pick<Settings, "get" | "set" | "transaction">,
  input: { mode?: unknown; agentId?: unknown; model?: unknown },
): ChatNamingSettings {
  if (
    input.mode !== undefined &&
    !(CHAT_NAMING_MODES as readonly unknown[]).includes(input.mode)
  )
    throw new Error(
      `mode is one of ${CHAT_NAMING_MODES.join(", ")}, not ${JSON.stringify(input.mode)}`,
    );
  for (const key of ["agentId", "model"] as const) {
    const value = input[key];
    if (value !== undefined && value !== null && typeof value !== "string")
      throw new Error(
        `${key} is an id, or null for none, not ${JSON.stringify(value)}`,
      );
  }
  const current = namingSettings(settings);
  return settings.transaction(() => {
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
    return namingSettings(settings);
  });
}

/** What a tidy came to: a title, or why there is none, and how long it was asked for. */
type Tidied =
  | { title: string; elapsedMs: number }
  | { why: string; elapsedMs: number };

interface TitleDeps {
  conversations: Conversations;
  timeline: Timeline;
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
  readonly #agents: Agents;
  readonly #sessions: Sessions;
  readonly #settings: Pick<Settings, "get" | "set" | "transaction">;
  readonly #changed: (conversationIds: readonly string[]) => void;
  readonly #warn: (message: string) => void;
  readonly #now: () => number;
  readonly #tidyTimeoutMs: number;

  constructor(deps: TitleDeps) {
    this.#conversations = deps.conversations;
    this.#timeline = deps.timeline;
    this.#agents = deps.agents;
    this.#sessions = deps.sessions;
    this.#settings = deps.settings;
    this.#changed = deps.changed;
    this.#warn = deps.warn;
    this.#now = deps.now ?? Date.now;
    this.#tidyTimeoutMs = deps.tidyTimeoutMs ?? TIDY_TIMEOUT_MS;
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
      if (namingSettings(this.#settings).mode === "off") return;
      const conversation = this.#conversations.get(conversationId);
      if (conversation === undefined) return;
      // Only a chat of one is named: a group is named by its user, and Captain's chat is not a
      // row of the sidebar at all.
      if (
        conversation.kind !== "group" ||
        this.#conversations.participants(conversationId).length !== 1
      )
        return;
      // A name that came from the content already is not taken again on the next message.
      if (conversation.nameSource !== "agent") return;
      const first = this.#timeline.firstUserMessage(conversationId);
      if (first === undefined || first.id !== messageId) return;
      this.#derive(conversationId);
      await this.#refine(conversationId);
    } catch (error) {
      this.#warn(
        `[naming] naming a chat after its first message failed: ${messageOf(error)}`,
      );
    }
  }

  /**
   * Take a chat's name from its content again, when the user asked for it in the row's menu: the
   * title is derived again from the first message, and tidied again once when an agent was
   * chosen. Refused for anything but a chat of one, which is the only kind named this way.
   */
  async regenerate(conversationId: string): Promise<void> {
    const conversation = this.#conversations.require(conversationId);
    if (
      conversation.kind !== "group" ||
      this.#conversations.participants(conversationId).length !== 1
    )
      throw new Refusal(
        "not_a_chat",
        "only a chat of one is named after what is said in it",
      );
    this.#conversations.resetTitle(conversationId);
    // Asking for it is not automatic, so it is done whatever the setting says; the tidy stays
    // the setting's to allow, since it is the one that spends something.
    this.#derive(conversationId);
    await this.#refine(conversationId);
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
    if (agent === undefined)
      throw new Refusal("unknown_agent", `no agent is ${agentId}`, { agentId });
    const tried = await this.#tidy(
      agent,
      null,
      text === undefined || text.trim() === "" ? SAMPLE_TEXT : text,
    );
    return "title" in tried
      ? { title: tried.title, elapsedMs: tried.elapsedMs }
      : {
          title: null,
          elapsedMs: tried.elapsedMs,
          error: tried.why,
        };
  }

  /** The title the first thing said in a chat gives it: written once, and never over a rename. */
  #derive(conversationId: string): boolean {
    const conversation = this.#conversations.get(conversationId);
    if (conversation === undefined) return false;
    const first = this.#timeline.firstUserMessage(conversationId);
    if (first === undefined) return false;
    const title = deriveFromMessage(first);
    // Nothing to take: pictures alone, or space. The chat keeps the name it has.
    if (title === undefined) return false;
    const written = this.#conversations.setDerivedTitle(
      conversationId,
      conversation.name,
      title,
      this.#now(),
    );
    if (written) this.#changed([conversationId]);
    return written;
  }

  /**
   * The one tidy a chat gets, when an agent was chosen for it (`mode: "refined"`): the agent is
   * asked for a title in a session of its own, and the title replaces the derived one only while
   * the chat still reads as it did when it was asked. A failure of any kind leaves the derived
   * title, says so in the log, and is not asked again.
   */
  async #refine(conversationId: string): Promise<void> {
    const naming = namingSettings(this.#settings);
    if (naming.mode !== "refined" || naming.agentId === null) return;
    const conversation = this.#conversations.get(conversationId);
    if (conversation === undefined || conversation.kind !== "group") return;
    // One tidy a chat: what was tried is kept, whether it answered or not.
    if (
      conversation.nameSource !== "derived" ||
      conversation.nameGeneratedAt !== 0
    )
      return;
    const agent = this.#agents.get(naming.agentId);
    if (agent === undefined) return;
    const first = this.#timeline.firstUserMessage(conversationId);
    if (first === undefined) return;

    const observed = conversation.name;
    const tried = await this.#tidy(agent, conversationId, first.text);
    if ("why" in tried) {
      this.#conversations.markTitleTried(conversationId, this.#now());
      this.#warn(
        `[naming] ${agent.name} did not tidy the title of a chat (${tried.why}); it keeps the one it had`,
      );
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
    if (written) this.#changed([conversationId]);
  }

  /** One turn of the agent's own, asked to tidy a title; nothing of the chat's session is used. */
  async #tidy(
    agent: AgentSnapshot,
    conversationId: string | null,
    text: string,
  ): Promise<Tidied> {
    const started = Date.now();
    let answer: { text: string; end: RunEnd };
    try {
      answer = await this.#sessions.oneshot(agent, {
        conversationId,
        cwd: this.#agents.ensureHome(agent.id).path,
        prompt: namingPrompt(text),
        name: `${agent.name} · naming`,
        timeoutMs: this.#tidyTimeoutMs,
      });
    } catch (error) {
      return { why: messageOf(error), elapsedMs: Date.now() - started };
    }
    if (answer.end.status !== "completed")
      return {
        why:
          answer.end.status === "failed"
            ? answer.end.error
            : `it was ${answer.end.status}`,
        elapsedMs: Date.now() - started,
      };
    const title = tidyTitle(answer.text);
    return title === undefined
      ? { why: "the answer held no title", elapsedMs: Date.now() - started }
      : { title, elapsedMs: Date.now() - started };
  }
}

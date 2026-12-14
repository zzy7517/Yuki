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
 * neither is a title the user asked to take again while a tidy was running (the writes are
 * conditional on what was read).
 */
import type { ChatNamingSettings } from "@eta/client-contracts";
import { CHAT_NAMING_MODES } from "@eta/client-contracts";
import type { Settings } from "../settings";
import { messageOf } from "../store";
import { deriveFromMessage } from "./naming";
import type { Conversations, Timeline } from "./store";

/** The setting's key: `ChatNamingSettings`; a host that never set it derives titles. */
const NAMING_SETTING = "conversation.naming";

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

interface TitleDeps {
  conversations: Conversations;
  timeline: Timeline;
  /** What the user chose in `设置 › 聊天`. */
  settings: Pick<Settings, "get">;
  /** A chat's lists moved: its row says a new name now. */
  changed: (conversationIds: readonly string[]) => void;
  warn: (message: string) => void;
  now?: () => number;
}

export class ChatTitles {
  readonly #conversations: Conversations;
  readonly #timeline: Timeline;
  readonly #settings: Pick<Settings, "get">;
  readonly #changed: (conversationIds: readonly string[]) => void;
  readonly #warn: (message: string) => void;
  readonly #now: () => number;

  constructor(deps: TitleDeps) {
    this.#conversations = deps.conversations;
    this.#timeline = deps.timeline;
    this.#settings = deps.settings;
    this.#changed = deps.changed;
    this.#warn = deps.warn;
    this.#now = deps.now ?? Date.now;
  }

  /**
   * A user message landed, after the row is written and before the reply it started says
   * anything: when it is the first thing said in a chat of one, and nothing has named that chat
   * yet, the chat takes its title from it. Never awaited by the send; a failure is the log's.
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
    } catch (error) {
      this.#warn(
        `[naming] naming a chat after its first message failed: ${messageOf(error)}`,
      );
    }
  }

  /** Everything said in a chat moved: its name is the title of what said something first. */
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
}

import {
  CHAT_RETENTION_DAYS,
  DEFAULT_CHAT_RETENTION_DAYS,
  type ChatArchiveSettings,
  type ChatRetentionDays,
} from "@yuki/client-contracts";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import type { Settings } from "../settings";
import { messageOf } from "@yuki/host-core/store";
import { op, Refusal } from "@yuki/host-core/wire";
import type { Conversations } from "./store";

const KEY = "conversations.deleteAfterDays";
const HOUR = 60 * 60 * 1000;

function isDays(value: unknown): value is ChatRetentionDays {
  return CHAT_RETENTION_DAYS.some((days) => days === value);
}

export function chatArchiveSettings(settings: Settings): ChatArchiveSettings {
  const value = settings.get(KEY);
  if (value === undefined && !settings.has(KEY)) {
    return { deleteAfterDays: DEFAULT_CHAT_RETENTION_DAYS };
  }
  // If the saved preference cannot be read, keep the archive intact.
  return { deleteAfterDays: isDays(value) ? value : null };
}

/** The host owns retention even when no client is following the archive. */
export function registerChatArchive(deps: {
  wire: Wire;
  conversations: Conversations;
  settings: Settings;
  now: () => number;
  timer?: boolean | undefined;
  warn: (message: string) => void;
  removed: (ids: string[]) => void;
}): () => void {
  const { wire, conversations, settings } = deps;
  const due = (days: ChatRetentionDays | null): string[] =>
    days === null
      ? []
      : conversations.deleteArchived({
          through: deps.now() - days * 24 * HOUR,
        });
  function sweep(): void {
    try {
      const deleted = due(chatArchiveSettings(settings).deleteAfterDays);
      if (deleted.length > 0) {
        deps.removed(deleted);
      }
    } catch (error) {
      deps.warn(`[conversations] archive cleanup failed: ${messageOf(error)}`);
    }
  }
  const save = op(wire, "conversations", "setArchiveSettings", (args) => {
    const days = args.nullableInteger("deleteAfterDays");
    if (days !== null && !isDays(days)) {
      throw new Refusal("bad_args", "Choose a chat retention period or null.");
    }
    const deleted = settings.transaction(() => {
      settings.set(KEY, days);
      return due(days);
    });
    if (deleted.length > 0) {
      deps.removed(deleted);
    } else {
      wire.pushNow("conversations");
    }
    return { settings: { deleteAfterDays: days } };
  });
  const remove = op(wire, "conversations", "deleteArchived", (args) => {
    const ids = args.strings("conversationIds");
    if (ids.length === 0) {
      throw new Refusal("bad_args", "Choose archived chats.");
    }
    const deleted = conversations.deleteArchived({ ids });
    if (deleted.length > 0) {
      deps.removed(deleted);
    }
    return { deleted };
  });
  let timer: ReturnType<typeof setInterval> | undefined;
  if (deps.timer !== false) {
    sweep();
    timer = setInterval(sweep, HOUR);
    timer.unref();
  }
  return () => {
    clearInterval(timer);
    save();
    remove();
  };
}

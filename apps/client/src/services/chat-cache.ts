import type {
  ConversationSummary,
  TimelineSection,
} from "@eta/client-contracts";
import { Storage } from "nsh";
import type { HostAddress } from "./host";

export interface ReadingPosition {
  id: string;
  offset: number;
}

export interface RecentChat {
  id: string;
  timeline?: TimelineSection;
  position?: ReadingPosition;
}

interface Snapshot {
  machine: string;
  list?: ConversationSummary[];
  recent: RecentChat[];
}

// Keep a bounded preview per host. A single write replaces both the LRU and its contents,
// so interrupted writes and eviction cannot leave unreferenced message blobs behind.
const maxCharacters = 1_000_000;
const maxChats = 4;

function keyFor(address: HostAddress): string | undefined {
  const prefix = `yuki.chat-preview.v1:${address.origin}`;
  if (!address.token) {
    return prefix;
  }
  try {
    return (
      prefix +
      ":" +
      crypto.createHash("sha256").update(address.token).digest("hex")
    );
  } catch {
    return undefined;
  }
}

function parse(raw: string): Snapshot | undefined {
  const saved: Snapshot = JSON.parse(raw);
  if (
    raw.length > maxCharacters ||
    typeof saved.machine !== "string" ||
    !saved.machine ||
    !Array.isArray(saved.recent) ||
    saved.recent.length > maxChats
  ) {
    return;
  }
  if (
    saved.list &&
    (!Array.isArray(saved.list) ||
      !saved.list.every(
        (row) =>
          typeof row.id === "string" &&
          typeof row.name === "string" &&
          Array.isArray(row.participants),
      ))
  ) {
    return;
  }
  for (const chat of saved.recent) {
    if (typeof chat.id !== "string") {
      return;
    }
    if (
      chat.position &&
      (typeof chat.position.id !== "string" ||
        !Number.isFinite(chat.position.offset))
    ) {
      return;
    }
    if (
      chat.timeline &&
      (!Array.isArray(chat.timeline.messages) ||
        !chat.timeline.messages.every(
          (row) =>
            row.conversationId === chat.id &&
            typeof row.id === "string" &&
            typeof row.text === "string" &&
            typeof row.thinking === "string" &&
            Array.isArray(row.mentions) &&
            row.data,
        ))
    ) {
      return;
    }
  }
  return saved;
}

export function createChatCache(address: HostAddress): {
  load: () => Promise<void>;
  flush: () => Promise<void>;
  hasList: () => boolean;
  identify(machine: string | undefined): void;
  list: () => ConversationSummary[] | undefined;
  rememberList(list: ConversationSummary[]): void;
  read: (id: string) => RecentChat | undefined;
  rememberTimeline(id: string, timeline: TimelineSection): void;
  rememberPosition(id: string, position: ReadingPosition | undefined): void;
} {
  const key = keyFor(address);
  let saved: Snapshot | undefined;
  let current: Snapshot | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writes = Promise.resolve();

  async function load(): Promise<void> {
    if (!key) {
      return;
    }
    try {
      const raw = await Storage.getItem(key);
      if (raw && !current) {
        saved = parse(raw);
      }
    } catch {
      // Storage is optional. A fresh subscription repairs a malformed preview.
    }
  }

  function flush(): Promise<void> {
    if (timer === undefined) {
      return writes;
    }
    clearTimeout(timer);
    timer = undefined;
    if (!current || !key) {
      return writes;
    }
    const { machine, list, recent } = current;
    const snapshot: Snapshot = { machine, list, recent: [] };
    let remaining = maxCharacters - JSON.stringify(snapshot).length;
    if (remaining < 0) {
      delete snapshot.list;
      remaining = maxCharacters - JSON.stringify(snapshot).length;
    }
    for (let chat of recent) {
      let size = JSON.stringify(chat).length + 1;
      // Several task pages can fit in memory but exceed the disk preview
      // budget together. Keep the answers and process order in preference
      // to tool output. Only the serialized preview loses those details.
      if (
        size > remaining &&
        chat.timeline?.messages.some((row) => row.data.taskRunId)
      ) {
        const messages = chat.timeline.messages.map((row) => {
          const { activity } = row.data;
          if (!row.data.taskRunId || !Array.isArray(activity)) {
            return row;
          }
          return {
            ...row,
            data: {
              ...row.data,
              activity: activity.map((call) => ({
                ...call,
                output: undefined,
              })),
            },
          };
        });
        chat = { ...chat, timeline: { ...chat.timeline, messages } };
        size = JSON.stringify(chat).length + 1;
      }
      if (size <= remaining) {
        snapshot.recent.push(chat);
        remaining -= size;
      } else if (chat.position) {
        const place = { id: chat.id, position: chat.position };
        const cost = JSON.stringify(place).length + 1;
        if (cost <= remaining) {
          snapshot.recent.push(place);
          remaining -= cost;
        }
      }
    }
    const value = JSON.stringify(snapshot);
    writes = writes.then(() => Storage.setItem(key, value)).catch(() => {});
    return writes;
  }

  function schedule(): void {
    if (key && timer === undefined) {
      timer = setTimeout(flush, 500);
    }
  }

  function update(id: string, fields: Partial<RecentChat>): void {
    if (!current) {
      return;
    }
    const recent = current.recent;
    const index = recent.findIndex((chat) => chat.id === id);
    const previous = index < 0 ? undefined : recent.splice(index, 1)[0];
    recent.unshift({ id, ...previous, ...fields });
    recent.length = Math.min(recent.length, maxChats);
    schedule();
  }

  return {
    load,
    flush,
    hasList: (): boolean => Boolean(saved?.list || current?.list),
    // Only an authenticated hello identifies the data directory behind this address.
    identify(machine: string | undefined): void {
      if (!machine || machine !== current?.machine) {
        current = !machine
          ? undefined
          : saved?.machine === machine
            ? saved
            : { machine, recent: [] };
        saved = undefined;
      }
    },
    list: (): ConversationSummary[] | undefined => current?.list,
    rememberList(list: ConversationSummary[]): void {
      if (!current || current.list === list) {
        return;
      }
      current.list = list;
      schedule();
    },
    read: (id: string): RecentChat | undefined =>
      current?.recent.find((chat): boolean => chat.id === id),
    rememberTimeline(id: string, timeline: TimelineSection): void {
      // Held messages and the outbox belong to the live subscription and composer.
      update(id, {
        timeline: {
          messages: timeline.messages,
          hasMore: timeline.hasMore,
          held: [],
        },
      });
    },
    rememberPosition(id: string, position: ReadingPosition | undefined): void {
      update(id, { position });
    },
  };
}

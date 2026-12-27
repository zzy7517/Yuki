import {
  taskMessageMeta,
  type ConversationSummary,
  type TimelineSection,
} from "@yuki/client-contracts";
import { Storage } from "nsh";
import { hostStorageKey, type HostAddress } from "./host-storage-key";

export interface ReadingPosition {
  id: string;
  offset: number;
}

interface RecentChat {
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
/** Idle window before persisting non-urgent updates; streaming resets this so hot loops never stringify. */
const IDLE_FLUSH_MS = 2000;

function isStreamingTimeline(timeline: TimelineSection): boolean {
  for (let i = timeline.messages.length - 1; i >= 0; i--) {
    const row = timeline.messages[i]!;
    if (
      row.author === "agent" &&
      (row.status === "queued" ||
        row.status === "working" ||
        row.status === "stopping")
    ) {
      return true;
    }
  }
  return false;
}

function keyFor(address: HostAddress): string | undefined {
  return hostStorageKey("yuki.chat-preview.v1", address);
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

interface SerializedChatEntry {
  chat: RecentChat;
  json: string;
  strippedJson?: string;
  positionJson?: string;
}

async function persist(
  previous: Promise<void>,
  key: string,
  value: string,
): Promise<void> {
  try {
    await previous;
    await Storage.setItem(key, value);
  } catch {
    // A preview can be rebuilt from the next host snapshot.
  }
}

export function createChatCache(address: HostAddress) {
  const key = keyFor(address);
  let saved: Snapshot | undefined;
  let current: Snapshot | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let switchFlushQueued = false;
  let dirty = false;
  let activeChatId: string | undefined;
  const streamingChats = new Set<string>();
  let cachedListRef: ConversationSummary[] | undefined;
  let cachedListJson: string | undefined;
  const serializedChats = new Map<string, SerializedChatEntry>();
  let writes = Promise.resolve();

  function listJsonOf(
    list: ConversationSummary[] | undefined,
  ): string | undefined {
    if (list === undefined) {
      return undefined;
    }
    if (cachedListRef !== list || cachedListJson === undefined) {
      cachedListRef = list;
      cachedListJson = JSON.stringify(list);
    }
    return cachedListJson;
  }

  function serializedChatOf(chat: RecentChat): SerializedChatEntry {
    const cached = serializedChats.get(chat.id);
    if (cached && cached.chat === chat) {
      return cached;
    }
    const entry: SerializedChatEntry = {
      chat,
      json: JSON.stringify(chat),
    };
    serializedChats.set(chat.id, entry);
    return entry;
  }

  function strippedChatJsonOf(entry: SerializedChatEntry): string | undefined {
    if (entry.strippedJson !== undefined) {
      return entry.strippedJson;
    }
    const chat = entry.chat;
    if (
      chat.timeline?.messages.some(
        (row) => taskMessageMeta(row.data).taskRunId !== null,
      ) !== true
    ) {
      return undefined;
    }
    const messages = chat.timeline.messages.map((row) => {
      const { activity } = row.data;
      if (
        taskMessageMeta(row.data).taskRunId === null ||
        !Array.isArray(activity)
      ) {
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
    entry.strippedJson = JSON.stringify({
      ...chat,
      timeline: { ...chat.timeline, messages },
    });
    return entry.strippedJson;
  }

  function positionOnlyJsonOf(entry: SerializedChatEntry): string | undefined {
    if (!entry.chat.position) {
      return undefined;
    }
    if (entry.positionJson === undefined) {
      entry.positionJson = JSON.stringify({
        id: entry.chat.id,
        position: entry.chat.position,
      });
    }
    return entry.positionJson;
  }

  async function load(): Promise<void> {
    if (key === undefined || key === "") {
      return;
    }
    try {
      const raw = await Storage.getItem(key);
      if (raw !== null && raw !== "" && !current) {
        saved = parse(raw);
      }
    } catch {
      // Storage is optional. A fresh subscription repairs a malformed preview.
    }
  }

  async function flush(): Promise<void> {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    switchFlushQueued = false;
    if (!dirty) {
      return writes;
    }
    dirty = false;
    if (!current || key === undefined || key === "") {
      return writes;
    }
    const { machine, list, recent } = current;
    const machinePrefix = `{"machine":${JSON.stringify(machine)}`;
    const suffix = `,"recent":[]}`;
    let listPart = "";
    const listJson = listJsonOf(list);
    if (listJson !== undefined) {
      const candidate = `,"list":${listJson}`;
      if (
        machinePrefix.length + candidate.length + suffix.length <=
        maxCharacters
      ) {
        listPart = candidate;
      }
    }
    let remaining =
      maxCharacters - (machinePrefix.length + listPart.length + suffix.length);
    const recentJsons: string[] = [];
    const activeIds = new Set<string>();
    for (const chat of recent) {
      activeIds.add(chat.id);
      const entry = serializedChatOf(chat);
      let chatJson = entry.json;
      let size = chatJson.length + 1;
      // Several task pages can fit in memory but exceed the disk preview
      // budget together. Keep the answers and process order in preference
      // to tool output. Only the serialized preview loses those details.
      if (size > remaining) {
        const stripped = strippedChatJsonOf(entry);
        if (stripped !== undefined) {
          chatJson = stripped;
          size = chatJson.length + 1;
        }
      }
      if (size <= remaining) {
        recentJsons.push(chatJson);
        remaining -= size;
      } else {
        const placeJson = positionOnlyJsonOf(entry);
        if (placeJson !== undefined) {
          const cost = placeJson.length + 1;
          if (cost <= remaining) {
            recentJsons.push(placeJson);
            remaining -= cost;
          }
        }
      }
    }
    // Prune evicted chats from the per-chat serialization cache.
    for (const cachedId of serializedChats.keys()) {
      if (!activeIds.has(cachedId)) {
        serializedChats.delete(cachedId);
      }
    }
    const value = `${machinePrefix}${listPart},"recent":[${recentJsons.join(",")}]}`;
    writes = persist(writes, key, value);
    await writes;
  }

  function scheduleIdle(): void {
    dirty = true;
    if (key === undefined || key === "") {
      return;
    }
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, IDLE_FLUSH_MS);
  }

  function scheduleSwitchFlush(): void {
    dirty = true;
    if (key === undefined || key === "" || switchFlushQueued) {
      return;
    }
    switchFlushQueued = true;
    queueMicrotask(() => {
      if (!switchFlushQueued) {
        return;
      }
      switchFlushQueued = false;
      void flush();
    });
  }

  function update(
    id: string,
    fields: Partial<RecentChat>,
    mode: "idle" | "streaming" | "settled" = "idle",
  ): void {
    if (!current) {
      return;
    }
    const switched = activeChatId !== undefined && activeChatId !== id;
    activeChatId = id;
    const recent = current.recent;
    const index = recent.findIndex((chat) => chat.id === id);
    const previous = index < 0 ? undefined : recent.splice(index, 1)[0];
    recent.unshift({ id, ...previous, ...fields });
    recent.length = Math.min(recent.length, maxChats);
    if (mode === "settled") {
      dirty = true;
      void flush();
      return;
    }
    if (switched && dirty && mode !== "streaming") {
      scheduleSwitchFlush();
      return;
    }
    scheduleIdle();
  }

  return {
    load,
    flush,
    hasList: () => Boolean(saved?.list || current?.list),
    // Only an authenticated hello identifies the data directory behind this address.
    identify(machine: string | undefined): void {
      if (
        machine === undefined ||
        machine === "" ||
        machine !== current?.machine
      ) {
        if (machine === undefined || machine === "") {
          current = undefined;
        } else {
          current =
            saved?.machine === machine ? saved : { machine, recent: [] };
        }
        saved = undefined;
        serializedChats.clear();
        cachedListRef = undefined;
        cachedListJson = undefined;
        streamingChats.clear();
        activeChatId = undefined;
      }
    },
    list: () => current?.list,
    rememberList(list: ConversationSummary[]): void {
      if (!current || current.list === list) {
        return;
      }
      current.list = list;
      scheduleIdle();
    },
    read: (id: string) => current?.recent.find((chat) => chat.id === id),
    rememberTimeline(id: string, timeline: TimelineSection): void {
      const streaming = isStreamingTimeline(timeline);
      const wasStreaming = streamingChats.has(id);
      if (streaming) {
        streamingChats.add(id);
      } else {
        streamingChats.delete(id);
      }
      // Held messages and the outbox belong to the live subscription and composer.
      update(
        id,
        {
          timeline: {
            messages: timeline.messages,
            hasMore: timeline.hasMore,
            held: [],
          },
        },
        streaming ? "streaming" : wasStreaming ? "settled" : "idle",
      );
    },
    rememberPosition(id: string, position?: ReadingPosition): void {
      update(id, { position }, "idle");
    },
  };
}

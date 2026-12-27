import { scriptedCall } from "./scripted-call";
import type {
  MemoryCacheEntry,
  MemoryOverviewResult,
  MemorySessionEvent,
  MemorySessionSummary,
  MemorySettings,
} from "@yuki/client-contracts";
import { mount, Storage, View } from "nsh";
import { MemoryPage } from "../../src/pages/settings/memory";
import { createHost, Host } from "../../src/services/host";

const T0 = Date.UTC(2026, 11, 20, 10, 0);
const T1 = Date.UTC(2026, 11, 22, 13, 31);

const mkNote = (
  id: string,
  scope: string,
  key: string,
  value: string,
  sourceEventIds: number[] = [],
  status: MemoryCacheEntry["status"] = "active",
): MemoryCacheEntry => ({
  id,
  scope,
  key,
  value,
  sourceEventIds,
  sourceDate: "2026-12-20",
  hitCount: 1,
  status,
  supersededBy: null,
  createdAt: T0,
  updatedAt: T0,
  expiresAt: null,
});

const mkEv = (
  id: number,
  sessionId: string,
  seq: number,
  role: string,
  kind: string,
  content: string,
  toolName: string | null = null,
): MemorySessionEvent => ({
  id,
  sessionId,
  seq,
  ts: T1 + seq * 60_000,
  role,
  kind,
  toolName,
  filePath: null,
  isError: false,
  content,
  redacted: false,
  hasFullText: false,
});

const mkSess = (
  id: string,
  scope: string,
  title: string,
  summary: string,
  eventCount: number,
): MemorySessionSummary => ({
  id,
  scope,
  projectId: scope === "personal" ? null : scope.replace("project-", ""),
  conversationId: id,
  taskId: null,
  title,
  kind: "chat",
  startedAt: T1,
  updatedAt: T1,
  eventCount,
  summary,
  keywords: [],
  toolsUsed: [],
  startSeq: 1,
  endSeq: eventCount,
});

function Fixture(props: { mode: string }) {
  const host = createHost();
  let seqId = 10;
  const memory: MemorySettings = {
    enabled: false,
    provider: "mastra",
    agentId: null,
    hasKey: false,
    status: "idle",
    pending: 0,
    logIndex: { enabled: true, status: "idle" },
  };
  let notes = [
    mkNote("n1", "personal", "回复语言", "默认使用简洁中文回答", [101]),
    mkNote("n2", "personal", "旧习惯", "之前喜欢长篇输出", [], "invalidated"),
    mkNote(
      "n3",
      "project-setsuna",
      "代码合并策略",
      "统一使用 squash merge，提交前必须通过 CI",
      [201],
    ),
  ];
  const sessions: Record<string, MemorySessionSummary[]> = {
    personal: [mkSess("conv:h", "personal", "个人偏好讨论", "默认中文沟通", 1)],
    "project-setsuna": [
      mkSess(
        "conv:s",
        "project-setsuna",
        "记忆文档浏览器交互对齐",
        "确认三大标签页",
        4,
      ),
    ],
    "project-atlas": [],
  };
  const events: Record<string, MemorySessionEvent[]> = {
    "conv:h": [
      mkEv(
        101,
        "conv:h",
        1,
        "user",
        "user_msg",
        "以后跟我沟通一律用简洁中文，不要堆砌技术术语。",
      ),
    ],
    "conv:s": [
      mkEv(
        201,
        "conv:s",
        1,
        "user",
        "user_msg",
        "统一使用 squash merge，提交前必须通过 CI",
      ),
      mkEv(
        202,
        "conv:s",
        2,
        "tool",
        "tool_call",
        '{"path":"docs/subsystems/memory.md"}',
        "read_file",
      ),
      mkEv(
        203,
        "conv:s",
        3,
        "assistant",
        "assistant_msg",
        "已记录，后续 PR 均遵循 squash merge 规范。",
      ),
      mkEv(
        204,
        "conv:s",
        4,
        "assistant",
        "assistant_msg",
        "这是分页加载出来的第二页消息内容。",
      ),
    ],
  };
  const longTerm: Record<string, string> = {
    personal: "* 用户偏好简洁中文交流，避免暴露底层实现细节。",
    "project-setsuna":
      "* Setsuna 坚持纯 SQLite 非向量路线，不额外写双份 Markdown 文件。",
  };
  const activeCount = (s: string) =>
    notes.filter((n) => n.scope === s && n.status === "active").length;

  host.state.update((st) => ({
    ...st,
    status: "open",
    ops: [
      "conversations.setMemory",
      "conversations.testMemory",
      "conversations.readMemory",
      "memory.overview",
      "memory.readScope",
      "memory.setNote",
      "memory.removeNote",
      "memory.restoreNote",
      "memory.readEvents",
      "memory.searchSessions",
      "memory.readSession",
    ],
    targets: {
      ...st.targets,
      conversations: {
        version: 1,
        revisions: {},
        sections: {
          list: [],
          memory,
          globalLeader: { conversationId: "home", agentId: "ada" },
        },
      },
      machines: { version: 1, revisions: {}, sections: { list: [] } },
      agents: { version: 1, revisions: {}, sections: { list: [] } },
    },
  }));

  async function replyToHost(
    target: string,
    action: string,
    args?: unknown,
  ): Promise<unknown> {
    const a = (args ?? {}) as Record<string, unknown>;
    if (target !== "memory") {
      return { ok: true, memory };
    }
    const scope = String(a.scope ?? "personal");
    if (action === "overview") {
      const scopes: MemoryOverviewResult["scopes"] = [
        {
          scope: "personal",
          kind: "personal",
          name: "",
          notesCount: activeCount("personal"),
          sessionsCount: 1,
          updatedAt: T0,
        },
        {
          scope: "project-setsuna",
          kind: "project",
          projectId: "setsuna",
          name: "Setsuna",
          notesCount: activeCount("project-setsuna"),
          sessionsCount: 1,
          updatedAt: T1,
        },
        {
          scope: "project-atlas",
          kind: "project",
          projectId: "atlas",
          name: "Atlas",
          notesCount: 0,
          sessionsCount: 0,
          updatedAt: null,
        },
      ];
      return {
        dbPath: "/Users/yuki/.yuki/memory-log.db",
        dbSizeBytes: 128 * 1024,
        longTermDbPath: "/Users/yuki/.yuki/leader-memory.db",
        longTermDbSizeBytes: 64 * 1024,
        totalNotes: scopes.reduce((sum, s) => sum + s.notesCount, 0),
        totalSessions: 2,
        scopes,
      };
    }
    if (action === "readScope") {
      return {
        entries: notes.filter(
          (n) =>
            n.scope === scope &&
            (a.includeInactive === true || n.status === "active"),
        ),
        sessions: sessions[scope] ?? [],
        longTerm: {
          provider: "mastra",
          enabled: false,
          text: longTerm[scope] ?? "",
          hasMore: false,
        },
      };
    }
    if (action === "setNote") {
      const entry = mkNote(
        `n-${++seqId}`,
        scope,
        String(a.key),
        String(a.value),
      );
      notes = [entry, ...notes];
      return { entry };
    }
    if (action === "removeNote") {
      notes = notes.map((n) =>
        n.id === a.id ? { ...n, status: "invalidated" } : n,
      );
      return { removed: true };
    }
    if (action === "restoreNote") {
      const previous = notes.find((note) => note.id === a.id);
      if (!previous) {
        return { restored: false, entry: null };
      }
      const entry: MemoryCacheEntry = { ...previous, status: "active" };
      notes = notes.map((note) => (note.id === entry.id ? entry : note));
      return { restored: true, entry };
    }
    if (action === "readEvents") {
      const all = (sessions[scope] ?? []).flatMap((s) => events[s.id] ?? []);
      return {
        events: ((a.eventIds as number[]) ?? [])
          .map((id) => all.find((e) => e.id === id))
          .filter((e): e is MemorySessionEvent => Boolean(e))
          .map(({ id, content, ...rest }) => ({
            ...rest,
            eventId: id,
            scope,
            text: content,
            totalLength: content.length,
            offset: 0,
            limit: 1600,
            hasMore: false,
          })),
      };
    }
    if (action === "searchSessions") {
      const q = String(a.query ?? "").toLowerCase();
      return {
        hits: (sessions[scope] ?? []).flatMap((s) =>
          (events[s.id] ?? [])
            .filter((e) => e.content.toLowerCase().includes(q))
            .map(({ id, content, ...rest }) => ({
              ...rest,
              eventId: id,
              scope,
              sessionTitle: s.title,
              snippet: content,
            })),
        ),
      };
    }
    const sid = String(a.sessionId ?? "");
    const fromSeq = Number(a.fromSeq ?? 1);
    const all = events[sid] ?? [];
    const page =
      fromSeq === 1 ? all.slice(0, 3) : all.filter((e) => e.seq >= fromSeq);
    const last = page[page.length - 1]?.seq ?? fromSeq;
    const hasMore = all.some((e) => e.seq > last);
    const title =
      (sessions[scope] ?? []).find((s) => s.id === sid)?.title ?? sid;
    return {
      sessionId: sid,
      title,
      scope,
      events: page,
      truncated: false,
      totalEvents: all.length,
      hasMore,
      nextFromSeq: hasMore ? last + 1 : null,
    };
  }
  host.call = scriptedCall(replyToHost);

  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <MemoryPage phone={props.mode === "phone"} />
      </View>
    </Host.Provider>
  );
}

void Storage.getItem("mode").then((mode) =>
  mount(() => <Fixture mode={mode ?? ""} />),
);

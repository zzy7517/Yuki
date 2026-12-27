import { Button, Label } from "../../src/ui";
import type {
  ConversationInfo,
  ConversationArgs,
  ConversationResults,
  MemorySettings,
} from "@yuki/client-contracts";
import { mount, signal, Storage, View } from "nsh";

import { PhoneConversationInfo } from "../../src/pages/chat/conversation-info";
import {
  ConversationPanel,
  type PanelTab,
} from "../../src/pages/chat/conversation-panel";
import { MemoryPanel, memoryScope } from "../../src/pages/chat/memory-panel";
import { createHost, Host } from "../../src/services/host";

function Fixture(props: { mode: string }) {
  const host = createHost();
  const mode = props.mode;
  const id = signal(mode === "phone" || mode === "dual" ? "home" : "alpha");
  const sqliteMode = mode === "sqlite" || mode === "sqliteLegacy";
  const dualMode = mode === "dual";
  const memory: MemorySettings = {
    enabled: mode !== "phone" && !sqliteMode,
    provider: mode === "cloud" || mode === "noKey" ? "everos" : "mastra",
    hasKey: mode === "cloud",
    status: "idle",
    pending: 0,
    agentId: "ada",
    logIndex: {
      enabled: sqliteMode || dualMode,
      status: "idle",
    },
  };
  let cacheTick = 10;
  let cache: import("@yuki/client-contracts").MemoryCacheEntry[] = [
    {
      id: "hc_1",
      scope: "project-alpha",
      projectName: "alpha",
      key: "merge_policy",
      value: "Use squash merge",
      sourceEventIds: [1, 2, 3, 4, 5, 6],
      sourceDate: "2026-12-20",
      hitCount: 2,
      status: "active",
      supersededBy: null,
      createdAt: 2,
      updatedAt: 2,
      expiresAt: null,
    },
    {
      id: "hc_0",
      scope: "project-alpha",
      projectName: "alpha",
      key: "merge_policy",
      value: "Use merge commit",
      sourceEventIds: [],
      hitCount: 5,
      status: "superseded",
      supersededBy: "hc_1",
      createdAt: 1,
      updatedAt: 1,
      expiresAt: null,
    },
    {
      id: "hc_expired",
      scope: "project-alpha",
      projectName: "alpha",
      key: "stale_ttl_note",
      value: "Expired TTL cache entry",
      sourceEventIds: [],
      hitCount: 9,
      status: "active",
      supersededBy: null,
      createdAt: 1,
      updatedAt: 1,
      expiresAt: 1,
    },
  ];
  let evidenceCallCount = 0;
  let evidenceAvailable = true;
  let failNextEvidence = false;
  let lastEvidenceBatchSize = 0;
  function publish() {
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops:
        mode === "legacy"
          ? []
          : mode === "sqlite" || mode === "dual"
            ? [
                "conversations.readMemory",
                "conversations.readMemoryEvents",
                "conversations.searchMemory",
                "conversations.listMemoryCache",
                "conversations.invalidateMemoryCache",
                "conversations.restoreMemoryCache",
              ]
            : mode === "sqliteLegacy"
              ? [
                  "conversations.readMemory",
                  "conversations.searchMemory",
                  "conversations.listMemoryCache",
                  "conversations.invalidateMemoryCache",
                ]
              : ["conversations.readMemory"],
      targets: {
        ...state.targets,
        conversations: {
          version: 1,
          revisions: {},
          sections: {
            list: [],
            memory: { ...memory },
            globalLeader: { conversationId: "home", agentId: "ada" },
          },
        },
      },
    }));
  }
  publish();
  const info = (): ConversationInfo => ({
    id: id(),
    kind: "group",
    type: id() === "home" ? "free" : "project",
    projectId: `${id()}-project`,
    name: id(),
    goal: "",
    decided: "",
    archived: mode === "archived",
    isMain: id() !== "home" && mode !== "worker" && !sqliteMode,
    stewardId: "ada",
    readSeq: 0,
    lastSeq: 0,
    createdAt: 0,
    updatedAt: 0,
  });
  const reads = signal(0);
  const done = signal(false);
  let release: (() => void) | undefined;
  Object.assign(host, {
    async call(
      target: string,
      action: string,
      args: Record<string, unknown>,
    ): Promise<unknown> {
      if (target !== "conversations") {
        throw new Error("Unexpected target");
      }
      if (action === "readMemoryEvents") {
        evidenceCallCount += 1;
        const ids = Array.isArray(args.eventIds)
          ? (args.eventIds as number[])
          : [];
        lastEvidenceBatchSize = ids.length;
        if (failNextEvidence) {
          failNextEvidence = false;
          throw new Error("evidence backend error");
        }
        return {
          events:
            evidenceAvailable && ids.includes(1)
              ? [
                  {
                    eventId: 1,
                    sessionId: "conv:alpha",
                    scope: "project-alpha",
                    seq: 1,
                    ts: 1,
                    role: "user",
                    kind: "user_msg",
                    toolName: null,
                    filePath: null,
                    isError: false,
                    redacted: false,
                    hasFullText: false,
                    text: `Always use squash merge on main. (batch=${lastEvidenceBatchSize}, calls=${evidenceCallCount})`,
                    totalLength: 64,
                    offset: 0,
                    limit: 1200,
                    hasMore: false,
                  },
                ]
              : [],
        } satisfies ConversationResults["readMemoryEvents"];
      }
      if (action === "listMemoryCache") {
        const includeInactive = args.includeInactive === true;
        return {
          entries: includeInactive
            ? [...cache]
            : cache.filter(
                (item) =>
                  item.status === "active" &&
                  (item.expiresAt === null || item.expiresAt > Date.now()),
              ),
        } satisfies ConversationResults["listMemoryCache"];
      }
      if (action === "invalidateMemoryCache") {
        const cacheId = String(args.id ?? "");
        let invalidated = false;
        const nextTick = (cacheTick += 1);
        cache = cache.map((item) => {
          if (item.id === cacheId && item.status === "active") {
            invalidated = true;
            return {
              ...item,
              status: "invalidated" as const,
              updatedAt: nextTick,
            };
          }
          return item;
        });
        return {
          invalidated,
        } satisfies ConversationResults["invalidateMemoryCache"];
      }
      if (action === "restoreMemoryCache") {
        const cacheId = String(args.id ?? "");
        const targetItem = cache.find((item) => item.id === cacheId);
        if (
          !targetItem ||
          (targetItem.status !== "invalidated" &&
            targetItem.status !== "superseded")
        ) {
          return {
            restored: false,
            entry: null,
          } satisfies ConversationResults["restoreMemoryCache"];
        }
        const nextTick = (cacheTick += 1);
        let restoredEntry:
          | import("@yuki/client-contracts").MemoryCacheEntry
          | null = null;
        cache = cache.map((item) => {
          if (item.id === cacheId) {
            restoredEntry = {
              ...item,
              status: "active",
              supersededBy: null,
              expiresAt: null,
              updatedAt: nextTick,
            };
            return restoredEntry;
          }
          if (
            item.scope === targetItem.scope &&
            item.key === targetItem.key &&
            item.status === "active"
          ) {
            return {
              ...item,
              status: "superseded",
              supersededBy: cacheId,
              updatedAt: nextTick,
            };
          }
          return item;
        });
        return {
          restored: restoredEntry !== null,
          entry: restoredEntry,
        } satisfies ConversationResults["restoreMemoryCache"];
      }
      if (action === "searchMemory") {
        const query = String(args.query ?? "");
        if (query === "boom") {
          throw new Error("search backend error");
        }
        return {
          hits: query.includes("repro")
            ? [
                {
                  eventId: 42,
                  sessionId: "conv:alpha",
                  scope: "project-alpha",
                  seq: 7,
                  ts: 1,
                  role: "tool",
                  kind: "tool_call",
                  toolName: "run_command",
                  sessionTitle: "Alpha",
                  snippet: "cargo test --release --test leak_repro",
                },
              ]
            : [],
        } satisfies ConversationResults["searchMemory"];
      }
      if (action !== "readMemory") {
        throw new Error("Unexpected action");
      }
      const readArgs = args as unknown as ConversationArgs["readMemory"];
      const read = reads() + 1;
      reads.set(read);
      if (mode === "slow" && read === 1) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        done.set(true);
      }
      if (
        (mode === "error" && read === 1) ||
        (mode === "refreshError" && read === 2)
      ) {
        throw new Error("secret diagnostic");
      }
      const page = readArgs.page ?? 1;
      const readingLogIndex =
        readArgs.source === "log_index" ||
        (readArgs.source === undefined && sqliteMode);
      const sqlitePageText =
        page === 1
          ? [
              "L0 Hot Cache\n• merge_policy: Use squash merge [events 1]",
              "L1 Session Directory (L2 Raw Log Index)\n• conv:alpha [seq 1..7, 7 events]: Alpha summary",
            ].join("\n\n")
          : "L1 Session Directory (L2 Raw Log Index)\n• conv:alpha-p2 [seq 1..2, 2 events]: Page 2";
      return {
        provider: readingLogIndex ? "sqlite" : memory.provider,
        enabled: readingLogIndex
          ? (memory.logIndex?.enabled ?? false)
          : memory.enabled,
        text:
          mode === "empty"
            ? ""
            : readingLogIndex
              ? sqlitePageText
              : readArgs.conversationId + " observation " + page,
        hasMore: !readingLogIndex && memory.provider === "everos" && page === 1,
      } satisfies ConversationResults["readMemory"];
    },
  });
  const noop = () => {};
  const tab = signal<PanelTab>("Tasks");
  const model = signal("");
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Label>{done() ? "Released" : `Reads ${reads()}`}</Label>
        <Button
          label="Toggle memory"
          onPress={() => {
            memory.enabled = !memory.enabled;
            publish();
          }}
        />
        <Button
          label="Switch project"
          onPress={() => {
            id.set("beta");
          }}
        />
        <Button
          label="Switch service"
          onPress={() => {
            memory.provider = "everos";
            publish();
          }}
        />
        <Button
          label="Change key"
          onPress={() => {
            memory.revision = (memory.revision ?? 0) + 1;
            publish();
          }}
        />
        <Button label="Release" onPress={() => release?.()} />
        <Button
          label="Archive evidence"
          onPress={() => {
            evidenceAvailable = false;
          }}
        />
        <Button
          label="Fail next evidence"
          onPress={() => {
            failNextEvidence = true;
          }}
        />
        <If
          when={mode === "phone"}
          else={
            <If
              when={mode === "dual"}
              else={
                <If
                  when={memoryScope(host, id(), info())}
                  else={<Label>No memory offered</Label>}
                >
                  {(scope) => (
                    <MemoryPanel
                      id={id()}
                      scope={scope()}
                      source={
                        info().type === "project" && info().isMain !== true
                          ? "log_index"
                          : undefined
                      }
                      phone={false}
                    />
                  )}
                </If>
              }
            >
              <ConversationPanel
                id={id()}
                layout="desktop"
                drawer={false}
                global
                tab={tab}
                model={model}
                info={info()}
                members={[]}
                group={false}
                memberSteps=""
                onToggleSteps={noop}
                onInvite={noop}
                onRemove={noop}
                onTask={noop}
                onRelatedTask={noop}
                onCloseTask={noop}
                onCloseDrawer={noop}
              />
            </If>
          }
        >
          <PhoneConversationInfo
            id={id()}
            name="Leader"
            projects={[]}
            members={[]}
            info={info()}
            onClose={noop}
            onInspect={noop}
            onTask={noop}
          />
        </If>
      </View>
    </Host.Provider>
  );
}
void Storage.getItem("mode").then((mode) =>
  mount(() => <Fixture mode={mode ?? ""} />),
);

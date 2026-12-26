import { statSync } from "node:fs";
import { join } from "node:path";
import type { HostTool } from "@botiverse/oar/mcp";
import type {
  GlobalLeaderView,
  MemoryProvider,
  MemoryScopeOverview,
  MemorySettings,
  MemorySource,
} from "@yuki/client-contracts";
import type { Agents } from "../agents";
import type { Engine } from "../conversations/engine";
import { describeConversation, directRecipient } from "../conversations/scope";
import type { Wire } from "../pipe/wire-service";
import {
  HostPluginManager,
  type SessionConversationId,
  type SessionMemoryScope,
} from "../plugins";
import {
  MEMORY_LOG_PLUGIN_ID,
  MEMORY_LOG_TOOL_INSTRUCTIONS,
  MemoryLogPlugin,
} from "../plugins/memory-log";
import type { Projects } from "../projects";
import type { Sessions } from "../sessions";
import type { Settings } from "../settings";
import type { SshHosts } from "../ssh/hosts";
import type { Store } from "../store";
import { op, Refusal } from "../wire";
import { LeaderMemory, PERSONAL, preferenceText, projectScope } from "./index";

interface MemoryHost {
  store: Store;
  engine: Pick<Engine, "timeline" | "conversations">;
  globalLeader: () => GlobalLeaderView | null;
  settings: Settings;
  projects: Pick<Projects, "get" | "list" | "requirePrimary">;
  agents: Pick<Agents, "get" | "require" | "ensureHome">;
  sessions: Pick<Sessions, "oneshot">;
  wire: Wire;
  ssh: Pick<SshHosts, "online">;
  primaryId: string;
  dataDir: string;
  /** Shared host plugin manager; falls back to a local instance in isolated unit tests. */
  plugins?: HostPluginManager;
  warn: (line: string) => void;
}

export interface SessionMemoryToolResult {
  tools: readonly HostTool[];
  instructions?: string;
}

/** Collection, prompt injection, plugin MCP tools and the panel each have their own access rules. */
export function productMemory({
  store,
  engine,
  globalLeader,
  settings,
  projects,
  agents,
  sessions,
  wire,
  ssh,
  primaryId,
  dataDir,
  plugins: sharedPlugins,
  warn,
}: MemoryHost): {
  memory: LeaderMemory;
  plugins: HostPluginManager;
  memoryLog: MemoryLogPlugin;
  memoryNote: Engine["memoryNote"];
  sessionMemoryScope: (context: {
    agentId: string;
    conversationId: SessionConversationId;
    projectId?: string;
    taskId?: string;
  }) => SessionMemoryScope | undefined;
  sessionMemoryTools: (context: {
    agentId: string;
    conversationId: SessionConversationId;
    projectId?: string;
    taskId?: string;
  }) => SessionMemoryToolResult;
  executionMemorySession: (
    context: {
      agentId: string;
      conversationId: SessionConversationId;
      projectId?: string;
      taskId?: string;
    },
    detail: {
      projectId?: string | null | undefined;
      archivedAt?: number | null | undefined;
      executionConversationId?: string | undefined;
    },
  ) => string | undefined;
  registerMemory: () => (() => void)[];
  disposeMemory: () => void;
} {
  const plugins = sharedPlugins ?? new HostPluginManager({ dataDir, warn });

  const activeBrowserProjects = () =>
    projects.list().filter((p) => p.kind === "project" && !p.archived);

  const allActiveProjectScopes = (): string[] =>
    activeBrowserProjects().map((p) => projectScope(p.id));

  // Settings › Memory document browser strictly restricts access to `personal`
  // or currently active (unarchived, non-deleted) projects.
  const resolveBrowserScope = (rawScope: string): string | undefined => {
    const trimmed = rawScope.trim();
    if (trimmed === PERSONAL) return PERSONAL;
    for (const p of activeBrowserProjects()) {
      if (projectScope(p.id) === trimmed) return trimmed;
    }
    return undefined;
  };

  const requireBrowserScope = (rawScope: string): string => {
    const resolved = resolveBrowserScope(rawScope);
    if (resolved === undefined) {
      throw new Refusal(
        "memory_scope",
        "Choose personal memory or an active project.",
      );
    }
    return resolved;
  };

  const memoryLog = new MemoryLogPlugin({
    dataDir,
    hostDb: store.db,
    warn,
    resolvers: () => {
      // The leader can change between reads. Resolve it once for this synchronous pass.
      const globalLeaderId = globalLeader()?.conversationId;
      return {
        conversationScope: (row) => {
          if (row.deletedAt !== null) return undefined;
          const policy = describeConversation(
            {
              id: row.id,
              scope:
                row.scope === "task" ||
                row.scope === "project" ||
                row.scope === "free"
                  ? row.scope
                  : undefined,
              taskId: row.taskId,
              workspaceTaskId: row.workspaceTaskId,
              main: row.main === 1,
              archived: row.archived === 1,
            },
            {
              kind: row.projectKind === "agent_home" ? "agent_home" : "project",
              archived: row.projectArchived === 1,
            },
            { globalLeaderId },
          );
          switch (policy.memoryMode) {
            case "global_leader":
              return PERSONAL;
            case "task_worker":
            case "project_legacy_main":
            case "project_chat":
              return projectScope(row.projectId);
            case "none":
              return undefined;
          }
        },
        taskScope: (row) => {
          if (
            row.archived === 1 ||
            row.projectArchived === 1 ||
            row.projectKind !== "project"
          ) {
            return undefined;
          }
          return projectScope(row.projectId);
        },
      };
    },
  });
  plugins.register(memoryLog);

  const syncPluginActivation = (view: MemorySettings): void => {
    const shouldEnable = view.logIndex?.enabled === true;
    if (shouldEnable) {
      void plugins.enable(MEMORY_LOG_PLUGIN_ID).catch((error) => {
        warn(
          `[memory] failed to enable sqlite plugin: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    } else {
      void plugins.disable(MEMORY_LOG_PLUGIN_ID);
    }
  };

  // This scope is for a human opening the panel. Project chats never expose
  // personal observations, even if the same agent answers both chats.
  const visibleMemoryScope = (
    id: string,
    source?: MemorySource,
  ): string | undefined => {
    const chat = engine.conversations.get(id);
    if (!chat) return undefined;
    const project = projects.get(chat.projectId);
    const policy = describeConversation(chat, project, {
      globalLeaderId: globalLeader()?.conversationId,
    });
    switch (policy.memoryMode) {
      case "global_leader":
        return PERSONAL;
      case "project_legacy_main":
        return project ? projectScope(project.id) : undefined;
      case "project_chat":
        // Mastra / EverOS only show project memory on historical main chats;
        // SQLite log index also exposes project memory on ordinary project chats.
        if (source === "long_term") return undefined;
        return project && memory.view().logIndex?.enabled === true
          ? projectScope(project.id)
          : undefined;
      case "task_worker":
      case "none":
        return undefined;
    }
  };

  const searchScopesFor = (id: string): string[] | undefined => {
    const scope = visibleMemoryScope(id, "log_index");
    if (scope === undefined) return undefined;
    if (scope === PERSONAL) {
      return [PERSONAL, ...allActiveProjectScopes()];
    }
    return [scope];
  };

  const sessionMemoryScope = (context: {
    agentId: string;
    conversationId: SessionConversationId;
    projectId?: string;
    taskId?: string;
  }): SessionMemoryScope | undefined => {
    const resolvedConversationId =
      typeof context.conversationId === "function"
        ? context.conversationId()
        : context.conversationId;
    const chat =
      resolvedConversationId !== null
        ? engine.conversations.get(resolvedConversationId)
        : undefined;
    if (resolvedConversationId !== null && !chat) {
      return undefined;
    }
    const resolvedProjectId = chat?.projectId ?? context.projectId;
    const project = resolvedProjectId
      ? projects.get(resolvedProjectId)
      : undefined;
    const door = globalLeader();
    const policy = describeConversation(
      chat ?? { taskId: context.taskId },
      project,
      { globalLeaderId: door?.conversationId },
    );

    switch (policy.memoryMode) {
      case "none":
        return undefined;
      case "task_worker": {
        if (!project) return undefined;
        const scope = projectScope(project.id);
        return { scopes: [scope], writeScope: scope, role: "task_worker" };
      }
      case "global_leader":
        if (door?.agentId !== context.agentId) return undefined;
        return {
          scopes: [PERSONAL, ...allActiveProjectScopes()],
          writeScope: PERSONAL,
          role: "global_leader",
        };
      case "project_legacy_main": {
        if (!project) return undefined;
        const scope = projectScope(project.id);
        if (chat && directRecipient(chat) === context.agentId) {
          return {
            scopes: [PERSONAL, scope],
            writeScope: scope,
            role: "project_chat",
          };
        }
        return { scopes: [scope], writeScope: scope, role: "project_chat" };
      }
      case "project_chat": {
        if (!project) return undefined;
        if (!chat || directRecipient(chat) === context.agentId) {
          const scope = projectScope(project.id);
          return { scopes: [scope], writeScope: scope, role: "project_chat" };
        }
        return undefined;
      }
    }
  };

  const executionMemorySession = (
    context: {
      agentId: string;
      conversationId: SessionConversationId;
      projectId?: string;
      taskId?: string;
    },
    detail: {
      projectId?: string | null | undefined;
      archivedAt?: number | null | undefined;
      executionConversationId?: string | undefined;
    },
  ): string | undefined => {
    if (
      detail.archivedAt != null ||
      !detail.executionConversationId ||
      !detail.projectId ||
      !plugins.isEnabled(MEMORY_LOG_PLUGIN_ID)
    ) {
      return undefined;
    }
    const execChat = engine.conversations.get(detail.executionConversationId);
    if (!execChat || execChat.archived) return undefined;
    const targetProject = projects.get(detail.projectId);
    if (
      !targetProject ||
      targetProject.kind !== "project" ||
      targetProject.archived
    ) {
      return undefined;
    }
    const callerScope = sessionMemoryScope(context);
    if (!callerScope?.scopes.includes(projectScope(targetProject.id))) {
      return undefined;
    }
    return memoryLog.conversationSessionId(detail.executionConversationId);
  };

  const memory: LeaderMemory = new LeaderMemory({
    settings,
    dir: dataDir,
    changed: () => wire.pushNow("conversations"),
    warn,
    available: (id) => {
      const agent = agents.get(id);
      if (
        !agent ||
        agent.systemRole ||
        (agent.runtime !== "claude" && agent.runtime !== "codex")
      )
        return "missing";
      return agent.machineId &&
        agent.machineId !== primaryId &&
        !ssh.online(agent.machineId)
        ? "offline"
        : "ready";
    },
    generate: async (id, prompt, signal) => {
      const agent = agents.require(id);
      const cwd = projects.requirePrimary(agents.ensureHome(id)).path;
      const answer = await sessions.oneshot(agent, {
        cwd,
        conversationId: null,
        prompt,
        name: "Yuki memory",
        timeoutMs: 90000,
        restricted: true,
        signal,
      });
      if (
        answer.timedOut ||
        answer.end.status !== "completed" ||
        !answer.text.trim()
      )
        throw new Error("Memory model unavailable");
      return answer.text;
    },
    entry: (id) => {
      const row = engine.timeline.get(id);
      if (
        !row ||
        row.author !== "user" ||
        row.kind !== "message" ||
        row.status !== "done" ||
        row.data.channel ||
        !preferenceText(row.text)
      )
        return;
      const chat = engine.conversations.get(row.conversationId);
      if (!chat) return;
      const project = projects.get(chat.projectId);
      const policy = describeConversation(chat, project, {
        globalLeaderId: globalLeader()?.conversationId,
      });
      const entry = { id, text: row.text, at: row.createdAt };
      if (policy.memoryMode === "global_leader")
        return { ...entry, scope: PERSONAL };
      if (
        policy.memoryMode === "project_legacy_main" &&
        project !== undefined &&
        directRecipient(chat) !== null
      )
        return { ...entry, scope: projectScope(project.id) };
      return;
    },
    sqlite: {
      test: () => memoryLog.test(),
      sync: () => {
        memoryLog.syncStrict();
      },
      inspect: (scope, page) => memoryLog.inspect([scope], page),
      note: (scopes, _query, options) =>
        memoryLog.promptNote(
          {
            scopes,
            writeScope: scopes[0] ?? PERSONAL,
            role: scopes.includes(PERSONAL) ? "global_leader" : "project_chat",
          },
          options,
        ),
      onStateChange: syncPluginActivation,
      stop: () => {
        void plugins.disable(MEMORY_LOG_PLUGIN_ID);
      },
    },
  });

  async function memoryNote(
    conversationId: string,
    agentId: string,
    messageId?: string,
    options?: { fresh?: boolean },
  ): Promise<string> {
    const view = memory.view();
    const needLongTerm =
      view.enabled && (options?.fresh !== false || view.provider === "everos");
    const needLogIndex = view.logIndex?.enabled === true;
    if (!needLongTerm && !needLogIndex) return "";
    const chat = engine.conversations.get(conversationId);
    if (!chat) return "";
    const project = projects.get(chat.projectId);
    if (!project) return "";
    const door = globalLeader();
    const policy = describeConversation(chat, project, {
      globalLeaderId: door?.conversationId,
    });
    if (policy.memoryMode === "none") return "";
    if (
      !needLongTerm &&
      options?.fresh === false &&
      policy.memoryMode !== "global_leader" &&
      policy.memoryMode !== "project_chat"
    ) {
      return "";
    }
    const row = messageId ? engine.timeline.get(messageId) : undefined;
    if (
      messageId &&
      (!row ||
        row.author !== "user" ||
        row.data.channel ||
        row.conversationId !== chat.id)
    )
      return "";
    const baseOptions = {
      excludeSessionId: memoryLog.conversationSessionId(conversationId),
      ...(options?.fresh === undefined ? {} : { fresh: options.fresh }),
    };
    const precheckOptions =
      row?.text !== undefined
        ? {
            sqliteQuery: row.text,
            precheck: true,
            excludeMessageId: row.id,
          }
        : {};
    // Workers never receive personal memory. Do not send a task brief or
    // private worker conversation to the cloud as a search string.
    switch (policy.memoryMode) {
      case "global_leader":
        return door?.agentId === agentId
          ? memory.note([PERSONAL], row?.text ?? "preferences", {
              ...baseOptions,
              sqliteScopes: [PERSONAL, ...allActiveProjectScopes()],
              ...precheckOptions,
            })
          : "";
      case "task_worker":
        return memory.note(
          [projectScope(project.id)],
          "Project decisions and working conventions",
          baseOptions,
        );
      case "project_legacy_main":
        return directRecipient(chat) === agentId
          ? memory.note(
              [PERSONAL, projectScope(project.id)],
              row?.text ?? "project preferences",
              baseOptions,
            )
          : "";
      case "project_chat":
        return directRecipient(chat) === agentId
          ? memory.note(
              [projectScope(project.id)],
              row?.text ?? "Project decisions and working conventions",
              {
                ...baseOptions,
                sqliteScopes: [projectScope(project.id)],
                ...precheckOptions,
              },
            )
          : "";
    }
  }

  function sessionMemoryTools(context: {
    agentId: string;
    conversationId: SessionConversationId;
    projectId?: string;
    taskId?: string;
  }): SessionMemoryToolResult {
    if (!plugins.isEnabled(MEMORY_LOG_PLUGIN_ID)) {
      return { tools: [] };
    }
    const resolveMemoryScope = (): SessionMemoryScope | undefined =>
      sessionMemoryScope(context);
    const initialScope = resolveMemoryScope();
    if (!initialScope) return { tools: [] };
    const tools = plugins.sessionTools({
      agentId: context.agentId,
      conversationId: context.conversationId,
      ...(context.projectId === undefined
        ? {}
        : { projectId: context.projectId }),
      ...(context.taskId === undefined ? {} : { taskId: context.taskId }),
      memoryScope: initialScope,
      resolveMemoryScope,
    });
    if (tools.length === 0) return { tools: [] };
    return {
      tools,
      instructions: MEMORY_LOG_TOOL_INSTRUCTIONS,
    };
  }

  const parseSourceIds = (raw: unknown): number[] =>
    Array.isArray(raw)
      ? raw.filter(
          (n): n is number =>
            typeof n === "number" && Number.isSafeInteger(n) && n > 0,
        )
      : [];

  const readEventSlice = (
    scopes: readonly string[],
    rawIds: unknown,
    offset: number | undefined,
    limit: number | undefined,
  ) => {
    if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 5) {
      throw new Refusal(
        "invalid_event",
        "Choose between 1 and 5 valid memory events.",
      );
    }
    const eventIds: number[] = [];
    for (const item of rawIds) {
      if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 1) {
        throw new Refusal("invalid_event", "Choose valid memory events.");
      }
      eventIds.push(item);
    }
    if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) {
      throw new Refusal("invalid_range", "Choose a valid memory offset.");
    }
    if (
      limit !== undefined &&
      (!Number.isSafeInteger(limit) || limit < 1 || limit > 48_000)
    ) {
      throw new Refusal("invalid_range", "Choose a valid memory limit.");
    }
    try {
      return {
        events: memoryLog.readEventsFull(scopes, eventIds, {
          ...(offset === undefined ? {} : { offset }),
          ...(limit === undefined ? {} : { limit }),
        }),
      };
    } catch {
      throw new Refusal("memory_unavailable", "Could not read saved memories.");
    }
  };

  const registerMemory = (): (() => void)[] => [
    op(
      wire,
      "conversations",
      "readMemory",
      async (args) => {
        const id = args.string("conversationId");
        const page = args.optionalInteger("page") ?? 1;
        if (page < 1 || !Number.isSafeInteger(page)) {
          throw new Refusal("invalid_page", "Choose a valid memory page.");
        }
        const rawSource = args.optionalString("source");
        if (
          rawSource !== undefined &&
          rawSource !== "long_term" &&
          rawSource !== "log_index"
        ) {
          throw new Refusal("invalid_source", "Choose a valid memory source.");
        }
        const chat = engine.conversations.get(id);
        const project = chat ? projects.get(chat.projectId) : undefined;
        const policy = chat
          ? describeConversation(chat, project, {
              globalLeaderId: globalLeader()?.conversationId,
            })
          : undefined;
        const effectiveSource: MemorySource | undefined =
          rawSource ??
          (policy?.memoryMode === "project_chat" ? "log_index" : undefined);
        const scope = visibleMemoryScope(id, effectiveSource);
        if (scope === undefined) {
          throw new Refusal("memory_scope", "Open a Leader chat.");
        }
        const result = await memory
          .inspect(scope, page, effectiveSource)
          .catch(() => {
            throw new Refusal(
              "memory_unavailable",
              "Could not read saved memories.",
            );
          });
        if (visibleMemoryScope(id, effectiveSource) !== scope) {
          throw new Refusal("memory_scope", "Open a Leader chat.");
        }
        return result;
      },
      { unordered: true },
    ),
    op(
      wire,
      "conversations",
      "readMemoryEvents",
      (args) => {
        const scopes = searchScopesFor(args.string("conversationId"));
        if (scopes === undefined) {
          throw new Refusal("memory_scope", "Open a Leader or project chat.");
        }
        return readEventSlice(
          scopes,
          args.raw("eventIds"),
          args.optionalInteger("offset"),
          args.optionalInteger("limit"),
        );
      },
      { unordered: true },
    ),
    op(
      wire,
      "conversations",
      "searchMemory",
      (args) => {
        const id = args.string("conversationId");
        const query = args.string("query").trim();
        const limit = args.optionalInteger("limit") ?? 20;
        const scopes = searchScopesFor(id);
        if (scopes === undefined) {
          throw new Refusal("memory_scope", "Open a Leader or project chat.");
        }
        if (!query) return { hits: [] };
        return {
          hits: memoryLog.search(
            scopes,
            query,
            Math.min(Math.max(limit, 1), 50),
          ),
        };
      },
      { unordered: true },
    ),
    op(
      wire,
      "conversations",
      "listMemoryCache",
      (args) => {
        const id = args.string("conversationId");
        const includeInactive =
          args.optionalBoolean("includeInactive") ?? false;
        const scope = visibleMemoryScope(id, "log_index");
        if (scope === undefined) {
          throw new Refusal("memory_scope", "Open a Leader or project chat.");
        }
        return {
          entries: memoryLog.listCache([scope], includeInactive),
        };
      },
      { unordered: true },
    ),
    op(wire, "conversations", "setMemoryCache", (args) => {
      const scope = visibleMemoryScope(
        args.string("conversationId"),
        "log_index",
      );
      if (scope === undefined) {
        throw new Refusal("memory_scope", "Open a Leader or project chat.");
      }
      const expiresAt = args.nullableInteger("expiresAt");
      return {
        entry: memoryLog.setCache(scope, {
          key: args.string("key"),
          value: args.string("value"),
          sourceEventIds: parseSourceIds(args.raw("sourceEventIds")),
          ...(expiresAt === undefined ? {} : { expiresAt }),
        }),
      };
    }),
    op(wire, "conversations", "invalidateMemoryCache", (args) => {
      const id = args.string("conversationId");
      const cacheId = args.string("id");
      const scope = visibleMemoryScope(id, "log_index");
      if (scope === undefined) {
        throw new Refusal("memory_scope", "Open a Leader or project chat.");
      }
      return {
        invalidated: memoryLog.invalidateCache([scope], cacheId),
      };
    }),
    op(wire, "conversations", "restoreMemoryCache", (args) => {
      const id = args.string("conversationId");
      const cacheId = args.string("id").trim();
      if (!cacheId) {
        throw new Refusal("invalid_cache_entry", "Choose a valid cache entry.");
      }
      const scope = visibleMemoryScope(id, "log_index");
      if (scope === undefined) {
        throw new Refusal("memory_scope", "Open a Leader or project chat.");
      }
      const entry = memoryLog.restoreCache([scope], cacheId);
      return {
        restored: entry !== null,
        entry,
      };
    }),
    op(wire, "conversations", "setMemory", (args) => {
      const enabled = args.optionalBoolean("enabled");
      const provider = args.optionalString("provider");
      if (
        provider !== undefined &&
        provider !== "mastra" &&
        provider !== "everos"
      )
        throw new Error("Unknown memory provider");
      const agentId = args.nullableString("agentId");
      const apiKey = args.optionalString("apiKey");
      const logIndexEnabled = args.optionalBoolean("logIndexEnabled");
      return {
        memory: memory.configure({
          ...(enabled === undefined ? {} : { enabled }),
          ...(provider === undefined ? {} : { provider }),
          ...(agentId === undefined ? {} : { agentId }),
          ...(apiKey === undefined ? {} : { apiKey }),
          ...(logIndexEnabled === undefined ? {} : { logIndexEnabled }),
        }),
      };
    }),
    op(
      wire,
      "conversations",
      "testMemory",
      async (args) => ({
        ok: await memory.test(
          args.string("provider"),
          args.optionalString("agentId"),
          args.optionalString("apiKey"),
        ),
      }),
      { unordered: true },
    ),
    op(
      wire,
      "memory",
      "overview",
      () => {
        const activeProjects = activeBrowserProjects();
        const stats = memoryLog.scopeStats([
          PERSONAL,
          ...activeProjects.map((p) => projectScope(p.id)),
        ]);
        const statOf = (s: string) =>
          stats.get(s) ?? { notesCount: 0, sessionsCount: 0, updatedAt: null };
        const scopes: MemoryScopeOverview[] = [
          { scope: PERSONAL, kind: "personal", name: "", ...statOf(PERSONAL) },
          ...activeProjects
            .map((p) => ({
              scope: projectScope(p.id),
              kind: "project" as const,
              projectId: p.id,
              name: p.name,
              ...statOf(projectScope(p.id)),
            }))
            .sort(
              (a, b) =>
                (b.updatedAt ?? -1) - (a.updatedAt ?? -1) ||
                a.name.localeCompare(b.name),
            ),
        ];
        const longTermDbPath = join(dataDir, "leader-memory.db");
        const ltStat = statSync(longTermDbPath, { throwIfNoEntry: false });
        const ltWal = ltStat
          ? statSync(`${longTermDbPath}-wal`, { throwIfNoEntry: false })
          : undefined;
        return {
          dbPath: memoryLog.dbPath,
          dbSizeBytes: memoryLog.storageSizeBytes(),
          ...(ltStat
            ? {
                longTermDbPath,
                longTermDbSizeBytes: ltStat.size + (ltWal?.size ?? 0),
              }
            : {}),
          totalNotes: scopes.reduce((sum, s) => sum + s.notesCount, 0),
          totalSessions: scopes.reduce((sum, s) => sum + s.sessionsCount, 0),
          scopes,
        };
      },
      { unordered: true },
    ),
    op(
      wire,
      "memory",
      "readScope",
      async (args) => {
        const scope = requireBrowserScope(args.string("scope"));
        const includeInactive =
          args.optionalBoolean("includeInactive") ?? false;
        const sessionLimit = Math.min(
          Math.max(args.optionalInteger("sessionLimit") ?? 50, 1),
          100,
        );
        const longTermPage = args.optionalInteger("longTermPage") ?? 1;
        if (longTermPage < 1 || !Number.isSafeInteger(longTermPage)) {
          throw new Refusal("invalid_page", "Choose a valid memory page.");
        }
        const { entries, sessions } = memoryLog.readScope(scope, {
          includeInactive,
          sessionLimit,
        });
        let longTerm:
          | {
              provider: MemoryProvider;
              enabled: boolean;
              text: string;
              hasMore: boolean;
            }
          | undefined;
        if (args.optionalBoolean("includeLongTerm") !== false) {
          const res = await memory
            .inspect(scope, longTermPage, "long_term")
            .catch(() => undefined);
          if (resolveBrowserScope(scope) !== scope) {
            throw new Refusal(
              "memory_scope",
              "Choose personal memory or an active project.",
            );
          }
          if (res) {
            longTerm = {
              provider: res.provider === "everos" ? "everos" : "mastra",
              enabled: res.enabled,
              text: res.text,
              hasMore: res.hasMore,
            };
          }
        }
        return {
          entries,
          sessions,
          ...(longTerm ? { longTerm } : {}),
        };
      },
      { unordered: true },
    ),
    op(wire, "memory", "setNote", (args) => {
      const scope = requireBrowserScope(args.string("scope"));
      const key = args.string("key").trim();
      const value = args.string("value").trim();
      if (!key || !value) {
        throw new Refusal("invalid_note", "Enter both a title and content.");
      }
      const expiresAt = args.nullableInteger("expiresAt");
      return {
        entry: memoryLog.setCache(scope, {
          key,
          value,
          sourceEventIds: parseSourceIds(args.raw("sourceEventIds")),
          ...(expiresAt === undefined ? {} : { expiresAt }),
        }),
      };
    }),
    op(wire, "memory", "removeNote", (args) => {
      const scope = requireBrowserScope(args.string("scope"));
      const noteId = args.string("id").trim();
      if (!noteId) throw new Refusal("invalid_note", "Choose a valid note.");
      return { removed: memoryLog.invalidateCache([scope], noteId) };
    }),
    op(wire, "memory", "restoreNote", (args) => {
      const scope = requireBrowserScope(args.string("scope"));
      const noteId = args.string("id").trim();
      if (!noteId) throw new Refusal("invalid_note", "Choose a valid note.");
      const entry = memoryLog.restoreCache([scope], noteId);
      return { restored: entry !== null, entry };
    }),
    op(
      wire,
      "memory",
      "readEvents",
      (args) =>
        readEventSlice(
          [requireBrowserScope(args.string("scope"))],
          args.raw("eventIds"),
          args.optionalInteger("offset"),
          args.optionalInteger("limit"),
        ),
      { unordered: true },
    ),
    op(
      wire,
      "memory",
      "searchSessions",
      (args) => {
        const scope = requireBrowserScope(args.string("scope"));
        const query = args.string("query").trim();
        const limit = Math.min(
          Math.max(args.optionalInteger("limit") ?? 25, 1),
          50,
        );
        return { hits: query ? memoryLog.search([scope], query, limit) : [] };
      },
      { unordered: true },
    ),
    op(
      wire,
      "memory",
      "readSession",
      (args) => {
        const scope = requireBrowserScope(args.string("scope"));
        const sessionId = args.string("sessionId").trim();
        if (!sessionId) {
          throw new Refusal(
            "memory_session_not_found",
            "Choose a valid conversation.",
          );
        }
        const fromSeq = args.optionalInteger("fromSeq") ?? 1;
        const rawTo = args.optionalInteger("toSeq");
        if (
          !Number.isSafeInteger(fromSeq) ||
          fromSeq < 1 ||
          (rawTo !== undefined &&
            (!Number.isSafeInteger(rawTo) || rawTo < fromSeq))
        ) {
          throw new Refusal("invalid_range", "Choose a valid message range.");
        }
        const result = memoryLog.readWindow(
          [scope],
          sessionId,
          fromSeq,
          rawTo !== undefined ? Math.min(rawTo, fromSeq + 99) : fromSeq + 49,
        );
        if (!result) {
          throw new Refusal(
            "memory_session_not_found",
            "Session not found in this scope.",
          );
        }
        return {
          sessionId: result.sessionId,
          title: result.title,
          scope: result.scope,
          events: result.events,
          truncated: result.truncated,
          totalEvents: result.totalEvents,
          hasMore: result.hasMore,
          nextFromSeq: result.nextFromSeq,
        };
      },
      { unordered: true },
    ),
  ];

  const disposeMemory = (): void => {
    memory.stop();
  };

  return {
    memory,
    plugins,
    memoryLog,
    memoryNote,
    sessionMemoryScope,
    sessionMemoryTools,
    executionMemorySession,
    registerMemory,
    disposeMemory,
  };
}

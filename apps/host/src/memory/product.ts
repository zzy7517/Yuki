import type { HostTool } from "@botiverse/oar/mcp";
import type {
  GlobalLeaderView,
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

  const allActiveProjectScopes = (): string[] =>
    projects
      .list()
      .filter((p) => p.kind === "project" && !p.archived)
      .map((p) => projectScope(p.id));

  const memoryLog = new MemoryLogPlugin({
    dataDir,
    hostDb: store.db,
    warn,
    resolvers: {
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
          { globalLeaderId: globalLeader()?.conversationId },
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
        const id = args.string("conversationId");
        const rawIds = args.raw("eventIds");
        if (
          !Array.isArray(rawIds) ||
          rawIds.length === 0 ||
          rawIds.length > 5
        ) {
          throw new Refusal(
            "invalid_event",
            "Choose between 1 and 5 valid memory events.",
          );
        }
        const eventIds: number[] = [];
        for (const item of rawIds) {
          if (
            typeof item !== "number" ||
            !Number.isSafeInteger(item) ||
            item < 1
          ) {
            throw new Refusal("invalid_event", "Choose valid memory events.");
          }
          eventIds.push(item);
        }
        const offset = args.optionalInteger("offset");
        const limit = args.optionalInteger("limit");
        if (
          offset !== undefined &&
          (!Number.isSafeInteger(offset) || offset < 0)
        ) {
          throw new Refusal("invalid_range", "Choose a valid memory offset.");
        }
        if (
          limit !== undefined &&
          (!Number.isSafeInteger(limit) || limit < 1 || limit > 48_000)
        ) {
          throw new Refusal("invalid_range", "Choose a valid memory limit.");
        }
        const scopes = searchScopesFor(id);
        if (scopes === undefined) {
          throw new Refusal("memory_scope", "Open a Leader or project chat.");
        }
        try {
          return {
            events: memoryLog.readEventsFull(scopes, eventIds, {
              ...(offset === undefined ? {} : { offset }),
              ...(limit === undefined ? {} : { limit }),
            }),
          };
        } catch {
          throw new Refusal(
            "memory_unavailable",
            "Could not read saved memories.",
          );
        }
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
      const id = args.string("conversationId");
      const key = args.string("key");
      const value = args.string("value");
      const rawIds = args.raw("sourceEventIds");
      const sourceEventIds = Array.isArray(rawIds)
        ? rawIds.filter(
            (n): n is number =>
              typeof n === "number" && Number.isSafeInteger(n) && n > 0,
          )
        : [];
      const expiresAt = args.nullableInteger("expiresAt");
      const scope = visibleMemoryScope(id, "log_index");
      if (scope === undefined) {
        throw new Refusal("memory_scope", "Open a Leader or project chat.");
      }
      const entry = memoryLog.setCache(scope, {
        key,
        value,
        sourceEventIds,
        ...(expiresAt === undefined ? {} : { expiresAt }),
      });
      return { entry };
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

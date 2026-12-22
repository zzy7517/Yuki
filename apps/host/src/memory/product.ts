import type { HostTool } from "@botiverse/oar/mcp";
import type { GlobalLeaderView, MemorySettings } from "@yuki/client-contracts";
import type { Agents } from "../agents";
import type { Engine } from "../conversations/engine";
import { directRecipient } from "../conversations/scope";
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
  warn,
}: MemoryHost): {
  memory: LeaderMemory;
  plugins: HostPluginManager;
  memoryLog: MemoryLogPlugin;
  memoryNote: Engine["memoryNote"];
  sessionMemoryTools: (context: {
    agentId: string;
    conversationId: SessionConversationId;
    projectId?: string;
    taskId?: string;
  }) => SessionMemoryToolResult;
  registerMemory: () => (() => void)[];
  disposeMemory: () => void;
} {
  const plugins = new HostPluginManager({ dataDir, warn });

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
        if (
          row.workspaceTaskId !== null ||
          row.archived === 1 ||
          row.deletedAt !== null ||
          row.projectArchived === 1
        ) {
          return undefined;
        }
        if (globalLeader()?.conversationId === row.id) {
          return PERSONAL;
        }
        if (row.projectKind === "project") {
          return projectScope(row.projectId);
        }
        return undefined;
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
    const shouldEnable = view.enabled && view.provider === "sqlite";
    if (shouldEnable && !plugins.isEnabled(MEMORY_LOG_PLUGIN_ID)) {
      void plugins.enable(MEMORY_LOG_PLUGIN_ID).catch((error) => {
        warn(
          `[memory] failed to enable sqlite plugin: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    } else if (!shouldEnable && plugins.isEnabled(MEMORY_LOG_PLUGIN_ID)) {
      void plugins.disable(MEMORY_LOG_PLUGIN_ID);
    }
  };

  // This scope is for a human opening the panel. Project chats never expose
  // personal observations, even if the same agent answers both chats.
  const visibleMemoryScope = (id: string): string | undefined => {
    if (globalLeader()?.conversationId === id) {
      return PERSONAL;
    }
    const chat = engine.conversations.get(id);
    if (
      !chat ||
      chat.archived ||
      chat.taskId !== undefined ||
      chat.workspaceTaskId !== undefined
    ) {
      return;
    }
    const project = projects.get(chat.projectId);
    if (project?.kind !== "project" || project.archived) {
      return;
    }
    // Legacy Mastra / EverOS only show project memory on historical main chats;
    // SQLite log plugin also exposes project memory on ordinary project chats.
    if (chat.main || memory.view().provider === "sqlite") {
      return projectScope(project.id);
    }
    return undefined;
  };

  const searchScopesFor = (id: string): string[] | undefined => {
    const scope = visibleMemoryScope(id);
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
    if (chat?.workspaceTaskId !== undefined || chat?.archived) {
      return undefined;
    }
    const resolvedProjectId = chat?.projectId ?? context.projectId;
    const project = resolvedProjectId
      ? projects.get(resolvedProjectId)
      : undefined;

    if (context.taskId || chat?.taskId) {
      if (project?.kind === "project" && !project.archived) {
        const scope = projectScope(project.id);
        return { scopes: [scope], writeScope: scope, role: "task_worker" };
      }
      return undefined;
    }

    const door = globalLeader();
    if (
      chat &&
      door?.conversationId === chat.id &&
      door.agentId === context.agentId
    ) {
      return {
        scopes: [PERSONAL, ...allActiveProjectScopes()],
        writeScope: PERSONAL,
        role: "global_leader",
      };
    }

    if (project?.kind === "project" && !project.archived) {
      const scope = projectScope(project.id);
      if (chat && chat.main && project.leaderAgentId === context.agentId) {
        return {
          scopes: [PERSONAL, scope],
          writeScope: scope,
          role: "project_chat",
        };
      }
      if (!chat || directRecipient(chat) === context.agentId || chat.main) {
        return {
          scopes: [scope],
          writeScope: scope,
          role: "project_chat",
        };
      }
    }

    return undefined;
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
      if (!chat || chat.taskId || chat.workspaceTaskId || chat.archived) return;
      const entry = { id, text: row.text, at: row.createdAt };
      if (globalLeader()?.conversationId === chat.id)
        return { ...entry, scope: PERSONAL };
      const project = projects.get(chat.projectId);
      if (
        project?.kind === "project" &&
        !project.archived &&
        chat.main &&
        project.leaderAgentId &&
        directRecipient(chat) === project.leaderAgentId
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
      note: (scopes) =>
        memoryLog.promptNote({
          scopes,
          writeScope: scopes[0] ?? PERSONAL,
          role: scopes.includes(PERSONAL) ? "global_leader" : "project_chat",
        }),
      onStateChange: syncPluginActivation,
      stop: () => {
        void plugins.stop();
      },
    },
  });

  async function memoryNote(
    conversationId: string,
    agentId: string,
    messageId?: string,
  ): Promise<string> {
    if (!memory.view().enabled) return "";
    const chat = engine.conversations.get(conversationId);
    if (!chat || chat.workspaceTaskId || chat.archived) return "";
    const project = projects.get(chat.projectId);
    if (!project || project.archived) return "";
    const row = messageId ? engine.timeline.get(messageId) : undefined;
    if (
      messageId &&
      (!row ||
        row.author !== "user" ||
        row.data.channel ||
        row.conversationId !== chat.id)
    )
      return "";
    // Workers never receive personal memory. Do not send a task brief or
    // private worker conversation to the cloud as a search string.
    if (
      project.kind === "project" &&
      (chat.taskId || directRecipient(chat) === agentId)
    ) {
      const scope = projectScope(project.id);
      if (!chat.taskId && chat.main && project.leaderAgentId === agentId) {
        return memory.note(
          [PERSONAL, scope],
          row?.text ?? "project preferences",
        );
      }
      return memory.note([scope], "Project decisions and working conventions");
    }
    const door = globalLeader();
    return door?.conversationId === chat.id && door.agentId === agentId
      ? memory.note([PERSONAL], row?.text ?? "preferences")
      : "";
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
        const scope = visibleMemoryScope(id);
        if (scope === undefined) {
          throw new Refusal("memory_scope", "Open a Leader chat.");
        }
        const result = await memory.inspect(scope, page).catch(() => {
          throw new Refusal(
            "memory_unavailable",
            "Could not read saved memories.",
          );
        });
        if (visibleMemoryScope(id) !== scope) {
          throw new Refusal("memory_scope", "Open a Leader chat.");
        }
        return result;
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
        const scope = visibleMemoryScope(id);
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
      const scope = visibleMemoryScope(id);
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
      const scope = visibleMemoryScope(id);
      if (scope === undefined) {
        throw new Refusal("memory_scope", "Open a Leader or project chat.");
      }
      return {
        invalidated: memoryLog.invalidateCache([scope], cacheId),
      };
    }),
    op(wire, "conversations", "setMemory", (args) => {
      const enabled = args.optionalBoolean("enabled");
      const provider = args.optionalString("provider");
      if (
        provider !== undefined &&
        provider !== "mastra" &&
        provider !== "everos" &&
        provider !== "sqlite"
      )
        throw new Error("Unknown memory provider");
      const agentId = args.nullableString("agentId");
      const apiKey = args.optionalString("apiKey");
      return {
        memory: memory.configure({
          ...(enabled === undefined ? {} : { enabled }),
          ...(provider === undefined ? {} : { provider }),
          ...(agentId === undefined ? {} : { agentId }),
          ...(apiKey === undefined ? {} : { apiKey }),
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
    sessionMemoryTools,
    registerMemory,
    disposeMemory,
  };
}

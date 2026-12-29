/** Tool selection follows the active turn. A shared project's session can change
 * conversations without restarting its MCP servers. */
import type { McpServer } from "@yuki/runtimes";
import { bridgeLocalMcpServers, bridgeLocalTools } from "@yuki/mcp-bridge";
import type { SessionMcp } from "@yuki/machine-library/mcp/session";
import type { Store } from "@yuki/host-core/store";
import { unavailable } from "./launch";
import { Unavailable, type SessionTools } from "./live";
import type { SessionRecord } from "./store";

export interface TaskToolServer {
  server: Extract<McpServer, { type: "http" }>;
  close(): Promise<void>;
}

export interface ToolProviders {
  conversationTools: (
    agentId: string,
    conversationId: string | null,
    scope?: {
      /** The project whose chats share the session; a chat's own session has none. */
      projectId?: string;
      chat: () => string | null;
      request: () => string | null;
    },
  ) => Promise<TaskToolServer | undefined>;
  browserTools: (
    agentId: string,
    conversationId: string | null,
    scope?: {
      projectId?: string;
      chat: () => string | null;
      isLeader: () => boolean;
    },
  ) => Promise<TaskToolServer | undefined>;
}

interface Launch {
  leader: boolean;
  agentId: string;
  bridge: boolean;
  hostOnly?: boolean;
}

interface AcquiredTools {
  endpoint: string | undefined;
  tools: SessionTools | undefined;
  browserServer: McpServer | undefined;
  catalogServers: readonly McpServer[];
  detach: () => void;
}

// A replacement for a lost project session still serves the same conversation.
function turnKey(record: SessionRecord): string {
  return record.projectId === null || record.conversationId !== null
    ? record.id
    : `${record.projectId}\u0000${record.agentId}`;
}

export class SessionToolServers {
  mcp: SessionMcp | undefined;
  readonly #turns = new Map<
    string,
    { chat: string | null; request: string | null }
  >();

  constructor(
    private readonly store: Store,
    private readonly providers: () => Partial<ToolProviders>,
    readonly isLeader: (record: SessionRecord) => boolean,
    private readonly warn: (message: string) => void,
  ) {}

  setTurn(
    record: SessionRecord,
    chat: string | undefined,
    request: string | undefined,
  ): void {
    const key = turnKey(record);
    if (chat === undefined && request === undefined) {
      this.#turns.delete(key);
    } else {
      this.#turns.set(key, { chat: chat ?? null, request: request ?? null });
    }
  }
  chatOf(record: SessionRecord): string | null {
    return this.#turns.get(turnKey(record))?.chat ?? null;
  }
  requestOf(record: SessionRecord): string | null {
    return this.#turns.get(turnKey(record))?.request ?? null;
  }
  bugReview(record: SessionRecord): boolean {
    return (
      record.conversationId !== null &&
      record.taskId !== null &&
      !!this.store.value(
        `SELECT 1 FROM conversation c
          LEFT JOIN task_bug_review b ON b.review_task_id = c.task_id
         WHERE c.id = ? AND (c.bug_review_task_id IS NOT NULL OR b.task_id IS NOT NULL)`,
        record.conversationId,
      )
    );
  }

  /** Estimate names for historical sessions without creating a bridge. */
  baselineNames(
    record: SessionRecord,
    agentId: string | undefined,
    restricted: boolean,
  ): string[] {
    if (record.purpose !== "chat") {
      return [];
    }
    const { conversationTools, browserTools } = this.providers();
    const names = conversationTools ? ["yuki"] : [];
    if (!restricted) {
      if (browserTools) {
        names.push("yuki-browser");
      }
      if (agentId !== undefined) {
        for (const server of this.mcp?.serversFor(agentId, record.runtime) ??
          []) {
          names.push(server.name);
        }
      }
    }
    return names;
  }

  /** Only a task, swarm or actual Leader chat gets the private Yuki bridge. */
  async acquireTaskBridge(
    record: SessionRecord,
    leader: boolean,
  ): Promise<
    | {
        endpoint: string;
        close: () => Promise<void>;
      }
    | undefined
  > {
    if (
      record.taskId === null &&
      !(leader && record.purpose === "chat" && this.isLeader(record)) &&
      (record.conversationId === null ||
        this.store.value(
          "SELECT 1 FROM conversation WHERE id = ? AND swarm_id IS NOT NULL",
          record.conversationId,
        ) !== 1)
    ) {
      return undefined;
    }
    const { tools, endpoint, detach } = await this.acquire(
      record,
      new AbortController().signal,
      {
        agentId: record.agentId,
        leader,
        bridge: true,
        hostOnly: true,
      },
    );
    detach();
    if (tools === undefined || endpoint === undefined) {
      await tools?.close();
      throw new Unavailable("Task sessions require the host tools.");
    }
    return {
      endpoint,
      close: async () => {
        await tools.close();
      },
    };
  }

  /** Bind only host tools when rejoining. The daemon resolves its own catalog. */
  async acquire(
    record: SessionRecord,
    signal: AbortSignal,
    launch?: Launch,
  ): Promise<AcquiredTools> {
    const { agentId, conversationId, projectId } = record;
    const scope =
      record.purpose === "chat" &&
      ((conversationId !== null && conversationId !== "") ||
        (projectId !== null && projectId !== ""))
        ? {
            ...((conversationId !== null && conversationId !== "") ||
            projectId === null ||
            projectId === ""
              ? {}
              : { projectId }),
            chat: () => this.chatOf(record) ?? conversationId,
          }
        : undefined;
    let yuki: TaskToolServer | undefined;
    let browser: TaskToolServer | undefined;
    let bridge: Awaited<ReturnType<typeof bridgeLocalTools>> | undefined =
      undefined;
    let catalog: { close(): Promise<void> } | undefined;
    const closeHost = async (): Promise<void> => {
      const server = yuki;
      yuki = undefined;
      await server?.close();
    };
    const close = async (): Promise<void> => {
      // A bridge that completes after cancellation also owns the original HTTP
      // server. closeHost takes it once, regardless of which completes first.
      const acquired = [bridge ?? { close: closeHost }, browser, catalog];
      bridge = browser = catalog = undefined;
      await Promise.allSettled(acquired.map(async (item) => item?.close()));
    };
    const cancel = () => void close();
    const detach = (): void => {
      signal.removeEventListener("abort", cancel);
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      yuki = await (scope
        ? this.providers().conversationTools?.(agentId, conversationId, {
            ...scope,
            request: () => this.requestOf(record),
          })
        : undefined);
      signal.throwIfAborted();
      const leader = launch?.leader ?? this.isLeader(record);
      if (launch && leader && record.purpose === "chat" && !yuki) {
        throw new Unavailable("Leader sessions require the host tools.");
      }
      if (
        scope &&
        !leader &&
        launch?.hostOnly !== true &&
        !this.bugReview(record)
      ) {
        try {
          browser = await this.providers().browserTools?.(
            agentId,
            conversationId,
            {
              ...scope,
              isLeader: () => this.isLeader(record),
            },
          );
        } catch (error) {
          if (!launch) {
            throw error;
          }
          throw unavailable(record, error);
        }
      }
      signal.throwIfAborted();
      let catalogServers: readonly McpServer[] =
        !launch || leader || launch.hostOnly === true || this.bugReview(record)
          ? []
          : [
              ...(browser ? [browser.server] : []),
              ...(this.mcp?.serversFor(launch.agentId, record.runtime) ?? []),
            ];
      if (launch?.bridge === true) {
        try {
          if (yuki) {
            bridge = await bridgeLocalTools(
              { server: yuki.server, close: closeHost },
              this.warn,
            );
          }
          signal.throwIfAborted();
          if (catalogServers.length) {
            const bridged = await bridgeLocalMcpServers(
              catalogServers,
              this.warn,
            );
            catalog = bridged;
            catalogServers = bridged.servers;
          }
        } catch (error) {
          signal.throwIfAborted();
          throw unavailable(record, error);
        }
      }
      signal.throwIfAborted();
      return {
        endpoint: bridge?.endpoint,
        tools:
          yuki || browser || bridge || catalog
            ? { server: bridge?.server ?? yuki?.server, close }
            : undefined,
        browserServer: browser?.server,
        catalogServers,
        detach,
      };
    } catch (error) {
      detach();
      await close();
      throw error;
    }
  }
}

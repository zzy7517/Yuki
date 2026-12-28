/** Tool selection follows the active turn. A shared project's session can change
 * conversations without restarting its MCP servers. */
import type { McpServer } from "@botiverse/oar";
import { bridgeLocalMcpServers, bridgeLocalTools } from "@yuki/mcp-bridge";
import type { SessionMcp } from "@yuki/machine-library/mcp/session";
import { YUKI_COMPUTER_MCP_NAME } from "@yuki/runtimes";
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
  /**
   * The built-in `yuki-computer` server for one session that may use it: the session is named,
   * for the helper keeps its state by it, and the task when the session is a task's.
   */
  computerTools: (
    agentId: string,
    conversationId: string | null,
    scope?: {
      projectId?: string;
      chat: () => string | null;
      isLeader: () => boolean;
      sessionId: string;
      taskId: string | null;
    },
  ) => Promise<TaskToolServer | undefined>;
  /**
   * Whether `computerTools` would serve a session now, asked of nothing: what a historical
   * session is guessed to have had.
   */
  computerUseOffered?: (() => boolean) | undefined;
}

interface Launch {
  leader: boolean;
  agentId: string;
  bridge: boolean;
}

interface AcquiredTools {
  tools: SessionTools | undefined;
  /** The built-in servers (`yuki-browser`, `yuki-computer`), named again when a daemon session is taken up. */
  builtinServers: readonly McpServer[];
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
      // Served only where the switch is on and a helper is to be had: the same is guessed here,
      // without starting one.
      if (this.providers().computerUseOffered?.() === true) {
        names.push(YUKI_COMPUTER_MCP_NAME);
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
    /** The browser's and the computer use servers, closed with the session. */
    const builtin: TaskToolServer[] = [];
    let bridge: SessionTools | undefined;
    let catalog: { close(): Promise<void> } | undefined;
    const closeHost = async (): Promise<void> => {
      const server = yuki;
      yuki = undefined;
      await server?.close();
    };
    const close = async (): Promise<void> => {
      // A bridge that completes after cancellation also owns the original HTTP
      // server. closeHost takes it once, regardless of which completes first.
      const acquired = [bridge ?? { close: closeHost }, ...builtin, catalog];
      builtin.length = 0;
      bridge = undefined;
      catalog = undefined;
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
      if (scope && !leader && !this.bugReview(record)) {
        try {
          const browser = await this.providers().browserTools?.(
            agentId,
            conversationId,
            {
              ...scope,
              isLeader: () => this.isLeader(record),
            },
          );
          if (browser !== undefined) {
            builtin.push(browser);
          }
          const computer = await this.providers().computerTools?.(
            agentId,
            conversationId,
            {
              ...scope,
              isLeader: () => this.isLeader(record),
              sessionId: record.id,
              taskId: record.taskId,
            },
          );
          if (computer !== undefined) {
            builtin.push(computer);
          }
        } catch (error) {
          if (!launch) {
            throw error;
          }
          throw unavailable(record, error);
        }
      }
      signal.throwIfAborted();
      let catalogServers: readonly McpServer[] =
        !launch || leader || this.bugReview(record)
          ? []
          : [
              ...builtin.map((one) => one.server),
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
        tools:
          yuki || builtin.length > 0 || bridge || catalog
            ? { server: bridge?.server ?? yuki?.server, close }
            : undefined,
        builtinServers: builtin.map((one) => one.server),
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

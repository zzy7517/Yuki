import type { McpServer } from "@yuki/runtimes";
import { jsonRpcIdsOf } from "@yuki/mcp-bridge/jsonrpc";
import { ErrorCode, type Attached } from "@yuki/remote-protocol";
import { selfPath, type Paths } from "../self";
import type { Client } from "./daemon-state";

type Server = Attached["bridges"][number];

export interface McpShim {
  readonly command: string;
  readonly args: (bridgeId: string, paths: Paths) => string[];
}

/** The CLI starts a stdio shim per host tool server. Each shim must dial this daemon. */
export function hostMcpServers(
  servers: readonly Server[],
  paths: Paths,
  shim: McpShim | undefined,
  maxLineBytes: string | undefined,
): McpServer[] {
  const env =
    maxLineBytes === undefined
      ? {}
      : { env: { YUKI_MCP_SHIM_MAX_LINE_BYTES: maxLineBytes } };
  return servers.map(({ name, bridgeId }) => ({
    name,
    command: shim?.command ?? process.execPath,
    args: shim
      ? shim.args(bridgeId, paths)
      : [selfPath(), "mcp", "--bridge", bridgeId, "--root", paths.root],
    ...env,
  }));
}

type RequestId = number | string;
type HeldRequest = { data: string; timer: ReturnType<typeof setTimeout> };

interface Bridge extends Server {
  readonly hostId: string;
  owner: Client | null;
  /** A reconnecting host can defer delivery until it has installed its handlers. */
  claimed: boolean;
  shim: Client | null;
  lostPending: boolean;
  disconnectedAt: number | null;
  readonly pending: Map<RequestId, string>;
  readonly held: Map<RequestId, HeldRequest>;
  readonly notifications: string[];
}

const MAX_NOTIFICATIONS = 32;
const SHIM_GONE = "the CLI's MCP server process is gone";
const OPEN_FAILED =
  "the session this server was started for could not be opened";
const DISCONNECTED =
  "the Yuki host disconnected before answering; its tools cannot be reached";
const OFFLINE =
  "the Yuki host is not connected to this machine right now; its tools cannot be reached until it reconnects";

function clearHeld(bridge: Bridge): void {
  for (const { timer } of bridge.held.values()) {
    clearTimeout(timer);
  }
  bridge.held.clear();
  bridge.notifications.length = 0;
}

function setOwner(
  bridge: Bridge,
  client: Client | null,
  claimed: boolean,
): void {
  if (bridge.owner !== client) {
    bridge.owner?.bridges.delete(bridge.bridgeId);
    bridge.owner = client;
    client?.bridges.add(bridge.bridgeId);
  }
  bridge.claimed = claimed;
}

/** A bridge belongs to a session. Either its host connection or the CLI's stdio shim can be replaced. */
export class McpBridges {
  readonly #byId = new Map<string, Bridge>();

  constructor(
    private readonly holdMs: number,
    private readonly notify: (
      client: Client,
      method: string,
      params: Record<string, unknown>,
    ) => void,
    private readonly log: (
      scope: string,
      message: string,
      extra: Record<string, unknown>,
    ) => void,
  ) {}

  /** Register before runtime.session starts: a CLI may wait for its tools during startup. */
  register(
    hostId: string,
    client: Client,
    servers: readonly Server[],
  ): string[] {
    for (const { bridgeId, name } of servers) {
      const bridge: Bridge = {
        bridgeId,
        name,
        hostId,
        owner: null,
        claimed: false,
        shim: null,
        lostPending: false,
        disconnectedAt: null,
        pending: new Map(),
        held: new Map(),
        notifications: [],
      };
      this.#byId.set(bridgeId, bridge);
      setOwner(bridge, client, true);
    }
    return servers.map(({ bridgeId }) => bridgeId);
  }

  lostPending(ids: readonly string[], name: string): boolean {
    return ids.some((id) => {
      const bridge = this.#byId.get(id);
      return bridge?.name === name && bridge.lostPending;
    });
  }

  /** On a failed open the host gets the RPC error. Only an established session also sends it mcp.close. */
  endSession(ids: readonly string[], reason?: string): void {
    for (const bridgeId of ids) {
      const bridge = this.#byId.get(bridgeId);
      if (!bridge) {
        continue;
      }
      const { owner, shim } = bridge;
      clearHeld(bridge);
      this.#byId.delete(bridgeId);
      owner?.bridges.delete(bridgeId);
      shim?.bridges.delete(bridgeId);
      if (owner && reason !== undefined) {
        this.notify(owner, "mcp.close", { bridgeId, reason });
      }
      if (shim) {
        this.notify(shim, "mcp.close", {
          bridgeId,
          reason: reason ?? OPEN_FAILED,
        });
      }
    }
  }

  attach(
    client: Client,
    hostId: string,
    waitForClaim: boolean,
  ): { bridges: { bridgeId: string; name: string }[]; flush: () => void } {
    const owned: Bridge[] = [];
    for (const bridge of this.#byId.values()) {
      if (bridge.hostId !== hostId) {
        continue;
      }
      setOwner(bridge, client, !waitForClaim);
      owned.push(bridge);
    }
    return {
      bridges: owned.map(({ bridgeId, name }) => ({ bridgeId, name })),
      // Legacy hosts receive held traffic only after session.attach queues its reply.
      flush: () => {
        if (waitForClaim) {
          return;
        }
        for (const bridge of owned) {
          this.#flush(bridge);
        }
      },
    };
  }

  claim(client: Client, ids: readonly string[]): void {
    for (const id of ids) {
      const bridge = this.#byId.get(id);
      if (!bridge) {
        continue;
      }
      setOwner(bridge, client, true);
      this.#flush(bridge);
    }
  }

  openShim(client: Client, bridgeId: string): void {
    const bridge = this.#byId.get(bridgeId);
    if (!bridge) {
      this.#reject(
        client,
        bridgeId,
        null,
        `no bridge ${bridgeId}: the session it was made for is gone`,
      );
      this.log("mcp", "shim asked for an unknown bridge", {
        bridgeId,
        client: client.id,
      });
      return;
    }
    client.kind = "shim";
    bridge.shim?.bridges.delete(bridgeId);
    bridge.shim = client;
    client.bridges.add(bridgeId);
    // A probe and a later tool server may reuse request IDs.
    bridge.lostPending = false;
    bridge.pending.clear();
    clearHeld(bridge);
    this.log("mcp", "shim connected", {
      bridgeId,
      name: bridge.name,
      client: client.id,
      owner: bridge.owner?.id ?? null,
    });
  }

  write(client: Client, bridgeId: string, data: string): void {
    const bridge = this.#byId.get(bridgeId);
    const ids = jsonRpcIdsOf(data);
    if (!bridge) {
      if (client.kind === "shim") {
        for (const id of ids)
          this.#reject(client, bridgeId, id, `no bridge ${bridgeId}`);
      }
      return;
    }
    if (client.kind === "shim") {
      const { owner } = bridge;
      const [first] = ids;
      if (!owner || owner.closed || !bridge.claimed) {
        if (first !== undefined) {
          this.#hold(bridge, first, data, OFFLINE, ids);
        } else if (
          this.holdMs > 0 &&
          bridge.notifications.length < MAX_NOTIFICATIONS
        ) {
          bridge.notifications.push(data);
        }
        return;
      }
      if (first !== undefined) {
        bridge.pending.set(first, data);
      }
      this.notify(owner, "mcp.write", { bridgeId, data });
      return;
    }

    // A direct reply can transfer ownership even before a host claims the session.
    setOwner(bridge, client, true);
    for (const id of ids) {
      bridge.pending.delete(id);
    }
    if (!bridge.shim || bridge.shim.closed) {
      this.notify(client, "mcp.close", { bridgeId, reason: SHIM_GONE });
    } else {
      this.notify(bridge.shim, "mcp.write", { bridgeId, data });
    }
  }

  /** An explicit close ends the peer's participation without starting a reconnect window. */
  close(client: Client, bridgeId: string, reason: unknown): void {
    const bridge = this.#byId.get(bridgeId);
    if (!bridge) {
      return;
    }
    client.bridges.delete(bridgeId);
    if (client.kind === "shim") {
      if (bridge.shim !== client) {
        return;
      }
      this.log("mcp", "shim closed", {
        bridgeId,
        pending: bridge.pending.size,
        held: bridge.held.size,
      });
      this.#detachShim(
        bridge,
        String(reason ?? "the CLI closed its MCP server"),
      );
      return;
    }
    if (bridge.owner && bridge.owner !== client) {
      return;
    }
    setOwner(bridge, null, false);
    clearHeld(bridge);
    if (bridge.shim) {
      this.notify(bridge.shim, "mcp.close", {
        bridgeId,
        reason: String(reason ?? "closed by the host"),
      });
    }
  }

  disconnect(client: Client): void {
    for (const bridgeId of client.bridges) {
      const bridge = this.#byId.get(bridgeId);
      if (!bridge) {
        continue;
      }
      if (client.kind === "shim") {
        if (bridge.shim === client) {
          this.#detachShim(bridge, SHIM_GONE);
        }
        continue;
      }
      if (bridge.owner !== client) {
        continue;
      }
      setOwner(bridge, null, false);
      bridge.disconnectedAt = Date.now();
      if (bridge.shim && !bridge.shim.closed) {
        for (const [id, data] of bridge.pending) {
          this.#hold(bridge, id, data, DISCONNECTED);
        }
        this.notify(bridge.shim, "mcp.hostLost", { bridgeId });
      }
      bridge.pending.clear();
    }
    client.bridges.clear();
  }

  #detachShim(bridge: Bridge, reason: string): void {
    bridge.lostPending = bridge.pending.size > 0 || bridge.held.size > 0;
    bridge.shim = null;
    bridge.pending.clear();
    clearHeld(bridge);
    if (bridge.owner) {
      this.notify(bridge.owner, "mcp.close", {
        bridgeId: bridge.bridgeId,
        reason,
      });
    }
  }

  #reject(
    shim: Client,
    bridgeId: string,
    id: RequestId | null,
    message: string,
  ): void {
    this.notify(shim, "mcp.write", {
      bridgeId,
      data: JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: ErrorCode.bridge_disconnected, message },
      }),
    });
  }

  #hold(
    bridge: Bridge,
    id: RequestId,
    data: string,
    message: string,
    ids: readonly RequestId[] = [id],
  ): void {
    const previous = bridge.held.get(id);
    if (previous) {
      clearTimeout(previous.timer);
    }
    const expire = (): void => {
      bridge.held.delete(id);
      if (!bridge.shim || bridge.shim.closed) {
        return;
      }
      for (const each of ids) {
        this.#reject(bridge.shim, bridge.bridgeId, each, message);
      }
    };
    // All calls in one outage share the same deadline.
    bridge.disconnectedAt ??= Date.now();
    const remaining = bridge.disconnectedAt + this.holdMs - Date.now();
    if (remaining <= 0) {
      expire();
      return;
    }
    const timer = setTimeout(expire, remaining);
    timer.unref();
    bridge.held.set(id, { data, timer });
  }

  #flush(bridge: Bridge): void {
    const { owner, bridgeId } = bridge;
    if (!owner || owner.closed || !bridge.claimed) {
      return;
    }
    bridge.disconnectedAt = null;
    for (const data of bridge.notifications.splice(0)) {
      this.notify(owner, "mcp.write", { bridgeId, data });
    }
    for (const [id, { data, timer }] of bridge.held) {
      clearTimeout(timer);
      bridge.pending.set(id, data);
      this.notify(owner, "mcp.write", { bridgeId, data });
    }
    bridge.held.clear();
  }

  clearTimers(): void {
    for (const bridge of this.#byId.values()) {
      clearHeld(bridge);
    }
  }

  status() {
    return Array.from(this.#byId.values(), (bridge) => ({
      bridgeId: bridge.bridgeId,
      name: bridge.name,
      hostId: bridge.hostId,
      connected: bridge.owner !== null && !bridge.owner.closed,
      shim: bridge.shim !== null && !bridge.shim.closed,
      pending: bridge.pending.size,
      held: bridge.held.size,
    }));
  }

  shimProcess(ids: readonly string[]): { shimPid?: number; shimPpid?: number } {
    for (const id of ids) {
      const shim = this.#byId.get(id)?.shim;
      if (
        !shim ||
        shim.closed ||
        (shim.pid === undefined && shim.ppid === undefined)
      ) {
        continue;
      }
      return {
        ...(shim.pid === undefined ? {} : { shimPid: shim.pid }),
        ...(shim.ppid === undefined ? {} : { shimPpid: shim.ppid }),
      };
    }
    return {};
  }
}

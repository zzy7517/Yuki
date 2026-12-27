/**
 * Multi-machine execution node registry (`host`, `ssh`, `client`) for `TaskBrowsers`.
 * Enforces strict workspace-default resolution (never silently falling back across machines)
 * and automatic eviction of reverse-registered client nodes on socket disconnect.
 */
import type { BrowserHostArgs } from "@yuki/client-contracts";
import { randomUUID } from "node:crypto";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import { Refusal } from "@yuki/host-core/wire";
import {
  createClientBrowserNode,
  createSshBrowserNode,
  type BrowserNodeAdapter,
  type BrowserNodeEventSink,
  type ClientBrowserNodeHandle,
  type SshBrowserRpcClient,
} from "./browser-nodes";
import type { BoundCheckout } from "./task-workspace";

export type BrowserWorkspaceBinding = Pick<
  BoundCheckout,
  "scope" | "path" | "machineId" | "local"
>;

const CLIENT_NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;

export class BrowserNodeRegistry {
  readonly #nodes = new Map<string, BrowserNodeAdapter>();
  readonly #byMachine = new Map<string, string>();
  readonly #clientNodes = new Map<string, ClientBrowserNodeHandle>();
  readonly #onNodeRemoved: (nodeId: string) => void;

  public constructor(options: {
    readonly onNodeRemoved: (nodeId: string) => void;
  }) {
    this.#onNodeRemoved = options.onNodeRemoved;
  }

  public registerHostNode(node: BrowserNodeAdapter): void {
    this.#nodes.set(node.nodeId, node);
    if (node.machineId !== undefined) {
      this.#byMachine.set(node.machineId, node.nodeId);
    }
  }

  public registerSshNode(
    client: SshBrowserRpcClient,
    sink: BrowserNodeEventSink,
  ): () => void {
    const node = createSshBrowserNode(client, sink);
    const existing = this.#nodes.get(node.nodeId);
    if (existing !== undefined) {
      void this.#disposeAdapter(existing);
    }
    this.#nodes.set(node.nodeId, node);
    this.#byMachine.set(client.machineId, node.nodeId);
    return (): void => {
      if (this.#nodes.get(node.nodeId) === node) {
        this.unregisterNode(node.nodeId);
      }
    };
  }

  public registerClientNode(options: {
    readonly registration: BrowserHostArgs["register"];
    readonly ownerSocketId: number | undefined;
    readonly wire: Wire;
    readonly now: () => number;
    readonly commandTimeoutMs: number;
  }): ClientBrowserNodeHandle {
    const requested = options.registration.nodeId?.trim();
    const nodeId =
      requested !== undefined && requested.length > 0
        ? requested
        : `client-${randomUUID().slice(0, 12)}`;
    if (!CLIENT_NODE_ID_RE.test(nodeId)) {
      throw new Refusal("bad_request", `Invalid client nodeId: ${nodeId}`);
    }
    const existing = this.#nodes.get(nodeId);
    if (existing !== undefined) {
      if (existing.kind !== "client") {
        throw new Refusal(
          "browser_policy_denied",
          `Node id "${nodeId}" is reserved by a ${existing.kind} node`,
        );
      }
      if (
        options.ownerSocketId !== undefined &&
        existing.ownerSocketId !== undefined &&
        existing.ownerSocketId !== options.ownerSocketId
      ) {
        throw new Refusal(
          "browser_policy_denied",
          `Client node "${nodeId}" is already owned by another connection`,
        );
      }
      this.unregisterNode(nodeId);
    }
    const clientNode = createClientBrowserNode({
      nodeId,
      registration: options.registration,
      ownerSocketId: options.ownerSocketId,
      wire: options.wire,
      now: options.now,
      commandTimeoutMs: options.commandTimeoutMs,
    });
    this.#nodes.set(nodeId, clientNode);
    this.#clientNodes.set(nodeId, clientNode);
    return clientNode;
  }

  public unregisterNode(nodeId: string): boolean {
    const node = this.#nodes.get(nodeId);
    if (node === undefined) {
      return false;
    }
    this.#nodes.delete(nodeId);
    this.#clientNodes.delete(nodeId);
    if (
      node.machineId !== undefined &&
      this.#byMachine.get(node.machineId) === nodeId
    ) {
      this.#byMachine.delete(node.machineId);
    }
    void this.#disposeAdapter(node);
    this.#onNodeRemoved(nodeId);
    return true;
  }

  public dropSocket(socketId: number): readonly string[] {
    const removed: string[] = [];
    for (const [nodeId, node] of this.#clientNodes.entries()) {
      if (node.ownerSocketId === socketId && this.unregisterNode(nodeId)) {
        removed.push(nodeId);
      }
    }
    return removed;
  }

  public get(nodeId: string): BrowserNodeAdapter | undefined {
    return this.#nodes.get(nodeId);
  }

  public getClient(nodeId: string): ClientBrowserNodeHandle | undefined {
    return this.#clientNodes.get(nodeId);
  }

  public list(): readonly BrowserNodeAdapter[] {
    return [...this.#nodes.values()];
  }

  public defaultNodeFor(
    where: BrowserWorkspaceBinding,
  ): BrowserNodeAdapter | undefined {
    const id = this.#byMachine.get(where.machineId);
    if (id === undefined) {
      return undefined;
    }
    const node = this.#nodes.get(id);
    if (node === undefined || node.status() !== "ready") {
      return undefined;
    }
    return node;
  }

  public resolveFor(
    where: BrowserWorkspaceBinding,
    selector: string | undefined,
  ): BrowserNodeAdapter {
    if (selector === undefined || selector === "" || selector === "workspace") {
      const def = this.defaultNodeFor(where);
      if (def === undefined) {
        throw new Refusal(
          "browser_unavailable",
          where.local
            ? "Local host browser node is unavailable"
            : `No ready browser node is available on workspace machine "${where.machineId}"`,
        );
      }
      return def;
    }
    if (selector === "client") {
      const readyClient = [...this.#clientNodes.values()].find(
        (node) => node.status() === "ready",
      );
      if (readyClient === undefined) {
        throw new Refusal(
          "browser_unavailable",
          "No desktop client browser node is currently connected",
        );
      }
      return readyClient;
    }
    const trimmed = selector.trim();
    const direct = this.#nodes.get(trimmed);
    if (direct !== undefined) {
      if (direct.status() !== "ready") {
        throw new Refusal(
          "browser_unavailable",
          `Browser node "${trimmed}" is ${direct.status()}`,
        );
      }
      return direct;
    }
    const byMachineId = this.#byMachine.get(trimmed);
    if (byMachineId !== undefined) {
      const byMachineNode = this.#nodes.get(byMachineId);
      if (byMachineNode !== undefined) {
        if (byMachineNode.status() !== "ready") {
          throw new Refusal(
            "browser_unavailable",
            `Browser node "${trimmed}" is ${byMachineNode.status()}`,
          );
        }
        return byMachineNode;
      }
    }
    const exactMatches: BrowserNodeAdapter[] = [];
    const lowerSelector = trimmed.toLowerCase();
    const insensitiveMatches: BrowserNodeAdapter[] = [];
    for (const node of this.#nodes.values()) {
      // Desktop labels are presentation text. They must never silently inherit
      // an SSH alias when the machine with that name goes offline.
      if (node.kind === "client") {
        continue;
      }
      const candidates = [node.label, ...(node.aliases ?? [])].filter(
        (value) => value.length > 0,
      );
      if (candidates.includes(trimmed)) {
        exactMatches.push(node);
      } else if (
        candidates.some((value) => value.toLowerCase() === lowerSelector)
      ) {
        insensitiveMatches.push(node);
      }
    }
    const matched = exactMatches.length > 0 ? exactMatches : insensitiveMatches;
    if (matched.length > 1) {
      throw new Refusal(
        "bad_request",
        `Multiple browser nodes match "${trimmed}"; specify an explicit nodeId`,
      );
    }
    const single = matched[0];
    if (single !== undefined) {
      if (single.status() !== "ready") {
        throw new Refusal(
          "browser_unavailable",
          `Browser node "${single.label}" is ${single.status()}`,
        );
      }
      return single;
    }
    throw new Refusal(
      "browser_unavailable",
      `Unknown browser node "${trimmed}"`,
    );
  }

  public async dispose(): Promise<void> {
    const nodes = [...this.#nodes.values()];
    this.#nodes.clear();
    this.#byMachine.clear();
    this.#clientNodes.clear();
    await Promise.allSettled(
      nodes.map(async (node) => {
        await this.#disposeAdapter(node);
      }),
    );
  }

  async #disposeAdapter(node: BrowserNodeAdapter): Promise<void> {
    try {
      await node.dispose?.();
    } catch {
      // Ignore cleanup failures during teardown.
    }
  }
}

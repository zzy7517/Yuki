import type { MarketQuoteEvent } from "@yuki/client-contracts";
import type { PluginWirePeer } from "../types";
import { tickerEvent } from "./bitget";

interface Watcher {
  peer: PluginWirePeer;
  symbols: Set<string>;
  detach: () => void;
}

/** One public Bitget socket per active plugin. Each client sees only its latest selection. */
export class MarketStream {
  readonly #watchers = new Map<number, Watcher>();
  readonly #subscribed = new Set<string>();
  readonly #pending = new Map<string, MarketQuoteEvent>();
  readonly #lastSent = new Map<string, number>();
  #socket: WebSocket | undefined;
  #tick: NodeJS.Timeout | undefined;
  #retry: NodeJS.Timeout | undefined;
  #delay = 1000;
  #needsSync = false;

  watch(peer: PluginWirePeer, symbols: string[]): void {
    this.#needsSync = true;
    const previous = this.#watchers.get(peer.id);
    if (symbols.length === 0) {
      previous?.detach();
      this.#watchers.delete(peer.id);
      if (this.#watchers.size === 0) {
        this.stop();
      }
      return;
    }
    if (previous) {
      previous.symbols = new Set(symbols);
      return;
    }
    this.#watchers.set(peer.id, {
      peer,
      symbols: new Set(symbols),
      detach: peer.onDrop(() => {
        this.watch(peer, []);
      }),
    });
    if (!this.#socket && !this.#retry) {
      this.#connect();
    }
  }

  stop(): void {
    for (const watcher of this.#watchers.values()) {
      watcher.detach();
    }
    this.#watchers.clear();
    this.#disconnect();
    clearTimeout(this.#retry);
    this.#retry = undefined;
    this.#delay = 1000;
  }

  #disconnect(): void {
    clearInterval(this.#tick);
    this.#tick = undefined;
    const socket = this.#socket;
    this.#socket = undefined;
    socket?.close();
    this.#subscribed.clear();
    this.#pending.clear();
    this.#lastSent.clear();
  }

  #connect(): void {
    const socket = new WebSocket("wss://ws.bitget.com/v2/ws/public");
    this.#socket = socket;
    let waitingForPong = false;
    let seconds = 0;
    let retryUnconfirmedAt: number | undefined;
    const reconnect = (): void => {
      if (socket !== this.#socket) {
        return;
      }
      this.#disconnect();
      this.#retry = setTimeout(() => {
        this.#retry = undefined;
        this.#connect();
      }, this.#delay);
      this.#delay = Math.min(this.#delay * 2, 30_000);
    };
    socket.addEventListener("close", reconnect);
    socket.addEventListener("error", reconnect);
    socket.addEventListener("message", ({ data }) => {
      if (socket !== this.#socket || typeof data !== "string") {
        return;
      }
      if (data === "pong") {
        waitingForPong = false;
        this.#delay = 1000;
        return;
      }
      const event = tickerEvent(data);
      if (event === "subscriptionError") {
        // The exchange may reject an entire batch without identifying a symbol.
        retryUnconfirmedAt ??= seconds + 30;
        return;
      }
      if (!event) {
        return;
      }
      const { symbol } = event.quote;
      if (!this.#subscribed.has(symbol)) {
        return;
      }
      const latest =
        this.#pending.get(symbol)?.updatedAt ?? this.#lastSent.get(symbol) ?? 0;
      if (event.updatedAt > latest) {
        this.#pending.set(symbol, event);
      }
    });
    socket.addEventListener("open", () => {
      if (socket !== this.#socket) {
        return;
      }
      seconds = 0;
      this.#needsSync = true;
      this.#sync(socket);
    });
    // Coalesce rapid selection changes and quote bursts. A silent handshake or lost
    // heartbeat follows the same backoff as a network failure.
    this.#tick = setInterval(() => {
      seconds++;
      if (socket.readyState !== WebSocket.OPEN) {
        if (seconds >= 10) {
          reconnect();
        }
        return;
      }
      if (seconds % 25 === 0) {
        if (waitingForPong) {
          reconnect();
          return;
        }
        socket.send("ping");
        waitingForPong = true;
      }
      if (retryUnconfirmedAt !== undefined && seconds >= retryUnconfirmedAt) {
        retryUnconfirmedAt = undefined;
        // Keep working subscriptions and other clients' connections intact.
        for (const symbol of this.#subscribed) {
          if (!this.#lastSent.has(symbol) && !this.#pending.has(symbol)) {
            this.#subscribed.delete(symbol);
            this.#needsSync = true;
          }
        }
      }
      this.#sync(socket);
      for (const [symbol, update] of this.#pending) {
        for (const { peer, symbols } of this.#watchers.values()) {
          if (symbols.has(symbol)) {
            peer.emit("quote", update);
          }
        }
        this.#lastSent.set(symbol, update.updatedAt);
      }
      this.#pending.clear();
    }, 1000);
  }

  #sync(socket: WebSocket): void {
    if (!this.#needsSync) {
      return;
    }
    this.#needsSync = false;
    const wanted = new Set<string>();
    for (const { symbols } of this.#watchers.values()) {
      for (const symbol of symbols) {
        wanted.add(symbol);
      }
    }
    // At most two messages each tick, each under Bitget's 4096-byte limit.
    for (const op of ["unsubscribe", "subscribe"]) {
      const diff =
        op === "subscribe"
          ? [...wanted].filter((symbol) => !this.#subscribed.has(symbol))
          : [...this.#subscribed].filter((symbol) => !wanted.has(symbol));
      if (diff.length === 0) {
        continue;
      }
      const batch = diff.slice(0, 40);
      if (diff.length > batch.length) {
        this.#needsSync = true;
      }
      socket.send(
        JSON.stringify({
          op,
          args: batch.map((instId) => ({
            instType: "USDT-FUTURES",
            channel: "ticker",
            instId,
          })),
        }),
      );
      for (const symbol of batch) {
        if (op === "subscribe") {
          this.#subscribed.add(symbol);
        } else {
          this.#subscribed.delete(symbol);
          this.#pending.delete(symbol);
          this.#lastSent.delete(symbol);
        }
      }
    }
  }
}

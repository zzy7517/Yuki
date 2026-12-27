import type { MarketQuoteEvent } from "@yuki/client-contracts";
import type { PluginWirePeer } from "../types";
import { tickerEvent } from "./bitget";

const retrySeconds = 30;

interface Watcher {
  peer: PluginWirePeer;
  symbols: Set<string>;
  detach: () => void;
}

interface Subscription {
  symbol: string;
  /** Local socket seconds since open at the latest subscribe or fresh tick. */
  activity: number;
  updatedAt: number;
  pending: MarketQuoteEvent | undefined;
}

function send(
  socket: WebSocket,
  op: "subscribe" | "unsubscribe",
  symbols: string[],
): void {
  socket.send(
    JSON.stringify({
      op,
      args: symbols.map((instId) => ({
        instType: "USDT-FUTURES",
        channel: "ticker",
        instId,
      })),
    }),
  );
}

/** One public Bitget socket per active plugin. Each client sees only its latest selection. */
export class MarketStream {
  readonly #watchers = new Map<number, Watcher>();
  readonly #subscriptions = new Map<string, Subscription>();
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
    this.#subscriptions.clear();
  }

  #connect(): void {
    const socket = new WebSocket("wss://ws.bitget.com/v2/ws/public");
    this.#socket = socket;
    let waitingForPong = false;
    let seconds = 0;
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
      if (!event) {
        return;
      }
      const sub = this.#subscriptions.get(event.quote.symbol);
      if (!sub || event.updatedAt <= sub.updatedAt) {
        return;
      }
      sub.activity = seconds;
      sub.updatedAt = event.updatedAt;
      sub.pending = event;
    });
    socket.addEventListener("open", () => {
      if (socket !== this.#socket) {
        return;
      }
      seconds = 0;
      this.#needsSync = true;
      this.#sync(socket, seconds);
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
      this.#sync(socket, seconds);
      if (!this.#needsSync && seconds % retrySeconds === 0) {
        this.#retryQuiet(socket, seconds);
      }
      for (const sub of this.#subscriptions.values()) {
        if (!sub.pending) {
          continue;
        }
        for (const { peer, symbols } of this.#watchers.values()) {
          if (symbols.has(sub.symbol)) {
            peer.emit("quote", sub.pending);
          }
        }
        sub.pending = undefined;
      }
    }, 1000);
  }

  // A rejected batch can hide a delisted contract. Retry just the oldest
  // quiet subscription, preferring those that have never produced a quote.
  #retryQuiet(socket: WebSocket, seconds: number): void {
    const oldest = [...this.#subscriptions.values()].sort(
      (a, b) => a.activity - b.activity || a.updatedAt - b.updatedAt,
    )[0];
    if (!oldest || seconds - oldest.activity < retrySeconds) {
      return;
    }
    send(socket, "subscribe", [oldest.symbol]);
    oldest.activity = seconds;
  }

  #sync(socket: WebSocket, seconds: number): void {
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
    // At most two selection changes per tick, each under Bitget's 4096-byte limit.
    for (const op of ["unsubscribe", "subscribe"] as const) {
      const diff =
        op === "subscribe"
          ? [...wanted].filter((symbol) => !this.#subscriptions.has(symbol))
          : [...this.#subscriptions.keys()].filter(
              (symbol) => !wanted.has(symbol),
            );
      if (diff.length === 0) {
        continue;
      }
      const batch = diff.slice(0, 40);
      if (diff.length > batch.length) {
        this.#needsSync = true;
      }
      send(socket, op, batch);
      for (const symbol of batch) {
        if (op === "subscribe") {
          this.#subscriptions.set(symbol, {
            symbol,
            activity: seconds,
            updatedAt: 0,
            pending: undefined,
          });
        } else {
          this.#subscriptions.delete(symbol);
        }
      }
    }
  }
}

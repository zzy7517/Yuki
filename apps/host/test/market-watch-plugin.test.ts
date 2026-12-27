import { assert, expect, it, onTestFinished, vi } from "vitest";
import { tickerEvent, tickerReader } from "../src/plugins/market-watch/bitget";
import { MarketStream } from "../src/plugins/market-watch/stream";
import { connect } from "./client";
import { refused, registryOf, until, World } from "./world";

const pluginId = "yuki.market-watch";
const requestTime = 1_695_865_615_662;
const btc = {
  symbol: "BTCUSDT",
  lastPr: "26210.5",
  change24h: "0.02",
  high24h: "26233.2",
  low24h: "26170",
};

function response(data: unknown): Response {
  return Response.json({ code: "00000", requestTime, data });
}

it("preserves the exchange send time separately from the contract observation", () => {
  const event = tickerEvent(
    JSON.stringify({
      arg: { instType: "USDT-FUTURES", channel: "ticker", instId: btc.symbol },
      data: [{ ...btc, ts: String(requestTime - 59_000) }],
      ts: requestTime,
    }),
  );
  expect(event).toMatchObject({
    updatedAt: requestTime - 59_000,
    sentAt: requestTime,
  });
});

async function setup(startEnabled = true) {
  const sockets = fakeExchange();
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("offline"));
  onTestFinished(() => {
    request.mockRestore();
  });
  const world = await World.start({ runtimes: registryOf() });
  onTestFinished(async () => world.stop());
  const toggle = async (enabled: boolean) =>
    world.call("plugins", "setEnabled", { pluginId, enabled });
  const quotes = async (symbols: string[]) =>
    world.call("marketWatch", "quotes", { symbols });
  const candles = async (symbol = "BTCUSDT", interval = "1H") =>
    world.call("marketWatch", "candles", { symbol, interval });
  const symbols = async () => world.call("marketWatch", "symbols", {});
  if (startEnabled) {
    await toggle(true);
  }
  return { world, request, sockets, toggle, quotes, candles, symbols };
}

it("advertises Tradex reads only after opt-in and removes them on the same connection", async () => {
  const { world, request, sockets, toggle } = await setup(false);
  expect(world.host.product.plugins.get(pluginId)).toMatchObject({
    enabled: false,
    name: "Tradex",
    toggleable: true,
    capabilities: ["wire:ops"],
  });
  const marketOps = () =>
    world
      .ops()
      .filter((name) => name.startsWith("marketWatch."))
      .toSorted();
  expect(marketOps()).toEqual([]);
  for (const enabled of [true, false]) {
    await toggle(enabled);
    expect(marketOps()).toEqual(
      enabled
        ? [
            "marketWatch.candles",
            "marketWatch.quotes",
            "marketWatch.symbols",
            "marketWatch.watch",
          ]
        : [],
    );
  }
  expect(request).not.toHaveBeenCalled();
  expect(sockets).toHaveLength(0);
});

it("coalesces even a slow ticker read, then expires it from completion", async () => {
  vi.useFakeTimers();
  const pending = Promise.withResolvers<Response>();
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockImplementationOnce(async () => pending.promise)
    .mockResolvedValueOnce(response([{ ...btc, lastPr: "26217" }]))
    .mockRejectedValue(new Error("offline"));
  try {
    const read = tickerReader(new AbortController().signal);
    const first = read();
    vi.advanceTimersByTime(5000);
    const second = read();
    pending.resolve(response([btc]));
    expect(await first).toBe(await second);
    vi.advanceTimersByTime(1500);
    const cached = await read();
    expect(cached.bySymbol.get("BTCUSDT")?.last).toBe(26_210.5);
    expect(request).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(3000);
    const refreshed = await read();
    expect(refreshed.bySymbol.get("BTCUSDT")?.last).toBe(26_217);
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    request.mockRestore();
    vi.useRealTimers();
  }
});

it("shares a public snapshot between symbol search and watchlists while preserving watchlist order", async () => {
  const { request, quotes, symbols } = await setup();
  request.mockResolvedValueOnce(
    response([
      {
        ...btc,
        symbol: "ETHUSDT",
        change24h: "-0.012",
        ts: String(requestTime - 500),
      },
      btc,
      btc,
      { ...btc, symbol: "ETHUSD_231229" },
      { ...btc, symbol: "XAUUSDT", lastPr: "" },
      { ...btc, symbol: "BADUSDT", change24h: "Infinity" },
    ]),
  );
  const [list, selection] = await Promise.all([
    symbols(),
    quotes(["ETHUSDT", "SOLUSDT", "BTCUSDT", "ETHUSDT"]),
  ]);
  expect(list).toEqual({ symbols: ["BTCUSDT", "ETHUSDT"] });
  expect(selection).toEqual({
    quotes: [
      {
        symbol: "ETHUSDT",
        asOf: requestTime - 500,
        last: 26_210.5,
        change24h: -0.012,
        high24h: 26_233.2,
        low24h: 26_170,
      },
      {
        symbol: "BTCUSDT",
        asOf: requestTime,
        last: 26_210.5,
        change24h: 0.02,
        high24h: 26_233.2,
        low24h: 26_170,
      },
    ],
    updatedAt: requestTime,
  });
  expect(request).toHaveBeenCalledTimes(1);
  const url = request.mock.calls[0]?.[0];
  assert.instanceOf(url, URL);
  expect(url.href).toBe(
    "https://api.bitget.com/api/v2/mix/market/tickers?productType=USDT-FUTURES",
  );
  const options = request.mock.calls[0]?.[1];
  expect(options?.signal).toBeInstanceOf(AbortSignal);
  expect(options).toEqual({ signal: options?.signal, redirect: "error" });
});

it("reads OHLC and base volume, drops duplicate timestamps and returns the latest 80 in time order", async () => {
  const { request, candles } = await setup();
  const bars = Array.from({ length: 81 }, (_, i) => [
    String(1_695_835_800_000 + i * 300_000),
    "26210.5",
    "26210.7",
    "26194.5",
    "26194.5",
    "26.26",
    "687897.63",
  ]);
  request.mockResolvedValueOnce(response([bars[80], ...bars.toReversed()]));
  const result = await candles("BTCUSDT", "5m");
  const url = request.mock.calls[0]?.[0];
  assert.instanceOf(url, URL);
  expect(url.href).toBe(
    "https://api.bitget.com/api/v2/mix/market/candles?productType=USDT-FUTURES&symbol=BTCUSDT&granularity=5m&limit=80",
  );
  expect(result).toEqual({
    candles: Array.from({ length: 80 }, (_, i) => ({
      time: 1_695_836_100_000 + i * 300_000,
      open: 26_210.5,
      high: 26_210.7,
      low: 26_194.5,
      close: 26_194.5,
      volume: 26.26,
    })),
  });
});

it("rejects invalid symbols, excessive watchlists and unsupported intervals before fetch", async () => {
  const { request, quotes, candles } = await setup();
  for (const input of [
    [],
    Array.from({ length: 13 }, () => "BTCUSDT"),
    ["BTCUSDT", "btcUSDT"],
    ["BTCUSD"],
  ]) {
    await refused(quotes(input), "invalid_market_symbols");
  }
  await refused(candles("X&key=1USDT"), "invalid_market_candles");
  await refused(candles("BTCUSDT", "17m"), "invalid_market_candles");
  expect(request).not.toHaveBeenCalled();
});

it("distinguishes upstream failures from empty data, and retries failed ticker reads", async () => {
  const { request, symbols, candles } = await setup();
  request
    .mockResolvedValueOnce(new Response("Too many requests", { status: 429 }))
    .mockResolvedValueOnce(Response.json({ code: "40000", data: [] }))
    .mockResolvedValueOnce(response([{ ...btc, change24h: null }]))
    .mockResolvedValueOnce(response([btc]))
    .mockResolvedValueOnce(
      response([["1695835800000", "2", "1", "1", "2", ""]]),
    )
    .mockResolvedValueOnce(response([]));
  await refused(symbols(), "market_unavailable");
  await refused(symbols(), "market_unavailable");
  await refused(symbols(), "market_invalid_response");
  await expect(symbols()).resolves.toEqual({ symbols: ["BTCUSDT"] });
  await refused(candles(), "market_invalid_response");
  await expect(candles()).resolves.toEqual({ candles: [] });
});

it("aborts pending reads on disable and discards the cache on reactivation", async () => {
  const { request, toggle, symbols, candles } = await setup();
  const pending = Promise.withResolvers<Response>();
  request
    .mockResolvedValueOnce(response([btc]))
    .mockImplementationOnce(async () => pending.promise)
    .mockResolvedValueOnce(response([{ ...btc, symbol: "SOLUSDT" }]));
  await expect(symbols()).resolves.toEqual({ symbols: ["BTCUSDT"] });
  const read = candles();
  await until(
    () => request.mock.calls.length === 2,
    "the outstanding candle request",
  );
  await toggle(false);
  expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  pending.resolve(response([]));
  await refused(read, "market_disabled");
  await toggle(true);
  await expect(symbols()).resolves.toEqual({ symbols: ["SOLUSDT"] });
});

// Local test clients use the ws package. Stub only the exchange-facing WebSocket.
function fakeExchange() {
  const sockets: Socket[] = [];
  class Socket extends EventTarget {
    static OPEN = 1;
    readonly sent: string[] = [];
    readyState = 0;
    constructor(readonly url: string) {
      super();
      sockets.push(this);
    }

    open(): void {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    }

    send(data: string): void {
      this.sent.push(data);
    }

    receive(data: string): void {
      this.dispatchEvent(new MessageEvent("message", { data }));
    }

    quote(symbol: string, ts = requestTime): void {
      this.receive(
        JSON.stringify({
          action: "snapshot",
          arg: { instType: "USDT-FUTURES", channel: "ticker", instId: symbol },
          data: [{ ...btc, symbol, ts: String(ts) }],
        }),
      );
    }

    close(): void {
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  return sockets;
}

const expectedEvent = (symbol: string, updatedAt: number) => ({
  name: "quote",
  data: {
    updatedAt,
    quote: {
      symbol,
      last: 26_210.5,
      change24h: 0.02,
      high24h: 26_233.2,
      low24h: 26_170,
    },
  },
});

it("shares one exchange feed but filters, replaces and releases watches per client connection", async () => {
  const { world, toggle, sockets } = await setup();
  const other = connect(`${world.host.url.replace("http://", "ws://")}/ws`);
  onTestFinished(() => {
    other.close();
  });
  await other.greeted;
  const events: unknown[] = [];
  const otherEvents: unknown[] = [];
  world.client.wire.onEvent("marketWatch", (event) => {
    events.push(event);
  });
  other.wire.onEvent("marketWatch", (event) => {
    otherEvents.push(event);
  });
  const watch = async (symbols: string[]) =>
    world.call("marketWatch", "watch", { symbols });
  await refused(watch(["ETHUSD"]), "invalid_market_symbols");
  await refused(
    watch(Array.from({ length: 13 }, () => "BTCUSDT")),
    "invalid_market_symbols",
  );
  await expect(watch([])).resolves.toEqual({ ok: true });
  expect(sockets).toHaveLength(0);
  await expect(watch(["BTCUSDT", "ETHUSDT"])).resolves.toEqual({ ok: true });
  await other.wire.call("marketWatch", "watch", { symbols: ["ETHUSDT"] });
  expect(sockets).toHaveLength(1);
  const socket = sockets[0];
  assert.isDefined(socket);
  expect(socket.url).toBe("wss://ws.bitget.com/v2/ws/public");
  socket.open();
  expect(socket.sent).toEqual([
    JSON.stringify({
      op: "subscribe",
      args: ["BTCUSDT", "ETHUSDT"].map((instId) => ({
        instType: "USDT-FUTURES",
        channel: "ticker",
        instId,
      })),
    }),
  ]);
  await watch(["BTCUSDT"]);
  socket.receive("invalid");
  socket.quote("BTCUSDT");
  socket.quote("BTCUSDT", requestTime + 2);
  socket.quote("BTCUSDT", requestTime + 1);
  socket.quote("ETHUSDT");
  socket.quote("SOLUSDT");
  await until(
    () => events.length > 0 && otherEvents.length > 0,
    "both watchlists to receive their own quote",
  );
  expect(events).toEqual([expectedEvent("BTCUSDT", requestTime + 2)]);
  expect(otherEvents).toEqual([expectedEvent("ETHUSDT", requestTime)]);
  await watch([]);
  expect(socket.readyState).toBe(1);
  other.close();
  await until(
    () => socket.readyState === 3,
    "last client dropping to close the exchange feed",
  );
  await watch(["BTCUSDT"]);
  await toggle(false);
  expect(sockets[1]?.readyState).toBe(3);
});

function heartbeatFeed(symbols: string[]) {
  vi.useFakeTimers();
  const sockets = fakeExchange();
  const stream = new MarketStream();
  onTestFinished(() => {
    stream.stop();
    vi.useRealTimers();
  });
  const peer = { id: 1, emit: vi.fn(), onDrop: () => vi.fn() };
  stream.watch(peer, symbols);
  const socket = sockets[0];
  assert.isDefined(socket);
  socket.open();
  let elapsed = 0;
  const advance = (seconds: number) => {
    for (let i = 0; i < seconds; i++) {
      vi.advanceTimersByTime(1000);
      if (++elapsed % 25 === 0) {
        socket.receive("pong");
      }
    }
  };
  const retries = () =>
    socket.sent.slice(1).filter((frame) => frame !== "ping");
  return { socket, sockets, peer, advance, retries };
}

const singleSubscribe = (instId: string) =>
  JSON.stringify({
    op: "subscribe",
    args: [{ instType: "USDT-FUTURES", channel: "ticker", instId }],
  });

it("retries rejected subscriptions without reconnecting healthy symbols", () => {
  const { socket, sockets, peer, advance, retries } = heartbeatFeed([
    "BTCUSDT",
    "ETHUSDT",
  ]);
  socket.quote("BTCUSDT");
  socket.receive(JSON.stringify({ event: "error", op: "subscribe" }));
  advance(25);
  expect(socket.sent).toHaveLength(2);
  advance(5);
  expect(retries()).toEqual([singleSubscribe("ETHUSDT")]);
  socket.quote("ETHUSDT");
  advance(1);
  expect(peer.emit).toHaveBeenCalledTimes(2);
  expect(sockets).toHaveLength(1);
});

it("recovers a silent ticker while the heartbeat and other tickers keep flowing", () => {
  const { socket, sockets, peer, advance, retries } = heartbeatFeed([
    "BTCUSDT",
    "ETHUSDT",
  ]);
  socket.quote("BTCUSDT");
  socket.quote("ETHUSDT");
  advance(29);
  socket.quote("BTCUSDT", requestTime + 1);
  socket.quote("ETHUSDT"); // Replaying the last timestamp does not restore the feed.
  expect(retries()).toEqual([]);
  advance(1);
  expect(retries()).toEqual([singleSubscribe("ETHUSDT")]);
  socket.quote("ETHUSDT", requestTime + 2);
  advance(1);
  expect(peer.emit).toHaveBeenCalledTimes(4);
  expect(peer.emit).toHaveBeenLastCalledWith(
    "quote",
    expectedEvent("ETHUSDT", requestTime + 2).data,
  );
  expect(sockets).toHaveLength(1);
});

it("isolates a rejected batch so a delisted ticker cannot starve the next one", () => {
  const { socket, sockets, peer, advance, retries } = heartbeatFeed([
    "OLDUSDT",
    "BTCUSDT",
  ]);
  const rejection = JSON.stringify({ event: "error", op: "subscribe" });
  socket.receive(rejection);
  advance(30);
  expect(retries()).toEqual([singleSubscribe("OLDUSDT")]);
  socket.receive(rejection);
  advance(29);
  expect(retries()).toHaveLength(1);
  advance(1);
  expect(retries()).toEqual([
    singleSubscribe("OLDUSDT"),
    singleSubscribe("BTCUSDT"),
  ]);
  socket.quote("BTCUSDT");
  advance(1);
  expect(peer.emit).toHaveBeenCalledWith(
    "quote",
    expectedEvent("BTCUSDT", requestTime).data,
  );
  expect(sockets).toHaveLength(1);
});

it("caps control traffic, detects missing pongs and backs off without reviving a stopped feed", () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const sockets = fakeExchange();
  const stream = new MarketStream();
  try {
    const peer = { id: 1, emit: vi.fn(), onDrop: () => vi.fn() };
    stream.watch(peer, ["BTCUSDT"]);
    const socket = sockets[0];
    assert.isDefined(socket);
    socket.open();
    for (let i = 0; i < 50; i++) {
      stream.watch(peer, [`T${i}USDT`]);
    }
    vi.advanceTimersByTime(25_000);
    expect(socket.sent).toHaveLength(4);
    expect(socket.sent[1]).toContain('"op":"unsubscribe"');
    expect(socket.sent[2]).toContain('"instId":"T49USDT"');
    expect(socket.sent[3]).toBe("ping");
    socket.receive("pong");
    vi.advanceTimersByTime(25_000);
    expect(socket.sent[4]).toBe("ping");
    expect(socket.readyState).toBe(1);
    vi.advanceTimersByTime(25_000);
    expect(socket.readyState).toBe(3);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    const retry = sockets[1];
    assert.isDefined(retry);
    retry.open();
    expect(retry.sent[0]).toContain('"instId":"T49USDT"');
    socket.quote("T49USDT");
    vi.advanceTimersByTime(1000);
    expect(peer.emit).not.toHaveBeenCalled();
    retry.close();
    vi.advanceTimersByTime(1500);
    expect(sockets).toHaveLength(2);
    stream.stop();
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    stream.stop();
  }
});

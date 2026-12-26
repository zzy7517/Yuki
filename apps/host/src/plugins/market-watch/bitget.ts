import {
  isMarketSymbol,
  type MarketCandle,
  type MarketQuote,
  type MarketQuoteEvent,
  type MarketSnapshotQuote,
  type MarketInterval,
} from "@yuki/client-contracts";
import { Refusal } from "../../wire";

const candleLimit = 80;
const tickerTtlMs = 3000;

function invalidData(): Refusal {
  return new Refusal(
    "market_invalid_response",
    "Bitget returned invalid market data.",
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The API encodes prices as decimal strings. Empty or missing fields must never become zero. */
function decimal(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (
    typeof value !== "string" ||
    !/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(value)
  ) {
    return NaN;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
}

function timestamp(value: unknown): number {
  const time = decimal(value);
  if (!Number.isSafeInteger(time) || time <= 0 || time > 8.64e15) {
    throw invalidData();
  }
  return time;
}

// Bitget classic futures API. The HTTP reader accepts only two public endpoints.
async function marketData(
  endpoint: "tickers" | "candles",
  lifetime: AbortSignal,
  params: Record<string, string> = {},
): Promise<{ rows: unknown[]; updatedAt: number }> {
  const url = new URL(`https://api.bitget.com/api/v2/mix/market/${endpoint}`);
  url.search = new URLSearchParams({
    productType: "USDT-FUTURES",
    ...params,
  }).toString();
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(8000)]);
  let payload: unknown = undefined;
  try {
    const response = await fetch(url, { signal, redirect: "error" });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Refusal(
        "market_unavailable",
        `Bitget returned HTTP ${response.status}.`,
      );
    }
    payload = await response.json();
    signal.throwIfAborted();
  } catch (error) {
    if (lifetime.aborted) {
      throw new Refusal("market_disabled", "Tradex was disabled.");
    }
    if (error instanceof Refusal) {
      throw error;
    }
    if (error instanceof SyntaxError) {
      throw invalidData();
    }
    throw new Refusal("market_unavailable", "The host could not reach Bitget.");
  }
  if (!isRecord(payload) || typeof payload.code !== "string") {
    throw invalidData();
  }
  if (payload.code !== "00000") {
    throw new Refusal(
      "market_unavailable",
      "Bitget rejected the market data request.",
    );
  }
  if (!Array.isArray(payload.data)) {
    throw invalidData();
  }
  return { rows: payload.data, updatedAt: timestamp(payload.requestTime) };
}

// REST and WebSocket share the same price fields.
function ticker(row: Record<string, unknown>): MarketQuote | undefined {
  const symbol = row.symbol ?? row.instId;
  if (typeof symbol !== "string" || !isMarketSymbol(symbol)) {
    return undefined;
  }
  const last = decimal(row.lastPr);
  const change24h = decimal(row.change24h);
  const high24h = decimal(row.high24h);
  const low24h = decimal(row.low24h);
  // Ignore individual inactive contracts without a usable 24h quote.
  if (
    last > 0 &&
    low24h > 0 &&
    high24h >= low24h &&
    Number.isFinite(change24h)
  ) {
    return { symbol, last, change24h, high24h, low24h };
  }
  return undefined;
}

/** Ignore unrelated frames, acknowledgements, and malformed or mismatched updates. */
export function tickerEvent(
  text: string,
): MarketQuoteEvent | "subscriptionError" | undefined {
  try {
    const message: unknown = JSON.parse(text);
    if (
      isRecord(message) &&
      message.event === "error" &&
      message.op !== "unsubscribe"
    ) {
      return "subscriptionError";
    }
    if (
      !isRecord(message) ||
      !isRecord(message.arg) ||
      message.arg.instType !== "USDT-FUTURES" ||
      message.arg.channel !== "ticker" ||
      !Array.isArray(message.data)
    ) {
      return undefined;
    }
    const row: unknown = message.data[0];
    if (!isRecord(row)) {
      return undefined;
    }
    const quote = ticker(row);
    if (!quote || quote.symbol !== message.arg.instId) {
      return undefined;
    }
    return { quote, updatedAt: timestamp(row.ts ?? message.ts) };
  } catch {
    return undefined;
  }
}

async function fetchTickers(
  signal: AbortSignal,
): Promise<{ bySymbol: Map<string, MarketSnapshotQuote>; updatedAt: number }> {
  const { rows, updatedAt } = await marketData("tickers", signal);
  const bySymbol = new Map<string, MarketSnapshotQuote>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const quote = ticker(row);
    const asOf = decimal(row.ts ?? updatedAt);
    if (quote && Number.isSafeInteger(asOf) && asOf > 0 && asOf <= 8.64e15) {
      bySymbol.set(quote.symbol, { ...quote, asOf });
    }
  }
  if (bySymbol.size === 0) {
    throw invalidData();
  }
  return { bySymbol, updatedAt };
}

/** Indices 0–5 are the opening timestamp, OHLC and base volume. */
function candle(row: unknown): MarketCandle {
  if (!Array.isArray(row)) {
    throw invalidData();
  }
  const time = timestamp(row[0]);
  const open = decimal(row[1]);
  const high = decimal(row[2]);
  const low = decimal(row[3]);
  const close = decimal(row[4]);
  const volume = decimal(row[5]);
  if (
    !(
      low > 0 &&
      low <= Math.min(open, close) &&
      high >= Math.max(open, close) &&
      volume >= 0
    )
  ) {
    throw invalidData();
  }
  return { time, open, high, low, close, volume };
}

export function tickerReader(
  signal: AbortSignal,
): () => ReturnType<typeof fetchTickers> {
  // Watchlists and symbol search share a single in-flight fetch and a short-lived snapshot.
  let snapshot: ReturnType<typeof fetchTickers> | undefined = undefined;
  let expires = 0;
  return async (): ReturnType<typeof fetchTickers> => {
    if (snapshot && Date.now() < expires) {
      return snapshot;
    }
    expires = Infinity;
    snapshot = fetchTickers(signal);
    try {
      const result = await snapshot;
      expires = Date.now() + tickerTtlMs;
      return result;
    } catch (error) {
      snapshot = undefined;
      throw error;
    }
  };
}

export async function fetchCandles(
  signal: AbortSignal,
  symbol: string,
  interval: MarketInterval,
): Promise<MarketCandle[]> {
  const { rows } = await marketData("candles", signal, {
    symbol,
    granularity: interval,
    limit: String(candleLimit),
  });
  const bars = new Map<number, MarketCandle>();
  for (const row of rows) {
    const bar = candle(row);
    bars.set(bar.time, bar);
  }
  return [...bars.values()]
    .toSorted((a, b) => a.time - b.time)
    .slice(-candleLimit);
}

import {
  isMarketSymbol,
  MARKET_INTERVALS,
  MARKET_WATCH_LIMIT,
  type MarketSnapshotQuote,
  type MarketWatchResults,
} from "@yuki/client-contracts";
import { type Args, Refusal } from "../../wire";
import type { HostPlugin } from "../types";
import { fetchCandles, tickerReader } from "./bitget";
import { MarketStream } from "./stream";

function readSymbols(args: Args, allowEmpty: boolean): string[] {
  const symbols = args.strings("symbols");
  if (
    args.raw("symbols") === undefined ||
    (!allowEmpty && symbols.length === 0) ||
    symbols.length > MARKET_WATCH_LIMIT ||
    !symbols.every((symbol) => isMarketSymbol(symbol))
  ) {
    throw new Refusal(
      "invalid_market_symbols",
      `Select ${allowEmpty ? 0 : 1}–${MARKET_WATCH_LIMIT} USDT contracts.`,
    );
  }
  return [...new Set(symbols)];
}

export const marketWatchPlugin: HostPlugin = {
  manifest: {
    id: "yuki.market-watch",
    name: "Tradex",
    version: "1.0.0",
    description:
      "Watch Bitget USDT futures quotes and candlesticks. No account or trading access.",
    capabilities: ["wire:ops"],
    toggleable: true,
  },
  activate(ctx) {
    const lifetime = new AbortController();
    ctx.track(() => {
      lifetime.abort();
    });

    const tickers = tickerReader(lifetime.signal);
    const stream = new MarketStream();
    ctx.track(() => {
      stream.stop();
    });
    ctx.registerWireOp(
      "marketWatch",
      "watch",
      (args, peer): MarketWatchResults["watch"] => {
        if (!peer) {
          throw new Refusal("market_no_peer", "A live connection is required.");
        }
        stream.watch(peer, readSymbols(args, true));
        return { ok: true };
      },
    );
    ctx.registerWireOp(
      "marketWatch",
      "symbols",
      async (): Promise<MarketWatchResults["symbols"]> => {
        const { bySymbol } = await tickers();
        return { symbols: [...bySymbol.keys()].toSorted() };
      },
      { unordered: true },
    );
    ctx.registerWireOp(
      "marketWatch",
      "quotes",
      async (args): Promise<MarketWatchResults["quotes"]> => {
        const symbols = readSymbols(args, false);
        const { bySymbol, updatedAt } = await tickers();
        const quotes: MarketSnapshotQuote[] = [];
        for (const symbol of symbols) {
          const quote = bySymbol.get(symbol);
          if (quote) {
            quotes.push(quote);
          }
        }
        return { quotes, updatedAt };
      },
      { unordered: true },
    );
    ctx.registerWireOp(
      "marketWatch",
      "candles",
      async (args): Promise<MarketWatchResults["candles"]> => {
        const symbol = args.string("symbol");
        const requested = args.string("interval");
        const interval = MARKET_INTERVALS.find((item) => item === requested);
        if (!isMarketSymbol(symbol) || interval === undefined) {
          throw new Refusal(
            "invalid_market_candles",
            "Invalid USDT contract or candle interval.",
          );
        }
        return {
          candles: await fetchCandles(lifetime.signal, symbol, interval),
        };
      },
      { unordered: true },
    );
  },
};

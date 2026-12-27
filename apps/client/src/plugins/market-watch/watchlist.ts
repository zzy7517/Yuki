import {
  isMarketSymbol,
  MARKET_INTERVALS,
  MARKET_WATCH_LIMIT,
  type MarketInterval,
} from "@yuki/client-contracts";
import { createStoredSignal, type StoredSignal } from "../../services/stored";

interface Watchlist {
  symbols: string[];
  selected: string;
  interval: MarketInterval;
  sidebar: boolean;
}

const initial: Watchlist = {
  symbols: ["BTCUSDT", "ETHUSDT", "SOLUSDT"],
  selected: "BTCUSDT",
  interval: "15m",
  sidebar: true,
};

export function parseWatchlist(raw: string): Watchlist | undefined {
  const value: unknown = JSON.parse(raw);
  if (
    !value ||
    typeof value !== "object" ||
    !("symbols" in value) ||
    !Array.isArray(value.symbols)
  ) {
    return undefined;
  }
  const symbols = [
    ...new Set(
      value.symbols.filter(
        (symbol): symbol is string =>
          typeof symbol === "string" && isMarketSymbol(symbol),
      ),
    ),
  ].slice(0, MARKET_WATCH_LIMIT);
  const selected =
    "selected" in value &&
    typeof value.selected === "string" &&
    symbols.includes(value.selected)
      ? value.selected
      : (symbols[0] ?? "");
  const interval = MARKET_INTERVALS.find(
    (item) => "interval" in value && item === value.interval,
  );
  return {
    symbols,
    selected,
    interval: interval ?? initial.interval,
    sidebar: !("sidebar" in value) || value.sidebar !== false,
  };
}

export function watchlistFor(host: string): StoredSignal<Watchlist> {
  return createStoredSignal<Watchlist>({
    key: `yuki.market-watch.${host}`,
    initial,
    parse: parseWatchlist,
  });
}

export function matchingSymbols(symbols: string[], query: string): string[] {
  const term = query.trim().toUpperCase();
  if (!term) {
    return symbols;
  }
  const exact = term.endsWith("USDT") ? term : `${term}USDT`;
  const rank = (symbol: string): 1 | 2 | 0 =>
    symbol === exact ? 0 : symbol.startsWith(term) ? 1 : 2;
  return symbols
    .filter((symbol) => symbol.includes(term))
    .sort((a, b) => rank(a) - rank(b));
}

import { Button, Palette } from "../../src/ui";
import type { MarketQuote } from "@yuki/client-contracts";
import type { WireEvent } from "@yuki/client-transport";
import { mount, signal, Text, UrlScheme, View } from "nsh";
import { palette } from "../../src/components";
import {
  createMarketWatch,
  MarketContext,
} from "../../src/plugins/market-watch/feed";
import { MarketLine } from "../../src/plugins/market-watch/line";
import { MarketWatchPage } from "../../src/plugins/market-watch/page";
import { createHost, Host } from "../../src/services/host";

const timestamp = Date.UTC(2026, 5, 1, 12);
const prices: Record<string, number> = {
  BTCUSDT: 102,
  ETHUSDT: 202,
  SOLUSDT: 302,
  XRPUSDT: 402,
};

function quote(symbol: string, last: number): MarketQuote {
  return {
    symbol,
    last,
    high24h: last + 20,
    low24h: last - 20,
    change24h: symbol === "ETHUSDT" ? -0.025 : 0.0125,
  };
}

function Market() {
  const page = signal(true);
  const market = createMarketWatch(page);
  return (
    <MarketContext.Provider value={market}>
      <Button
        label="Switch view"
        onPress={() => {
          page.set(!page());
        }}
      />
      <If when={page()} else={<MarketLine />}>
        <MarketWatchPage layout="desktop" />
      </If>
    </MarketContext.Provider>
  );
}

function Fixture() {
  const variant = UrlScheme.url() ?? "";
  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: [
      "marketWatch.watch",
      "marketWatch.quotes",
      "marketWatch.candles",
      "marketWatch.symbols",
    ],
  }));
  const subscribers = new Set<(event: WireEvent) => void>();
  host.onEvent = (target, fn) => {
    if (target === "marketWatch") {
      subscribers.add(fn);
    }
    return () => {
      subscribers.delete(fn);
    };
  };
  const push = (offset: number, sentAt?: number) => {
    for (const listener of subscribers) {
      listener({
        name: "quote",
        data: {
          quote: quote("BTCUSDT", 107.75),
          updatedAt: timestamp + offset,
          sentAt,
        },
      });
    }
  };
  let release: () => void = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const watched = signal("");
  const lateChart = signal(false);
  const stops = signal(0);
  let failQuotes = variant.includes("error");
  let failCandles = failQuotes;
  let failSymbols = failQuotes;
  host.call = (async (
    target: string,
    action: string,
    args: { symbols?: string[]; symbol?: string; interval?: string } = {},
  ) => {
    if (target !== "marketWatch") {
      throw new Error(target);
    }
    switch (action) {
      case "watch":
        watched.set(args.symbols?.join(",") ?? "");
        if (
          args.symbols?.length === undefined ||
          !Boolean(args.symbols?.length)
        ) {
          stops.update((count) => count + 1);
        }
        return { ok: true };
      case "symbols":
        if (failSymbols) {
          failSymbols = false;
          throw new Error("Unavailable symbols");
        }
        return {
          symbols: variant.includes("many")
            ? [
                ...Array.from({ length: 50 }, (_, i) => `A${i}USDT`),
                ...Object.keys(prices),
              ]
            : Object.keys(prices),
        };
      case "quotes":
        if (failQuotes) {
          failQuotes = false;
          throw new Error("Unavailable quotes");
        }
        if (variant.includes("hold")) {
          await pending;
        }
        return {
          quotes: args.symbols?.map((symbol) => ({
            ...quote(symbol, prices[symbol] ?? 502),
            asOf: timestamp,
          })),
          // The HTTP envelope is newer than the streamed quote, but its price is older.
          updatedAt: timestamp + (variant.includes("stale") ? 60_000 : 2000),
        };
      case "candles": {
        if (variant.includes("slow-bars") && args.symbol === "BTCUSDT") {
          await pending;
          lateChart.set(true);
        }
        if (failCandles) {
          failCandles = false;
          throw new Error("Unavailable candles");
        }
        const start =
          (prices[args.symbol ?? ""] ?? 502) +
          (args.interval === "1H" ? 10 : 0);
        const step = args.interval === "1H" ? 3_600_000 : 900_000;
        return {
          candles: Array.from({ length: 20 }, (_, i) => ({
            time: timestamp - (19 - i) * step,
            open: start + (i % 2 ? 0 : 1),
            high: start + 2,
            low: start - 1,
            close: start + (i % 2 ? 1 : 0),
            volume: 50 + i,
          })),
        };
      }
      default:
        throw new Error(action);
    }
  }) as typeof host.call;
  return (
    <Host.Provider value={host}>
      <Palette.Provider value={() => palette("light", "default")}>
        <View style={{ flex: 1 }}>
          <View style={{ flexDirection: "row" }}>
            <Button
              label="Push quote"
              onPress={() => {
                push(1000);
              }}
            />
            <Button
              label="Late tick"
              onPress={() => {
                push(1000, timestamp + 60_000);
              }}
            />
            <Button
              label="Fresh tick"
              onPress={() => {
                push(61_000);
              }}
            />
            <Button label="Release snapshot" onPress={release} />
            <Text>{`watch=${watched()}`}</Text>
            <Text>{`stops=${stops()}`}</Text>
            <If when={lateChart()}>
              <Text>BTC request finished</Text>
            </If>
          </View>
          <Market />
        </View>
      </Palette.Provider>
    </Host.Provider>
  );
}

mount(Fixture);

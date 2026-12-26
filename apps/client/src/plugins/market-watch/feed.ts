import type { MarketQuote, MarketQuoteEvent } from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  context,
  effect,
  lifecycle,
  signal,
  untracked,
} from "nsh";
import { useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";
import { watchlistFor } from "./watchlist";

const snapshotMs = 15_000;
const staleMs = 30_000;

function quoteEvent(data: unknown): data is MarketQuoteEvent {
  if (
    !data ||
    typeof data !== "object" ||
    !("quote" in data) ||
    !("updatedAt" in data) ||
    typeof data.updatedAt !== "number" ||
    !Number.isSafeInteger(data.updatedAt)
  )
    return false;
  const q = data.quote;
  return (
    !!q &&
    typeof q === "object" &&
    "symbol" in q &&
    typeof q.symbol === "string" &&
    "last" in q &&
    typeof q.last === "number" &&
    Number.isFinite(q.last) &&
    q.last > 0 &&
    "high24h" in q &&
    typeof q.high24h === "number" &&
    Number.isFinite(q.high24h) &&
    "low24h" in q &&
    typeof q.low24h === "number" &&
    Number.isFinite(q.low24h) &&
    "change24h" in q &&
    typeof q.change24h === "number" &&
    Number.isFinite(q.change24h)
  );
}

type Reading = MarketQuoteEvent & { receivedAt: number; streamed: boolean };

/** A single subscription shared by the Leader row and the expanded watchlist. */
export function createMarketWatch(mode: () => "page" | "sidebar" | "off") {
  const host = useHost();
  const identity = computed(() => hostIdentity(host.address()) ?? "");
  const store = computed(() => watchlistFor(identity()));
  const prefs = () => store().get();
  const readings = signal(new Map<string, Reading>());
  const failed = signal(false);
  const refreshing = signal(false);
  const now = signal(Date.now());
  const online = computed(
    () => host.status() === "open" && lifecycle() !== "background",
  );
  const stream = computed(() => host.can("marketWatch.watch"));
  const wanted = computed(() => {
    const view = mode();
    if (view === "off" || !online() || !store().loaded()) return "";
    if (view === "page") return prefs().symbols.join(",");
    return prefs().sidebar ? prefs().selected : "";
  });
  let refresh = () => {};
  let watching = false;
  let connection = host.subscriptionWire();
  const stopWatching = () => {
    if (
      watching &&
      connection === untracked(host.subscriptionWire) &&
      host.status() === "open" &&
      host.can("marketWatch.watch")
    ) {
      void host.call("marketWatch", "watch", { symbols: [] }).catch(() => {});
    }
    watching = false;
  };
  cleanup(stopWatching);

  effect(() => {
    const key = wanted();
    const push = stream();
    const wire = host.subscriptionWire();
    failed.set(false);
    refreshing.set(false);
    if (!key) {
      stopWatching();
      readings.set(new Map());
      return;
    }
    const symbols = key.split(",");
    // Keep overlapping subscriptions warm when opening or closing the chart.
    const previousReadings =
      connection === wire ? untracked(readings) : new Map<string, Reading>();
    readings.set(
      new Map(
        [...previousReadings].filter(([symbol]) => symbols.includes(symbol)),
      ),
    );
    connection = wire;
    watching = push;
    let active = true;
    let busy = false;
    const update = (
      quote: MarketQuote,
      updatedAt: number,
      streamed: boolean,
      age = 0,
    ) => {
      if (!active || !symbols.includes(quote.symbol)) return;
      const previous = untracked(readings).get(quote.symbol);
      // The bootstrap REST request can finish after a newer streamed quote.
      if (previous && previous.updatedAt >= updatedAt) return;
      const time = Date.now();
      const receivedAt = time - age;
      now.set(time);
      readings.update((current) =>
        new Map(current).set(quote.symbol, {
          quote,
          updatedAt,
          receivedAt,
          streamed,
        }),
      );
    };
    const snapshot = async () => {
      if (busy || !active) return;
      busy = true;
      refreshing.set(true);
      try {
        const result = await host.call("marketWatch", "quotes", { symbols });
        if (!active) return;
        for (const quote of result.quotes) {
          update(
            quote,
            quote.asOf,
            false,
            Math.max(0, result.updatedAt - quote.asOf),
          );
        }
        failed.set(false);
      } catch {
        if (active) failed.set(true);
      } finally {
        busy = false;
        if (active) refreshing.set(false);
      }
    };
    const off = push
      ? host.onEvent("marketWatch", ({ name, data }) => {
          if (name === "quote" && quoteEvent(data))
            update(data.quote, data.updatedAt, true);
        })
      : undefined;
    if (push)
      void host.call("marketWatch", "watch", { symbols }).catch(() => {});
    refresh = () => void snapshot();
    refresh();
    // Quiet or disconnected sockets fall back to a fresh public snapshot.
    const poll = setInterval(() => {
      const time = Date.now();
      now.set(time);
      if (
        symbols.some((symbol) => {
          const item = readings().get(symbol);
          return !item?.streamed || time - item.receivedAt >= snapshotMs;
        })
      )
        refresh();
    }, snapshotMs);
    cleanup(() => {
      active = false;
      refresh = () => {};
      clearInterval(poll);
      off?.();
    });
  });

  const reading = (symbol: string) => readings().get(symbol);
  const stale = (symbol: string) => {
    const item = reading(symbol);
    return !online() || (item ? now() - item.receivedAt >= staleMs : failed());
  };
  return {
    prefs,
    save: (next: ReturnType<typeof prefs>) => store().set(next),
    ready: () => store().loaded(),
    reading,
    stale,
    online,
    refreshing,
    refresh: () => refresh(),
  };
}

export const MarketContext = context<
  ReturnType<typeof createMarketWatch> | undefined
>(undefined);

export function useMarketWatch() {
  const market = MarketContext();
  if (!market) throw new Error("MarketWatchPage needs a market provider");
  return market;
}

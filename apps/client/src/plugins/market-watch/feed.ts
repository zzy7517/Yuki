import type {
  MarketSnapshotQuote,
  MarketQuoteEvent,
} from "@yuki/client-contracts";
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
import { marketRead } from "./read";
import { watchlistFor } from "./watchlist";

const snapshotMs = 15_000;
const staleMs = 30_000;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object";
}

function validTime(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 8.64e15
  );
}

function quoteEvent(data: unknown): data is MarketQuoteEvent {
  if (!record(data) || !record(data.quote)) {
    return false;
  }
  const q = data.quote;
  return (
    validTime(data.updatedAt) &&
    (data.sentAt === undefined || validTime(data.sentAt)) &&
    typeof q.symbol === "string" &&
    typeof q.last === "number" &&
    q.last > 0 &&
    Number.isFinite(q.last) &&
    typeof q.low24h === "number" &&
    q.low24h > 0 &&
    typeof q.high24h === "number" &&
    q.high24h >= q.low24h &&
    Number.isFinite(q.high24h) &&
    Number.isFinite(q.change24h)
  );
}

type Reading = MarketSnapshotQuote & { streamed: boolean };

/** A single subscription shared by the Leader row and the expanded watchlist. */
export function createMarketWatch(expanded: () => boolean) {
  const host = useHost();
  const identity = computed(() => hostIdentity(host.address()) ?? "");
  const store = computed(() => watchlistFor(identity()));
  const prefs = () => store().get();
  const readings = signal(new Map<string, Reading>());
  const snapshot = marketRead();
  // The device clock may be wrong. Use it for elapsed time only, anchored to
  // the newest exchange clock seen across both snapshots and streamed quotes.
  const now = signal(0);
  let offset = -Infinity;
  const advance = (exchangeTime = 0): number => {
    const local = Date.now();
    offset = Math.max(offset, exchangeTime - local);
    const time = local + offset;
    now.set(time);
    return time;
  };
  const online = computed(
    () => host.status() === "open" && lifecycle() !== "background",
  );
  const stream = computed(() => host.can("marketWatch.watch"));
  const wanted = computed(() => {
    if (!online() || !store().loaded()) {
      return "";
    }
    if (expanded()) {
      return prefs().symbols.join(",");
    }
    return prefs().sidebar ? prefs().selected : "";
  });
  let watching = false;
  let connection = host.subscriptionWire();
  const stopWatching = (): void => {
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
    if (!key || connection !== wire) {
      offset = -Infinity;
    }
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
    const update = (
      quotes: MarketSnapshotQuote[],
      exchangeTime: number,
      streamed: boolean,
    ): void => {
      const next = new Map(untracked(readings));
      for (const quote of quotes) {
        if (!symbols.includes(quote.symbol)) {
          continue;
        }
        const prior = next.get(quote.symbol);
        if (!prior || quote.asOf > prior.asOf) {
          next.set(quote.symbol, { ...quote, streamed });
        }
      }
      readings.set(next);
      // Even an unchanged snapshot can tell us that a quote has expired.
      advance(exchangeTime);
    };
    const off = push
      ? host.onEvent("marketWatch", ({ name, data }) => {
          if (
            name === "quote" &&
            quoteEvent(data) &&
            symbols.includes(data.quote.symbol)
          ) {
            update(
              [{ ...data.quote, asOf: data.updatedAt }],
              data.sentAt ?? data.updatedAt,
              true,
            );
          }
        })
      : undefined;
    if (push) {
      void host.call("marketWatch", "watch", { symbols }).catch(() => {});
    }
    snapshot.start(
      () => host.call("marketWatch", "quotes", { symbols }),
      ({ quotes, updatedAt }) => {
        update(quotes, updatedAt, false);
      },
    );
    // Quiet or disconnected sockets fall back to a fresh public snapshot.
    const poll = setInterval(() => {
      const time = advance();
      if (
        symbols.some((symbol) => {
          const item = readings().get(symbol);
          return item?.streamed !== true || time - item.asOf >= snapshotMs;
        })
      ) {
        snapshot.refresh();
      }
    }, snapshotMs);
    cleanup(() => {
      clearInterval(poll);
      off?.();
    });
  });

  // Expire the next quote on time even if the stream stops between polls.
  effect(() => {
    const time = now();
    const next = Math.min(
      ...[...readings().values()]
        .map((item) => item.asOf + staleMs - time)
        .filter((delay) => delay > 0 && delay < snapshotMs),
    );
    if (!Number.isFinite(next)) {
      return;
    }
    const timer = setTimeout(() => {
      advance();
    }, next);
    cleanup(() => {
      clearTimeout(timer);
    });
  });

  const reading = (symbol: string): Reading | undefined =>
    readings().get(symbol);
  const stale = (symbol: string): boolean => {
    const item = reading(symbol);
    return (
      !online() || (item ? now() - item.asOf >= staleMs : snapshot.failed())
    );
  };
  return {
    prefs,
    save: (next: ReturnType<typeof prefs>): void => {
      store().set(next);
    },
    ready: () => store().loaded(),
    reading,
    stale,
    online,
    refreshing: snapshot.busy,
    refresh: snapshot.refresh,
  };
}

export const MarketContext = context<
  ReturnType<typeof createMarketWatch> | undefined
>(undefined);

export function useMarketWatch() {
  const market = MarketContext();
  if (!market) {
    throw new Error("Missing market provider");
  }
  return market;
}

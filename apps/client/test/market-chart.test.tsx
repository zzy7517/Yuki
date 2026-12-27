import type { MarketCandle } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import { candleImage, candlePlot } from "../src/plugins/market-watch/plot";

const flat = {
  time: 1_800_000_000_000,
  open: 5,
  high: 5,
  low: 5,
  close: 5,
  volume: 0,
};

test("a narrow market plot keeps recent candles and scales only the visible price range and volume", () => {
  const candles = Array.from(
    { length: 80 },
    (_, i): MarketCandle => ({
      ...flat,
      time: flat.time + i * 60_000,
      high: i === 0 ? 900 : 6,
      low: i === 0 ? 1 : 4,
      volume: i === 0 ? 900 : 12,
    }),
  );
  const wide = candlePlot(candles, 680, 228);
  const narrow = candlePlot(candles, 160, 176);
  expect(wide.bars.length).toBe(80);
  expect(narrow.bars.map((bar) => bar.candle)).toEqual(candles.slice(-20));
  expect(narrow.ticks.map((tick) => tick.value)).toEqual([6, 5.5, 5, 4.5, 4]);
  expect(narrow.bars[0].volume).toBeGreaterThan(wide.bars[1].volume);
  expect(narrow.indexAt(-1)).toBe(0);
  expect(narrow.indexAt(160)).toBe(19);
  narrow.bars.forEach((bar, index) => {
    expect(narrow.indexAt(bar.x)).toBe(index);
  });
});

test("flat candles and zero volume have a centered price and finite graphic", () => {
  const plot = candlePlot([flat], 164, 176);
  expect(plot.ticks.map((tick) => tick.value)).toEqual([5]);
  expect(plot.bars[0].close).toBe(plot.priceHeight / 2);
  expect(plot.bars[0].volume).toBe(0);
  const colors = {
    green: "green",
    red: "red",
    muted: "gray",
    border: "silver",
  };
  const image = decodeURIComponent(candleImage(plot, colors));
  expect(image).not.toContain("NaN");
  expect(image).not.toContain("Infinity");
  expect(image).toContain('stroke="gray"');
});

test("wick and body positions reflect open and close independently of volume", () => {
  const plot = candlePlot(
    [
      { ...flat, open: 4, low: 3, close: 6, high: 7, volume: 12 },
      {
        ...flat,
        time: flat.time + 60_000,
        open: 6,
        low: 3,
        close: 4,
        high: 7,
        volume: 24,
      },
    ],
    164,
    176,
  );
  const [up, down] = plot.bars;
  expect(up.top).toBeLessThan(up.close);
  expect(up.close).toBeLessThan(up.open);
  expect(up.open).toBeLessThan(up.bottom);
  expect(down.open).toBe(up.close);
  expect(down.close).toBe(up.open);
  expect(up.volume * 2).toBe(down.volume);
});

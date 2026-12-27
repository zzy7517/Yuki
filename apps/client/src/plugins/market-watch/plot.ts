import type { MarketCandle } from "@yuki/client-contracts";

const minPitch = 8;
const edge = 8;
const volumeBand = 44;

/** Price scale and volume both follow just the candles that fit. */
export function candlePlot(
  candles: MarketCandle[],
  width: number,
  height: number,
) {
  const visible = candles.slice(-Math.max(1, Math.floor(width / minPitch)));
  const pitch = width / Math.max(1, visible.length);
  const high = Math.max(...visible.map((c) => c.high));
  const low = Math.min(...visible.map((c) => c.low));
  const peak = Math.max(...visible.map((c) => c.volume));
  const priceHeight = height - volumeBand;
  const scale = priceHeight - 2 * edge;
  const y = (value: number): number =>
    high === low
      ? priceHeight / 2
      : edge + ((high - value) / (high - low)) * scale;
  const ticks =
    visible.length === 0
      ? []
      : (high === low ? [0.5] : [0, 0.25, 0.5, 0.75, 1]).map((fraction) => ({
          value: high - fraction * (high - low),
          top: fraction * scale,
        }));
  const bars = visible.map((candle, index) => ({
    candle,
    x: Math.floor((index + 0.5) * pitch) + 0.5,
    top: y(candle.high),
    bottom: y(candle.low),
    open: y(candle.open),
    close: y(candle.close),
    volume: peak > 0 ? (candle.volume / peak) * (volumeBand - edge) : 0,
  }));
  return {
    bars,
    ticks,
    width,
    height,
    pitch,
    priceHeight,
    indexAt: (x: number) =>
      Math.min(bars.length - 1, Math.max(0, Math.floor(x / pitch))),
  };
}

/** One static vector image per refresh. Moving the crosshair never re-encodes it. */
export function candleImage(
  plot: ReturnType<typeof candlePlot>,
  colors: { border: string; green: string; red: string; muted: string },
): string {
  const { bars, ticks, width, height, pitch } = plot;
  // Odd-width bodies and half-pixel centers keep the one-pixel wick sharp.
  const body = Math.min(13, 2 * Math.floor(pitch / 3) + 1);
  const lines = ticks
    .map(({ top }) => `M0 ${top + edge + 0.5}H${width}`)
    .join("");
  const sticks = bars
    .map(({ candle, x, top, bottom, open, close, volume }) => {
      const tone =
        candle.open === candle.close
          ? colors.muted
          : candle.close > candle.open
            ? colors.green
            : colors.red;
      const start = Math.min(open, close);
      const end = Math.max(start + 1, open, close);
      return `<g stroke="${tone}"><path d="M${x} ${top.toFixed(1)}V${bottom.toFixed(1)}"/>
        <path stroke-width="${body}" d="M${x} ${start.toFixed(1)}V${end.toFixed(1)}"/>
        <path stroke-width="${body}" stroke-opacity="0.48" d="M${x} ${height}v-${volume.toFixed(1)}"/></g>`;
    })
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" fill="none"><path stroke="${colors.border}" d="${lines}"/>${sticks}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

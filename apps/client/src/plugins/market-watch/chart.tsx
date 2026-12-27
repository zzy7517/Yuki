import { colors, fill, focusRing, Label, row, border, space } from "../../ui";
import type { MarketCandle, MarketInterval } from "@yuki/client-contracts";
import { computed, Image, signal, View, type JSX } from "nsh";

import { uiText } from "../../i18n";
import { clock24, shortMonthDay } from "../../services/time-format";
import { createAdjustable } from "../../ui/behaviors";
import { canHover } from "../../ui/pointer";
import { marketPrice } from "./format";
import { candleImage, candlePlot } from "./plot";

const axisWidth = 88;
const smallPriceAxisWidth = 112;
const initialPlotWidth = 240;
const narrowPlotWidth = 380;
const compactHeight = 176;
const fullHeight = 228;

function stamp(time: number, interval: MarketInterval): string {
  return interval === "1D"
    ? shortMonthDay(time)
    : `${shortMonthDay(time)} ${clock24(time)}`;
}

export function MarketChart(props: {
  candles: MarketCandle[];
  interval: MarketInterval;
  compact: boolean;
}): JSX.Element {
  const c = colors();
  const width = signal(initialPlotWidth);
  const axis = computed(() =>
    props.candles.some((bar) => bar.low < 0.001)
      ? smallPriceAxisWidth
      : axisWidth,
  );
  const height = (): 176 | 228 => (props.compact ? compactHeight : fullHeight);
  const readoutWidth = (): "50%" | "25%" =>
    width() < narrowPlotWidth ? "50%" : "25%";
  const plot = computed(() => candlePlot(props.candles, width(), height()));
  const image = computed(() => candleImage(plot(), c()));
  const bars = () => plot().bars;
  const newest = (): number => bars().length - 1;

  // Keep a pinned candle by time when the feed rolls over. Hover temporarily overrides it.
  const pinned = signal<number | null>(null);
  const hover = signal<number | null>(null);
  const cursor = computed(() => {
    const time = hover() ?? pinned();
    return time === null ? -1 : bars().findIndex((b) => b.candle.time === time);
  });
  const index = (): number => (cursor() < 0 ? newest() : cursor());
  const selected = computed(() => bars().at(index()));
  const at = (x: number): number =>
    bars()[plot().indexAt(x)]?.candle.time ?? null;
  const adjustable = createAdjustable({
    min: () => 0,
    max: newest,
    value: index,
    step: 1,
    largeStep: 5,
    onChange: (next) => {
      hover.set(null);
      pinned.set(
        next === newest() ? null : (bars()[next]?.candle.time ?? null),
      );
    },
  });
  const readout = computed(() => {
    const bar = selected()?.candle;
    if (bar === undefined) {
      return [];
    }
    return [
      `${uiText("marketOpen")} ${marketPrice(bar.open)}`,
      `${uiText("marketHigh")} ${marketPrice(bar.high)}`,
      `${uiText("marketLow")} ${marketPrice(bar.low)}`,
      `${uiText("marketClose")} ${marketPrice(bar.close)}`,
    ];
  });
  const time = computed(() => {
    const bar = selected()?.candle;
    return bar ? stamp(bar.time, props.interval) : "";
  });
  const volume = computed(() => {
    const bar = selected()?.candle;
    return bar ? `${uiText("marketVolume")} ${marketPrice(bar.volume)}` : "";
  });
  const times = computed(() => {
    const hourBars = props.interval === "1H" || props.interval === "4H";
    const fullStamp = hourBars && width() >= 192;
    const count = Math.min(
      bars().length,
      Math.max(2, Math.min(6, Math.floor(width() / (fullStamp ? 112 : 80)))),
    );
    const labels: string[] = [];
    for (let i = 0; i < count; i++) {
      const bar = bars().at(
        Math.round((i * newest()) / Math.max(1, count - 1)),
      );
      if (bar === undefined) {
        continue;
      }
      const offset = bar.candle.time;
      if (fullStamp) {
        labels.push(stamp(offset, props.interval));
      } else if (props.interval === "4H" || props.interval === "1D") {
        labels.push(shortMonthDay(offset));
      } else {
        labels.push(clock24(offset));
      }
    }
    return labels;
  });
  return (
    <View style={{ gap: space[8] }}>
      <View style={{ gap: space[4] }}>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <Label variant="caption" mono tone="muted">
            {time()}
          </Label>
          <Label variant="caption" mono tone="muted">
            {volume()}
          </Label>
        </View>
        <View style={{ ...row, flexWrap: "wrap", rowGap: space[4] }}>
          <Each of={readout()} key="index">
            {(value) => (
              <Label
                variant="caption"
                mono
                lines={1}
                style={{ width: readoutWidth() }}
              >
                {value()}
              </Label>
            )}
          </Each>
        </View>
      </View>
      <View style={{ ...row, gap: space[8], alignItems: "flex-start" }}>
        <View style={{ flex: 1, minWidth: 0, gap: space[4] }}>
          <View
            testID="market-chart"
            role="adjustable"
            focusable
            focusVisibleStyle={focusRing(c(), "inset")}
            captureKeys={adjustable.captureKeys}
            onKeyDown={adjustable.onKeyDown}
            accessibilityLabel={time()}
            accessibilityValue={{
              ...adjustable.accessibilityValue(),
              text: [...readout(), volume()].join(", "),
            }}
            onLayout={({ bounds }) => {
              if (bounds.size.width > 0) {
                width.set(Math.round(bounds.size.width));
              }
            }}
            onMouseMove={({ position }) => {
              if (canHover) {
                hover.set(at(position.x));
              }
            }}
            onMouseLeave={() => {
              hover.set(null);
            }}
            onPress={({ position, clickCount }) => {
              const time = clickCount === 0 ? null : at(position.x);
              pinned.set(time === pinned() ? null : time);
            }}
            style={{
              height: height(),
              cursor: "crosshair",
              position: "relative",
            }}
          >
            <Image
              src={image()}
              fadeDuration={0}
              style={{ ...fill, objectFit: "fill" }}
            />
            <If when={cursor() >= 0}>
              <View
                style={{
                  position: "absolute",
                  top: 0,
                  bottom: 0,
                  left: selected()?.x,
                  width: border.hair,
                  backgroundColor: c().strong,
                }}
              />
              <View
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  top: selected()?.close,
                  height: border.hair,
                  backgroundColor: c().strong,
                }}
              />
            </If>
          </View>
          <View style={{ ...row, justifyContent: "space-between" }}>
            <Each of={times()} key="index">
              {(label) => (
                <Label variant="caption" mono tone="muted">
                  {label()}
                </Label>
              )}
            </Each>
          </View>
        </View>
        <View style={{ width: axis(), height: plot().priceHeight }}>
          <Each of={plot().ticks} key={(tick) => tick.top}>
            {(tick) => (
              <Label
                variant="caption"
                mono
                tone="muted"
                lines={1}
                style={{ position: "absolute", top: tick().top, right: 0 }}
              >
                {marketPrice(Number(tick().value.toPrecision(10)))}
              </Label>
            )}
          </Each>
        </View>
      </View>
    </View>
  );
}

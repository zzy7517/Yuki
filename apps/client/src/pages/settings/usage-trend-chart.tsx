/**
 * Stacked area trend chart card for Settings › Usage (By Model / By Agent).
 *
 * Built natively with nsh + theme-derived SVG data URIs (no Recharts or third-party chart deps):
 * - Top 4 series + merged Other, smooth monotone-safe curves with vertical gradient fills.
 * - Hover hit columns over every bucket with `HintBox` breakdown tooltips.
 * - Clickable legend entries linked to dashboard cross-dimension filters.
 */
import {
  colors,
  fill,
  focusRing,
  Label,
  row,
  hoverFade,
  avatar,
  border,
  radius,
  space,
  weight,
} from "../../ui";
import { Image, signal, View, type JSX } from "nsh";

import { AgentFace } from "../../components/agent-face";

import { formatLocale, uiText } from "../../i18n";
import { HintBox } from "../../ui/hint-box";
import {
  formatUsd,
  tokens,
  type UsageMetricKey,
  type UsageStackedTrend,
  type UsageTrendSeriesDef,
} from "../../usage";
import { seriesColorOf } from "./usage-visuals";

const plotHeightDesktop = 180;
const plotHeightPhone = 144;
const yAxisWidth = 56;
const defaultPlotWidth = 640;
const legendSwatchSize = 8;

function formatTrendVal(
  value: number,
  metric: UsageMetricKey,
  locale: string,
): string {
  if (value <= 0) {
    return "0";
  }
  return metric === "cost" ? formatUsd(value, { locale }) : tokens(value);
}

/** Build a smooth monotone-clamped cubic Bezier path across `(x, y)` points. */
function smoothLineSegment(
  pts: readonly { x: number; y: number }[],
  reverse = false,
): string {
  const ordered = reverse ? [...pts].reverse() : pts;
  if (ordered.length === 0) {
    return "";
  }
  if (ordered.length === 1) {
    const p = ordered[0]!;
    return `${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
  }
  const cmds: string[] = [
    `${ordered[0]!.x.toFixed(1)} ${ordered[0]!.y.toFixed(1)}`,
  ];
  for (let i = 0; i < ordered.length - 1; i++) {
    const p0 = ordered[i]!;
    const p1 = ordered[i + 1]!;
    const midX = ((p0.x + p1.x) / 2).toFixed(1);
    cmds.push(
      `C ${midX} ${p0.y.toFixed(1)} ${midX} ${p1.y.toFixed(1)} ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`,
    );
  }
  return cmds.join(" ");
}

function buildStackedAreaSvg(
  trend: UsageStackedTrend,
  width: number,
  height: number,
  gridColor: string,
  seriesColors: readonly string[],
): string {
  const w = Math.max(120, Math.round(width));
  const h = Math.max(80, Math.round(height));
  const padTop = 8;
  const padBottom = 8;
  const plotH = Math.max(1, h - padTop - padBottom);
  const baseline = h - padBottom;
  const maxVal = Math.max(trend.maxBucketTotal, 1e-9);
  const nBuckets = trend.buckets.length;
  const nSeries = trend.series.length;

  const gridLines = [0, 0.5, 1]
    .map((f) => {
      const y = (baseline - f * plotH).toFixed(1);
      return `<line x1="0" x2="${w}" y1="${y}" y2="${y}" stroke="${gridColor}" stroke-width="1" stroke-opacity="0.7"/>`;
    })
    .join("");

  if (nBuckets === 0 || nSeries === 0) {
    return `data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}">${gridLines}</svg>`,
    )}`;
  }

  const xAt = (idx: number): number =>
    nBuckets === 1 ? w / 2 : (idx / (nBuckets - 1)) * w;

  // Compute cumulative y coordinates per series (bottom-up stack).
  const lowerYs: number[][] = [];
  const upperYs: number[][] = [];
  const running = new Array<number>(nBuckets).fill(0);

  for (let s = 0; s < nSeries; s++) {
    const low: number[] = [];
    const high: number[] = [];
    for (let b = 0; b < nBuckets; b++) {
      const prev = running[b]!;
      const val = trend.buckets[b]!.values[s] ?? 0;
      const next = prev + val;
      running[b] = next;
      low.push(baseline - (prev / maxVal) * plotH);
      high.push(baseline - (next / maxVal) * plotH);
    }
    lowerYs.push(low);
    upperYs.push(high);
  }

  const defs = seriesColors
    .map(
      (color, idx) =>
        `<linearGradient id="g${idx}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${color}" stop-opacity="0.38"/><stop offset="100%" stop-color="${color}" stop-opacity="0.06"/></linearGradient>`,
    )
    .join("");

  const layers = trend.series
    .map((_, s) => {
      const color = seriesColors[s]!;
      if (nBuckets === 1) {
        const yTop = upperYs[s]![0]!;
        const yBot = lowerYs[s]![0]!;
        const barW = Math.min(40, w * 0.25);
        const x = (w - barW) / 2;
        return `<rect x="${x.toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0, yBot - yTop).toFixed(1)}" fill="url(#g${s})" stroke="${color}" stroke-width="1.25"/>`;
      }
      const topPts = upperYs[s]!.map((y, b) => ({ x: xAt(b), y }));
      const botPts = lowerYs[s]!.map((y, b) => ({ x: xAt(b), y }));
      const topPath = `M ${smoothLineSegment(topPts, false)}`;
      const areaPath = `${topPath} L ${smoothLineSegment(botPts, true)} Z`;
      return `<path d="${areaPath}" fill="url(#g${s})"/><path d="${topPath}" fill="none" stroke="${color}" stroke-width="1.5" stroke-opacity="0.92"/>`;
    })
    .join("");

  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><defs>${defs}</defs>${gridLines}${layers}</svg>`,
  )}`;
}

function visibleTicks(count: number, compact: boolean): Set<number> {
  const out = new Set<number>();
  if (count <= 0) {
    return out;
  }
  if (count === 1) {
    out.add(0);
    return out;
  }
  const target = compact ? 4 : Math.min(7, count);
  out.add(0);
  out.add(count - 1);
  if (count > 2 && target > 2) {
    const step = (count - 1) / (target - 1);
    for (let k = 1; k < target - 1; k++) {
      out.add(Math.round(k * step));
    }
  }
  return out;
}

export function UsageStackedAreaCard(props: {
  title: string;
  trend: UsageStackedTrend;
  metric: UsageMetricKey;
  compact: boolean;
  kind: "model" | "agent";
  resolveLabel: (series: UsageTrendSeriesDef) => string;
  onSelectSeries?: (series: UsageTrendSeriesDef) => void;
}): JSX.Element {
  const c = colors();
  const locale = () => formatLocale();
  const plotWidth = signal(defaultPlotWidth);
  const plotHeight = (): 180 | 144 =>
    props.compact ? plotHeightPhone : plotHeightDesktop;

  const hasData = (): boolean =>
    props.trend.series.length > 0 && props.trend.maxBucketTotal > 0;

  const seriesColors = (): string[] =>
    props.trend.series.map((s, idx) => seriesColorOf(c(), idx, s.isOther));

  const svgSrc = (): string =>
    buildStackedAreaSvg(
      props.trend,
      plotWidth(),
      plotHeight(),
      c().border,
      seriesColors(),
    );

  const ticks = (): Set<number> =>
    visibleTicks(props.trend.buckets.length, props.compact);

  const yLabels = (): string[] => {
    const peak = props.trend.maxBucketTotal;
    if (peak <= 0) {
      return ["0"];
    }
    return [
      formatTrendVal(peak, props.metric, locale()),
      formatTrendVal(peak / 2, props.metric, locale()),
      "0",
    ];
  };

  const bucketHint = (bucketIdx: number): string[] => {
    if (bucketIdx < 0) {
      return [];
    }
    const bucket = props.trend.buckets.at(bucketIdx);
    if (!bucket) {
      return [];
    }
    const lines = [
      `${bucket.label} · ${formatTrendVal(bucket.total, props.metric, locale())}`,
    ];
    const items = props.trend.series
      .map((s, sIdx) => ({
        name: props.resolveLabel(s),
        value: bucket.values[sIdx] ?? 0,
      }))
      .filter((item) => item.value > 0)
      .sort((a, b) => b.value - a.value);
    for (const item of items) {
      lines.push(
        `${item.name}: ${formatTrendVal(item.value, props.metric, locale())}`,
      );
    }
    return lines;
  };

  return (
    <View
      style={{
        borderWidth: border.hair,
        borderColor: c().border,
        borderRadius: radius.lg,
        backgroundColor: c().canvas,
        overflow: "hidden",
      }}
    >
      {/* Header */}
      <View
        style={{
          ...row,
          justifyContent: "space-between",
          paddingHorizontal: space[16],
          paddingVertical: space[12],
          borderBottomWidth: border.hair,
          borderColor: c().border,
          backgroundColor: c().surface,
        }}
      >
        <Label variant="small" weight={weight.medium} tone="mutedInk">
          {props.title}
        </Label>
        <Label variant="caption" tone="muted">
          {props.metric === "cost"
            ? uiText("usageCostMetric")
            : uiText("usageTokensMetric")}
        </Label>
      </View>

      <If
        when={hasData()}
        else={
          <View style={{ padding: space[16] }}>
            <Label variant="small" tone="muted">
              {uiText("usageEmpty")}
            </Label>
          </View>
        }
      >
        <>
          <View style={{ padding: space[16], gap: space[8] }}>
            <View style={{ ...row, height: plotHeight(), gap: space[8] }}>
              {/* Y axis */}
              <View
                style={{
                  width: yAxisWidth,
                  height: "100%",
                  justifyContent: "space-between",
                  alignItems: "flex-end",
                }}
              >
                <Each of={yLabels()} key={(_, idx) => String(idx)}>
                  {(text) => (
                    <Label variant="caption" mono tone="muted" lines={1}>
                      {text()}
                    </Label>
                  )}
                </Each>
              </View>

              {/* Stacked SVG plot + invisible hover hit slots */}
              <View
                onLayout={({ bounds }) => {
                  if (bounds.size.width > 0) {
                    plotWidth.set(bounds.size.width);
                  }
                }}
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: "100%",
                  position: "relative",
                }}
              >
                <Image src={svgSrc()} fadeDuration={0} style={fill} />
                <View style={{ ...fill, ...row }}>
                  <Each of={[...props.trend.buckets]} key={(b) => b.key}>
                    {(bucket, idx) => (
                      <View
                        accessibilityLabel={`${bucket().label} ${formatTrendVal(bucket().total, props.metric, locale())}`}
                        hoverStyle={{ backgroundColor: c().overlay }}
                        tooltip={<HintBox lines={bucketHint(idx())} />}
                        style={{
                          flex: 1,
                          height: "100%",
                          ...hoverFade(),
                        }}
                      />
                    )}
                  </Each>
                </View>
              </View>
            </View>

            {/* X axis tick labels */}
            <View style={{ ...row, paddingLeft: yAxisWidth + space[8] }}>
              <Each of={[...props.trend.buckets]} key={(b) => b.key}>
                {(bucket, idx) => {
                  const show = (): boolean => ticks().has(idx());
                  const first = (): boolean => idx() === 0;
                  const last = (): boolean =>
                    idx() === props.trend.buckets.length - 1;
                  return (
                    <View
                      style={{
                        flex: 1,
                        minWidth: 0,
                        alignItems: first()
                          ? "flex-start"
                          : last()
                            ? "flex-end"
                            : "center",
                      }}
                    >
                      <Label variant="caption" mono tone="muted" lines={1}>
                        {show() ? bucket().label : ""}
                      </Label>
                    </View>
                  );
                }}
              </Each>
            </View>
          </View>

          {/* Series legend footer */}
          <View
            style={{
              borderTopWidth: border.hair,
              borderColor: c().border,
              paddingHorizontal: space[16],
              paddingVertical: space[12],
            }}
          >
            <View
              style={{
                ...row,
                flexWrap: "wrap",
                columnGap: space[16],
                rowGap: space[8],
              }}
            >
              <Each of={[...props.trend.series]} key={(s) => s.id}>
                {(series, idx) => {
                  const clickable = (): boolean =>
                    !series().isOther && Boolean(props.onSelectSeries);
                  const displayName = (): string =>
                    props.resolveLabel(series());
                  return (
                    <View
                      role={clickable() ? "button" : undefined}
                      accessibilityLabel={
                        clickable()
                          ? uiText("usageFilterByValue", {
                              name: displayName(),
                            })
                          : undefined
                      }
                      focusVisibleStyle={
                        clickable() ? focusRing(c(), "inset") : undefined
                      }
                      hoverStyle={
                        clickable()
                          ? { backgroundColor: c().selectedSoft }
                          : undefined
                      }
                      onPress={
                        clickable()
                          ? (): void => props.onSelectSeries?.(series())
                          : undefined
                      }
                      style={{
                        ...row,
                        gap: space[8],
                        borderRadius: radius.sm,
                        cursor: clickable() ? "pointer" : "default",
                        ...hoverFade(),
                      }}
                    >
                      <View
                        style={{
                          width: legendSwatchSize,
                          height: legendSwatchSize,
                          borderRadius: space[2],
                          backgroundColor: seriesColorOf(
                            c(),
                            idx(),
                            series().isOther,
                          ),
                          flexShrink: 0,
                        }}
                      />
                      <If
                        when={
                          props.kind === "agent" &&
                          !series().isOther &&
                          series().agentId !== undefined
                        }
                      >
                        <AgentFace id={series().agentId} size={avatar.sm} />
                      </If>
                      <Label variant="caption" tone="muted" lines={1}>
                        {displayName()}
                      </Label>
                      <Label variant="caption" mono tone="ink" lines={1}>
                        {formatTrendVal(series().total, props.metric, locale())}
                      </Label>
                    </View>
                  );
                }}
              </Each>
            </View>
          </View>
        </>
      </If>
    </View>
  );
}

/**
 * Stacked daily trend chart for Settings › Usage, built purely with nsh primitives and theme
 * chart tokens (`theme.ts`: `chartInput`, `chartOutput`, `chartCacheWrite`, `chartCacheRead`).
 *
 * Design rules:
 * - Single Y-scale, recessive grid/baseline, text in text tokens (never series colors).
 * - Proportional stacked segments with a rounded top and the bottom
 *   anchored flat to the baseline.
 * - Hover tooltip on every day slot; click a day to drill down (click again to clear).
 */
import { View } from "nsh";
import { colors, focusRing, Label, row } from "../../components";
import { hoverFade } from "../../components/motion";
import { border, opacity, space, weight } from "../../components/tokens";
import { corner, Skin } from "../../components/window-style";
import { formatLocale, uiText } from "../../i18n";
import {
  exactTokens,
  formatCost,
  formatHitRateValue,
  formatUsd,
  shortDayLabel,
  tokens,
  type UsageDayPoint,
  type UsageMetricKey,
} from "../../usage";
import { HintBox } from "../../ui/hint-box";

/** Chart geometry constants, all on the 4px design grid. */
const chartPlotHeight = 128;
const axisWidth = 68;
const chartMaxBarWidth = 28;
const legendSwatchSize = 8;

interface StackSegment {
  readonly key: string;
  readonly value: number;
  readonly colorKey:
    | "chartInput"
    | "chartOutput"
    | "chartCacheWrite"
    | "chartCacheRead";
}

function segmentsOf(
  point: UsageDayPoint,
  metric: UsageMetricKey,
  includeCacheReads: boolean,
): StackSegment[] {
  if (point.noData || point.requests === 0) return [];
  if (metric === "cost") {
    const out: StackSegment[] = [];
    if (point.catalogCost > 0) {
      out.push({
        key: "catalog",
        value: point.catalogCost,
        colorKey: "chartInput",
      });
    }
    if (point.providerCost > 0) {
      out.push({
        key: "provider",
        value: point.providerCost,
        colorKey: "chartCacheWrite",
      });
    }
    return out;
  }
  const out: StackSegment[] = [];
  if (point.input > 0) {
    out.push({ key: "input", value: point.input, colorKey: "chartInput" });
  }
  if (point.output > 0) {
    out.push({ key: "output", value: point.output, colorKey: "chartOutput" });
  }
  if (point.cacheWrite > 0) {
    out.push({
      key: "cacheWrite",
      value: point.cacheWrite,
      colorKey: "chartCacheWrite",
    });
  }
  if (includeCacheReads && point.cacheRead > 0) {
    out.push({
      key: "cacheRead",
      value: point.cacheRead,
      colorKey: "chartCacheRead",
    });
  }
  return out;
}

function metricValueOf(point: UsageDayPoint, metric: UsageMetricKey): number {
  if (point.noData) return 0;
  return metric === "cost" ? (point.cost ?? 0) : point.displayTokens;
}

/** Decide which day indices receive an X-axis tick label so labels never collide. */
function visibleTickIndices(count: number, phone: boolean): Set<number> {
  const out = new Set<number>();
  if (count <= 0) return out;
  if (count === 1) {
    out.add(0);
    return out;
  }
  if (!phone && count <= 7) {
    for (let i = 0; i < count; i++) out.add(i);
    return out;
  }
  const targetTicks = phone ? 3 : 5;
  out.add(0);
  out.add(count - 1);
  if (count > 2) {
    const step = (count - 1) / (targetTicks - 1);
    for (let k = 1; k < targetTicks - 1; k++) {
      out.add(Math.round(k * step));
    }
  }
  return out;
}

function tooltipLinesOf(
  point: UsageDayPoint,
  includeCacheReads: boolean,
): string[] {
  const locale = formatLocale();
  const title = point.isToday
    ? `${point.day} · ${uiText("usageToday")}`
    : point.day;
  if (point.noData) return [title, uiText("usageNoData")];
  if (point.requests === 0) {
    return [title, uiText("usageTok", { count: "0" })];
  }
  const totalTok = includeCacheReads ? point.allTokens : point.displayTokens;
  const costText = formatCost(point.cost, point.unpriced, locale);
  const lines = [
    title,
    `${uiText("usageExact", { count: exactTokens(totalTok, locale) })} · ${costText}`,
    uiText("usageExactSplit", {
      input: exactTokens(point.input, locale),
      output: exactTokens(point.output, locale),
      read: exactTokens(point.cacheRead, locale),
      write: exactTokens(point.cacheWrite, locale),
    }),
  ];
  if (point.providerCost > 0) {
    lines.push(
      [
        uiText("usageCatalogCostLabel"),
        formatUsd(point.catalogCost, { locale }),
        uiText("usageProviderCostLabel"),
        formatUsd(point.providerCost, { locale }),
      ].join(" "),
    );
  }
  if (point.hitRate !== null) {
    lines.push(
      `${uiText("usageCacheHitRate")}: ${formatHitRateValue(point.hitRate)}`,
    );
  }
  if (point.unpriced > 0) {
    lines.push(uiText("usageUnpricedCount", { count: String(point.unpriced) }));
  }
  return lines;
}

export function UsageDailyChart(props: {
  series: readonly UsageDayPoint[];
  metric: UsageMetricKey;
  includeCacheReads: boolean;
  selectedDay: string | null;
  phone: boolean;
  onSelectDay: (day: string | null) => void;
}) {
  const c = colors();
  const skin = Skin();
  const maxVal = () => {
    let m = 0;
    for (const p of props.series) {
      const v = metricValueOf(p, props.metric);
      if (v > m) m = v;
    }
    return m;
  };
  const hasProviderCost = () => props.series.some((p) => p.providerCost > 0);
  const ticks = () => visibleTickIndices(props.series.length, props.phone);
  const legendItems = () => {
    if (props.metric === "cost") {
      if (!hasProviderCost()) return [];
      return [
        { label: uiText("usageCatalogCostLabel"), color: c().chartInput },
        { label: uiText("usageProviderCostLabel"), color: c().chartCacheWrite },
      ];
    }
    return [
      { label: uiText("usageInput"), color: c().chartInput },
      { label: uiText("usageOutput"), color: c().chartOutput },
      { label: uiText("usageCacheWrite"), color: c().chartCacheWrite },
      ...(props.includeCacheReads
        ? [{ label: uiText("usageCacheRead"), color: c().chartCacheRead }]
        : []),
    ];
  };
  const fractions = () =>
    maxVal() > 0
      ? (props.metric === "tokens" && maxVal() < 2) ||
        (props.metric === "cost" && maxVal() < 0.02)
        ? [0, 1]
        : [0, 0.5, 1]
      : [0];
  const tickLabel = (m: number) => {
    if (m <= 0) return "0";
    return props.metric === "cost"
      ? formatUsd(m, { locale: formatLocale() })
      : tokens(m);
  };
  const barGap = () => (props.series.length > 14 ? space[2] : space[4]);

  return (
    <View
      style={{
        gap: space[8],
      }}
    >
      {/* Series in stack order, from the baseline up */}
      <View
        style={{
          ...row,
          justifyContent: "space-between",
          alignItems: "center",
          gap: space[8],
          flexWrap: "wrap",
        }}
      >
        <View style={{ ...row, gap: space[12], flexWrap: "wrap" }}>
          <Each of={legendItems()} key={(item) => item.label}>
            {(item) => (
              <View style={{ ...row, gap: space[4] }}>
                <View
                  style={{
                    width: legendSwatchSize,
                    height: space[4],
                    borderRadius: space[1],
                    backgroundColor: item().color,
                  }}
                />
                <Label variant="caption" tone="mutedInk">
                  {item().label}
                </Label>
              </View>
            )}
          </Each>
        </View>
        <If
          when={
            props.metric === "cost" && props.series.some((p) => p.unpriced > 0)
          }
        >
          <Label variant="caption" tone="warningInk">
            {"+ " + uiText("usageUnpricedShort")}
          </Label>
        </If>
      </View>

      <View style={{ ...row, marginTop: space[8], height: chartPlotHeight }}>
        <View style={{ width: axisWidth, height: "100%" }}>
          <Each of={fractions()} key={String}>
            {(fraction) => (
              <View
                style={{
                  position: "absolute",
                  bottom: fraction() * chartPlotHeight - space[8],
                  right: space[8],
                }}
              >
                <Label variant="caption" tone="muted">
                  {tickLabel(fraction() * maxVal())}
                </Label>
              </View>
            )}
          </Each>
        </View>
        <View style={{ flex: 1, height: "100%" }}>
          <Each of={fractions()} key={String}>
            {(fraction) => (
              <View
                style={{
                  position: "absolute",
                  bottom: fraction() * chartPlotHeight,
                  width: "100%",
                  height: border.hair,
                  backgroundColor: c().border,
                }}
              />
            )}
          </Each>
          <View style={{ ...row, height: "100%", gap: barGap() }}>
            <Each of={[...props.series]} key={(p) => p.day}>
              {(point, index) => {
                const segs = () =>
                  segmentsOf(point(), props.metric, props.includeCacheReads);
                const total = () => metricValueOf(point(), props.metric);
                const ceil = () => Math.max(maxVal(), 1e-9);
                const dimmed = () =>
                  props.selectedDay !== null &&
                  props.selectedDay !== point().day;
                const stacked = () => {
                  const list = segs();
                  const sum = list.reduce((acc, s) => acc + s.value, 0);
                  if (sum <= 0 || total() <= 0) return [];
                  const height = (total() / ceil()) * chartPlotHeight;
                  return list
                    .map((s) => ({ ...s, height: (s.value / sum) * height }))
                    .reverse();
                };
                const note = () =>
                  point().noData
                    ? "—"
                    : props.metric === "cost" && point().unpriced > 0
                      ? point().cost === null
                        ? "—"
                        : "+"
                      : "";
                const first = () => props.series.length > 7 && index() === 0;
                const last = () =>
                  props.series.length > 7 &&
                  index() === props.series.length - 1;
                return (
                  <View
                    role="button"
                    accessibilityLabel={point().day}
                    accessibilityDescription={tooltipLinesOf(
                      point(),
                      props.includeCacheReads,
                    ).join(" · ")}
                    focusVisibleStyle={focusRing(c(), "inset")}
                    accessibilityState={{ selected: point().selected }}
                    tooltip={
                      <HintBox
                        lines={tooltipLinesOf(point(), props.includeCacheReads)}
                      />
                    }
                    onPress={() =>
                      props.onSelectDay(point().selected ? null : point().day)
                    }
                    hoverStyle={{ backgroundColor: c().selectedSoft }}
                    style={{
                      flex: 1,
                      height: "100%",
                      justifyContent: "flex-end",
                      alignItems: "center",
                      backgroundColor: point().selected
                        ? c().selected
                        : "transparent",
                      opacity: dimmed() ? opacity.muted : 1,
                      cursor: "pointer",
                      ...hoverFade(),
                    }}
                  >
                    <If when={note()}>
                      <Label variant="caption" tone="mutedInk">
                        {note()}
                      </Label>
                    </If>
                    <View
                      style={{
                        width: "100%",
                        maxWidth: chartMaxBarWidth,
                        overflow: "hidden",
                        borderTopLeftRadius: corner(skin(), "sm"),
                        borderTopRightRadius: corner(skin(), "sm"),
                      }}
                    >
                      <Each of={stacked()} key={(s) => s.key}>
                        {(seg) => (
                          <View
                            style={{
                              height: seg().height,
                              backgroundColor: c()[seg().colorKey],
                            }}
                          />
                        )}
                      </Each>
                    </View>
                    <If when={ticks().has(index())}>
                      <View
                        style={{
                          position: "absolute",
                          top: chartPlotHeight + space[8],
                          width: space[48],
                          left: first() ? 0 : undefined,
                          right: last() ? 0 : undefined,
                        }}
                      >
                        <Label
                          variant="caption"
                          tone={point().selected ? "ink" : "muted"}
                          weight={
                            point().selected ? weight.strong : weight.regular
                          }
                          style={{
                            textAlign: first()
                              ? "left"
                              : last()
                                ? "right"
                                : "center",
                          }}
                        >
                          {shortDayLabel(point().day)}
                        </Label>
                      </View>
                    </If>
                  </View>
                );
              }}
            </Each>
          </View>
        </View>
      </View>
      <View style={{ height: space[20] }} />
    </View>
  );
}

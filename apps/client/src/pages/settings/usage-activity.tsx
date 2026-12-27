/**
 * Centerpiece Activity Card for Settings › Usage, modeled on Lody's range-aware visualization:
 * - `24h` (today): Left Donut token-mix ring + Right 24-hour vertical bar heat matrix.
 * - `7d`: Persistent Left Donut ring + Right 7×24 dot bubble matrix (size + heat dual-encoded).
 * - `14d` / `30d`: 10-week (65-day) Calendar Heatmap with in-window highlight & out-of-window dim.
 * - Clicking any bar, dot, or day cell opens `UsageDayDetailDrawer` with an aligned caret.
 * - Bottom Metrics Band pairs two 6px horizontal composition bars (By Model & By Agent) with
 *   summary stats (Peak, Active, Average, Cache hit rate, Cache savings).
 */
import type { UsageActivityStats } from "../../usage/model";
import { Image, View, type JSX } from "nsh";

import { formatLocale, uiText } from "../../i18n";
import {
  Caption,
  Segmented,
  colors,
  focusRing,
  grow,
  Label,
  row,
  hoverFade,
  border,
  control,
  opacity,
  radius,
  space,
  weight,
} from "../../ui";
import { HintBox } from "../../ui/hint-box";
import {
  exactTokens,
  formatCost,
  formatHitRateValue,
  formatUsd,
  shortDayLabel,
  tokens,
  type UsageCalendarCell,
  type UsageCalendarGrid,
  type UsageCompositionSegment,
  type UsageDashboard,
  type UsageDayDetail,
  type UsageHeatLevel,
  type UsageHourCell,
  type UsageMetricKey,
  type UsageRangeKey,
  type UsageSummaryMetrics,
  type UsageWeekRow,
} from "../../usage";
import { UsageDayDetailDrawer } from "./usage-day-detail";
import {
  buildTokenMix,
  formatMetricValue,
  formatSharePct,
  heatColorOf,
  monthShortLabel,
  seriesColorOf,
  type TokenMixSlice,
  weekdayLabel,
} from "./usage-visuals";

const donutSize = 152;
const donutColumnWidth = 200;
const dayTrackHeight = 148;
const weekRowHeight = 20;
const weekGutterWidth = 56;
const heatmapGutterWidth = 36;
const heatmapCellDesktopHeight = 24;
const heatmapCellPhoneHeight = 20;
const swatchDotSize = 8;
const heatSwatchSize = 12;
const barMinVisibleHeight = 8;
const weekDotMinSize = 4;
const weekDotMaxSize = 12;
const compositionRuleHeight = 6; // design-value: 6px horizontal composition bar matching Lody's 6px rule
const ringLayoutBreakpoint = 640;
const headerStackBreakpoint = 480;
const metricsColsBreakpoint = 600;

function buildDonutSvg(
  slices: readonly TokenMixSlice[],
  trackColor: string,
): string {
  const box = 168;
  const center = box / 2;
  const r = 64;
  const stroke = 24;
  const circumference = 2 * Math.PI * r;
  const gapFraction = slices.length > 1 ? 0.008 : 0;

  let start = 0;
  const arcs = slices
    .map((slice) => {
      const startDeg = -90 + start * 360;
      start += slice.share;
      const drawFraction = Math.max(0.004, slice.share - gapFraction);
      const len = drawFraction * circumference;
      return `<g transform="rotate(${startDeg.toFixed(2)} ${center} ${center})"><circle cx="${center}" cy="${center}" r="${r}" fill="none" stroke="${slice.color}" stroke-width="${stroke}" stroke-dasharray="${len.toFixed(2)} ${circumference.toFixed(2)}"/></g>`;
    })
    .join("");

  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${box} ${box}"><circle cx="${center}" cy="${center}" r="${r}" fill="none" stroke="${trackColor}" stroke-width="${stroke}"/>${arcs}</svg>`,
  )}`;
}

function UsageDonutRing(props: {
  summary: UsageSummaryMetrics;
  metric: UsageMetricKey;
  includeCacheReads: boolean;
}): JSX.Element {
  const c = colors();
  const locale = () => formatLocale();
  const slices = (): TokenMixSlice[] =>
    buildTokenMix(props.summary, props.includeCacheReads, c());
  const svg = (): string => buildDonutSvg(slices(), c().heatEmpty);
  const centerValue = (): string => {
    const s = props.summary;
    if (s.noData) {
      return "—";
    }
    if (props.metric === "cost") {
      return formatCost(s.cost, s.unpriced, locale());
    }
    return tokens(s.displayTokens);
  };
  const ariaLabel = (): string =>
    `${uiText("usageCompositionTitle")}: ${slices()
      .map((s) => `${s.label} ${formatSharePct(s.share)}`)
      .join(", ")}`;

  return (
    <View style={{ alignItems: "center", gap: space[12] }}>
      <View
        accessibilityLabel={ariaLabel()}
        style={{
          position: "relative",
          width: donutSize,
          height: donutSize,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Image
          src={svg()}
          fadeDuration={0}
          style={{ width: donutSize, height: donutSize }}
        />
        <View
          style={{
            position: "absolute",
            pointerEvents: "none",
            alignItems: "center",
            justifyContent: "center",
            paddingHorizontal: space[24],
          }}
        >
          <Label variant="subtitle" mono weight={weight.strong} lines={1}>
            {centerValue()}
          </Label>
          <Label variant="caption" tone="muted" lines={1}>
            {props.metric === "cost"
              ? uiText("usageCostMetric")
              : uiText("usageTokensMetric")}
          </Label>
        </View>
      </View>

      <View style={{ width: "100%", gap: space[4] }}>
        <Caption text={uiText("usageCompositionTitle")} />
        <View style={{ gap: space[4] }}>
          <Each
            of={[slices().slice(0, 2), slices().slice(2, 4)].filter(
              (pair) => pair.length > 0,
            )}
            key={(_, rowIdx) => String(rowIdx)}
          >
            {(pair) => (
              <View style={{ ...row, gap: space[12] }}>
                <Each of={pair()} key={(s) => s.id}>
                  {(slice) => (
                    <View
                      style={{
                        ...row,
                        gap: space[4],
                        flex: 1,
                        minWidth: 0,
                      }}
                    >
                      <View
                        style={{
                          width: swatchDotSize,
                          height: swatchDotSize,
                          borderRadius: radius.pill,
                          backgroundColor: slice().color,
                          flexShrink: 0,
                        }}
                      />
                      <Label
                        variant="caption"
                        tone="muted"
                        lines={1}
                        style={grow}
                      >
                        {slice().label}
                      </Label>
                      <Label
                        variant="caption"
                        mono
                        tone="mutedInk"
                        style={{ flexShrink: 0 }}
                      >
                        {formatSharePct(slice().share)}
                      </Label>
                    </View>
                  )}
                </Each>
              </View>
            )}
          </Each>
        </View>
      </View>
    </View>
  );
}

function HeatLegend(): JSX.Element {
  const c = colors();
  const levels: readonly UsageHeatLevel[] = [0, 1, 2, 3, 4];
  return (
    <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
      <Label variant="caption" tone="muted">
        {uiText("usageHeatLess")}
      </Label>
      <View style={{ ...row, gap: space[2] }}>
        <Each of={levels} key={String}>
          {(lvl) => (
            <View
              style={{
                width: heatSwatchSize,
                height: heatSwatchSize,
                borderRadius: space[2],
                backgroundColor: heatColorOf(c(), lvl()),
              }}
            />
          )}
        </Each>
      </View>
      <Label variant="caption" tone="muted">
        {uiText("usageHeatMore")}
      </Label>
    </View>
  );
}

function HourAxis(): JSX.Element {
  const hours = Array.from({ length: 24 }, (_, h) => h);
  return (
    <View style={{ ...row, gap: space[2], marginTop: space[4] }}>
      <Each of={hours} key={String}>
        {(hour) => (
          <View style={{ flex: 1, alignItems: "center", minWidth: 0 }}>
            <Label variant="caption" mono tone="faint" lines={1}>
              {hour() % 3 === 0 ? String(hour()).padStart(2, "0") : ""}
            </Label>
          </View>
        )}
      </Each>
    </View>
  );
}

function hourTooltipLines(
  cell: UsageHourCell,
  metric: UsageMetricKey,
): string[] {
  const locale = formatLocale();
  const time = `${cell.day} ${String(cell.hour).padStart(2, "0")}:00`;
  if (cell.metrics.requests === 0) {
    return [time, uiText("usageDayNoActivity")];
  }
  const rawMetric =
    metric === "cost" ? cell.metrics.cost : cell.metrics.displayTokens;
  return [
    time,
    `${formatMetricValue(rawMetric, metric, locale, cell.metrics.unpriced)} · ${uiText("usageRequests", { count: cell.metrics.requests })}`,
    uiText("usageExact", {
      count: exactTokens(cell.metrics.displayTokens, locale),
    }),
  ];
}

/** 24h vertical bar heat matrix: height carries magnitude, fill color carries heat level. */
function UsageDayMatrix(props: {
  cells: readonly UsageHourCell[];
  metric: UsageMetricKey;
  selectedCellKey: string | null;
  onSelectCell: (day: string, cellKey: string, ratio: number) => void;
}): JSX.Element {
  const c = colors();
  const maxVal = (): number =>
    props.cells.reduce((peak, cell) => Math.max(peak, cell.value), 0);

  return (
    <View style={{ width: "100%" }}>
      <View
        style={{
          ...row,
          height: dayTrackHeight,
          gap: space[2],
          alignItems: "flex-end",
        }}
      >
        <Each of={[...props.cells]} key={(cell) => cell.key}>
          {(cell) => {
            const barHeight = (): number => {
              const v = cell().value;
              const peak = maxVal();
              if (v <= 0 || peak <= 0) {
                return 0;
              }
              return Math.max(
                barMinVisibleHeight,
                Math.round((v / peak) * dayTrackHeight),
              );
            };
            const selected = (): boolean =>
              props.selectedCellKey === cell().key;
            const aria = (): string =>
              hourTooltipLines(cell(), props.metric).join(" · ");
            return (
              <View
                role="button"
                accessibilityLabel={aria()}
                accessibilityState={{ selected: selected() }}
                focusVisibleStyle={focusRing(c(), "inset")}
                hoverStyle={{ backgroundColor: c().selectedSoft }}
                tooltip={
                  <HintBox lines={hourTooltipLines(cell(), props.metric)} />
                }
                onPress={() => {
                  props.onSelectCell(
                    cell().day,
                    cell().key,
                    (cell().hour + 0.5) / 24,
                  );
                }}
                style={{
                  flex: 1,
                  height: dayTrackHeight,
                  justifyContent: "flex-end",
                  borderRadius: space[2],
                  cursor: "pointer",
                  ...hoverFade(),
                }}
              >
                <If when={barHeight() > 0}>
                  <View
                    style={{
                      width: "100%",
                      height: barHeight(),
                      borderTopLeftRadius: space[2],
                      borderTopRightRadius: space[2],
                      backgroundColor: heatColorOf(c(), cell().level),
                      borderWidth: selected() ? border.hair : 0,
                      borderColor: selected() ? c().ink : "transparent",
                    }}
                  />
                </If>
              </View>
            );
          }}
        </Each>
      </View>
      <View
        style={{
          height: border.hair,
          width: "100%",
          backgroundColor: c().border,
        }}
      />
      <HourAxis />
    </View>
  );
}

/** 7×24 dot bubble matrix: circle diameter + heat color both encode hourly intensity. */
function UsageWeekMatrix(props: {
  rows: readonly UsageWeekRow[];
  metric: UsageMetricKey;
  selectedCellKey: string | null;
  onSelectCell: (day: string, cellKey: string, ratio: number) => void;
}): JSX.Element {
  const c = colors();
  return (
    <View style={{ ...row, alignItems: "flex-start", gap: space[8] }}>
      <View style={{ width: weekGutterWidth, gap: space[2], flexShrink: 0 }}>
        <Each of={[...props.rows]} key={(r) => r.day}>
          {(r) => (
            <View
              style={{
                ...row,
                height: weekRowHeight,
                justifyContent: "flex-end",
                gap: space[4],
              }}
            >
              <Label variant="caption" tone="muted" lines={1}>
                {weekdayLabel(r().weekday)}
              </Label>
              <Label variant="caption" mono tone="faint" lines={1}>
                {String(r().dayOfMonth)}
              </Label>
            </View>
          )}
        </Each>
      </View>

      <View style={grow}>
        <View style={{ gap: space[2] }}>
          <Each of={[...props.rows]} key={(r) => r.day}>
            {(r) => (
              <View style={{ ...row, height: weekRowHeight, gap: space[2] }}>
                <Each of={[...r().hours]} key={(cell) => cell.key}>
                  {(cell) => {
                    const dotSize = (): number =>
                      cell().intensity > 0
                        ? Math.round(
                            weekDotMinSize +
                              (weekDotMaxSize - weekDotMinSize) *
                                cell().intensity,
                          )
                        : weekDotMinSize;
                    const selected = (): boolean =>
                      props.selectedCellKey === cell().key;
                    const aria = (): string =>
                      hourTooltipLines(cell(), props.metric).join(" · ");
                    return (
                      <View
                        role="button"
                        accessibilityLabel={aria()}
                        accessibilityState={{ selected: selected() }}
                        focusVisibleStyle={focusRing(c(), "inset")}
                        hoverStyle={{ backgroundColor: c().selectedSoft }}
                        tooltip={
                          <HintBox
                            lines={hourTooltipLines(cell(), props.metric)}
                          />
                        }
                        onPress={() => {
                          props.onSelectCell(
                            cell().day,
                            cell().key,
                            (cell().hour + 0.5) / 24,
                          );
                        }}
                        style={{
                          flex: 1,
                          height: weekRowHeight,
                          alignItems: "center",
                          justifyContent: "center",
                          borderRadius: space[2],
                          cursor: "pointer",
                          ...hoverFade(),
                        }}
                      >
                        <View
                          style={{
                            // design-value: continuous dot diameter scaled from intensity [4..12px]
                            width: dotSize(),
                            // design-value: continuous dot diameter scaled from intensity [4..12px]
                            height: dotSize(),
                            borderRadius: radius.pill,
                            backgroundColor:
                              cell().level > 0
                                ? heatColorOf(c(), cell().level)
                                : c().heatEmpty,
                            borderWidth: selected() ? border.hair : 0,
                            borderColor: selected() ? c().ink : "transparent",
                          }}
                        />
                      </View>
                    );
                  }}
                </Each>
              </View>
            )}
          </Each>
        </View>
        <HourAxis />
      </View>
    </View>
  );
}

function calendarTooltipLines(
  cell: UsageCalendarCell,
  metric: UsageMetricKey,
): string[] {
  const locale = formatLocale();
  const head = `${cell.day} · ${weekdayLabel(cell.weekday)}`;
  if (cell.isFuture) {
    return [head, uiText("usageFutureDay")];
  }
  if (cell.metrics.requests === 0) {
    return [head, uiText("usageDayNoActivity")];
  }
  const rawMetric =
    metric === "cost" ? cell.metrics.cost : cell.metrics.displayTokens;
  return [
    head,
    `${formatMetricValue(rawMetric, metric, locale, cell.metrics.unpriced)} · ${uiText("usageRequests", { count: cell.metrics.requests })}`,
    uiText("usageClickDayHint"),
  ];
}

/** 10-week (65-day) calendar heatmap: weeks as columns × 7 weekday rows. */
function UsageCalendarHeatmap(props: {
  calendar: UsageCalendarGrid;
  metric: UsageMetricKey;
  compact: boolean;
  selectedDay: string | null;
  onSelectDay: (day: string, ratio: number) => void;
}): JSX.Element {
  const c = colors();
  const cellHeight = (): 20 | 24 =>
    props.compact ? heatmapCellPhoneHeight : heatmapCellDesktopHeight;
  const weekCount = (): number => Math.max(1, props.calendar.weeks.length);
  const monthByCol = (): Map<number, string> => {
    const map = new Map<number, string>();
    for (const label of props.calendar.monthLabels) {
      map.set(label.column, monthShortLabel(label.year, label.month));
    }
    return map;
  };
  const weekdayRows = [0, 1, 2, 3, 4, 5, 6] as const;

  return (
    <View style={{ gap: space[8] }}>
      <View style={{ ...row, alignItems: "flex-start", gap: space[8] }}>
        {/* Weekday gutter aligned beneath the month header row */}
        <View
          style={{
            width: heatmapGutterWidth,
            gap: space[4],
            paddingTop: space[20],
            flexShrink: 0,
          }}
        >
          <Each of={weekdayRows} key={String}>
            {(dow) => (
              <View style={{ height: cellHeight(), justifyContent: "center" }}>
                <Label variant="caption" tone="muted" lines={1}>
                  {dow() % 2 === 1 ? weekdayLabel(dow()) : ""}
                </Label>
              </View>
            )}
          </Each>
        </View>

        <View style={{ ...grow, gap: space[4] }}>
          {/* Month labels aligned to week columns */}
          <View style={{ ...row, gap: space[4], height: space[16] }}>
            <Each of={[...props.calendar.weeks]} key={(_, col) => String(col)}>
              {(_, col) => (
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Label variant="caption" tone="muted" lines={1}>
                    {monthByCol().get(col()) ?? ""}
                  </Label>
                </View>
              )}
            </Each>
          </View>

          {/* 7 weekday rows × N week columns */}
          <View style={{ gap: space[4] }}>
            <Each of={weekdayRows} key={String}>
              {(dow) => (
                <View style={{ ...row, gap: space[4] }}>
                  <Each
                    of={[...props.calendar.weeks]}
                    key={(week) => week[dow()]!.day}
                  >
                    {(week, col) => {
                      const cell = (): UsageCalendarCell => week()[dow()]!;
                      const selected = (): boolean =>
                        props.selectedDay === cell().day;
                      const aria = (): string =>
                        calendarTooltipLines(cell(), props.metric).join(" · ");
                      return (
                        <View
                          role={cell().isFuture ? undefined : "button"}
                          accessibilityLabel={
                            cell().isFuture ? undefined : aria()
                          }
                          accessibilityState={
                            cell().isFuture
                              ? undefined
                              : { selected: selected() }
                          }
                          focusVisibleStyle={
                            cell().isFuture
                              ? undefined
                              : focusRing(c(), "inset")
                          }
                          tooltip={
                            <HintBox
                              lines={calendarTooltipLines(cell(), props.metric)}
                            />
                          }
                          onPress={
                            cell().isFuture
                              ? undefined
                              : (): void => {
                                  props.onSelectDay(
                                    cell().day,
                                    (col() + 0.5) / weekCount(),
                                  );
                                }
                          }
                          style={{
                            flex: 1,
                            height: cellHeight(),
                            borderRadius: space[4],
                            backgroundColor: cell().isFuture
                              ? c().heatFuture
                              : heatColorOf(c(), cell().level),
                            opacity:
                              !cell().isFuture && !cell().inWindow
                                ? opacity.disabled
                                : 1,
                            borderWidth: selected()
                              ? border.thick
                              : cell().isToday
                                ? border.hair
                                : 0,
                            borderColor:
                              selected() || cell().isToday
                                ? c().ink
                                : "transparent",
                            cursor: cell().isFuture ? "default" : "pointer",
                            ...hoverFade(),
                          }}
                        />
                      );
                    }}
                  </Each>
                </View>
              )}
            </Each>
          </View>
        </View>
      </View>

      <View
        style={{
          ...row,
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: space[8],
        }}
      >
        <Label variant="caption" tone="muted">
          {uiText("usageClickDayHint")}
        </Label>
        <HeatLegend />
      </View>
    </View>
  );
}

/** 6px horizontal composition rule with compact clickable legend items. */
function UsageCompositionBar(props: {
  label: string;
  segments: readonly UsageCompositionSegment[];
  resolveLabel: (seg: UsageCompositionSegment) => string;
  onSelectSegment?: (seg: UsageCompositionSegment) => void;
}): JSX.Element {
  const c = colors();
  return (
    <View style={{ flex: 1, minWidth: 0, gap: space[8] }}>
      <Caption text={props.label} />
      <View
        style={{
          ...row,
          height: compositionRuleHeight,
          borderRadius: radius.pill,
          overflow: "hidden",
          backgroundColor: c().heatEmpty,
          gap: space[1],
        }}
      >
        <Each of={[...props.segments]} key={(s) => s.id}>
          {(seg, idx) => (
            <View
              tooltip={
                <HintBox
                  lines={[
                    `${props.resolveLabel(seg())} · ${formatSharePct(seg().share)}`,
                  ]}
                />
              }
              style={{
                height: "100%",
                flex: Math.max(0.02, seg().share),
                backgroundColor: seriesColorOf(c(), idx(), seg().isOther),
              }}
            />
          )}
        </Each>
      </View>
      <View
        style={{
          ...row,
          flexWrap: "wrap",
          columnGap: space[12],
          rowGap: space[4],
        }}
      >
        <Each of={[...props.segments]} key={(s) => s.id}>
          {(seg, idx) => {
            const clickable = (): boolean =>
              !seg().isOther && Boolean(props.onSelectSegment);
            const displayName = (): string => props.resolveLabel(seg());
            return (
              <View
                role={clickable() ? "button" : undefined}
                accessibilityLabel={
                  clickable()
                    ? uiText("usageFilterByValue", { name: displayName() })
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
                    ? (): void => props.onSelectSegment?.(seg())
                    : undefined
                }
                style={{
                  ...row,
                  gap: space[4],
                  borderRadius: radius.sm,
                  cursor: clickable() ? "pointer" : "default",
                  ...hoverFade(),
                }}
              >
                <View
                  style={{
                    width: swatchDotSize,
                    height: swatchDotSize,
                    borderRadius: radius.pill,
                    backgroundColor: seriesColorOf(c(), idx(), seg().isOther),
                    flexShrink: 0,
                  }}
                />
                <Label variant="caption" tone="muted" lines={1}>
                  {displayName()}
                </Label>
                <Label variant="caption" mono tone="mutedInk">
                  {formatSharePct(seg().share)}
                </Label>
              </View>
            );
          }}
        </Each>
      </View>
    </View>
  );
}

function MetricStatCell(props: {
  label: string;
  value: string;
  detail?: string | undefined;
}): JSX.Element {
  return (
    <View style={{ minWidth: space[64] + space[32], flex: 1, gap: space[2] }}>
      <Label variant="caption" tone="muted" lines={1}>
        {props.label}
      </Label>
      <Label variant="small" mono weight={weight.medium} lines={1}>
        {props.value}
      </Label>
      <If when={props.detail}>
        {(detail) => (
          <Label variant="caption" tone="faint" lines={1}>
            {detail()}
          </Label>
        )}
      </If>
    </View>
  );
}

export function UsageActivityCard(props: {
  dashboard: UsageDashboard;
  range: UsageRangeKey;
  metric: UsageMetricKey;
  includeCacheReads: boolean;
  width: number;
  inspectedDay: string | null;
  selectedCellKey: string | null;
  caretRatio: number;
  dayDetail: UsageDayDetail | null;
  agentName: (id: string | null) => string;
  onMetricChange: (metric: UsageMetricKey) => void;
  onSelectHourCell: (day: string, cellKey: string, ratio: number) => void;
  onSelectCalendarDay: (day: string, ratio: number) => void;
  onCloseDayDetail: () => void;
  onToggleModel: (provider: string, model: string) => void;
  onToggleAgent: (agentId: string | null) => void;
}): JSX.Element {
  const c = colors();
  const locale = () => formatLocale();
  const isHourlyRange = (): boolean =>
    props.range === "today" || props.range === "7d";
  const ringSideBySide = (): boolean => props.width >= ringLayoutBreakpoint;
  const compSideBySide = (): boolean => props.width >= metricsColsBreakpoint;
  const narrowHeader = (): boolean =>
    props.width > 0 && props.width < headerStackBreakpoint;

  // Map a matrix/heatmap-local column ratio [0..1] into the full card-body width
  // so the Day Detail caret sits directly below the clicked bar, dot, or day cell.
  const alignedCaretRatio = (): number => {
    const innerWidth = Math.max(320, props.width - space[64]);
    let leftOffset = 0;
    if (isHourlyRange() && ringSideBySide()) {
      leftOffset += donutColumnWidth + space[24];
    }
    if (props.dashboard.usingHourly && props.range === "7d") {
      leftOffset += weekGutterWidth + space[8];
    } else if (!isHourlyRange() || !props.dashboard.usingHourly) {
      leftOffset += heatmapGutterWidth + space[8];
    }
    const leftFraction = Math.min(0.6, leftOffset / innerWidth);
    return leftFraction + props.caretRatio * (1 - leftFraction);
  };

  const subtitle = (): string => {
    if (!props.dashboard.usingHourly) {
      return uiText("usageActivityLegacySub");
    }
    if (props.range === "today") {
      return uiText("usageActivityHourlySub");
    }
    if (props.range === "7d") {
      return uiText("usageActivityWeekSub");
    }
    return uiText("usageActivityHeatmapSub");
  };

  const metricOptions = () =>
    [
      { value: "tokens" as const, label: uiText("usageTokensMetric") },
      { value: "cost" as const, label: uiText("usageCostMetric") },
    ] as const;

  const stats = (): UsageActivityStats => props.dashboard.activityStats;
  const summary = (): UsageSummaryMetrics => props.dashboard.summary;
  const noCost = (): boolean =>
    props.metric === "cost" && summary().cost === null;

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
      {/* Card header */}
      <View
        style={{
          flexDirection: narrowHeader() ? "column" : "row",
          justifyContent: "space-between",
          alignItems: narrowHeader() ? "flex-start" : "center",
          gap: space[12],
          paddingHorizontal: space[16],
          paddingTop: space[16],
          paddingBottom: space[12],
        }}
      >
        <View
          style={{
            minWidth: 0,
            flex: narrowHeader() ? undefined : 1,
            gap: space[2],
          }}
        >
          <Label variant="subtitle" weight={weight.strong}>
            {uiText("usageActivityTitle")}
          </Label>
          <Label variant="caption" tone="muted">
            {subtitle()}
          </Label>
        </View>
        <Segmented
          options={metricOptions()}
          value={props.metric}
          height={control.md}
          subtle
          boldActive
          onChange={props.onMetricChange}
        />
      </View>

      {/* Main visualization area */}
      <View
        style={{
          paddingHorizontal: space[16],
          paddingBottom: space[16],
          gap: space[12],
        }}
      >
        <If
          when={isHourlyRange()}
          else={
            <UsageCalendarHeatmap
              calendar={props.dashboard.calendar}
              metric={props.metric}
              compact={!ringSideBySide()}
              selectedDay={props.inspectedDay}
              onSelectDay={props.onSelectCalendarDay}
            />
          }
        >
          <View
            style={{
              flexDirection: ringSideBySide() ? "row" : "column",
              alignItems: ringSideBySide() ? "center" : "stretch",
              gap: space[24],
            }}
          >
            <View
              style={{
                width: ringSideBySide() ? donutColumnWidth : undefined,
                flexShrink: 0,
              }}
            >
              <UsageDonutRing
                summary={summary()}
                metric={props.metric}
                includeCacheReads={props.includeCacheReads}
              />
            </View>

            <View style={{ flex: 1, minWidth: 0, gap: space[8] }}>
              <If
                when={props.dashboard.usingHourly}
                else={
                  <UsageCalendarHeatmap
                    calendar={props.dashboard.calendar}
                    metric={props.metric}
                    compact={!ringSideBySide()}
                    selectedDay={props.inspectedDay}
                    onSelectDay={props.onSelectCalendarDay}
                  />
                }
              >
                <>
                  <View
                    style={{
                      ...row,
                      justifyContent: "space-between",
                      alignItems: "center",
                      flexWrap: "wrap",
                      rowGap: space[4],
                      columnGap: space[12],
                    }}
                  >
                    <Label variant="caption" mono tone="muted">
                      {`${uiText("usageActiveHours")} ${stats().activeSlots}/${stats().totalSlots}`}
                    </Label>
                    <If
                      when={
                        !noCost() && stats().peakLabel && stats().peakValue > 0
                      }
                    >
                      <Label variant="caption" mono tone="mutedInk">
                        {`${uiText("usagePeakHour")} ${formatMetricValue(stats().peakValue, props.metric, locale())} · ${stats().peakLabel}`}
                      </Label>
                    </If>
                    <HeatLegend />
                  </View>

                  <If
                    when={props.range === "7d"}
                    else={
                      <UsageDayMatrix
                        cells={props.dashboard.hourlyToday}
                        metric={props.metric}
                        selectedCellKey={props.selectedCellKey}
                        onSelectCell={props.onSelectHourCell}
                      />
                    }
                  >
                    <UsageWeekMatrix
                      rows={props.dashboard.hourlyWeek}
                      metric={props.metric}
                      selectedCellKey={props.selectedCellKey}
                      onSelectCell={props.onSelectHourCell}
                    />
                  </If>

                  <Label variant="caption" tone="muted">
                    {uiText("usageClickBarHint")}
                  </Label>
                </>
              </If>
            </View>
          </View>
        </If>

        {/* Inline single-day drilldown drawer */}
        <If when={props.dayDetail}>
          {(detail) => (
            <UsageDayDetailDrawer
              detail={detail()}
              caretRatio={alignedCaretRatio()}
              metric={props.metric}
              includeCacheReads={props.includeCacheReads}
              width={props.width}
              agentName={props.agentName}
              onToggleModel={props.onToggleModel}
              onToggleAgent={props.onToggleAgent}
              onClose={props.onCloseDayDetail}
            />
          )}
        </If>
      </View>

      {/* Bottom Metrics Band */}
      <View
        style={{
          borderTopWidth: border.hair,
          borderColor: c().border,
          backgroundColor: c().surface,
          padding: space[16],
          gap: space[16],
        }}
      >
        <If
          when={
            props.dashboard.modelComposition.length > 0 ||
            props.dashboard.agentComposition.length > 0
          }
        >
          <View
            style={{
              flexDirection: compSideBySide() ? "row" : "column",
              gap: space[20],
            }}
          >
            <UsageCompositionBar
              label={uiText("usageByModel")}
              segments={props.dashboard.modelComposition}
              resolveLabel={(seg) =>
                seg.isOther ? uiText("usageOtherSeries") : seg.label
              }
              onSelectSegment={(seg) => {
                if (seg.provider !== undefined && seg.model !== undefined) {
                  props.onToggleModel(seg.provider, seg.model);
                }
              }}
            />
            <UsageCompositionBar
              label={uiText("usageByAgent")}
              segments={props.dashboard.agentComposition}
              resolveLabel={(seg) =>
                seg.isOther
                  ? uiText("usageOtherSeries")
                  : props.agentName(seg.agentId ?? null)
              }
              onSelectSegment={(seg) => {
                if (!seg.isOther) {
                  props.onToggleAgent(seg.agentId ?? null);
                }
              }}
            />
          </View>
        </If>

        <View
          style={{
            height: border.hair,
            width: "100%",
            backgroundColor: c().border,
          }}
        />

        <View
          style={{
            ...row,
            alignItems: "flex-start",
            flexWrap: "wrap",
            rowGap: space[12],
            columnGap: space[16],
          }}
        >
          <MetricStatCell
            label={
              isHourlyRange() && props.dashboard.usingHourly
                ? uiText("usagePeakHour")
                : uiText("usagePeakDay")
            }
            value={
              !noCost() && stats().peakValue > 0
                ? formatMetricValue(stats().peakValue, props.metric, locale())
                : "—"
            }
            detail={((): string => {
              const peak = stats().peakLabel;
              if (noCost() || peak === null || peak === "") {
                return uiText("usageNoDataShort");
              }
              return isHourlyRange() ? peak : shortDayLabel(peak);
            })()}
          />
          <MetricStatCell
            label={uiText("usageActiveDays")}
            value={`${stats().activeDays}/${props.dashboard.rangeDays.length}`}
            detail={
              isHourlyRange() && props.dashboard.usingHourly
                ? `${stats().activeSlots}/${stats().totalSlots}h`
                : undefined
            }
          />
          <MetricStatCell
            label={
              props.range === "today" && props.dashboard.usingHourly
                ? uiText("usageHourlyAvg")
                : uiText("usageDailyAvg")
            }
            value={
              noCost()
                ? "—"
                : formatMetricValue(
                    props.range === "today" && props.dashboard.usingHourly
                      ? stats().hourlyAverage
                      : stats().dailyAverage,
                    props.metric,
                    locale(),
                  )
            }
          />
          <MetricStatCell
            label={uiText("usageCacheHitRate")}
            value={formatHitRateValue(summary().hitRate)}
            detail={
              summary().cacheReportedPrompt > 0
                ? `${tokens(summary().cacheReportedRead)} / ${tokens(summary().cacheReportedPrompt)}`
                : uiText("usageNoDataShort")
            }
          />
          <MetricStatCell
            label={uiText("usageCacheSavings")}
            value={formatUsd(summary().cacheSavings, { locale: locale() })}
            detail={
              summary().cacheRead > 0
                ? `${uiText("usageCacheRead")} ${tokens(summary().cacheRead)}`
                : uiText("usageNoDataShort")
            }
          />
        </View>
      </View>
    </View>
  );
}

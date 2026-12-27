/**
 * Inline single-day drilldown drawer (`UsageDayDetailDrawer`) with Lody-style `RankedBars`.
 * Anchored beneath the active hourly matrix or calendar heatmap with a directional caret.
 */
import type { UsageSummaryMetrics } from "../../usage/model";
import { View, type JSX } from "nsh";

import { AgentFace } from "../../components/agent-face";

import { formatLocale, uiText } from "../../i18n";
import {
  Button,
  Caption,
  colors,
  focusRing,
  grow,
  Label,
  row,
  hoverFade,
  avatar,
  border,
  control,
  radius,
  space,
  weight,
} from "../../ui";
import {
  formatCost,
  tokens,
  type UsageAgentRow,
  type UsageDayDetail,
  type UsageMetricKey,
  type UsageModelRow,
} from "../../usage";
import {
  buildTokenMix,
  formatMetricValue,
  weekdayLabel,
  type TokenMixSlice,
} from "./usage-visuals";

const detailSummaryWidth = 208;
const rankedRowHeight = 24;
const caretSize = 12;
const swatchDotSize = 8;
const compositionRuleHeight = 6; // design-value: 6px horizontal composition bar matching Lody's 6px rule
const detailGridBreakpoint = 720;
const twoColsBreakpoint = 600;
const dayDetailRowLimit = 5;

interface RankedBarRow {
  readonly id: string;
  readonly label: string;
  readonly barValue: number;
  readonly formatted: string;
  readonly agentId?: string | null | undefined;
  readonly onPress?: (() => void) | undefined;
}

/** Lody-style ranked bars: subtle left-anchored fill behind foreground label + mono value. */
function RankedBars(props: {
  rows: readonly RankedBarRow[];
  metric: UsageMetricKey;
}): JSX.Element {
  const c = colors();
  const locale = () => formatLocale();
  const visible = (): RankedBarRow[] => props.rows.slice(0, dayDetailRowLimit);
  const restRows = (): RankedBarRow[] => props.rows.slice(dayDetailRowLimit);
  const restTotal = (): number =>
    restRows().reduce((sum, r) => sum + Math.max(0, r.barValue), 0);
  const maxVal = (): number =>
    visible().reduce((peak, r) => Math.max(peak, r.barValue), 0);

  return (
    <View style={{ gap: space[4] }}>
      <Each of={visible()} key={(r) => r.id}>
        {(item) => {
          const pct = (): number => {
            const peak = maxVal();
            if (peak <= 0 || item().barValue <= 0) {
              return 0;
            }
            return Math.max(4, Math.round((item().barValue / peak) * 100));
          };
          return (
            <View
              role={item().onPress ? "button" : undefined}
              accessibilityLabel={
                item().onPress
                  ? uiText("usageFilterByValue", { name: item().label })
                  : undefined
              }
              focusVisibleStyle={
                item().onPress ? focusRing(c(), "inset") : undefined
              }
              hoverStyle={
                item().onPress
                  ? { backgroundColor: c().selectedSoft }
                  : undefined
              }
              onPress={item().onPress}
              style={{
                position: "relative",
                height: rankedRowHeight,
                borderRadius: radius.sm,
                backgroundColor: c().heatEmpty,
                overflow: "hidden",
                justifyContent: "center",
                cursor: item().onPress ? "pointer" : "default",
                ...hoverFade(),
              }}
            >
              <If when={pct() > 0}>
                <View
                  style={{
                    position: "absolute",
                    pointerEvents: "none",
                    top: 0,
                    bottom: 0,
                    left: 0,
                    width: `${pct()}%`,
                    borderRadius: radius.sm,
                    backgroundColor: c().heatRank,
                  }}
                />
              </If>
              <View
                style={{
                  ...row,
                  paddingHorizontal: space[8],
                  gap: space[8],
                }}
              >
                <If when={item().agentId !== undefined}>
                  <AgentFace id={item().agentId} size={avatar.sm} />
                </If>
                <Label variant="caption" lines={1} style={grow}>
                  {item().label}
                </Label>
                <Label variant="caption" mono tone="mutedInk" lines={1}>
                  {item().formatted}
                </Label>
              </View>
            </View>
          );
        }}
      </Each>
      <If when={restRows().length > 0}>
        <Label
          variant="caption"
          mono
          tone="muted"
          style={{ paddingHorizontal: space[8] }}
        >
          {uiText("usageOtherRows", {
            count: String(restRows().length),
            value:
              props.metric === "cost" && restTotal() <= 0
                ? "—"
                : formatMetricValue(restTotal(), props.metric, locale()),
          })}
        </Label>
      </If>
    </View>
  );
}

/** Inline single-day drilldown drawer anchored under the active matrix or heatmap. */
export function UsageDayDetailDrawer(props: {
  detail: UsageDayDetail;
  caretRatio: number;
  metric: UsageMetricKey;
  includeCacheReads: boolean;
  width: number;
  agentName: (id: string | null) => string;
  onToggleModel: (provider: string, model: string) => void;
  onToggleAgent: (agentId: string | null) => void;
  onClose: () => void;
}): JSX.Element {
  const c = colors();
  const locale = () => formatLocale();
  const wide = (): boolean => props.width >= detailGridBreakpoint;
  const twoCols = (): boolean => props.width >= twoColsBreakpoint;
  const clampedCaretPct = (): number =>
    Math.round(Math.min(94, Math.max(6, props.caretRatio * 100)));

  const summary = (): UsageSummaryMetrics => props.detail.summary;
  const hasUsage = (): boolean => summary().requests > 0;
  const mix = (): TokenMixSlice[] =>
    buildTokenMix(summary(), props.includeCacheReads, c());

  const headlineValue = (): string => {
    const s = summary();
    if (!hasUsage()) {
      return "—";
    }
    return props.metric === "cost"
      ? formatCost(s.cost, s.unpriced, locale())
      : tokens(s.displayTokens);
  };

  const secondaryLine = (): string => {
    const s = summary();
    if (!hasUsage()) {
      return uiText("usageDayNoActivity");
    }
    const alt =
      props.metric === "cost"
        ? `${tokens(s.displayTokens)} ${uiText("usageTokensMetric")}`
        : formatCost(s.cost, s.unpriced, locale());
    return [alt, uiText("usageRequests", { count: s.requests })].join(" · ");
  };

  const modelRows = (): RankedBarRow[] =>
    props.detail.models.map((m: UsageModelRow) => {
      const nullable = props.metric === "cost" ? m.cost : m.displayTokens;
      return {
        id: m.key,
        label: m.model,
        barValue: nullable ?? 0,
        formatted: formatMetricValue(
          nullable,
          props.metric,
          locale(),
          m.unpriced,
        ),
        onPress: () => {
          props.onToggleModel(m.provider, m.model);
        },
      };
    });

  const agentRows = (): RankedBarRow[] =>
    props.detail.agents.map((a: UsageAgentRow) => {
      const nullable = props.metric === "cost" ? a.cost : a.displayTokens;
      return {
        id: a.agentId ?? "__null__",
        label: props.agentName(a.agentId),
        barValue: nullable ?? 0,
        formatted: formatMetricValue(
          nullable,
          props.metric,
          locale(),
          a.unpriced,
        ),
        agentId: a.agentId,
        onPress: () => {
          props.onToggleAgent(a.agentId);
        },
      };
    });

  return (
    <View style={{ position: "relative", paddingTop: space[8] }}>
      {/* Pointer caret aligned to the clicked column/day */}
      <View
        accessibilityElementsHidden
        style={{
          position: "absolute",
          pointerEvents: "none",
          top: space[2],
          left: `${clampedCaretPct()}%`,
          width: caretSize,
          height: caretSize,
          marginLeft: -caretSize / 2,
          borderRadius: space[2],
          borderTopWidth: border.hair,
          borderLeftWidth: border.hair,
          borderColor: c().border,
          backgroundColor: c().surface,
          transform: [{ rotate: "45deg" }],
        }}
      />
      <View
        accessibilityLabel={uiText("usageDayDetailTitle")}
        style={{
          borderWidth: border.hair,
          borderColor: c().border,
          borderRadius: radius.lg,
          backgroundColor: c().surface,
          padding: space[16],
          gap: space[16],
        }}
      >
        <View
          style={{
            ...row,
            justifyContent: "space-between",
            alignItems: "center",
            gap: space[8],
          }}
        >
          <Label variant="caption" mono tone="muted">
            {`${props.detail.day} · ${weekdayLabel(props.detail.weekday)}`}
          </Label>
          <Button
            icon="close"
            iconOnly
            tone="ghost"
            size={control.sm}
            label={uiText("usageDayDetailClose")}
            onPress={props.onClose}
          />
        </View>

        <View
          style={{
            flexDirection: wide() ? "row" : "column",
            gap: space[20],
            alignItems: "stretch",
          }}
        >
          {/* Left summary column */}
          <View
            style={{
              width: wide() ? detailSummaryWidth : undefined,
              flexShrink: 0,
              gap: space[8],
            }}
          >
            <View style={{ ...row, alignItems: "baseline", gap: space[8] }}>
              <Label variant="title" mono weight={weight.strong}>
                {headlineValue()}
              </Label>
              <Label variant="caption" tone="muted">
                {props.metric === "cost"
                  ? uiText("usageCostMetric")
                  : uiText("usageTokensMetric")}
              </Label>
            </View>
            <Label variant="caption" mono tone="muted">
              {secondaryLine()}
            </Label>

            <If when={mix().length > 0}>
              <View style={{ gap: space[8], marginTop: space[4] }}>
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
                  <Each of={mix()} key={(s) => s.id}>
                    {(seg) => (
                      <View
                        style={{
                          height: "100%",
                          flex: Math.max(0.02, seg().share),
                          backgroundColor: seg().color,
                        }}
                      />
                    )}
                  </Each>
                </View>
                <View style={{ gap: space[4] }}>
                  <Each of={mix()} key={(s) => s.id}>
                    {(seg) => (
                      <View style={{ ...row, gap: space[8] }}>
                        <View
                          style={{
                            width: swatchDotSize,
                            height: swatchDotSize,
                            borderRadius: radius.pill,
                            backgroundColor: seg().color,
                            flexShrink: 0,
                          }}
                        />
                        <Label
                          variant="caption"
                          tone="muted"
                          lines={1}
                          style={grow}
                        >
                          {seg().label}
                        </Label>
                        <Label variant="caption" mono tone="mutedInk">
                          {tokens(seg().value)}
                        </Label>
                      </View>
                    )}
                  </Each>
                </View>
              </View>
            </If>
          </View>

          {/* Right two-column RankedBars: By model & By agent */}
          <If
            when={
              hasUsage() && (modelRows().length > 0 || agentRows().length > 0)
            }
          >
            <View
              style={{
                flex: 1,
                minWidth: 0,
                flexDirection: twoCols() ? "row" : "column",
                gap: space[16],
              }}
            >
              <View style={{ flex: 1, minWidth: 0, gap: space[8] }}>
                <Caption text={uiText("usageByModel")} />
                <RankedBars rows={modelRows()} metric={props.metric} />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: space[8] }}>
                <Caption text={uiText("usageByAgent")} />
                <RankedBars rows={agentRows()} metric={props.metric} />
              </View>
            </View>
          </If>
        </View>
      </View>
    </View>
  );
}

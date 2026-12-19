import type {
  ConversationMemberUsage,
  ConversationUsage,
} from "@eta/client-contracts";
import { View } from "nsh";
import { colors, Icon, Label, row } from "../../components";
import { hint } from "../../components/controls";
import { touchSlop } from "../../components/menu";
import { control, icon, space, weight } from "../../components/tokens";
import { corner, Skin } from "../../components/window-style";
import { formatLocale, uiText } from "../../i18n";
import { createPressable } from "../../ui/behaviors";
import { Meter } from "../../ui/meter";
import { ProgressRing } from "../../ui/progress-ring";
import {
  exactTokens,
  formatCost,
  formatHitRateValue,
  formatUsd,
  hitRateValue,
  tokens,
} from "../../usage";
import { ContextTray } from "./context-tray";
import type { SessionDetails } from "./session-details";

type ScopedUsage = ConversationMemberUsage | ConversationUsage;

function usageFacts(u: ScopedUsage) {
  const locale = formatLocale();
  const lines: string[] = [];
  if (u.cost !== null && u.cost > 0) {
    lines.push(
      `${uiText("usageCost")}: ${formatCost(u.cost, u.unpriced, locale)}`,
    );
  }
  const hit = hitRateValue(u.cacheReportedRead, u.cacheReportedPrompt);
  if (hit !== null) {
    lines.push(`${uiText("usageCacheHitRate")}: ${formatHitRateValue(hit)}`);
  }
  if (u.cacheSavings !== undefined && u.cacheSavings > 0) {
    lines.push(
      `${uiText("usageCacheSavings")}: ${formatUsd(u.cacheSavings, { locale })}`,
    );
  }
  if (u.unpriced > 0) {
    lines.push(uiText("usageUnpricedCount", { count: String(u.unpriced) }));
  }
  return lines;
}

function usageBreakdownTooltip(u: ScopedUsage) {
  const locale = formatLocale();
  return [
    uiText("usageBreakdown", {
      input: exactTokens(u.input, locale),
      output: exactTokens(u.output, locale),
      cache: exactTokens(u.cacheRead + u.cacheWrite, locale),
    }),
    ...usageFacts(u),
  ].join("\n");
}

function contextMetricTone(fraction: number): "muted" | "warning" | "red" {
  if (fraction >= 0.9) return "red";
  if (fraction >= 0.7) return "warning";
  return "muted";
}

export function TokenMeter(props: {
  details: SessionDetails;
  active: boolean;
  narrow: boolean;
  onToggle: () => void;
}) {
  const c = colors();
  const skin = Skin();
  const { context, usage } = props.details;
  const usageSummary = () => {
    const u = usage();
    if (!u) return "";
    const parts = [uiText("usageTok", { count: tokens(u.total) })];
    if (!props.narrow) {
      if (u.cost !== null && u.cost > 0) {
        parts.push(formatCost(u.cost, u.unpriced, formatLocale()));
      }
      const hit = hitRateValue(u.cacheReportedRead, u.cacheReportedPrompt);
      if (hit !== null) {
        parts.push(
          uiText("composerCacheHitCompact", { rate: formatHitRateValue(hit) }),
        );
      }
    }
    return parts.join(" · ");
  };

  const label = () =>
    [usageSummary(), contextLabel()].filter(Boolean).join(" · ");
  const contextLabel = () => {
    const reading = context();
    return reading ? uiText("contextRing", { detail: reading.detail }) : "";
  };
  const tooltip = () => {
    const u = usage();
    return [contextLabel(), u ? usageBreakdownTooltip(u) : ""]
      .filter(Boolean)
      .join("\n");
  };
  const press = createPressable({
    expanded: () => props.active,
    onPress: props.onToggle,
  });
  return (
    <View
      role="button"
      accessibilityLabel={label()}
      accessibilityState={press.accessibilityState()}
      focusVisibleStyle={press.focusVisibleStyle()}
      hoverStyle={press.hoverStyle()}
      onPress={press.press}
      testID="composer-token-meter"
      hitSlop={touchSlop(control.sm)}
      tooltip={hint(tooltip(), c)}
      style={{
        ...row,
        minWidth: 0,
        flexShrink: 1,
        paddingHorizontal: space[8],
        height: control.sm,
        gap: space[8],
        cursor: "pointer",
        borderRadius: corner(skin(), "md"),
        backgroundColor: props.active ? c().selected : undefined,
      }}
    >
      <If when={usage()}>
        {() => (
          <View
            testID="composer-metric-usage"
            style={{ ...row, gap: space[4], flexShrink: 1, minWidth: 0 }}
          >
            <Icon name="database" size={icon.sm} tone="muted" />
            <Label
              variant="caption"
              tone="muted"
              lines={1}
              style={{ flexShrink: 1, minWidth: 0 }}
            >
              {usageSummary()}
            </Label>
          </View>
        )}
      </If>
      <If when={context()}>
        {(current) => (
          <View
            testID="composer-metric-context"
            style={{ ...row, gap: space[4], flexShrink: 0 }}
          >
            <ProgressRing
              value={Math.round(current().fraction * 100)}
              size="xs"
              tone="usage"
            />
            <Label
              variant="caption"
              tone={contextMetricTone(current().fraction)}
              mono
            >
              {current().shortLabel}
            </Label>
          </View>
        )}
      </If>
    </View>
  );
}

/** The context window is a snapshot. Cumulative spend has a different denominator. */
export function TokenBreakdown(props: { details: SessionDetails }) {
  return (
    <ContextTray session={props.details.session()}>
      <View style={{ gap: space[12] }}>
        <If when={props.details.context()}>
          {(current) => (
            <View style={{ gap: space[4] }}>
              <View
                style={{
                  ...row,
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  columnGap: space[8],
                }}
              >
                <Label variant="small">{uiText("usageContextLabel")}</Label>
                <Label variant="caption" tone="muted">
                  {current().detail}
                </Label>
              </View>
              <Meter
                linear
                value={current().fraction}
                max={1}
                tone={
                  current().fraction < 0.7
                    ? "ink"
                    : contextMetricTone(current().fraction)
                }
              />
            </View>
          )}
        </If>
        <If when={props.details.usage()}>
          {(u) => (
            <View style={{ gap: space[4] }}>
              <View
                style={{
                  ...row,
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  columnGap: space[8],
                }}
              >
                <Label variant="small">{uiText("usageSpendLabel")}</Label>
                <Label variant="small" weight={weight.medium}>
                  {uiText("usageExact", {
                    count: exactTokens(u().total, formatLocale()),
                  })}
                </Label>
              </View>
              <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
                <UsageValue label={uiText("usageInput")} count={u().input} />
                <UsageValue label={uiText("usageOutput")} count={u().output} />
                <UsageValue
                  label={uiText("usageCache")}
                  count={u().cacheRead + u().cacheWrite}
                />
              </View>
              <View style={{ ...row, flexWrap: "wrap", columnGap: space[16] }}>
                <Each of={usageFacts(u())} key="index">
                  {(fact) => (
                    <Label variant="caption" tone="muted">
                      {fact()}
                    </Label>
                  )}
                </Each>
              </View>
            </View>
          )}
        </If>
      </View>
    </ContextTray>
  );
}

function UsageValue(props: { label: string; count: number }) {
  return (
    <View style={{ flexGrow: 1, gap: space[2] }}>
      <Label variant="caption" tone="muted">
        {props.label}
      </Label>
      <Label variant="small" weight={weight.medium}>
        {exactTokens(props.count, formatLocale())}
      </Label>
    </View>
  );
}

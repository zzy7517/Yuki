import type { EditorHandle } from "../../components/editor/plugin";
import {
  colors,
  Icon,
  Label,
  row,
  control,
  icon,
  radius,
  space,
  weight,
  Meter,
  ProgressRing,
} from "../../ui";
import type {
  ConversationMemberUsage,
  ConversationUsage,
} from "@yuki/client-contracts";
import { View, type JSX } from "nsh";

import { canHover, touchSlop } from "../../ui/pointer";

import { formatLocale, uiText } from "../../i18n";
import { createPressable } from "../../ui/behaviors";

import {
  compactTokens,
  formatCompactCost,
  formatCompactUsd,
  formatHitRateValue,
  hitRateValue,
} from "../../usage";
import { ContextTray } from "./context-tray";
import type { SessionDetails } from "./session-details";

type ScopedUsage = ConversationMemberUsage | ConversationUsage;

function usageFacts(u: ScopedUsage): string[] {
  const locale = formatLocale();
  const lines: string[] = [];
  if (u.cost !== null && u.cost > 0) {
    lines.push(
      `${uiText("usageCost")}: ${formatCompactCost(u.cost, u.unpriced, locale)}`,
    );
  }
  const hit = hitRateValue(u.cacheReportedRead, u.cacheReportedPrompt);
  if (hit !== null) {
    lines.push(`${uiText("usageCacheHitRate")}: ${formatHitRateValue(hit)}`);
  }
  if (u.cacheSavings !== undefined && u.cacheSavings > 0) {
    lines.push(
      `${uiText("usageCacheSavings")}: ${formatCompactUsd(u.cacheSavings, { locale })}`,
    );
  }
  if (u.unpriced > 0) {
    lines.push(uiText("usageUnpricedCount", { count: String(u.unpriced) }));
  }
  return lines;
}

function contextMetricTone(fraction: number): "muted" | "warning" | "red" {
  if (fraction >= 0.9) {
    return "red";
  }
  if (fraction >= 0.7) {
    return "warning";
  }
  return "muted";
}

export function TokenMeter(props: {
  details: SessionDetails;
  editor?: EditorHandle;
  active: boolean;
  narrow: boolean;
  onToggle: () => void;
}): JSX.Element {
  const c = colors();
  const { context, usage } = props.details;
  const usageSummary = (): string => {
    const u = usage();
    if (!u) {
      return "";
    }
    const parts = [uiText("usageTok", { count: compactTokens(u.total) })];
    if (!props.narrow) {
      if (u.cost !== null && u.cost > 0) {
        parts.push(formatCompactCost(u.cost, u.unpriced, formatLocale()));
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

  const label = (): string =>
    [usageSummary(), contextLabel()].filter(Boolean).join(" · ");
  const contextLabel = (): string => {
    const reading = context();
    return reading ? uiText("contextRing", { detail: reading.detail }) : "";
  };
  let restoreFocus = false;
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
      onPressDown={() => {
        restoreFocus = props.editor?.focused() ?? false;
      }}
      onPress={(event) => {
        // Keyboard and assistive activations have no pointer clicks.
        if (!canHover || event.clickCount === 0) {
          press.press();
        } else if (restoreFocus) {
          props.editor?.focus();
        }
      }}
      testID="composer-token-meter"
      hitSlop={touchSlop(control.sm)}
      style={{
        ...row,
        minWidth: 0,
        flexShrink: 1,
        paddingHorizontal: space[8],
        height: control.sm,
        gap: space[8],
        cursor: "pointer",
        borderRadius: radius.md,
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
            style={{ ...row, flexShrink: 0 }}
          >
            <ProgressRing
              value={Math.round(current().fraction * 100)}
              size="xs"
              tone="usage"
              label={contextLabel()}
              tooltip={contextLabel()}
            />
          </View>
        )}
      </If>
    </View>
  );
}

/** The context window is a snapshot. Cumulative spend has a different denominator. */
export function TokenBreakdown(props: {
  details: SessionDetails;
}): JSX.Element {
  const content = (): JSX.Element => (
    <View style={{ gap: space[12] }}>
      <If
        when={props.details.showContext() ? props.details.context() : undefined}
      >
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
                  count: compactTokens(u().total),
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
  );
  return (
    <If when={props.details.showContext()} else={content()}>
      <ContextTray
        session={props.details.session()}
        agentId={props.details.agentId()}
      >
        {content()}
      </ContextTray>
    </If>
  );
}

function UsageValue(props: { label: string; count: number }): JSX.Element {
  return (
    <View style={{ flexGrow: 1, gap: space[2] }}>
      <Label variant="caption" tone="muted">
        {props.label}
      </Label>
      <Label variant="small" weight={weight.medium}>
        {compactTokens(props.count)}
      </Label>
    </View>
  );
}

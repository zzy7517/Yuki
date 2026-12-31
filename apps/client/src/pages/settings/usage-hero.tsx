/**
 * Two-column Hero KPI cards for Settings › Usage (Tokens + Estimated Cost).
 *
 * Inspired by Lody's watermarked stat tiles, built natively with nsh + Tone UI tokens:
 * - Fixed minimum value height prevents layout jumps between loading ("—") and resolved states.
 * - `AnimatedMetricText` smoothly glides numeric updates on the nsh engine (`createMotion`),
 *   keeping a single crisp monospace `<Label>` with zero timers and honoring `reduceMotion()`.
 * - Subtle bottom-right watermark glyphs derive purely from theme tokens (no hardcoded colors).
 */
import {
  colors,
  Label,
  row,
  motion,
  border,
  radius,
  space,
  weight,
} from "../../ui";
import type { UsageSummaryMetrics } from "../../usage/model";
import {
  cleanup,
  colorScheme,
  createMotion,
  effect,
  Image,
  reduceMotion,
  View,
  type JSX,
} from "nsh";

import { iconPaths } from "../../ui/icons";

import { formatLocale, uiText } from "../../i18n";
import { HintBox } from "../../ui/hint-box";
import {
  exactTokens,
  formatCost,
  formatDelta,
  formatHitRateValue,
  formatUsd,
  tokens,
  type UsageDashboard,
} from "../../usage";

const heroValueHeight = 48;
const heroValueCompactHeight = 32;
const watermarkSize = 144;
const watermarkCompactSize = 96;
const watermarkOffset = 28;
const heroCompactBreakpoint = 520;

/**
 * Large tabular hero figure with a smooth engine-driven counter glide on value changes.
 * Renders a single `<Label>` (no timers, no split-digit layout shift) and respects `reduceMotion()`.
 */
function AnimatedMetricText(props: {
  text: string;
  compact?: boolean;
}): JSX.Element {
  const anim = createMotion();
  const variant = (): "title" | "display" =>
    props.compact === true ? "title" : "display";
  let previous: string | undefined;

  effect(() => {
    const next = props.text;
    if (previous === undefined) {
      previous = next;
      return;
    }
    if (next === previous) {
      return;
    }
    previous = next;
    if (reduceMotion()) {
      return;
    }
    void anim.play({
      keyframes: {
        opacity: [0.45, 1],
        translateY: [space[4], 0],
      },
      duration: motion.counter.period,
      easing: motion.open,
    });
  });

  cleanup(() => {
    anim.stop();
  });

  return (
    <View
      style={{
        minHeight:
          props.compact === true ? heroValueCompactHeight : heroValueHeight,
        justifyContent: "center",
        opacity: anim.opacity,
        transform: [{ translateY: anim.translateY }],
      }}
    >
      <Label
        variant={variant()}
        mono
        tracking={props.compact === true ? undefined : "tight"}
        weight={weight.medium}
        lines={1}
      >
        {props.text}
      </Label>
    </View>
  );
}

function WatermarkGlyph(props: {
  icon: "coins" | "currencyDollar";
  rotate?: number | undefined;
  compact?: boolean;
}): JSX.Element {
  const c = colors();
  const size = (): 96 | 144 =>
    props.compact === true ? watermarkCompactSize : watermarkSize;
  const src = (): string => {
    const fillOpacity = colorScheme() === "dark" ? "0.05" : "0.06";
    const transform =
      props.rotate !== undefined
        ? ` transform="rotate(${props.rotate} 128 128)"`
        : "";
    return `data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><path fill="${c().muted}" fill-opacity="${fillOpacity}"${transform} d="${iconPaths[props.icon]}"/></svg>`,
    )}`;
  };
  return (
    <View
      accessibilityElementsHidden
      style={{
        position: "absolute",
        pointerEvents: "none",
        right: -watermarkOffset,
        bottom: -watermarkOffset,
        width: size(),
        height: size(),
      }}
    >
      <Image
        src={src()}
        fadeDuration={0}
        style={{ width: size(), height: size() }}
      />
    </View>
  );
}

function HeroTile(props: {
  label: string;
  value: string;
  sub: string;
  delta?: string | undefined;
  watermark: "coins" | "currencyDollar";
  watermarkRotate?: number | undefined;
  compact?: boolean;
  hint?: string[] | undefined;
}): JSX.Element {
  const c = colors();
  return (
    <View
      tooltip={props.hint ? <HintBox lines={props.hint} /> : undefined}
      style={{
        flex: 1,
        minWidth: 0,
        position: "relative",
        overflow: "hidden",
        borderWidth: border.hair,
        borderColor: c().border,
        borderRadius: radius.lg,
        backgroundColor: c().surface,
        padding: props.compact === true ? space[12] : space[16],
        gap: space[8],
      }}
    >
      <WatermarkGlyph
        icon={props.watermark}
        rotate={props.watermarkRotate}
        compact={props.compact}
      />
      <View
        style={{
          ...row,
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: space[4],
        }}
      >
        <Label variant="small" tone="muted" lines={1}>
          {props.label}
        </Label>
        <If when={props.delta}>
          {(delta) => (
            <Label variant="caption" mono tone="mutedInk" lines={1}>
              {delta()}
            </Label>
          )}
        </If>
      </View>
      <AnimatedMetricText text={props.value} compact={props.compact} />
      <Label
        variant="caption"
        tone="muted"
        lines={props.compact === true ? 2 : 1}
      >
        {props.sub}
      </Label>
    </View>
  );
}

export function UsageHeroCards(props: {
  dashboard: UsageDashboard;
  width: number;
}): JSX.Element {
  const locale = () => formatLocale();
  const compact = (): boolean =>
    props.width > 0 && props.width < heroCompactBreakpoint;

  const deltaLabel = (change: number | null): string | undefined => {
    if (change === null) {
      return undefined;
    }
    const cmp = props.dashboard.comparison;
    const suffix =
      cmp.baseDay !== null
        ? uiText("usageDayDelta", { day: cmp.baseDay.slice(5) })
        : uiText("usagePeriodDelta", { days: String(cmp.comparedDays) });
    return `${formatDelta(change)} ${suffix}`;
  };

  const summary = (): UsageSummaryMetrics => props.dashboard.summary;

  const tokenValue = (): string =>
    summary().noData ? "—" : tokens(summary().displayTokens);

  const tokenSub = (): string => {
    const s = summary();
    if (s.noData) {
      return uiText("usageEmpty");
    }
    const parts = [
      uiText("usageRequests", { count: s.requests }),
      ...(s.failed > 0
        ? [uiText("usageFailedCount", { count: s.failed })]
        : []),
      ...(s.hitRate !== null
        ? [
            uiText("usageCacheHitShort", {
              rate: formatHitRateValue(s.hitRate),
            }),
          ]
        : []),
    ];
    return parts.join(" · ");
  };

  const tokenHint = (): string[] | undefined => {
    const s = summary();
    if (s.requests <= 0) {
      return undefined;
    }
    return [
      uiText("usageExact", {
        count: exactTokens(s.displayTokens, locale()),
      }),
      uiText("usageBreakdown", {
        input: exactTokens(s.input, locale()),
        output: exactTokens(s.output, locale()),
        cache: exactTokens(s.cacheRead + s.cacheWrite, locale()),
      }),
    ];
  };

  const costValue = (): string => {
    const s = summary();
    return s.noData ? "—" : formatCost(s.cost, s.unpriced, locale());
  };

  const costSub = (): string => {
    const s = summary();
    const parts: string[] = [];
    if (s.unpriced > 0) {
      parts.push(uiText("usageUnpricedCount", { count: String(s.unpriced) }));
    } else if (s.providerCost > 0) {
      parts.push(
        `${uiText("usageProviderCostLabel")} ${formatUsd(s.providerCost, { locale: locale() })}`,
      );
    } else if (s.cost === null) {
      parts.push(uiText("usageNoDataShort"));
    } else {
      parts.push(uiText("usageCatalogCostLabel"));
    }
    if (s.cacheSavings !== null && s.cacheSavings > 0) {
      parts.push(
        `${uiText("usageCacheSavings")} ${formatUsd(s.cacheSavings, { locale: locale() })}`,
      );
    }
    return parts.join(" · ");
  };

  const costHint = (): string[] | undefined => {
    const s = summary();
    const lines: string[] = [];
    if (s.unpriced > 0) {
      lines.push(
        uiText("usagePartialCostNote", {
          count: String(s.unpriced),
          tokens: tokens(s.unpricedTokens),
        }),
      );
    }
    if (s.cacheSavings !== null && s.cacheSavings > 0) {
      lines.push(uiText("usageCacheSavingsHint"));
    }
    return lines.length > 0 ? lines : undefined;
  };

  return (
    <View
      style={{
        flexDirection: "row",
        gap: compact() ? space[8] : space[12],
        alignItems: "stretch",
      }}
    >
      <HeroTile
        label={uiText("usageTokensMetric")}
        value={tokenValue()}
        sub={tokenSub()}
        delta={deltaLabel(props.dashboard.comparison.tokenChange)}
        watermark="coins"
        compact={compact()}
        hint={tokenHint()}
      />
      <HeroTile
        label={uiText("usageCost")}
        value={costValue()}
        sub={costSub()}
        delta={deltaLabel(props.dashboard.comparison.costChange)}
        watermark="currencyDollar"
        watermarkRotate={-20}
        compact={compact()}
        hint={costHint()}
      />
    </View>
  );
}

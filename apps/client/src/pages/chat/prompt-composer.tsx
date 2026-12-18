import type {
  ConversationMemberUsage,
  ConversationUsage,
  GenerationRate,
  NativeChildView,
  StoredTask,
} from "@eta/client-contracts";
import { MAX_ATTACHMENTS } from "@eta/client-contracts";
import { type JSX, View } from "nsh";
import { Button, colors, Icon, Label, row } from "../../components";
import { useContextUsage } from "../../components/context-ring";
import { hint } from "../../components/controls";
import { mix } from "../../components/palettes";
import { RollingNumber } from "../../components/rolling-number";
import { control, icon, radius, space, weight } from "../../components/tokens";
import { corner, Skin } from "../../components/window-style";
import { formatLocale, uiText } from "../../i18n";
import { followSession, useHost } from "../../services/host";
import { ProgressRing } from "../../ui/progress-ring";
import {
  exactTokens,
  formatCost,
  formatHitRateValue,
  formatUsd,
  hitRateValue,
  tokens,
} from "../../usage";
import {
  ComposerSessionPills,
  type SessionDetailKind,
} from "./composer-session-details";
import type { Goal } from "./native-goal";

/** Individual files keep their retry and remove controls in the editor. */
export function AttachmentSummary(props: {
  state: { files: number; uploading: number; failed: number };
}) {
  return (
    <If when={props.state.files > 0}>
      <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
        <Label variant="caption" tone="muted">
          {uiText("composerFiles", {
            count: props.state.files,
            limit: MAX_ATTACHMENTS,
          })}
        </Label>
        <If when={props.state.uploading > 0}>
          <Label variant="caption" tone="mutedInk">
            {uiText("composerUploading", { count: props.state.uploading })}
          </Label>
        </If>
        <If when={props.state.failed > 0}>
          <View role="alert" style={{ flexShrink: 1 }}>
            <Label variant="caption" tone="red">
              {uiText("composerFailed", { count: props.state.failed })}
            </Label>
          </View>
        </If>
      </View>
    </If>
  );
}

/**
 * Unified composer action bar adapted from Tone UI `TonePromptComposer`
 * (`/r/tone/api/prompt-composer.md`). Left side hosts frequent input controls
 * (+ attach/more, @ mention, agent picker, send mode); right side hosts the
 * primary circular Send / Stop button.
 */
export function PromptComposerActions(props: {
  phone: boolean;
  height: number;
  separate: boolean;
  blocked: boolean;
  /** Still allow @ and editing while the project or addressee prevents sending. */
  routingBlocked: boolean;
  composing: boolean;
  writing: boolean;
  blank: boolean;
  canMention: boolean;
  canAttach: boolean;
  onMention: () => void;
  onAttach: () => void;
  uploading: number;
  failed: number;
  disabled: boolean;
  onSend: () => void;
  onStop?: () => void;
  children?: JSX.Element;
}) {
  const c = colors();
  const skin = Skin();
  const controlSize = () =>
    props.phone ? control.lg : props.separate ? control.sm : control.md;
  const sendSize = () => (props.separate ? control.sm : control.lg);
  const pillStyle = () =>
    props.separate ? undefined : { borderRadius: corner(skin(), "pill") };
  // Running with nothing drafted: the primary button stops the reply directly.
  // Running with a draft: Send stays primary (steer/queue) and a secondary Stop sits beside it.
  const primaryStop = () => props.writing && props.blank && !!props.onStop;
  const inlineStop = () => props.writing && !props.blank && !!props.onStop;
  return (
    <View
      testID="composer-actions"
      style={{
        ...row,
        height: props.height,
        backgroundColor: props.separate
          ? mix(c().input, c().canvas, 0.35)
          : undefined,
        paddingLeft: space[8],
        paddingRight: space[8],
        paddingBottom: props.separate ? 0 : space[4],
        gap: space[4],
      }}
    >
      <View
        style={{
          ...row,
          gap: space[4],
          minWidth: 0,
          flexShrink: 1,
        }}
      >
        <If when={props.canAttach}>
          <Button
            label={uiText("attachFiles")}
            tooltip={uiText("attachFiles")}
            tone="ghost"
            labelTone="muted"
            hoverTone="ink"
            size={controlSize()}
            icon={props.separate ? "clip" : "plus"}
            iconSize={props.separate ? icon.sm : icon.md}
            iconOnly
            disabled={props.blocked || props.composing}
            onPress={props.onAttach}
          />
        </If>
        <If when={props.canMention}>
          <Button
            label="@"
            accessibilityLabel={uiText("composerMention")}
            tooltip={uiText("composerMention")}
            tone="ghost"
            labelTone="muted"
            hoverTone="ink"
            size={controlSize()}
            disabled={props.blocked || props.composing}
            onPress={props.onMention}
          />
        </If>
        {props.children}
      </View>
      <View style={{ flex: 1, minWidth: space[4] }} />
      <View
        style={{
          ...row,
          gap: space[4],
          minWidth: 0,
          flexShrink: 1,
        }}
      >
        <If when={inlineStop()}>
          <Button
            label={uiText("composerStopReply")}
            tooltip={uiText("composerStopReplyShortcut")}
            icon="stop"
            iconOnly
            tone="plain"
            labelTone="mutedInk"
            hoverTone="ink"
            size={sendSize()}
            iconSize={icon.sm}
            style={pillStyle()}
            disabled={props.blocked || props.composing}
            onPress={() => props.onStop?.()}
          />
        </If>
        <If
          when={primaryStop()}
          else={
            <Button
              label={uiText("send")}
              tooltip={uiText("send")}
              icon={props.separate ? "send" : "arrowUp"}
              iconOnly
              size={sendSize()}
              iconSize={props.separate ? icon.sm : icon.md}
              labelWeight={weight.regular}
              style={props.separate ? undefined : { borderRadius: radius.pill }}
              tone={props.separate ? "plain" : "primary"}
              dimDisabled={
                props.separate ||
                props.routingBlocked ||
                props.uploading > 0 ||
                props.failed > 0 ||
                !!props.blocked
              }
              disabled={props.disabled || props.composing}
              onPress={props.onSend}
            />
          }
        >
          <Button
            label={uiText("composerStopReply")}
            tooltip={uiText("composerStopReplyShortcut")}
            icon="stop"
            iconOnly
            size={sendSize()}
            iconSize={icon.sm}
            style={pillStyle()}
            tone={props.separate ? "plain" : "primary"}
            disabled={props.blocked || props.composing}
            onPress={() => props.onStop?.()}
          />
        </If>
      </View>
    </View>
  );
}

type ScopedUsage = Pick<
  ConversationUsage | ConversationMemberUsage,
  | "requests"
  | "input"
  | "output"
  | "cacheRead"
  | "cacheWrite"
  | "total"
  | "cost"
  | "unpriced"
  | "cacheReportedPrompt"
  | "cacheReportedRead"
  | "cacheSavings"
>;

function usageBreakdownTooltip(u: ScopedUsage): string {
  const locale = formatLocale();
  const lines = [
    uiText("usageBreakdown", {
      input: exactTokens(u.input, locale),
      output: exactTokens(u.output, locale),
      cache: exactTokens(u.cacheRead + u.cacheWrite, locale),
    }),
  ];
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
  return lines.join("\n");
}

function contextMetricTone(fraction: number): "muted" | "warning" | "red" {
  if (fraction >= 0.9) return "red";
  if (fraction >= 0.7) return "warning";
  return "muted";
}

/**
 * Compact secondary telemetry strip beneath the composer card.
 * Shows only the current active agent's available metrics (generation rate, tokens &
 * cache hit rate, context ring percentage) plus active session details (steps, subagents,
 * native goal) and folds secondary details on narrow widths without fabricating missing data.
 */
export function ComposerStatusBar(props: {
  conversationId: string;
  /** Current active agent in this conversation; usage is scoped strictly to it so switching agents starts fresh in chat while global usage keeps history. */
  agentId?: string | undefined;
  contextSessionId?: string | undefined;
  rateSessionId?: string | undefined;
  /** True while the active agent is generating. */
  writing?: boolean;
  narrow: boolean;
  expandedDetail?: SessionDetailKind | null;
  onToggleDetail?: (kind: SessionDetailKind) => void;
}) {
  const host = useHost();
  const c = colors();
  // Avoid issuing a second `sessions.resync` when rate and context share the same session.
  followSession(() =>
    props.rateSessionId && props.rateSessionId !== props.contextSessionId
      ? props.rateSessionId
      : undefined,
  );
  const context = useContextUsage(() => props.contextSessionId);

  const validContext = () => {
    const current = context();
    return current && current.shortLabel !== "N/A" ? current : undefined;
  };

  const validRate = () => {
    const id = props.rateSessionId;
    if (!id) return undefined;
    const current = host.section<GenerationRate | null>(
      `sessions.${id}`,
      "rate",
    );
    if (
      !current ||
      !Number.isFinite(current.tokensPerSec) ||
      current.tokensPerSec <= 0
    ) {
      return undefined;
    }
    return current;
  };

  const validUsage = (): ScopedUsage | undefined => {
    const current =
      host.section<ConversationUsage | null>(
        `conversations.${props.conversationId}`,
        "usage",
      ) ?? undefined;
    if (!current) return undefined;
    // Scope strictly to the active agent when per-member usage is present so switching
    // agents never carries the previous agent's usage forward in the chat bar.
    const scoped: ScopedUsage | undefined =
      props.agentId && current.members && current.members.length > 0
        ? current.members.find((m) => m.agentId === props.agentId)
        : current;
    if (!scoped || (scoped.total <= 0 && scoped.requests <= 0)) {
      return undefined;
    }
    return scoped;
  };

  const hasSessionDetails = () => {
    const sid = props.contextSessionId;
    if (!sid || !props.onToggleDetail) return false;
    const target = `sessions.${sid}`;
    const steps = host.list<StoredTask>(target, "tasks");
    const children =
      host.section<NativeChildView[]>(target, "nativeChildren") ?? [];
    const goal = host.section<Goal | null>(target, "nativeGoal");
    return steps.length > 0 || children.length > 0 || !!goal;
  };

  const usageSummary = (u: ScopedUsage) => {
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

  const visible = () =>
    Boolean(
      validRate() || validUsage() || validContext() || hasSessionDetails(),
    );
  const [rateBefore, rateAfter] = uiText("memberRate", {
    rate: "\u0000",
  }).split("\u0000");

  return (
    <If when={visible()}>
      <View
        testID="composer-status-bar"
        accessibilityLabel={uiText("composerStatusBarLabel")}
        style={{
          ...row,
          justifyContent: "center",
          flexWrap: "wrap",
          gap: props.narrow ? space[8] : space[12],
          paddingTop: space[2],
          paddingHorizontal: space[8],
          minWidth: 0,
        }}
      >
        <If when={validRate()}>
          {(current) => {
            const estimate = () => current().basis === "estimate";
            const value = () => Math.max(1, Math.round(current().tokensPerSec));
            return (
              <View
                testID="composer-metric-rate"
                role="text"
                accessible
                accessibilityLabel={uiText(
                  estimate() ? "memberRateAbout" : "memberRate",
                  { rate: String(value()) },
                )}
                tooltip={hint(
                  uiText(
                    estimate() ? "memberRateEstimate" : "memberRateMeasured",
                  ),
                  c,
                )}
                style={{ ...row, gap: space[4], flexShrink: 0 }}
              >
                <View
                  accessibilityElementsHidden
                  style={{ ...row, flexShrink: 0 }}
                >
                  <If when={estimate()}>
                    <Label variant="caption" tone="muted" mono>
                      ≈
                    </Label>
                  </If>
                  <If when={rateBefore}>
                    <Label variant="caption" tone="muted" mono>
                      {rateBefore}
                    </Label>
                  </If>
                  <RollingNumber
                    value={value()}
                    variant="caption"
                    tone="muted"
                  />
                  <Label variant="caption" tone="muted" mono>
                    {rateAfter}
                  </Label>
                </View>
              </View>
            );
          }}
        </If>
        <If when={validUsage()}>
          {(u) => (
            <View
              testID="composer-metric-usage"
              role="text"
              accessible
              accessibilityLabel={usageSummary(u())}
              tooltip={hint(usageBreakdownTooltip(u()), c)}
              style={{
                ...row,
                gap: space[4],
                flexShrink: 1,
                minWidth: 0,
              }}
            >
              <Icon name="database" size={icon.sm} tone="muted" />
              <Label
                variant="caption"
                tone="muted"
                lines={1}
                style={{ flexShrink: 1, minWidth: 0 }}
              >
                {usageSummary(u())}
              </Label>
            </View>
          )}
        </If>
        <If when={validContext()}>
          {(current) => {
            const label = () =>
              uiText("contextRing", { detail: current().detail });
            const pct = () => Math.round(current().fraction * 100);
            return (
              <View
                testID="composer-metric-context"
                role="text"
                accessible
                accessibilityLabel={label()}
                tooltip={hint(label(), c)}
                style={{ ...row, gap: space[4], flexShrink: 0 }}
              >
                <ProgressRing value={pct()} size="xs" tone="usage" />
                <Label
                  variant="caption"
                  tone={contextMetricTone(current().fraction)}
                  mono
                >
                  {current().shortLabel}
                </Label>
              </View>
            );
          }}
        </If>
        <If when={props.onToggleDetail}>
          {(toggle) => (
            <ComposerSessionPills
              sessionId={props.contextSessionId}
              active={props.expandedDetail ?? null}
              narrow={props.narrow}
              onToggle={toggle()}
            />
          )}
        </If>
      </View>
    </If>
  );
}

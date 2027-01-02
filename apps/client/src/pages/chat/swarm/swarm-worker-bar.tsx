import type {
  SwarmMemberView,
  SwarmSummaryMemberView,
  TaskTokenTotals,
} from "@yuki/client-contracts";
import { type JSX, View } from "nsh";
import { SwarmMemberDot } from "../../../components/swarm-dot";
import { formatLocale, uiText } from "../../../i18n";
import {
  type ConversationSwarmController,
  formatRuntimeModel,
} from "../../../services/swarms";
import {
  Badge,
  border,
  Button,
  colors,
  control,
  hint,
  Icon,
  icon,
  Label,
  row,
  space,
  weight,
} from "../../../ui";
import { HintBox } from "../../../ui/hint-box";
import {
  exactTokens,
  formatCost,
  formatHitRateValue,
  hitRateValue,
  tokens,
} from "../../../usage";
import { breakdown } from "../../tasks/usage";
import { tabularStyle } from "./swarm-shared";

function hasSwarmUsage(
  usage: TaskTokenTotals | null | undefined,
): usage is TaskTokenTotals {
  return (
    usage !== null &&
    usage !== undefined &&
    Number.isFinite(usage.total) &&
    usage.total > 0
  );
}

/** Compact single-line tokens and optional priced USD total (empty when usage has no tokens). */
export function formatSwarmUsageCompact(
  usage: TaskTokenTotals | null | undefined,
): string {
  if (!hasSwarmUsage(usage)) {
    return "";
  }
  const parts: string[] = [uiText("usageTok", { count: tokens(usage.total) })];
  const cost = usage.cost;
  if (
    cost !== null &&
    cost !== undefined &&
    Number.isFinite(cost) &&
    cost > 0
  ) {
    parts.push(formatCost(cost, usage.unpriced ?? 0, formatLocale()));
  }
  return parts.join(" · ");
}

function swarmUsageHintLines(usage: TaskTokenTotals): string[] {
  const locale = formatLocale();
  const headline: string[] = [
    uiText("usageExact", { count: exactTokens(usage.total, locale) }),
  ];
  if (
    usage.requests !== undefined &&
    Number.isFinite(usage.requests) &&
    usage.requests > 0
  ) {
    headline.push(uiText("usageRequests", { count: String(usage.requests) }));
  }
  const meta: string[] = [];
  const cost = usage.cost;
  const unpriced = usage.unpriced ?? 0;
  if (
    cost !== null &&
    cost !== undefined &&
    Number.isFinite(cost) &&
    cost > 0
  ) {
    meta.push(formatCost(cost, unpriced, locale));
  } else if (unpriced > 0) {
    meta.push(uiText("usageUnpricedCount", { count: String(unpriced) }));
  }
  const hit = hitRateValue(usage.cacheReportedRead, usage.cacheReportedPrompt);
  if (hit !== null) {
    meta.push(uiText("usageCacheHitShort", { rate: formatHitRateValue(hit) }));
  }
  return [
    headline.join(" · "),
    ...(meta.length > 0 ? [meta.join(" · ")] : []),
    breakdown(usage, true),
  ];
}

export interface SwarmUsageBadgeProps {
  usage: TaskTokenTotals | null | undefined;
  tone?: "muted" | "mutedInk";
  testID?: string;
}

/** Monochrome tabular tokens/cost badge with exact breakdown hover tooltip. */
export function SwarmUsageBadge(props: SwarmUsageBadgeProps): JSX.Element {
  const usage = (): TaskTokenTotals | undefined =>
    hasSwarmUsage(props.usage) ? props.usage : undefined;
  return (
    <If when={usage()}>
      {(current) => (
        <View
          testID={props.testID}
          tooltip={<HintBox lines={swarmUsageHintLines(current())} />}
          style={{ flexShrink: 0 }}
        >
          <Label
            variant="caption"
            tone={props.tone ?? "muted"}
            lines={1}
            style={tabularStyle}
          >
            {formatSwarmUsageCompact(current())}
          </Label>
        </View>
      )}
    </If>
  );
}

export interface SwarmWorkerBarProps {
  conversationId: string;
  memberName: string;
  fallbackDirectory?: string | undefined;
  phone: boolean;
  swarm: ConversationSwarmController;
  onBackToCoordinator: () => void;
}

/**
 * Context bar shown above a Task Swarm worker conversation tab: back-to-coordinator action,
 * live status dot, member name, runtime/model, git branch, workdir (falling back to the task
 * workspace for `inherit` workers), and killed badge.
 */
export function SwarmWorkerBar(props: SwarmWorkerBarProps): JSX.Element {
  const c = colors();
  const liveWorker = (): SwarmMemberView | undefined =>
    props.swarm
      .snapshot()
      ?.members.find(
        (member) => member.conversationId === props.conversationId,
      );
  const summaryWorker = (): SwarmSummaryMemberView | undefined =>
    props.swarm
      .summary()
      ?.members.find(
        (member) => member.conversationId === props.conversationId,
      );

  const memberName = (): string =>
    liveWorker()?.name ?? summaryWorker()?.name ?? props.memberName;
  const memberState = (): SwarmMemberView["state"] =>
    liveWorker()?.state ?? summaryWorker()?.state ?? "waiting";
  const memberDone = (): boolean =>
    liveWorker()?.done ?? summaryWorker()?.done ?? false;
  const runtimeText = (): string =>
    formatRuntimeModel(
      liveWorker()?.runtime ?? summaryWorker()?.runtime ?? "",
      liveWorker()?.model ?? summaryWorker()?.model,
    );
  const branch = (): string => (liveWorker()?.branch ?? "").trim();
  const workdir = (): string =>
    (liveWorker()?.workdir ?? props.fallbackDirectory ?? "").trim();

  return (
    <View
      testID="swarm-worker-bar"
      style={{
        ...row,
        alignItems: "center",
        gap: space[8],
        paddingHorizontal: space[12],
        paddingVertical: space[4],
        borderBottomWidth: border.hair,
        borderColor: c().border,
        backgroundColor: c().surface,
        flexShrink: 0,
      }}
    >
      <Button
        testID="swarm-worker-back"
        icon="back"
        iconSize={icon.sm}
        tone="ghost"
        labelTone="mutedInk"
        hoverTone="ink"
        size={props.phone ? control.touch : control.sm}
        labelVariant="caption"
        label={uiText("swarmBackToCoordinator")}
        onPress={() => {
          props.onBackToCoordinator();
        }}
      />
      <SwarmMemberDot state={memberState()} done={memberDone()} />
      <Label
        variant="small"
        weight={weight.strong}
        lines={1}
        style={{ flexShrink: 0 }}
      >
        {memberName()}
      </Label>
      <If when={runtimeText() !== ""}>
        <Label
          variant="caption"
          mono
          tone="muted"
          lines={1}
          style={{ flexShrink: 1, minWidth: 0 }}
        >
          {runtimeText()}
        </Label>
      </If>
      <If when={branch() !== ""}>
        <View
          testID="swarm-worker-branch"
          accessibilityLabel={uiText("swarmWorkerBranch", {
            branch: branch(),
          })}
          tooltip={hint(uiText("swarmWorkerBranch", { branch: branch() }), c)}
          style={{ ...row, gap: space[4], flexShrink: 1, minWidth: 0 }}
        >
          <Icon name="gitBranch" size={icon.sm} tone="muted" />
          <Label variant="caption" mono tone="muted" lines={1}>
            {branch()}
          </Label>
        </View>
      </If>
      <If when={!props.phone && workdir() !== ""}>
        <View
          testID="swarm-worker-workdir"
          tooltip={hint(workdir(), c)}
          style={{ flex: 1, minWidth: 0 }}
        >
          <Label variant="caption" mono tone="muted" lines={1}>
            {workdir()}
          </Label>
        </View>
      </If>
      <If when={props.phone || workdir() === ""}>
        <View style={{ flex: 1, minWidth: 0 }} />
      </If>
      <If when={!props.phone}>
        <SwarmUsageBadge
          testID="swarm-worker-usage"
          usage={liveWorker()?.usage}
        />
      </If>
      <If when={memberState() === "killed"}>
        <Badge
          testID="swarm-worker-killed"
          size="caption"
          tone="neutral"
          label={uiText("swarmStateKilled")}
        />
      </If>
    </View>
  );
}

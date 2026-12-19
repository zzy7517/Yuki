import type {
  BoardTaskView,
  TaskTokenTotals,
  TaskUsageBrief,
} from "@eta/client-contracts";
import type { TextStyle, ViewStyle } from "nsh";
import type { TextVariant } from "../../components";
import { signal, Storage, View } from "nsh";
import { colors, Label, row } from "../../components";
import { space, weight } from "../../components/tokens";
import { formatLocale, uiText } from "../../i18n";
import { followSession, useHost } from "../../services/host";
import {
  exactTokens,
  formatCost,
  formatHitRateValue,
  hitRateValue,
  tokens,
} from "../../usage";

import { HintBox } from "../../ui/hint-box";

// The formatters and HintBox live in `src/usage/` now (one contract for Settings, Tasks and Chat);
// they are re-exported here only for the task pages' existing import sites inside this directory.
export { exactTokens, tokens } from "../../usage";
export { HintBox } from "../../ui/hint-box";

/**
 * A task's token usage where tasks are listed (#669): the board's cards, the list's rows, the
 * chat's task cards and the panel's Tasks rows. One setting, off by default, shows it in all of
 * them.
 */

const shownKey = "eta.tasks.usage";
const shown = signal(false);
let loaded = false;
let touched = false;

function load(): void {
  if (loaded) {
    return;
  }
  loaded = true;
  void Storage.getItem(shownKey)
    .then((value) => {
      if (!touched) {
        shown.set(value === "true");
      }
    })
    .catch(() => {});
}

/** Whether cards and rows say what their tasks used. */
export function usageShown(): boolean {
  load();
  return shown();
}

export function setUsageShown(next: boolean): void {
  load();
  touched = true;
  shown.set(next);
  void Storage.setItem(shownKey, String(next)).catch(() => {});
}

export function runsText(count: number): string {
  return count === 1
    ? uiText("usageRun")
    : uiText("usageRuns", { count: String(count) });
}

/** "in 1.2M · out 98.1k · cache 1.1M", or the exact counts. */
export function breakdown(totals: TaskTokenTotals, exact = false): string {
  const locale = formatLocale();
  const say = (count: number): string =>
    exact ? exactTokens(count, locale) : tokens(count);
  if (exact) {
    return uiText("usageExactSplit", {
      input: say(totals.input),
      read: say(totals.cacheRead),
      write: say(totals.cacheWrite),
      output: say(totals.output),
    });
  }
  return uiText("usageBreakdown", {
    input: say(totals.input),
    output: say(totals.output),
    cache: say(totals.cacheRead + totals.cacheWrite),
  });
}

/**
 * What a card says for a task: its own runs, or for a parent (which does no work itself) its
 * subtasks' together. Undefined when none of them ran, or from a host that does not say.
 */
export function cardUsage(
  task: BoardTaskView,
): { brief: TaskUsageBrief; withSubtasks: boolean } | undefined {
  if (task.subtasks?.total && task.usageWithSubtasks) {
    return { brief: task.usageWithSubtasks, withSubtasks: true };
  }
  return task.usage ? { brief: task.usage, withSubtasks: false } : undefined;
}

/**
 * The live output rate of a session, read from its `metrics` the way the members' sidebar reads
 * it. Only eta's own loop measures one: on Claude Code, Codex or an ACP agent there is none, and
 * nothing is said. Undefined when there is no rate to say.
 */
export function useLiveRate(session: () => string | null | undefined) {
  const host = useHost();
  followSession(() => session() ?? undefined);
  return (): number | undefined => {
    const id = session();
    if (!id) {
      return undefined;
    }
    const rate = host.section<{ tokensPerSec?: number }>(
      `sessions.${id}`,
      "metrics",
    )?.tokensPerSec;
    if (!rate || !Number.isFinite(rate)) {
      return undefined;
    }
    return Math.round(rate * 10) / 10;
  };
}

/** "4 runs", or "4 runs · 1 without token data". */
function runsSummary(
  group: { runs: number; runsWithoutData: number },
  short = false,
): string {
  return group.runsWithoutData && group.runsWithoutData < group.runs
    ? uiText(short ? "usageRunsWithoutShort" : "usageRunsWithout", {
        runs: runsText(group.runs),
        count: group.runsWithoutData,
      })
    : runsText(group.runs);
}

/** The lines of a usage hover: exact total and runs, cost & cache hit, the split, the models. */
function usageHint(brief: TaskUsageBrief): string[] {
  if (!brief.tokens) {
    return [uiText("usageNoData"), runsText(brief.runs)];
  }
  const locale = formatLocale();
  const cost = brief.tokens.cost;
  const unpriced = brief.tokens.unpriced ?? 0;
  const hit = hitRateValue(
    brief.tokens.cacheReportedRead,
    brief.tokens.cacheReportedPrompt,
  );
  const meta: string[] = [];
  if (cost !== null && cost !== undefined && cost > 0) {
    meta.push(formatCost(cost, unpriced, locale));
  } else if (unpriced > 0) {
    meta.push(uiText("usageUnpricedCount", { count: String(unpriced) }));
  }
  if (hit !== null) {
    meta.push(uiText("usageCacheHitShort", { rate: formatHitRateValue(hit) }));
  }
  return [
    `${uiText("usageExact", { count: exactTokens(brief.tokens.total, locale) })} · ${runsSummary(brief)}`,
    ...(meta.length > 0 ? [meta.join(" · ")] : []),
    breakdown(brief.tokens, true),
    ...(brief.model
      ? [brief.models > 1 ? `${brief.model} +${brief.models - 1}` : brief.model]
      : []),
  ];
}

/** "2.4M tok · $0.42 · gpt-5.1-codex +1", "4.8M tok · with subtasks", or "No token data". */
export function usageText(
  usage: { brief: TaskUsageBrief; withSubtasks: boolean },
  options: { model?: boolean; short?: boolean } = {},
): string {
  const { brief, withSubtasks } = usage;
  if (!brief.tokens) {
    return uiText(options.short ? "usageNoDataShort" : "usageNoData");
  }
  const parts = [uiText("usageTok", { count: tokens(brief.tokens.total) })];
  const cost = brief.tokens.cost;
  if (cost !== null && cost !== undefined && cost > 0) {
    parts.push(formatCost(cost, brief.tokens.unpriced ?? 0, formatLocale()));
  }
  if (withSubtasks) {
    parts.push(uiText("usageWithSubtasks"));
  } else if (options.model && brief.model) {
    parts.push(
      brief.models > 1 ? `${brief.model} +${brief.models - 1}` : brief.model,
    );
  }
  return parts.join(" · ");
}

/**
 * A task's usage on one line: tokens (and the model, where there is room), then the live rate in
 * green while a run of eta's own loop is going. Nothing for a task that never ran, nor while the
 * setting is off (unless `always`).
 */
export function UsageLine(props: {
  task: BoardTaskView;
  /** Name the main model too: on desktop. */
  model?: boolean;
  /** Say the live rate while a run is going. */
  rate?: boolean;
  variant?: TextVariant;
  /** "No data" for "No token data", where the line is narrow. */
  short?: boolean;
  /** Ink numbers (the panel's and the chat card's), else muted. */
  tone?: "muted" | "mutedInk" | "ink";
  style?: ViewStyle;
  textStyle?: TextStyle;
}) {
  const usage = ():
    | { brief: TaskUsageBrief; withSubtasks: boolean }
    | undefined => (usageShown() ? cardUsage(props.task) : undefined);
  const rate = useLiveRate(() =>
    props.rate && usage() && !usage()!.withSubtasks
      ? usage()!.brief.liveSessionId
      : undefined,
  );
  return (
    <If when={usage()}>
      {(current) => (
        <View
          tooltip={<HintBox lines={usageHint(current().brief)} />}
          style={{ ...row, gap: space[4], minWidth: 0, ...props.style }}
        >
          <Label
            variant={props.variant ?? "small"}
            tone={current().brief.tokens ? (props.tone ?? "muted") : "faint"}
            lines={1}
            style={{ flexShrink: 1, minWidth: 0, ...props.textStyle }}
          >
            {usageText(current(), { model: props.model, short: props.short })}
          </Label>
          <If when={rate()}>
            {(value) => (
              <Label
                variant={props.variant ?? "small"}
                tone="green"
                style={{ flexShrink: 0 }}
              >
                {uiText("usageRate", { rate: value().toFixed(1) })}
              </Label>
            )}
          </If>
        </View>
      )}
    </If>
  );
}

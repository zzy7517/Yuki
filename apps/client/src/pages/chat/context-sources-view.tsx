import {
  Button,
  Caption,
  colors,
  Label,
  row,
  Selectable,
  StatusDot,
  control,
  radius,
  space,
  weight,
  Disclosure,
  Separator,
  Segmented,
} from "../../ui";
import type {
  HostContextSourceDetail,
  HostContextSourceItem,
  HostContextSourceKind,
  RuntimeBreakdownStatus,
  SessionHostContextSources,
  SessionRuntimeBreakdownMeta,
} from "@yuki/client-contracts";
import { computed, Scroll, signal, View, type JSX } from "nsh";

export interface ContextItem {
  readonly name: string;
  readonly tokens: number;
}

export interface ContextCategory {
  readonly name: string;
  readonly tokens: number;
  readonly kind: "used" | "deferred" | "reserved" | "free" | "unknown";
  readonly items?: readonly ContextItem[];
}

export interface ContextBreakdown {
  readonly tokens: number;
  readonly contextWindow: number;
  readonly categories: readonly ContextCategory[];
}

import { touchScreen } from "../../ui/pointer";

import { formatLocale, uiText } from "../../i18n";
import { relativeTime } from "../../services/host";
import { runtimeName } from "../../services/machine-refusal";

import { exactTokens } from "../../usage";

const categories = {
  used: "contextUsed",
  deferred: "contextDeferred",
  reserved: "contextReserved",
  free: "contextFree",
  unknown: "contextUnknown",
} as const;
type Filter = keyof typeof categories | "all";
const accents = ["ink", "blue", "green", "warning", "muted"] as const;

const sourceKindKeys: Record<
  HostContextSourceKind,
  Parameters<typeof uiText>[0]
> = {
  instructions: "contextSourceInstructions",
  rust_acceleration: "contextSourceRustAcceleration",
  mcp_servers: "contextSourceMcpServers",
  additional_directories: "contextSourceAdditionalDirs",
  disallowed_tools: "contextSourceDisallowedTools",
  memory: "contextSourceMemory",
  leader_overview: "contextSourceLeaderOverview",
  shared_reports: "contextSourceSharedReports",
  briefing: "contextSourceBriefing",
  attachments: "contextSourceAttachments",
};

const modeKeys: Record<string, Parameters<typeof uiText>[0]> = {
  appendSystemPrompt: "contextModeAppendSystemPrompt",
  firstTurn: "contextModeFirstTurn",
  keptOnResume: "contextModeKeptOnResume",
  transfer: "contextModeTransfer",
  briefing: "contextModeBriefing",
  task_briefing: "contextModeTaskBriefing",
  review_prompt: "contextModeReviewPrompt",
  slash: "contextModeSlash",
  leader: "contextModeLeader",
  bug_review: "contextModeBugReview",
};

const runtimeStatuses = new Set<RuntimeBreakdownStatus>([
  "live",
  "cached",
  "available",
  "dormant",
  "unsupported",
  "failed",
]);

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isItem(entry: unknown): entry is ContextItem {
  return (
    isObject(entry) && typeof entry.name === "string" && count(entry.tokens)
  );
}

function isCategory(entry: unknown): entry is ContextCategory {
  if (!isObject(entry)) {
    return false;
  }
  const { name, tokens, kind, items } = entry;
  return (
    typeof name === "string" &&
    count(tokens) &&
    typeof kind === "string" &&
    Object.hasOwn(categories, kind) &&
    (items === undefined || (Array.isArray(items) && items.every(isItem)))
  );
}

export function isContextBreakdownReport(
  value: unknown,
): value is ContextBreakdown {
  return (
    isObject(value) &&
    count(value.tokens) &&
    count(value.contextWindow) &&
    value.contextWindow > 0 &&
    Array.isArray(value.categories) &&
    value.categories.every(isCategory)
  );
}

function isHostDetail(entry: unknown): entry is HostContextSourceDetail {
  return (
    isObject(entry) &&
    typeof entry.name === "string" &&
    (entry.chars === undefined || count(entry.chars)) &&
    (entry.meta === undefined || typeof entry.meta === "string")
  );
}

function isHostItem(entry: unknown): entry is HostContextSourceItem {
  return (
    isObject(entry) &&
    typeof entry.kind === "string" &&
    Object.hasOwn(sourceKindKeys, entry.kind) &&
    (entry.status === "injected" ||
      entry.status === "configured" ||
      entry.status === "not_injected") &&
    (entry.chars === undefined || count(entry.chars)) &&
    (entry.count === undefined || count(entry.count)) &&
    (entry.mode === undefined || typeof entry.mode === "string") &&
    (entry.items === undefined ||
      (Array.isArray(entry.items) && entry.items.every(isHostDetail)))
  );
}

function parseHostSources(
  value: unknown,
): SessionHostContextSources | undefined {
  if (
    !isObject(value) ||
    (value.basis !== "observed" && value.basis !== "configured") ||
    typeof value.runtime !== "string" ||
    !count(value.observedAt) ||
    !count(value.totalChars) ||
    !Array.isArray(value.sources)
  ) {
    return undefined;
  }
  const sources = value.sources.filter(isHostItem);
  return {
    basis: value.basis,
    runtime: value.runtime,
    observedAt: value.observedAt,
    totalChars: value.totalChars,
    sources,
  };
}

function parseRuntimeBreakdownMeta(
  value: unknown,
): SessionRuntimeBreakdownMeta | undefined {
  if (
    !isObject(value) ||
    typeof value.status !== "string" ||
    !runtimeStatuses.has(value.status as RuntimeBreakdownStatus) ||
    typeof value.live !== "boolean" ||
    typeof value.supported !== "boolean" ||
    typeof value.cached !== "boolean" ||
    (value.observedAt !== null && !count(value.observedAt))
  ) {
    return undefined;
  }
  return {
    status: value.status as RuntimeBreakdownStatus,
    live: value.live,
    supported: value.supported,
    cached: value.cached,
    observedAt: value.observedAt as number | null,
    ...(typeof value.error === "string" && value.error !== ""
      ? { error: value.error }
      : {}),
  };
}

export interface ParsedContextSources {
  readonly breakdown: ContextBreakdown | null;
  readonly invalidBreakdown: boolean;
  readonly hostSources?: SessionHostContextSources | undefined;
  readonly runtimeBreakdown?: SessionRuntimeBreakdownMeta | undefined;
  readonly hasData: boolean;
}

/** Validate `sessions.breakdown` output from both new dual-layer hosts and legacy hosts. */
export function parseContextBreakdownResponse(
  raw: unknown,
): ParsedContextSources {
  const obj = isObject(raw) ? raw : {};
  const rawBreakdown = obj.breakdown;
  const breakdown =
    rawBreakdown === null || rawBreakdown === undefined
      ? null
      : isContextBreakdownReport(rawBreakdown) &&
          rawBreakdown.categories.length > 0
        ? rawBreakdown
        : null;
  const invalidBreakdown =
    rawBreakdown !== null &&
    rawBreakdown !== undefined &&
    !isContextBreakdownReport(rawBreakdown);
  const hostSources = parseHostSources(obj.hostSources);
  const runtimeBreakdown = parseRuntimeBreakdownMeta(obj.runtimeBreakdown);
  const hasData = Boolean(
    breakdown !== null ||
      hostSources !== undefined ||
      runtimeBreakdown !== undefined,
  );
  return {
    breakdown,
    invalidBreakdown,
    ...(hostSources === undefined ? {} : { hostSources }),
    ...(runtimeBreakdown === undefined ? {} : { runtimeBreakdown }),
    hasData,
  };
}

export function displayRuntimeLabel(runtimeId: string | undefined): string {
  if (runtimeId === undefined || runtimeId === "") {
    return uiText("agent");
  }
  return runtimeId.startsWith("acp.")
    ? runtimeId.slice(4)
    : runtimeName(runtimeId);
}

function formatHostMetric(item: HostContextSourceItem): string {
  const locale = formatLocale();
  const parts: string[] = [];
  if (item.count !== undefined && item.count > 0) {
    parts.push(uiText("contextHostCount", { count: String(item.count) }));
  }
  if (item.chars !== undefined && item.chars > 0) {
    parts.push(
      uiText("contextHostChars", {
        count: exactTokens(item.chars, locale),
      }),
    );
  }
  return parts.join(" · ");
}

/**
 * Unified two-layer context sources display shared by `ContextTray` and `MemberContext`:
 * 1. Exact runtime breakdown (`ContextBreakdown`) when available (live or cached snapshot).
 * 2. Host-injected context sources across every runtime, clearly marked as character scale
 *    rather than exact model billing tokens.
 */
export function ContextSourcesView(props: {
  data: ParsedContextSources;
  runtimeLabel: string;
  canQueryRuntime: boolean;
  queryingRuntime?: boolean;
  onQueryRuntime?: () => void;
}): JSX.Element {
  const hasReport = (): boolean => props.data.breakdown !== null;
  const hasHost = (): boolean => props.data.hostSources !== undefined;

  return (
    <View style={{ gap: space[12] }} testID="context-sources">
      <If when={props.data.breakdown}>
        {(report) => (
          <RuntimeBreakdownSection
            report={report()}
            meta={props.data.runtimeBreakdown}
            canQueryRuntime={props.canQueryRuntime}
            queryingRuntime={props.queryingRuntime}
            onQueryRuntime={props.onQueryRuntime}
          />
        )}
      </If>
      <If when={hasReport() && hasHost()}>
        <Separator />
      </If>
      <If when={props.data.hostSources}>
        {(sources) => <HostSourcesSection sources={sources()} />}
      </If>
      <If when={!hasReport() ? props.data.runtimeBreakdown : undefined}>
        {(meta) => (
          <>
            <If when={hasHost()}>
              <Separator />
            </If>
            <RuntimeStatusSection
              meta={meta()}
              runtimeLabel={props.runtimeLabel}
              canQueryRuntime={props.canQueryRuntime}
              queryingRuntime={props.queryingRuntime}
              onQueryRuntime={props.onQueryRuntime}
            />
          </>
        )}
      </If>
    </View>
  );
}

const locale = formatLocale;

function HostSourcesSection(props: {
  sources: SessionHostContextSources;
}): JSX.Element {
  const c = colors();
  const totalSummary = (): string => {
    const parts: string[] = [];
    if (props.sources.basis === "configured") {
      parts.push(uiText("contextHostConfiguredBadge"));
    }
    if (props.sources.totalChars > 0) {
      parts.push(
        uiText("contextHostTotalChars", {
          count: exactTokens(props.sources.totalChars, locale()),
        }),
      );
    }
    return parts.join(" · ");
  };

  return (
    <View style={{ gap: space[8] }} testID="host-context-sources">
      <View
        style={{
          ...row,
          justifyContent: "space-between",
          gap: space[8],
          flexWrap: "wrap",
        }}
      >
        <Caption text={uiText("contextHostSources")} />
        <If when={totalSummary()}>
          <Label variant="caption" tone="muted" mono>
            {totalSummary()}
          </Label>
        </If>
      </View>
      <Label variant="caption" tone="muted">
        {uiText("contextHostScaleNote")}
      </Label>
      <If
        when={props.sources.sources.length > 0}
        else={
          <Label variant="small" tone="muted">
            {uiText("contextHostEmpty")}
          </Label>
        }
      >
        <View style={{ gap: space[4] }}>
          <Each of={props.sources.sources} key={(entry) => entry.kind}>
            {(entry) => {
              const item = (): HostContextSourceItem => entry();
              const label = (): string => uiText(sourceKindKeys[item().kind]);
              const modeLabel = (): string => {
                const mode = item().mode;
                if (mode === undefined || mode === "") {
                  return "";
                }
                const key = modeKeys[mode];
                return key ? uiText(key) : "";
              };
              const metric = (): string => formatHostMetric(item());
              const content = (): JSX.Element => (
                <>
                  <StatusDot
                    color={item().status === "injected" ? c().ink : c().muted}
                  />
                  <Label variant="small" style={{ flex: 1, minWidth: 0 }}>
                    {label()}
                  </Label>
                  <If when={modeLabel()}>
                    <Label variant="caption" tone="muted">
                      {modeLabel()}
                    </Label>
                  </If>
                  <If when={metric()}>
                    <Label variant="caption" tone="muted" mono>
                      {metric()}
                    </Label>
                  </If>
                </>
              );
              return (
                <If
                  when={item().items?.length}
                  else={
                    <View
                      style={{ ...row, gap: space[8], paddingLeft: space[16] }}
                    >
                      {content()}
                    </View>
                  }
                >
                  <Disclosure.Root>
                    <Disclosure.Trigger
                      label={label()}
                      accessibilityLabel={[label(), metric()]
                        .filter(Boolean)
                        .join(" · ")}
                      style={{
                        gap: space[8],
                        minHeight: touchScreen ? control.touch : control.md,
                      }}
                    >
                      {content()}
                    </Disclosure.Trigger>
                    <Disclosure.Content
                      style={{ paddingLeft: space[32], gap: space[4] }}
                    >
                      <Each of={item().items ?? []} key="index">
                        {(child) => (
                          <Selectable style={{ ...row, gap: space[8] }}>
                            <Label
                              variant="caption"
                              tone="muted"
                              mono
                              style={{ flex: 1, minWidth: 0 }}
                            >
                              {child().name}
                            </Label>
                            <If when={child().chars}>
                              {(chars) => (
                                <Label variant="caption" tone="muted" mono>
                                  {uiText("contextHostChars", {
                                    count: exactTokens(chars(), formatLocale()),
                                  })}
                                </Label>
                              )}
                            </If>
                          </Selectable>
                        )}
                      </Each>
                    </Disclosure.Content>
                  </Disclosure.Root>
                </If>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}

function RuntimeStatusSection(props: {
  meta: SessionRuntimeBreakdownMeta;
  runtimeLabel: string;
  canQueryRuntime: boolean;
  queryingRuntime?: boolean;
  onQueryRuntime?: () => void;
}): JSX.Element {
  const statusText = (): string => {
    switch (props.meta.status) {
      case "unsupported":
        return uiText("contextRuntimeUnsupported", {
          runtime: props.runtimeLabel,
        });
      case "dormant":
        return uiText("contextRuntimeDormant");
      case "failed":
        return props.meta.error !== undefined && props.meta.error !== ""
          ? uiText("contextRuntimeReadError", { error: props.meta.error })
          : uiText("contextReadFailed");
      default:
        return "";
    }
  };
  return (
    <View style={{ gap: space[8] }} testID="runtime-context-status">
      <Caption text={uiText("contextRuntimeBreakdown")} />
      <If when={statusText()}>
        <Label variant="caption" tone="muted">
          {statusText()}
        </Label>
      </If>
      <If
        when={
          props.canQueryRuntime &&
          props.onQueryRuntime &&
          (props.meta.status === "available" || props.meta.status === "failed")
        }
      >
        <View style={{ alignItems: "flex-start" }}>
          <Button
            label={uiText(
              props.meta.status === "failed"
                ? "retry"
                : "contextQueryRuntimeBreakdown",
            )}
            tone="ghost"
            size={control.md}
            icon={props.meta.status === "failed" ? "refresh" : "lines"}
            busy={props.queryingRuntime}
            onPress={() => props.onQueryRuntime?.()}
          />
        </View>
      </If>
    </View>
  );
}

function RuntimeBreakdownSection(props: {
  report: ContextBreakdown;
  meta?: SessionRuntimeBreakdownMeta | undefined;
  canQueryRuntime: boolean;
  queryingRuntime?: boolean;
  onQueryRuntime?: () => void;
}): JSX.Element {
  const c = colors();
  const filter = signal<Filter>("all");
  const rows = computed(() =>
    props.report.categories.map((category, index) => ({
      index,
      category,
      tone:
        category.kind === "used"
          ? (accents[index % accents.length] ?? "ink")
          : ("muted" as const),
    })),
  );
  const choices = computed(() =>
    Array.from(
      new Set<Filter>([
        "all",
        ...props.report.categories.map((item) => item.kind),
      ]),
    ).map((value) => ({
      value,
      label: uiText(value === "all" ? "contextAll" : categories[value]),
    })),
  );
  const visible = computed(() =>
    rows().filter(
      ({ category }) => filter() === "all" || category.kind === filter(),
    ),
  );
  const fraction = (): number =>
    Math.min(1, props.report.tokens / props.report.contextWindow);
  const consistent = (): boolean =>
    rows().reduce(
      (total, { category }) =>
        total + (category.kind === "used" ? category.tokens : 0),
      0,
    ) === props.report.tokens;

  const snapshotCaption = (): string => {
    const meta = props.meta;
    if (meta?.cached !== true) {
      return "";
    }
    if (meta.observedAt !== null) {
      return uiText("contextCachedSnapshot", {
        time: relativeTime(meta.observedAt),
      });
    }
    return uiText("contextCachedSnapshotNoTime");
  };

  return (
    <View style={{ gap: space[8] }}>
      <View
        style={{
          ...row,
          justifyContent: "space-between",
          gap: space[8],
          flexWrap: "wrap",
        }}
      >
        <Label variant="small" weight={weight.medium}>
          {uiText("contextRing", {
            detail: `${exactTokens(props.report.tokens, formatLocale())} / ${exactTokens(props.report.contextWindow, formatLocale())} (${Math.round(fraction() * 100)}%)`,
          })}
        </Label>
        <If when={snapshotCaption()}>
          <Label variant="caption" tone="muted">
            {snapshotCaption()}
          </Label>
        </If>
      </View>
      <If when={props.meta?.cached && !props.meta.live}>
        <Label variant="caption" tone="muted">
          {uiText("contextRuntimeDormantCached")}
        </Label>
      </If>
      <If when={props.meta?.error}>
        {(err) => (
          <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
            <Label
              variant="caption"
              tone="muted"
              style={{ flex: 1, minWidth: 0 }}
            >
              {uiText("contextRuntimeReadError", { error: err() })}
            </Label>
            <If when={props.canQueryRuntime && props.onQueryRuntime}>
              <Button
                label={uiText("retry")}
                tone="ghost"
                size={control.sm}
                icon="refresh"
                busy={props.queryingRuntime}
                onPress={() => props.onQueryRuntime?.()}
              />
            </If>
          </View>
        )}
      </If>
      <View
        style={{
          ...row,
          height: space[8],
          backgroundColor: c().border,
          borderRadius: radius.sm,
          overflow: "hidden",
        }}
      >
        <If
          when={consistent()}
          else={
            <View
              style={{
                height: "100%",
                width: `${fraction() * 100}%`,
                backgroundColor: c().ink,
              }}
            />
          }
        >
          <Each of={rows()} key="index">
            {(entry) => (
              <If when={entry().category.kind === "used"}>
                <View
                  style={{
                    height: "100%",
                    width: `${(entry().category.tokens / props.report.contextWindow) * 100}%`,
                    backgroundColor: c()[entry().tone],
                  }}
                />
              </If>
            )}
          </Each>
        </If>
      </View>
      <If when={choices().length > 2}>
        <Scroll horizontal scrollbar={false}>
          <Segmented
            subtle
            options={choices()}
            value={filter()}
            onChange={filter.set}
            labelVariant="caption"
            height={touchScreen ? control.touch : control.md}
            paddingHorizontal={touchScreen ? space[12] : space[8]}
          />
        </Scroll>
      </If>
      <Each of={visible()} key={(entry) => entry.index}>
        {(entry) => {
          const item = (): ContextCategory => entry().category;
          const label = (): string => item().name;
          const amount = (): string =>
            exactTokens(item().tokens, formatLocale());
          const content = (): JSX.Element => (
            <>
              <StatusDot color={c()[entry().tone]} />
              <Label variant="small" style={{ flex: 1, minWidth: 0 }}>
                {label()}
              </Label>
              <Label variant="caption" tone="muted">
                {uiText(categories[item().kind])}
              </Label>
              <Label variant="small" mono>
                {amount()}
              </Label>
            </>
          );
          return (
            <If
              when={item().items?.length}
              else={
                <View style={{ ...row, gap: space[8], paddingLeft: space[16] }}>
                  {content()}
                </View>
              }
            >
              <Disclosure.Root>
                <Disclosure.Trigger
                  label={label()}
                  accessibilityLabel={[label(), amount()].join(" · ")}
                  style={{
                    gap: space[8],
                    minHeight: touchScreen ? control.touch : control.md,
                  }}
                >
                  {content()}
                </Disclosure.Trigger>
                <Disclosure.Content
                  style={{ paddingLeft: space[32], gap: space[4] }}
                >
                  <Each of={item().items ?? []} key="index">
                    {(child) => (
                      <Selectable style={{ ...row, gap: space[8] }}>
                        <Label
                          variant="caption"
                          tone="muted"
                          style={{ flex: 1, minWidth: 0 }}
                        >
                          {child().name}
                        </Label>
                        <Label variant="caption" mono>
                          {exactTokens(child().tokens, formatLocale())}
                        </Label>
                      </Selectable>
                    )}
                  </Each>
                </Disclosure.Content>
              </Disclosure.Root>
            </If>
          );
        }}
      </Each>
    </View>
  );
}

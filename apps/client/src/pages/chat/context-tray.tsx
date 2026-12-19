import type {
  ContextBreakdown,
  ContextCategory,
  ContextItem,
} from "@botiverse/oar";
import { cleanup, computed, type JSX, Scroll, signal, View } from "nsh";
import { Button, colors, Label, row } from "../../components";
import { touchScreen } from "../../components/menu";
import { StatusDot } from "../../components/status-dot";
import { control, space, weight } from "../../components/tokens";
import { corner, Skin } from "../../components/window-style";
import { formatLocale, uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { Disclosure } from "../../ui/disclosure";
import { Segmented } from "../../ui/tabs";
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

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function isItem(entry: unknown): entry is ContextItem {
  return (
    !!entry &&
    typeof entry === "object" &&
    "name" in entry &&
    typeof entry.name === "string" &&
    "tokens" in entry &&
    count(entry.tokens)
  );
}
function isCategory(entry: unknown): entry is ContextCategory {
  return (
    isItem(entry) &&
    "kind" in entry &&
    typeof entry.kind === "string" &&
    Object.hasOwn(categories, entry.kind) &&
    (!("items" in entry) ||
      (Array.isArray(entry.items) && entry.items.every(isItem)))
  );
}
function isReport(value: unknown): value is ContextBreakdown {
  return (
    !!value &&
    typeof value === "object" &&
    "tokens" in value &&
    count(value.tokens) &&
    "contextWindow" in value &&
    count(value.contextWindow) &&
    value.contextWindow > 0 &&
    "categories" in value &&
    Array.isArray(value.categories) &&
    value.categories.every(isCategory)
  );
}

/** A manual read can call the provider. Never poll it or merge it with a different window snapshot. */
export function ContextTray(props: {
  session?: string;
  children: JSX.Element;
}) {
  const host = useHost();
  const state = signal<
    "idle" | "loading" | "failed" | "empty" | ContextBreakdown
  >("idle");
  let disposed = false;
  cleanup(() => {
    disposed = true;
  });
  async function read() {
    if (state() === "loading") return;
    const session = props.session;
    if (!session) return;
    state.set("loading");
    try {
      const { breakdown } = await host.call("sessions", "breakdown", {
        session,
      });
      if (disposed || session !== props.session) return;
      state.set(
        breakdown === null
          ? "empty"
          : isReport(breakdown)
            ? breakdown.categories.length
              ? breakdown
              : "empty"
            : "failed",
      );
    } catch {
      if (!disposed && session === props.session) state.set("failed");
    }
  }
  const report = () => {
    const current = state();
    return typeof current === "object" ? current : undefined;
  };
  return (
    <View style={{ gap: space[4] }}>
      <If when={props.session && host.can("sessions.breakdown")}>
        <View style={{ gap: space[4] }}>
          <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
            <If when={report()}>
              <Button
                label={uiText("back")}
                tone="ghost"
                size={control.md}
                icon="back"
                onPress={() => state.set("idle")}
              />
            </If>
            <Button
              label={uiText(state() === "failed" ? "retry" : "contextSources")}
              tone="ghost"
              size={control.md}
              icon={state() === "idle" ? "lines" : "refresh"}
              busy={state() === "loading"}
              onPress={() => void read()}
            />
            <If when={state() === "failed" || state() === "empty"}>
              <Label variant="caption" tone="muted">
                {uiText(
                  state() === "failed"
                    ? "contextReadFailed"
                    : "contextUnavailable",
                )}
              </Label>
            </If>
          </View>
          <If when={report()}>{(data) => <SourceList report={data()} />}</If>
        </View>
      </If>
      <If when={!report() || !host.can("sessions.breakdown")}>
        {props.children}
      </If>
    </View>
  );
}

function SourceList(props: { report: ContextBreakdown }) {
  const c = colors();
  const skin = Skin();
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
  const fraction = () =>
    Math.min(1, props.report.tokens / props.report.contextWindow);
  const consistent = () =>
    rows().reduce(
      (total, { category }) =>
        total + (category.kind === "used" ? category.tokens : 0),
      0,
    ) === props.report.tokens;
  return (
    <View style={{ gap: space[8] }} testID="context-sources">
      <Label variant="small" weight={weight.medium}>
        {uiText("contextRing", {
          detail: `${exactTokens(props.report.tokens, formatLocale())} / ${exactTokens(props.report.contextWindow, formatLocale())} (${Math.round(fraction() * 100)}%)`,
        })}
      </Label>
      <View
        style={{
          ...row,
          height: space[8],
          backgroundColor: c().border,
          borderRadius: corner(skin(), "sm"),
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
          const item = () => entry().category;
          const label = () => item().name;
          const amount = () => exactTokens(item().tokens, formatLocale());
          const content = () => (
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
                      <View selectable style={{ ...row, gap: space[8] }}>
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
                      </View>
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

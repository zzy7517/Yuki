import { computed, signal, View, type JSX } from "nsh";

import { formatLocale, uiText } from "../../i18n";
import {
  Button,
  hint,
  Label,
  Meter,
  Segmented,
  colors,
  focusRing,
  grow,
  row,
  border,
  control,
  space,
  weight,
} from "../../ui";
import {
  formatCost,
  formatHitRateValue,
  tokens,
  type UsageDashboard,
  type UsageFilter,
  type UsageMetricKey,
  type UsageModelRow,
  type UsageSummaryMetrics,
} from "../../usage";

type Dimension = "agents" | "models" | "providers";
interface Entry {
  id: string;
  name: string;
  data: UsageSummaryMetrics;
  selected: boolean;
  select: () => void;
  model?: UsageModelRow;
}

const metricWidth = 128;
const narrowMetric = 88;
const requestWidth = 72;
const hitWidth = 76;
const actionWidth = 88;
const detailWidth = 800;

function NumberCell(props: {
  width: number;
  text: string;
  warning?: boolean;
}): JSX.Element {
  return (
    <Label
      variant="caption"
      tone={props.warning === true ? "warningInk" : "mutedInk"}
      style={{ width: props.width, textAlign: "right" }}
    >
      {props.text}
    </Label>
  );
}

// Keep the decimal at a fixed position without inventing trailing zeroes.
const fractionWidth = 44;
function MetricCell(props: {
  value: number | null;
  max: number;
  text: string;
  cost?: boolean;
  width: number;
}): JSX.Element {
  const decimal = (): number => props.text.indexOf(".");
  const whole = (): string =>
    decimal() < 0
      ? props.text.replace("+", "")
      : props.text.slice(0, decimal());
  const fraction = (): string =>
    decimal() < 0
      ? props.text.endsWith("+")
        ? "+"
        : ""
      : props.text.slice(decimal());
  return (
    <View style={{ width: props.width, gap: space[4] }}>
      <If
        when={props.cost && props.text.startsWith("$") && whole().length <= 5}
        else={
          <Label
            variant="small"
            weight={weight.medium}
            style={{ textAlign: "right" }}
          >
            {props.text}
          </Label>
        }
      >
        <View style={row}>
          <Label
            variant="small"
            weight={weight.medium}
            style={{ ...grow, textAlign: "right" }}
          >
            {whole()}
          </Label>
          <Label
            variant="small"
            weight={weight.medium}
            style={{ width: fractionWidth }}
          >
            {fraction()}
          </Label>
        </View>
      </If>
      <If
        when={props.value !== null}
        else={<View style={{ height: space[4] }} />}
      >
        <Meter
          linear
          value={props.value ?? 0}
          max={props.max}
          tone={props.cost === true ? "chartCacheWrite" : "chartInput"}
        />
      </If>
    </View>
  );
}

const counts = (d: UsageSummaryMetrics): string =>
  [
    uiText("usageRequests", { count: d.requests }),
    uiText("usageFailedCount", { count: d.failed }),
    uiText("usageCacheHitShort", { rate: formatHitRateValue(d.hitRate) }),
  ].join(" · ");

const caption = (e: Entry): string =>
  [
    e.model?.provider,
    e.data.unpriced
      ? uiText("usageUnpricedCount", { count: e.data.unpriced })
      : "",
  ]
    .filter(Boolean)
    .join(" · ");

export function UsageRanking(props: {
  dashboard: UsageDashboard;
  metric: UsageMetricKey;
  filter: UsageFilter;
  width: number;
  agentName: (id: string | null) => string;
  onAgent: (id: string | null) => void;
  onModel: (provider: string, model: string) => void;
  onProvider: (provider: string) => void;
  priceLabel: (m: UsageModelRow) => string;
  onPrice: (m: UsageModelRow) => void;
}): JSX.Element {
  const c = colors();
  const dimension = signal<Dimension>("agents");
  const compact = (): boolean => props.width < detailWidth;
  const width = (): 88 | 128 => (compact() ? narrowMetric : metricWidth);
  const options = () =>
    [
      { value: "agents", label: uiText("usageByAgent") },
      { value: "models", label: uiText("usageByModel") },
      { value: "providers", label: uiText("usageByProvider") },
    ] as const;
  const entries = computed((): Entry[] => {
    const d = props.dashboard;
    switch (dimension()) {
      case "agents":
        return d.agents.map((data) => ({
          id: `a:${JSON.stringify(data.agentId)}`,
          name: props.agentName(data.agentId),
          data,
          selected: props.filter.agentId === data.agentId,
          select: () => {
            props.onAgent(data.agentId);
          },
        }));
      case "models":
        return d.models.map((data) => ({
          id: `m:${data.key}`,
          name: data.model,
          model: data,
          data,
          selected: props.filter.modelKey === data.key,
          select: () => {
            props.onModel(data.provider, data.model);
          },
        }));
      case "providers":
        return d.providers.map((data) => ({
          id: `p:${data.provider}`,
          name: data.provider,
          data,
          selected: props.filter.provider === data.provider,
          select: () => {
            props.onProvider(data.provider);
          },
        }));
    }
  });
  const maxTokens = computed(() =>
    Math.max(0, ...entries().map((e) => e.data.displayTokens)),
  );
  const maxCost = computed(() =>
    Math.max(0, ...entries().map((e) => e.data.cost ?? 0)),
  );
  const values = (e: Entry): string =>
    [
      tokens(e.data.displayTokens),
      formatCost(e.data.cost, e.data.unpriced, formatLocale()),
      counts(e.data),
    ].join(" · ");
  const fields = () => ({ ...row, gap: compact() ? space[8] : space[16] });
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
        <Segmented
          options={options()}
          value={dimension()}
          onChange={dimension.set}
          height={control.lg}
          boldActive
        />
        <Label variant="caption" tone="muted">
          {uiText("usageScale")}
        </Label>
      </View>
      <If
        when={entries().length > 0}
        else={
          <Label variant="small" tone="muted">
            {uiText("usageEmpty")}
          </Label>
        }
      >
        <View>
          <View
            style={{
              ...fields(),
              paddingVertical: space[4],
              borderBottomWidth: border.hair,
              borderColor: c().border,
            }}
          >
            <Label variant="caption" tone="muted" style={grow}>
              {uiText("usageName")}
            </Label>
            <NumberCell
              width={width()}
              text={
                uiText("usageTokensMetric") +
                (props.metric === "tokens" ? " ↓" : "")
              }
            />
            <NumberCell
              width={width()}
              text={uiText("usageCost") + (props.metric === "cost" ? " ↓" : "")}
            />
            <If when={!compact()}>
              <NumberCell
                width={requestWidth}
                text={uiText("usageRequestColumn")}
              />
              <NumberCell width={space[48]} text={uiText("usageFailColumn")} />
              <NumberCell width={hitWidth} text={uiText("usageCacheHitRate")} />
              <If when={dimension() === "models"}>
                <View style={{ width: actionWidth }} />
              </If>
            </If>
          </View>
          <Each of={entries()} key={(e) => e.id}>
            {(entry) => {
              const data = (): UsageSummaryMetrics => entry().data;
              const price = (model: UsageModelRow): JSX.Element => (
                <View style={{ width: actionWidth, alignItems: "flex-end" }}>
                  <Button
                    tone="ghost"
                    size={control.lg}
                    label={props.priceLabel(model)}
                    onPress={() => {
                      props.onPrice(model);
                    }}
                  />
                </View>
              );
              return (
                <View
                  style={{
                    borderBottomWidth: border.hair,
                    borderColor: c().border,
                    backgroundColor: entry().selected
                      ? c().selected
                      : undefined,
                  }}
                >
                  <View style={fields()}>
                    <View
                      role="button"
                      accessibilityLabel={entry().name}
                      accessibilityDescription={[
                        caption(entry()),
                        values(entry()),
                      ].join(" ")}
                      accessibilityState={{ selected: entry().selected }}
                      onPress={() => {
                        entry().select();
                      }}
                      tooltip={hint(
                        [entry().name, caption(entry()), values(entry())]
                          .filter(Boolean)
                          .join(" · "),
                        c,
                      )}
                      focusVisibleStyle={focusRing(c(), "inset")}
                      hoverStyle={{ backgroundColor: c().selectedSoft }}
                      style={{
                        ...grow,
                        ...fields(),
                        minHeight: control.touch,
                        paddingVertical: space[8],
                        cursor: "pointer",
                      }}
                    >
                      <View style={grow}>
                        <Label
                          variant="small"
                          weight={weight.medium}
                          lines={entry().selected ? undefined : 2}
                        >
                          {(entry().selected ? "✓ " : "") + entry().name}
                        </Label>
                        <If when={caption(entry())}>
                          <Label
                            variant="caption"
                            tone={data().unpriced ? "warningInk" : "muted"}
                          >
                            {caption(entry())}
                          </Label>
                        </If>
                      </View>
                      <MetricCell
                        width={width()}
                        value={data().displayTokens}
                        text={tokens(data().displayTokens)}
                        max={maxTokens()}
                      />
                      <MetricCell
                        width={width()}
                        cost
                        value={data().cost}
                        text={formatCost(
                          data().cost,
                          data().unpriced,
                          formatLocale(),
                        )}
                        max={maxCost()}
                      />
                      <If when={!compact()}>
                        <NumberCell
                          width={requestWidth}
                          text={String(data().requests)}
                        />
                        <NumberCell
                          width={space[48]}
                          warning={data().failed > 0}
                          text={String(data().failed)}
                        />
                        <NumberCell
                          width={hitWidth}
                          text={formatHitRateValue(data().hitRate)}
                        />
                      </If>
                    </View>
                    <If when={compact() ? undefined : entry().model}>
                      {(model) => price(model())}
                    </If>
                  </View>
                  <If when={compact()}>
                    <View style={{ ...row, paddingBottom: space[8] }}>
                      <Label variant="caption" tone="muted" style={grow}>
                        {counts(data())}
                      </Label>
                      <If when={entry().model}>{(model) => price(model())}</If>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}

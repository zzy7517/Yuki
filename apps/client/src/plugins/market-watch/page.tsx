import {
  Button,
  colors,
  grow,
  Header,
  Label,
  type Layout,
  row,
  SmoothScroll,
  border,
  control,
  icon,
  space,
  weight,
  Empty,
  ToggleSwitch,
  Segmented,
} from "../../ui";
import {
  MARKET_INTERVALS,
  MARKET_WATCH_LIMIT,
  type MarketCandle,
  type MarketInterval,
} from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  effect,
  signal,
  View,
  type ScrollRef,
  type JSX,
} from "nsh";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { clock24 } from "../../services/time-format";
import { createPressable } from "../../ui/behaviors";

import { MarketChart } from "./chart";
import { useMarketWatch } from "./feed";
import { changeTone, marketChange, marketPrice } from "./format";
import { SymbolPicker } from "./picker";
import { marketRead } from "./read";

const listWidth = 312;
const changeWidth = 80;
const splitWidth = 824;
const chartPlaceholder = 248;
const chartRefreshMs = 10_000;
const options = MARKET_INTERVALS.map((value) => ({ value, label: value }));

/** One in-flight bar request per selection. A late reply cannot replace a newer chart. */
function useCandles() {
  const market = useMarketWatch();
  const host = useHost();
  const bars = signal<MarketCandle[]>([]);
  const read = marketRead();
  const interval = computed(() => market.prefs().interval);
  const selected = computed(() =>
    market.ready() ? market.prefs().selected : "",
  );
  const available = computed(() => host.can("marketWatch.candles"));
  effect(() => {
    const symbol = selected();
    const period = interval();
    bars.set([]);
    if (!symbol || !market.online() || !available()) {
      return;
    }
    read.start(
      () => host.call("marketWatch", "candles", { symbol, interval: period }),
      ({ candles }) => {
        bars.set(candles);
      },
    );
    const timer = setInterval(read.refresh, chartRefreshMs);
    cleanup(() => {
      clearInterval(timer);
    });
  });
  return { bars, ...read };
}

function SymbolRow(props: {
  symbol: string;
  touch: boolean;
  onSelect: () => void;
  onRemove?: (() => void) | undefined;
}): JSX.Element {
  const c = colors();
  const market = useMarketWatch();
  const quote = computed(() => market.reading(props.symbol));
  const selected = (): boolean => market.prefs().selected === props.symbol;
  const stale = (): boolean => market.stale(props.symbol);
  const press = createPressable({
    label: () => props.symbol,
    selected,
    onPress: () => {
      props.onSelect();
    },
    focusRingKind: "inset",
  });
  return (
    <View
      style={{ ...row, backgroundColor: selected() ? c().selected : undefined }}
    >
      <View
        {...press.viewProps()}
        testID={`market-symbol-${props.symbol}`}
        style={{
          ...row,
          flex: 1,
          minWidth: 0,
          height: props.touch ? control.touch : space[40],
          paddingLeft: space[8],
          gap: space[4],
          cursor: "pointer",
        }}
      >
        <Label
          mono
          variant="small"
          lines={1}
          weight={selected() ? weight.strong : weight.medium}
          style={{ flex: 1 }}
        >
          {props.symbol.slice(0, -4)}
        </Label>
        <If
          when={quote()}
          else={
            <Label variant="caption" tone="muted">
              {uiText(
                market.refreshing() ? "marketLoading" : "marketUnavailable",
              )}
            </Label>
          }
        >
          {(item) => (
            <>
              <Label mono variant="small" tone={stale() ? "faint" : "ink"}>
                {marketPrice(item().last)}
              </Label>
              <Label
                mono
                variant="small"
                tone={stale() ? "muted" : changeTone(item().change24h)}
                style={{ width: changeWidth, textAlign: "right" }}
                lines={1}
              >
                {stale()
                  ? uiText("marketStale")
                  : marketChange(item().change24h)}
              </Label>
            </>
          )}
        </If>
      </View>
      <If when={props.onRemove}>
        <Button
          testID={`market-remove-${props.symbol}`}
          label={uiText("marketRemove", { symbol: props.symbol })}
          tooltip={uiText("marketRemove", { symbol: props.symbol })}
          icon="close"
          iconOnly
          iconSize={icon.sm}
          labelTone="muted"
          size={props.touch ? control.touch : control.md}
          tone="ghost"
          onPress={() => props.onRemove?.()}
        />
      </If>
    </View>
  );
}

function QuoteHeader(): JSX.Element {
  const market = useMarketWatch();
  const symbol = (): string => market.prefs().selected;
  const item = computed(() => market.reading(symbol()));
  const stale = (): boolean => market.stale(symbol());
  const status = (): string => {
    const current = item();
    if (!market.online()) {
      return uiText("marketOffline");
    }
    if (stale()) {
      return uiText("marketStale");
    }
    if (!current) {
      return uiText(
        market.refreshing() ? "marketLoading" : "marketUnavailable",
      );
    }
    const time = new Date(current.asOf);
    return uiText(current.streamed ? "marketUpdated" : "marketSnapshot", {
      time: `${clock24(current.asOf)}:${String(time.getSeconds()).padStart(
        2,
        "0",
      )}`,
    });
  };
  return (
    <View style={{ gap: space[8] }}>
      <View
        style={{
          ...row,
          justifyContent: "space-between",
          gap: space[4],
          flexWrap: "wrap",
        }}
      >
        <Label variant="subtitle" weight={weight.strong}>
          {symbol()}
        </Label>
        <Label variant="caption" tone={stale() ? "warningInk" : "muted"}>
          {status()}
        </Label>
      </View>
      <If when={item()}>
        {(q) => (
          <>
            <View style={{ ...row, gap: space[12], flexWrap: "wrap" }}>
              <Label
                variant="title"
                mono
                weight={weight.strong}
                tone={stale() ? "muted" : "ink"}
              >
                {marketPrice(q().last)}
              </Label>
              <Label
                mono
                weight={weight.medium}
                tone={stale() ? "muted" : changeTone(q().change24h)}
              >
                {marketChange(q().change24h)}
              </Label>
            </View>
            <View
              style={{
                ...row,
                flexWrap: "wrap",
                columnGap: space[20],
                rowGap: space[4],
              }}
            >
              <View style={{ ...row, gap: space[4] }}>
                <Label variant="caption" tone="muted">
                  {uiText("marketDayHigh")}
                </Label>
                <Label variant="caption" mono>
                  {marketPrice(q().high24h)}
                </Label>
              </View>
              <View style={{ ...row, gap: space[4] }}>
                <Label variant="caption" tone="muted">
                  {uiText("marketDayLow")}
                </Label>
                <Label variant="caption" mono>
                  {marketPrice(q().low24h)}
                </Label>
              </View>
            </View>
          </>
        )}
      </If>
    </View>
  );
}

export function MarketWatchPage(props: {
  layout: Layout;
  onBack?: () => void;
}): JSX.Element {
  const market = useMarketWatch();
  const host = useHost();
  const c = colors();
  const phone = (): boolean => props.layout === "phone";
  const touch = (): boolean => props.layout !== "desktop";
  const prefs = market.prefs;
  const picker = signal(false);
  const editable = (): boolean => host.can("marketWatch.symbols");
  const full = (): boolean => prefs().symbols.length >= MARKET_WATCH_LIMIT;
  const width = signal(0);
  const split = (): boolean => width() >= splitWidth;
  const candles = useCandles();
  let scroll: ScrollRef | undefined;

  function select(symbol: string): void {
    const current = prefs();
    const existing = current.symbols.includes(symbol);
    if (!existing && full()) {
      return;
    }
    market.save({
      ...current,
      selected: symbol,
      symbols: existing ? current.symbols : [...current.symbols, symbol],
    });
    scroll?.scrollTo({ y: 0, animated: false });
  }
  function remove(symbol: string): void {
    const current = prefs();
    const symbols = current.symbols.filter((s) => s !== symbol);
    market.save({
      ...current,
      symbols,
      selected:
        current.selected === symbol ? (symbols[0] ?? "") : current.selected,
    });
  }

  return (
    <View
      testID="market-watch-page"
      style={{ ...grow, backgroundColor: c().canvas }}
      onLayout={({ bounds }) => {
        width.set(bounds.size.width);
      }}
    >
      <Header
        title={uiText("marketWatch")}
        layout={props.layout}
        onBack={props.onBack}
      >
        <Button
          label={uiText("marketRefresh")}
          tooltip={uiText("marketRefresh")}
          testID="market-refresh"
          tone="ghost"
          icon="refresh"
          iconOnly
          size={touch() ? control.touch : control.md}
          disabled={!market.online() || !prefs().selected}
          onPress={() => {
            market.refresh();
            candles.refresh();
          }}
        />
        <If when={editable()}>
          <Button
            label={uiText("marketAdd")}
            icon="plus"
            testID="market-add"
            tone="plain"
            disabled={!market.ready() || !market.online() || full()}
            size={touch() ? control.touch : control.md}
            onPress={() => {
              picker.set(true);
            }}
          />
        </If>
      </Header>
      <SmoothScroll
        style={grow}
        ref={(node) => {
          scroll = node;
        }}
      >
        <View
          style={{ padding: phone() ? space[12] : space[20], gap: space[16] }}
        >
          <Label variant="small" tone="muted">
            {uiText("marketSource")}
          </Label>
          <If
            when={market.ready() && prefs().selected}
            else={
              <Empty
                title={uiText(
                  !market.ready()
                    ? "marketLoading"
                    : editable()
                      ? "marketEmpty"
                      : "marketUnavailable",
                )}
                style={{ height: chartPlaceholder }}
              />
            }
          >
            <View
              style={{
                flexDirection: split() ? "row" : "column",
                gap: space[20],
                alignItems: "stretch",
              }}
            >
              <View
                style={{
                  flex: split() ? 1 : undefined,
                  minWidth: 0,
                  gap: space[12],
                }}
              >
                <QuoteHeader />
                <Segmented<MarketInterval>
                  options={options}
                  height={touch() ? control.touch : control.md}
                  value={prefs().interval}
                  onChange={(interval) => {
                    market.save({ ...prefs(), interval });
                  }}
                />
                <If
                  when={candles.bars().length > 0}
                  else={
                    <Empty
                      style={{ height: chartPlaceholder }}
                      title={uiText(
                        !market.online()
                          ? "marketOffline"
                          : candles.failed()
                            ? "marketCandlesError"
                            : candles.busy()
                              ? "marketCandlesLoading"
                              : "marketNoCandles",
                      )}
                    />
                  }
                >
                  <MarketChart
                    candles={candles.bars()}
                    interval={prefs().interval}
                    compact={!split()}
                  />
                  <If when={candles.failed()}>
                    <Label variant="caption" tone="warningInk">
                      {uiText("marketCandlesError")}
                    </Label>
                  </If>
                </If>
              </View>
              <View
                style={{ width: split() ? listWidth : "100%", gap: space[4] }}
              >
                <View
                  style={{
                    ...row,
                    paddingLeft: space[8],
                    paddingRight: editable()
                      ? touch()
                        ? control.touch
                        : control.md
                      : 0,
                    paddingVertical: space[8],
                    borderBottomWidth: border.hair,
                    borderColor: c().border,
                  }}
                >
                  <Label
                    variant="small"
                    weight={weight.medium}
                    style={{ flex: 1 }}
                  >
                    {uiText("marketWatchlist")}
                  </Label>
                  <Label variant="caption" tone="muted">
                    {uiText("marketLast")}
                  </Label>
                  <Label
                    variant="caption"
                    tone="muted"
                    style={{ width: changeWidth, textAlign: "right" }}
                  >
                    {uiText("marketDayChange")}
                  </Label>
                </View>
                <Each of={prefs().symbols} key={(symbol) => symbol}>
                  {(symbol) => (
                    <SymbolRow
                      symbol={symbol()}
                      touch={touch()}
                      onSelect={() => {
                        select(symbol());
                      }}
                      onRemove={
                        editable()
                          ? (): void => {
                              remove(symbol());
                            }
                          : undefined
                      }
                    />
                  )}
                </Each>
                <If when={editable() && full()}>
                  <Label variant="small" tone="muted">
                    {uiText("marketListLimit")}
                  </Label>
                </If>
              </View>
            </View>
          </If>
          <View
            style={{
              ...row,
              gap: space[12],
              borderTopWidth: border.hair,
              borderColor: c().border,
              paddingTop: space[16],
            }}
          >
            <Label variant="small" tone="mutedInk" style={{ flex: 1 }}>
              {uiText("marketSidebar")}
            </Label>
            <ToggleSwitch
              label={uiText("marketSidebar")}
              checked={prefs().sidebar}
              disabled={!market.ready()}
              testID="market-sidebar-toggle"
              onChange={(sidebar) => {
                market.save({ ...prefs(), sidebar });
              }}
            />
          </View>
        </View>
      </SmoothScroll>
      <If when={picker() && editable()}>
        <SymbolPicker
          phone={phone()}
          onSelect={select}
          onClose={() => {
            picker.set(false);
          }}
        />
      </If>
    </View>
  );
}

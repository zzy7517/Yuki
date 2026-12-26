import { MARKET_WATCH_LIMIT } from "@yuki/client-contracts";
import { cleanup, computed, signal, View } from "nsh";
import { Button, grow, Label, Modal, SmoothScroll } from "../../components";
import { control, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { SearchField } from "../../ui";
import { useMarketWatch } from "./feed";
import { matchingSymbols } from "./watchlist";

const pickerHeight = 456;
const resultLimit = 40;

export function SymbolPicker(props: {
  phone: boolean;
  onSelect: (symbol: string) => void;
  onClose: () => void;
}) {
  const host = useHost();
  const market = useMarketWatch();
  const contracts = signal<string[]>([]);
  const loading = signal(false);
  const failed = signal(false);
  const query = signal("");
  const full = () => market.prefs().symbols.length >= MARKET_WATCH_LIMIT;
  let alive = true;
  cleanup(() => {
    alive = false;
  });

  async function load() {
    if (loading() || !host.can("marketWatch.symbols")) return;
    loading.set(true);
    failed.set(false);
    try {
      const result = await host.call("marketWatch", "symbols", {});
      if (alive) contracts.set(result.symbols);
    } catch {
      if (alive) failed.set(true);
    } finally {
      if (alive) loading.set(false);
    }
  }
  void load();
  const matches = computed(() =>
    matchingSymbols(contracts(), query()).slice(0, resultLimit),
  );
  function select(symbol: string) {
    if (full() || !contracts().includes(symbol)) return;
    props.onSelect(symbol);
    props.onClose();
  }
  return (
    <Modal
      title={uiText("marketAdd")}
      phone={props.phone}
      overPhoneNavigation
      height={pickerHeight}
      onClose={props.onClose}
    >
      <View style={{ ...grow, padding: space[16], gap: space[12] }}>
        <SearchField
          label={uiText("marketSearch")}
          placeholder={uiText("marketSearchExample")}
          autoFocus={!props.phone}
          value={query()}
          onChange={query.set}
          onSubmit={() => {
            const term = query().trim().toUpperCase();
            const symbol = matches()[0];
            if (symbol && (term === symbol || term + "USDT" === symbol))
              select(symbol);
          }}
        />
        <If when={matches().length === 0 || full()}>
          <Label variant="small" tone="muted">
            {uiText(
              full()
                ? "marketListLimit"
                : loading()
                  ? "marketLoadingSymbols"
                  : failed()
                    ? "marketListError"
                    : "marketNoMatch",
            )}
          </Label>
        </If>
        <If when={failed()}>
          <Button label={uiText("retry")} onPress={() => void load()} />
        </If>
        <SmoothScroll style={grow}>
          <Each of={matches()} key={(symbol) => symbol}>
            {(symbol) => (
              <Button
                testID={`market-result-${symbol()}`}
                label={symbol()}
                icon={
                  market.prefs().symbols.includes(symbol()) ? "check" : "plus"
                }
                disabled={full()}
                size={props.phone ? control.touch : control.lg}
                tone="ghost"
                style={{ justifyContent: "flex-start" }}
                onPress={() => select(symbol())}
              />
            )}
          </Each>
        </SmoothScroll>
      </View>
    </Modal>
  );
}

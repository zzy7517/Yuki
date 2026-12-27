import { computed, List, type ListRef, signal, View, type JSX } from "nsh";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import {
  SearchField,
  Button,
  grow,
  Label,
  Modal,
  control,
  space,
} from "../../ui";
import { useMarketWatch } from "./feed";
import { marketRead } from "./read";
import { matchingSymbols } from "./watchlist";

const pickerHeight = 456;

export function SymbolPicker(props: {
  phone: boolean;
  onSelect: (symbol: string) => void;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const market = useMarketWatch();
  const contracts = signal<string[]>([]);
  const read = marketRead();
  const query = signal("");
  const rowHeight = (): 32 | 44 => (props.phone ? control.touch : control.lg);
  let list: ListRef | undefined;
  read.start(
    () => host.call("marketWatch", "symbols", {}),
    ({ symbols }) => {
      contracts.set(symbols);
    },
  );
  const matches = computed(() => matchingSymbols(contracts(), query()));
  function select(symbol: string): void {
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
          onChange={(text) => {
            query.set(text);
            list?.scrollToOffset({ offset: 0, animated: false });
          }}
          onSubmit={() => {
            const term = query().trim().toUpperCase();
            const symbol = matches()[0];
            if (symbol && (term === symbol || `${term}USDT` === symbol)) {
              select(symbol);
            }
          }}
        />
        <If when={matches().length === 0}>
          <Label variant="small" tone="muted">
            {uiText(
              read.busy()
                ? "marketLoadingSymbols"
                : read.failed()
                  ? "marketListError"
                  : "marketNoMatch",
            )}
          </Label>
        </If>
        <If when={read.failed()}>
          <Button label={uiText("retry")} onPress={read.refresh} />
        </If>
        <List
          style={grow}
          each={matches()}
          estimatedItemSize={rowHeight()}
          keyExtractor={(symbol) => symbol}
          ref={(node) => {
            list = node;
          }}
        >
          {(symbol) => (
            <Button
              testID={`market-result-${symbol()}`}
              label={symbol()}
              icon={
                market.prefs().symbols.includes(symbol()) ? "check" : "plus"
              }
              size={rowHeight()}
              tone="ghost"
              style={{ justifyContent: "flex-start" }}
              onPress={() => {
                select(symbol());
              }}
            />
          )}
        </List>
      </View>
    </Modal>
  );
}

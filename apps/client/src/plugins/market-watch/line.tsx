import { Label, row, space } from "../../ui";
import type { MarketSnapshotQuote } from "@yuki/client-contracts";
import { View, type JSX } from "nsh";

import { uiText } from "../../i18n";
import { useMarketWatch } from "./feed";
import { marketChange, marketPrice } from "./format";

/** A quiet readout in the Leader panel, without motion or flashing prices. */
export function MarketLine(): JSX.Element {
  const market = useMarketWatch();
  const symbol = (): string => market.prefs().selected;
  const quote = (): (MarketSnapshotQuote & { streamed: boolean }) | undefined =>
    market.reading(symbol());
  return (
    <If when={market.ready() && market.prefs().sidebar && symbol()}>
      <View
        testID="market-line"
        style={{
          ...row,
          flex: 1,
          minWidth: 0,
          gap: space[4],
          justifyContent: "flex-end",
        }}
      >
        <Label
          variant="caption"
          tone="muted"
          lines={1}
          style={{ flexShrink: 1 }}
        >
          {symbol().slice(0, -4)}
        </Label>
        <If
          when={market.stale(symbol()) ? undefined : quote()}
          else={
            <Label variant="caption" tone="muted" lines={1}>
              {!market.online()
                ? uiText("marketOffline")
                : market.stale(symbol())
                  ? uiText("marketStale")
                  : market.refreshing()
                    ? ""
                    : uiText("marketUnavailable")}
            </Label>
          }
        >
          {(item) => (
            <>
              <Label mono variant="caption" tone="mutedInk" lines={1}>
                {marketPrice(item().last)}
              </Label>
              <Label mono variant="caption" tone="muted" lines={1}>
                {marketChange(item().change24h)}
              </Label>
            </>
          )}
        </If>
      </View>
    </If>
  );
}

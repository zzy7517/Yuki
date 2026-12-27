import {
  colors,
  Icon,
  Label,
  type Layout,
  Modal,
  row,
  border,
  control,
  icon,
  space,
} from "../../ui";
import { signal, View, type JSX } from "nsh";

import { uiText } from "../../i18n";
import { createPressable } from "../../ui/behaviors";
import { createMarketWatch, MarketContext } from "./feed";
import { MarketLine } from "./line";
import { MarketWatchPage } from "./page";

const marketWidth = 1040;
const marketHeight = 636;

/** Mounted only inside an open global Leader panel with the plugin's wire operations. */
export function LeaderMarket(props: { layout: Layout }): JSX.Element {
  const c = colors();
  const open = signal(false);
  const phone = (): boolean => props.layout === "phone";
  const market = createMarketWatch(open);
  const close = (): void => {
    open.set(false);
  };
  const entry = createPressable({
    label: () => uiText("marketWatch"),
    focusRingKind: "inset",
    onPress: () => {
      open.set(true);
    },
  });
  return (
    <MarketContext.Provider value={market}>
      <View
        {...entry.viewProps()}
        testID="market-leader-entry"
        style={{
          ...row,
          height: props.layout === "desktop" ? space[32] : control.touch,
          paddingHorizontal: space[12],
          borderTopWidth: border.hair,
          borderColor: c().border,
          gap: space[8],
          flexShrink: 0,
          cursor: "pointer",
        }}
      >
        <Icon name="trend" tone="muted" size={icon.md} />
        <Label variant="small" tone="mutedInk">
          {uiText("marketWatch")}
        </Label>
        <MarketLine />
      </View>
      <If when={open()}>
        <Modal
          title={uiText("marketWatch")}
          hideHeader
          phone={phone()}
          phonePage={phone()}
          overPhoneNavigation
          width={marketWidth}
          height={phone() ? "100%" : marketHeight}
          onClose={close}
        >
          <MarketWatchPage layout={props.layout} onBack={close} />
        </Modal>
      </If>
    </MarketContext.Provider>
  );
}

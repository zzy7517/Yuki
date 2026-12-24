import { space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { Banner } from "../../ui/banner";
import { WindowChrome } from "../../ui/desktop-frame";
/**
 * The strip that says the connection is down, over the top of the workspace (#380): it covers
 * what is under it for as long as it is there, and moves nothing in or out of place.
 */
export function ReconnectingBanner(props: { phone: boolean }) {
  const chrome = WindowChrome();
  return (
    <Banner
      tone="warning"
      floating
      polite
      phone={props.phone}
      text={
        props.phone
          ? uiText("connectionLostReconnectingWhatYouSee")
          : uiText("connectionLostReconnecting")
      }
      style={{
        paddingLeft: space[16] + (props.phone ? 0 : chrome().trafficLights),
      }}
    />
  );
}

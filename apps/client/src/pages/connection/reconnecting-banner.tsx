import { Button, space, Banner } from "../../ui";
import type { JSX } from "nsh";

import { useHost } from "../../services/host";

import { uiText } from "../../i18n";

import { pairingMessages } from "./diagnostics";
import { WindowChrome } from "../../ui/desktop-frame";
/** Leave the phone's host switcher reachable when its current host goes offline. */
export function ReconnectingBanner(props: {
  phone: boolean;
  inline?: boolean;
}): JSX.Element {
  const chrome = WindowChrome();
  const host = useHost();
  const incompatible = (): boolean => host.status() === "incompatible";
  const resolveText = (): string => {
    if (incompatible()) {
      return uiText("connectUpdateBoth");
    }
    const issue = host.pairingIssue();
    if (issue) {
      return uiText(pairingMessages[issue][0]);
    }
    return props.phone
      ? uiText("connectionLostReconnectingWhatYouSee")
      : uiText("connectionLostReconnecting");
  };
  return (
    <Banner
      tone="warning"
      floating={props.inline !== true}
      polite
      phone={props.phone}
      action={
        incompatible() || host.pairingIssue() ? (
          <Button label={uiText("retry")} onPress={host.reconnect} />
        ) : undefined
      }
      text={resolveText()}
      style={{
        paddingLeft: space[16] + (props.phone ? 0 : chrome().trafficLights),
      }}
    />
  );
}

import { Button, space, Banner } from "../../ui";
import type { JSX } from "nsh";

import { useHost } from "../../services/host";

import { uiText } from "../../i18n";

import { pairingMessages } from "./diagnostics";
import { WindowChrome } from "../../ui/desktop-frame";
/**
 * The strip that says the connection is down, over the top of the workspace (#380): it covers
 * what is under it for as long as it is there, and moves nothing in or out of place.
 */
export function ReconnectingBanner(props: { phone: boolean }): JSX.Element {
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
      floating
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

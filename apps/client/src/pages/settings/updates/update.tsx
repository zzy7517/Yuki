import type { Layout } from "../../../components";
import { View } from "nsh";
import { Button, grow, row } from "../../../components";
import { control, space } from "../../../components/tokens";
import { uiText } from "../../../i18n";
import { clientUpdate } from "../../../services/client-update";
import { ClientAppUpdate } from "./client-app";
import { GroupHeading } from "./group-heading";

export function UpdateSettings(props: { layout: Layout }) {
  const phone = () => props.layout === "phone";
  const app = clientUpdate;
  const appCanCheck = () =>
    !app.downloading() && !app.restarting() && !app.ready();
  return (
    <View style={grow}>
      <GroupHeading title={uiText("update")} phone={phone()}>
        <View style={{ ...row, gap: space[8] }}>
          <Button
            icon="refresh"
            spinIcon
            label={app.checked() ? uiText("checkAgain") : uiText("checkForUpdates")}
            size={phone() ? control.md : control.sm}
            disabled={!appCanCheck()}
            busy={app.checking()}
            onPress={() => {
              if (appCanCheck()) void app.check();
            }}
          />
        </View>
      </GroupHeading>
      <ClientAppUpdate phone={phone()} />
    </View>
  );
}

import type { JSX } from "nsh";
import { Notifications } from "nsh";
import { grow, SmoothScroll } from "../../components";
import { ToggleSwitch } from "../../ui/selection-controls";
import { uiText } from "../../i18n";
import { NotificationPreferences } from "../../services/notification-preferences";
import { SettingGroup, SettingRow } from "../../ui";
import { SettingsPageContainer } from "./layout";

/**
 * Settings › Notifications. The four switches live on this device. System banners ask the
 * platform only when the switch is turned on: a browser will not prompt on its own, and a
 * refusal leaves the switch off.
 */
export function NotificationSettings(
  props: { phone?: boolean; header?: JSX.Element } = {},
) {
  const notes = NotificationPreferences();
  async function setSystem(next: boolean) {
    if (!next) {
      notes.setSystem(false);
      return;
    }
    try {
      const permission = await Notifications.requestPermission();
      notes.setSystem(permission === "granted");
    } catch {
      notes.setSystem(false);
    }
  }
  return (
    <SmoothScroll style={grow} scrollbar={false}>
      <SettingsPageContainer phone={props.phone}>
        {props.header}
        <SettingGroup>
          <SettingRow
            name={uiText("systemNotifications")}
            hint={uiText("systemNotificationsHint")}
          >
            <ToggleSwitch
              label={uiText("systemNotifications")}
              checked={notes.system()}
              onChange={(next) => void setSystem(next)}
            />
          </SettingRow>
          <SettingRow
            name={uiText("notificationSound")}
            hint={uiText("notificationSoundHint")}
          >
            <ToggleSwitch
              label={uiText("notificationSound")}
              checked={notes.sound()}
              onChange={notes.setSound}
            />
          </SettingRow>
          <SettingRow name={uiText("appBadge")} hint={uiText("appBadgeHint")}>
            <ToggleSwitch
              label={uiText("appBadge")}
              checked={notes.badge()}
              onChange={notes.setBadge}
            />
          </SettingRow>
          <SettingRow
            name={uiText("islandToggle")}
            hint={uiText("islandToggleHint")}
          >
            <ToggleSwitch
              label={uiText("islandToggle")}
              checked={notes.island()}
              onChange={notes.setIsland}
            />
          </SettingRow>
        </SettingGroup>
      </SettingsPageContainer>
    </SmoothScroll>
  );
}

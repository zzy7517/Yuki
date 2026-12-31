import { type JSX, Notifications } from "nsh";

import { uiText } from "../../i18n";
import { NotificationPreferences } from "../../services/notification-preferences";
import {
  SettingGroup,
  SettingRow,
  SettingSwitch,
  grow,
  SmoothScroll,
  ToggleSwitch,
} from "../../ui";
import { SettingsPageContainer } from "./layout";

/**
 * Settings › Notifications. The four switches live on this device. System banners ask the
 * platform only when the switch is turned on: a browser will not prompt on its own, and a
 * refusal leaves the switch off.
 */
export function NotificationSettings(
  props: { phone?: boolean; header?: JSX.Element } = {},
): JSX.Element {
  const notes = NotificationPreferences();
  async function setSystem(next: boolean): Promise<void> {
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
          <SettingSwitch
            name={uiText("notificationSound")}
            hint={uiText("notificationSoundHint")}
            checked={notes.sound()}
            onChange={(next) => {
              notes.setSound(next);
            }}
          />
          <SettingSwitch
            name={uiText("appBadge")}
            hint={uiText("appBadgeHint")}
            checked={notes.badge()}
            onChange={(next) => {
              notes.setBadge(next);
            }}
          />
          <SettingSwitch
            name={uiText("islandToggle")}
            hint={uiText("islandToggleHint")}
            checked={notes.island()}
            onChange={(next) => {
              notes.setIsland(next);
            }}
          />
        </SettingGroup>
      </SettingsPageContainer>
    </SmoothScroll>
  );
}

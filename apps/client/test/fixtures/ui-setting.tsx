import { mount, signal, Storage, Text, View } from "nsh";
import { ActionItem, ActionMenu, Field } from "../../src/components";
import { ToggleSwitch } from "../../src/ui/selection-controls";
import { Screen } from "../../src/components/theme";
import { space } from "../../src/components/tokens";
import {
  settingFieldStyle,
  SettingCell,
  SettingGroup,
  SettingRow,
  settingTriggerStyle,
} from "../../src/ui";

// A settings group and a setting of each kind, as Settings draws them: a group titled outside
// its card, a row with a menu, one with a switch, a cell of the group's own, and a row whose
// typed value is refused. Storage `phone` draws the phone's rows.

function Fixture(props: { phone: boolean }) {
  const images = signal("Compact");
  const rail = signal(false);
  const minutes = signal("3");
  return (
    <Screen.Provider value={() => (props.phone ? "phone" : "desktop")}>
      <View style={{ width: props.phone ? 390 : 544 }}>
        <SettingGroup
          title="Reading"
          testID="group"
          actions={<Text>Export</Text>}
        >
          <SettingRow
            testID="row-images"
            name="Images"
            hint="How images in messages are shown"
            wide
          >
            <ActionMenu
              label="Images"
              value={images()}
              triggerStyle={settingTriggerStyle()}
            >
              <ActionItem
                label="Compact"
                checked={images() === "Compact"}
                onSelect={() => images.set("Compact")}
              />
              <ActionItem
                label="Expanded"
                checked={images() === "Expanded"}
                onSelect={() => images.set("Expanded")}
              />
            </ActionMenu>
          </SettingRow>
          <SettingRow
            testID="row-rail"
            name="Conversation rail"
            hint="Marks for recent messages"
          >
            <ToggleSwitch
              label="Conversation rail"
              checked={rail()}
              onChange={rail.set}
            />
          </SettingRow>
          <SettingCell testID="cell-extra" style={{ padding: space[12] }}>
            <Text>Extra cell</Text>
          </SettingCell>
        </SettingGroup>
        <SettingGroup testID="group-minutes">
          <SettingRow
            testID="row-minutes"
            name="Minutes"
            hint="Whole minutes"
            error="Enter a whole number"
            wide
          >
            <Field
              label="Minutes"
              value={minutes()}
              onChange={minutes.set}
              style={settingFieldStyle(72, true)}
            />
          </SettingRow>
        </SettingGroup>
      </View>
    </Screen.Provider>
  );
}

void Storage.getItem("phone").then((phone) =>
  mount(() => <Fixture phone={phone === "1"} />),
);

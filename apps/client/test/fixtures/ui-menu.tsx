import { mount, signal, Text, View } from "nsh";
import { ActionItem, ActionMenu, Icon, icon } from "../../src/ui";

function App() {
  const chosen = signal("none");
  return (
    <View style={{ gap: 8 }}>
      <ActionMenu label="Options" value={chosen()}>
        <ActionItem
          label="Rename"
          checked={chosen() === "Rename"}
          onSelect={() => {
            chosen.set("Rename");
          }}
        />
        <ActionItem
          label="Archive"
          tone="red"
          onSelect={() => {
            chosen.set("Archive");
          }}
        />
      </ActionMenu>
      <ActionMenu label="Value without caret" value="Loading" noCaret>
        <ActionItem label="Only" onSelect={() => {}} />
      </ActionMenu>
      <ActionMenu
        label="Leading without caret"
        noCaret
        leading={
          <Icon
            name="sort"
            size={icon.sm}
            tone="muted"
            testID="leading-sort-icon"
          />
        }
      >
        <ActionItem label="Recent" onSelect={() => {}} />
      </ActionMenu>
      <ActionMenu
        label="Icon with noCaret"
        noCaret
        icon="more"
        iconSize={icon.sm}
      >
        <ActionItem label="Settings" onSelect={() => {}} />
      </ActionMenu>
      <ActionMenu label="Default more icon" iconSize={icon.sm}>
        <ActionItem label="Settings" onSelect={() => {}} />
      </ActionMenu>
      <Text>{`chosen:${chosen()}`}</Text>
    </View>
  );
}

mount(() => <App />);

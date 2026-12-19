import { colorScheme, mount, View } from "nsh";
import { Button, Palette, palette } from "../../src/components";
import { space } from "../../src/components/tokens";
import { NavItem } from "../../src/navigation/sidebar";
import { Segmented } from "../../src/ui";

// The three places a palette's brand shows (docs/DESIGN.md §3), each on its own: a primary
// button, a row chosen in the sidebar (beside one that is not) and an unread count over an icon;
// and what is not one of them, a chosen segment.
const noop = () => {};

function Fixture() {
  return (
    <Palette.Provider value={() => palette(colorScheme())}>
      <View style={{ gap: space[8], padding: space[8] }}>
        <Button label="Create chat" tone="primary" onPress={noop} />
        <NavItem
          item={["chat", "chat", "chat"]}
          layout="desktop"
          selected
          onPress={noop}
        />
        <NavItem
          item={["tasks", "tasks", "tasks"]}
          layout="desktop"
          selected={false}
          onPress={noop}
        />
        <NavItem
          item={["pending", "pending", "bell"]}
          layout="tablet"
          selected={false}
          count={3}
          onPress={noop}
        />
        <Segmented
          options={[
            { value: "board", label: "Board" },
            { value: "list", label: "List" },
          ]}
          value="board"
          onChange={noop}
        />
      </View>
    </Palette.Provider>
  );
}

mount(Fixture);

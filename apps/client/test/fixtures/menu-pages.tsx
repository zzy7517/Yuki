import {
  ActionItem,
  ActionMenu,
  ActionSub,
  type Layout,
  Screen,
} from "../../src/ui";
import { mount, signal, Text, View, windowSize } from "nsh";

function layoutOf(width: number): Layout {
  return width < 600 ? "phone" : width < 1200 ? "tablet" : "desktop";
}

function Fixture() {
  const chosen = signal("nothing");
  const sort = signal("Newest");
  const layout = () => layoutOf(windowSize().width);
  return (
    <Screen.Provider value={layout}>
      <View style={{ flex: 1, padding: 16, gap: 16 }}>
        <Text>{`Chose ${chosen()}`}</Text>
        <View style={{ flexDirection: "row", gap: 16 }}>
          <ActionMenu label="Views" sheetTitle="View">
            <ActionItem
              label="Rename"
              onSelect={() => {
                chosen.set("Rename");
              }}
            />
            <ActionSub id="sort" label="Sort" value={sort}>
              <ActionItem
                label="Newest"
                checked={sort() === "Newest"}
                onSelect={() => {
                  sort.set("Newest");
                  chosen.set("Newest");
                }}
              />
              <ActionItem
                label="Oldest"
                checked={sort() === "Oldest"}
                onSelect={() => {
                  sort.set("Oldest");
                  chosen.set("Oldest");
                }}
              />
            </ActionSub>
            <ActionSub id="scope" label="Scope">
              <ActionItem
                label="Mine"
                onSelect={() => {
                  chosen.set("Mine");
                }}
              />
            </ActionSub>
            <ActionItem
              label="Delete"
              onSelect={() => {
                chosen.set("Delete");
              }}
            />
          </ActionMenu>
        </View>
      </View>
    </Screen.Provider>
  );
}

mount(Fixture);

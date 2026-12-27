import { Button, Label, Palette, SafeArea, Screen, space } from "../../src/ui";
import { mount, signal, View } from "nsh";
import { palette } from "../../src/components";

import { canSaveFiles, createFileSaver } from "../../src/services/file-saver";

// Whether a saved file has somewhere to go, as the app asks it, and one save attempted: what it
// did (or why it refused) shows beside the button.

function Fixture() {
  const c = () => palette("light");
  const saver = createFileSaver();
  const outcome = signal("");
  async function save() {
    try {
      await saver.save(new Uint8Array([1, 2, 3]), "note.txt", "text/plain");
      outcome.set(`saved:${Boolean(saver.savedPath())}`);
    } catch (error) {
      outcome.set(`refused:${(error as Error).message}`);
    }
  }
  return (
    <Palette.Provider value={c}>
      <Screen.Provider value={() => "desktop"}>
        <SafeArea style={{ backgroundColor: c().canvas, padding: space[16] }}>
          <View style={{ gap: space[12], alignItems: "flex-start" }}>
            <Label>{`savable:${canSaveFiles() ? "yes" : "no"}`}</Label>
            <Button label="Save one" onPress={() => void save()} />
            <Label>{outcome()}</Label>
          </View>
        </SafeArea>
      </Screen.Provider>
    </Palette.Provider>
  );
}

mount(Fixture);

import { keymap, mount, signal, Text, View } from "nsh";
import { Button } from "../../src/ui";
import { shortcuts } from "../../src/ui/behaviors";

// The app's shortcuts by name, each bound once and named on a button, as a form's Save and Send
// buttons are.
function App() {
  const pressed = signal("");
  keymap.bind(
    {
      [shortcuts.palette]: () => {
        pressed.set("palette");
      },
      [shortcuts.save]: () => {
        pressed.set("save");
      },
      [shortcuts.modEnter]: () => {
        pressed.set("send");
      },
    },
    { when: "always" },
  );
  return (
    <View style={{ gap: 12, padding: 16 }}>
      <Button
        label="Send"
        shortcut={shortcuts.modEnter}
        onPress={() => {
          pressed.set("pressed send");
        }}
      />
      <Button
        label="Save"
        shortcut={shortcuts.save}
        onPress={() => {
          pressed.set("pressed save");
        }}
      />
      <Text testID="pressed">{pressed()}</Text>
    </View>
  );
}

mount(() => <App />);

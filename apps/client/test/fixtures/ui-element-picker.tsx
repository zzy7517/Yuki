import { mount, signal, Text, View, type JSX } from "nsh";
import { createElementPicker } from "../../src/ui/element-picker";

function App(): JSX.Element {
  const picker = createElementPicker();
  picker.set(true);
  const finished = signal(0);
  async function copy(restart: boolean): Promise<void> {
    const pending = picker.copy({
      component: "Demo",
      source: "demo.tsx",
      measure: () => undefined,
    });
    if (restart) {
      picker.set(false);
      picker.set(true);
    }
    await pending;
    finished.update((count) => count + 1);
  }
  return (
    <View>
      <View testID="copy-and-restart" onPress={() => void copy(true)}>
        <Text>Copy and restart</Text>
      </View>
      <View testID="copy" onPress={() => void copy(false)}>
        <Text>Copy</Text>
      </View>
      <Text>{`finished:${finished()}`}</Text>
      <Text>{`notice:${picker.notice() ?? "none"}`}</Text>
    </View>
  );
}

mount(() => <App />);

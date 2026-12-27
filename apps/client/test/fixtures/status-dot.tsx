import { Button, dotSize, StatusDot, space } from "../../src/ui";
import { mount, signal, Text, View } from "nsh";

// The mark of a state (docs/DESIGN.md §9), each face on its own with a test id: a disc, a
// failure's cross, a dot too small for a cross, and one under way that can be told to be still.
const blue = "#006cb5";
const red = "#c61623";

function App() {
  const running = signal(true);
  return (
    <View style={{ flexDirection: "row", gap: 16, padding: 16 }}>
      <StatusDot color={blue} testID="disc" />
      <StatusDot color={red} failed testID="cross" />
      <StatusDot color={red} size={space[4]} failed testID="small" />
      <StatusDot
        color={blue}
        running={running()}
        size={space[16]}
        testID="running"
      />
      <Button
        label="Be still"
        onPress={() => {
          running.set(false);
        }}
      />
      <Text>{`${dotSize}`}</Text>
    </View>
  );
}

mount(() => <App />);

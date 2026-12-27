import { mount, Text, View } from "nsh";

import { hint, Tooltip, colors } from "../../src/ui";

function App() {
  const c = colors();
  return (
    <View>
      <View tooltip={hint("Quick hint", c)}>
        <Text>Hover target</Text>
      </View>
      <View
        tooltip={
          <Tooltip>
            <Text>Rich tip</Text>
          </Tooltip>
        }
      >
        <Text>Rich target</Text>
      </View>
    </View>
  );
}

mount(() => <App />);

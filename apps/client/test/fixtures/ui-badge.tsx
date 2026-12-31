import { mount, View } from "nsh";

import { Badge, dotSize, StatusDot, colors } from "../../src/ui";

function App() {
  const c = colors();
  return (
    <View>
      <Badge label="Running" tone="blue" testID="running-badge" />
      <Badge label="Needs setup" tone="warning" size="caption" />
      <Badge label="Locked" tone="neutral" icon="lock" />
      <StatusDot color={c().green} size={dotSize} />
    </View>
  );
}

mount(() => <App />);

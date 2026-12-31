import { mount, signal, Text, View } from "nsh";
import { Segmented, Tabs } from "../../src/ui";

function App() {
  const tab = signal<"models" | "connection">("models");
  const view = signal<"board" | "list" | "plan">("board");
  const delivery = signal<"now" | "later" | "never">("now");
  return (
    <View>
      <Tabs
        value={tab()}
        options={[
          { value: "models", label: "Models", count: 4 },
          { value: "connection", label: "Connection" },
        ]}
        onChange={tab.set}
      />
      <Segmented
        value={view()}
        options={[
          { value: "board", label: "Board" },
          { value: "list", label: "List" },
          { value: "plan", label: "Plan" },
        ]}
        onChange={view.set}
      />
      <Segmented
        choice
        value={delivery()}
        options={[
          { value: "now", label: "Send now" },
          { value: "later", label: "Queue" },
          { value: "never", label: "Unavailable", disabled: true },
        ]}
        onChange={(next) => {
          delivery.set(next);
        }}
      />
      <Text>{`delivery:${delivery()}`}</Text>
      <Text>{`tab:${tab()} view:${view()}`}</Text>
    </View>
  );
}

mount(() => <App />);

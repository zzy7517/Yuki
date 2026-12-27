import { mount, signal, Text, View } from "nsh";
import { paneWidth } from "../../src/app/pane-width";
import { Empty, Header } from "../../src/ui";
import { PaneHandle } from "../../src/components/split-pane";

function App() {
  const backs = signal(0);
  return (
    <View style={{ flex: 1 }}>
      <Header
        title="Workspace"
        subtitle="Ready"
        subtitleTone="green"
        count={3}
        onBack={() => {
          backs.set(backs() + 1);
        }}
      />
      <Text>{`backs:${backs()} width:${paneWidth("sidebar")}`}</Text>
      <View style={{ position: "relative", width: 320, height: 120 }}>
        <Empty
          title="Nothing yet"
          description="Items will appear here"
          width="narrow"
        />
        <PaneHandle pane="sidebar" />
      </View>
    </View>
  );
}

mount(() => <App />);

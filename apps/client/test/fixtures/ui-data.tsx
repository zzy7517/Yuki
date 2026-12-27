import { mount, View, windowSize } from "nsh";

import { CodeBlock, Descriptions, Screen } from "../../src/ui";

mount(() => (
  <Screen.Provider
    value={() => (windowSize().width < 600 ? "phone" : "desktop")}
  >
    <View>
      <Descriptions
        items={[
          { label: "Project", value: "North" },
          { label: "Folder", value: "work/north" },
        ]}
      />
      <CodeBlock
        title="Log"
        code={"first\r\nsecond\r\nlast\r\n"}
        copyLabel="Copy log"
        tailLines={2}
      />
    </View>
  </Screen.Provider>
));

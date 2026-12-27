import { type TextPlugin, createTextSystem } from "../../src/components/editor";
import { mount, signal, Text, View } from "nsh";

import { richText } from "../../src/components/editor/plugins/rich-text";

// A plugin with both halves: in the editor it counts the editors made with it and its style passes,
// where the text is shown it draws `#12` as a ticket and stays distinct from another plugin of the
// same name.
const editors = signal(0);
const editorLooks = signal(0);
const viewLooks = signal<readonly string[]>([]);
const ticket: TextPlugin = {
  name: "ticket",
  editor: {
    setup: () => {
      editors.set(editors() + 1);
    },
  },
  styles: {
    editor: () => {
      queueMicrotask(() => {
        editorLooks.set(editorLooks() + 1);
      });
      return {};
    },
    view: () => {
      queueMicrotask(() => {
        if (!viewLooks().includes("first")) {
          viewLooks.set([...viewLooks(), "first"]);
        }
      });
      return {};
    },
  },
  view: {
    extensions: [{ name: "ticket", pattern: "#(\\d+)" }],
    renderCustom: {
      ticket: (node) => (
        <View accessibilityLabel={`Ticket ${node.attributes?.["1"] ?? ""}`}>
          <Text>{node.text ?? ""}</Text>
        </View>
      ),
    },
  },
};
const anotherTicket: TextPlugin = {
  name: "ticket",
  styles: {
    view: () => {
      queueMicrotask(() => {
        if (!viewLooks().includes("second")) {
          viewLooks.set([...viewLooks(), "second"]);
        }
      });
      return {};
    },
  },
};
const system = createTextSystem([richText(), ticket]);
const secondSystem = createTextSystem([richText(), anotherTicket]);

function Fixture() {
  const handle = system.createEditor({ text: { text: "see #12" } });
  return (
    <View style={{ padding: 16, gap: 8 }}>
      <system.Editor editor={handle} label="Editor" />
      <system.View
        text={{ text: "Fixed in #12, see\nthe log." }}
        label="Shown"
      />
      <secondSystem.View text={{ text: "Second view" }} label="Second" />
      <Text>{() => `editors: ${editors()}`}</Text>
      <Text>{() => `editor-looks: ${editorLooks()}`}</Text>
      <Text>{() => `view-looks: ${viewLooks().length}`}</Text>
    </View>
  );
}

mount(Fixture);

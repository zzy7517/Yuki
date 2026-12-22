import { mount, signal, Text, View } from "nsh";
import { Terminal, type TerminalRef } from "nsh/base";
import { chatText } from "../../src/components/editor";
import {
  selectShown,
  shownSelection,
  takeShownCopies,
} from "../../src/components/editor/shown-selection";
import { SettingGroup } from "../../src/ui/setting";
import { Selectable } from "../../src/ui/selectable";

function MountedShownOwner(props: { onSelect: (fn: () => void) => void }) {
  const owner = {};
  takeShownCopies(owner);
  props.onSelect(() =>
    selectShown(owner, "ToolOutputLine", () => "ToolOutputLine"),
  );
  return (
    <Selectable testID="selectable-box">
      <Text>Selectable tool output</Text>
      <Selectable testID="nested-selectable">
        <Text>Nested failure detail</Text>
      </Selectable>
    </Selectable>
  );
}

function SelectableCopyFixture() {
  const editor = chatText.createEditor({});
  const showSelectable = signal(true);
  const termBytes = signal<string[]>([]);
  let triggerSelect: (() => void) | undefined;
  let termRef: TerminalRef | undefined;

  return (
    <View style={{ flex: 1, padding: 16, gap: 8 }}>
      <If when={showSelectable()}>
        <MountedShownOwner
          onSelect={(fn) => {
            triggerSelect = fn;
          }}
        />
      </If>
      <SettingGroup title="http://127.0.0.1:4193" selectableTitle>
        <Text>Host group body</Text>
      </SettingGroup>

      <View testID="select-shown" onPress={() => triggerSelect?.()}>
        <Text>SelectShown</Text>
      </View>
      <View
        testID="unmount-selectable"
        onPress={() => showSelectable.set(false)}
      >
        <Text>UnmountSelectable</Text>
      </View>
      <View testID="focus-terminal" onPress={() => termRef?.focus()}>
        <Text>FocusTerminal</Text>
      </View>

      <chatText.Editor editor={editor} label="Message" />
      <Terminal
        ref={(node) => {
          termRef = node ?? undefined;
        }}
        testID="terminal"
        onData={({ data }) =>
          termBytes.set([...termBytes(), JSON.stringify(data)])
        }
        style={{ height: 48 }}
      />

      <Text>{`hasShown:${Boolean(shownSelection())}`}</Text>
      <Text>{`termBytes:${termBytes().join(",")}`}</Text>
    </View>
  );
}

mount(SelectableCopyFixture);

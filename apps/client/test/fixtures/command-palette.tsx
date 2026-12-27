import { type ViewRef, keymap, mount, signal, Text, View } from "nsh";

import { Button } from "../../src/ui";
import {
  CommandPalette,
  type PaletteCommand,
} from "../../src/components/command-palette";

import {
  createFocusAreas,
  FocusAreas,
  useFocusArea,
} from "../../src/app/focus-areas";

const groups = [
  { id: "g1", name: "Kitchen", projects: ["Alpha", "Beta"] },
  { id: "g2", name: "Garden" },
];

const tasks = [
  {
    id: "t1",
    number: 12,
    title: "Rewrite the readme",
    projects: ["Omi", "Orion"],
  },
  { id: "t2", number: 34, title: "Sort the garden" },
];

function App() {
  const open = signal(false);
  const ran = signal("");
  const here = signal("");
  const setHere = (id: string) => {
    here.set(id);
  };
  const panelShown = signal(true);
  const areas = createFocusAreas();
  keymap.bind(
    "mod+k",
    () => {
      open.set(true);
    },
    { when: "always" },
  );
  keymap.bind(
    {
      f6: () => {
        areas.next();
      },
      "shift+f6": () => {
        areas.next(true);
      },
    },
    { when: "always" },
  );
  const commands = (): PaletteCommand[] => [
    {
      id: "search",
      label: "Search",
      icon: "search",
      run: () => {
        ran.set("ran search");
      },
    },
    {
      id: "settings",
      label: "Settings",
      icon: "settings",
      run: () => {
        ran.set("ran settings");
      },
    },
    {
      id: "new-group",
      label: "New group",
      icon: "plus",
      run: () => {
        ran.set("ran new group");
      },
    },
  ];
  return (
    <FocusAreas.Provider value={areas}>
      <View style={{ gap: 8, padding: 12 }}>
        <Button
          label="Open palette"
          onPress={() => {
            open.set(true);
          }}
        />
        <Button
          label="Hide panel"
          onPress={() => {
            panelShown.set(false);
          }}
        />
        <Area id="sidebar" here={here} setHere={setHere} />
        <Area id="timeline" here={here} setHere={setHere} />
        <Area id="composer" here={here} setHere={setHere} />
        <If when={panelShown()}>
          <Area id="panel" here={here} setHere={setHere} />
        </If>
        <View testID="stray" role="region" focusable accessibilityLabel="Stray">
          <Text>Stray</Text>
        </View>
        <CommandPalette
          open={open()}
          phone={false}
          onClose={() => {
            open.set(false);
          }}
          groups={() => groups}
          tasks={() => tasks}
          commands={commands}
          onGroup={(id) => {
            ran.set(`ran group ${id}`);
          }}
          onTask={(id) => {
            ran.set(`ran task ${id}`);
          }}
        />
        <Text>{`focus:${here()}`}</Text>
        <Text>{ran()}</Text>
      </View>
    </FocusAreas.Provider>
  );
}

function Area(props: {
  id: string;
  here: () => string;
  setHere: (id: string) => void;
}) {
  const node = signal<ViewRef | null>(null);
  useFocusArea({
    id: props.id,
    focus: () => {
      props.setHere(props.id);
      node()?.focus();
    },
    focused: () => props.here() === props.id,
  });
  return (
    <View
      ref={(ref) => {
        node.set(ref);
      }}
      testID={`area:${props.id}`}
      role="region"
      focusable
      accessibilityLabel={props.id}
      onFocusIn={() => {
        props.setHere(props.id);
      }}
      style={{ padding: 4 }}
    >
      <Text>{`area ${props.id}`}</Text>
    </View>
  );
}

mount(() => <App />);

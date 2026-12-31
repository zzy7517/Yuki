import type { ProvidersView } from "@yuki/client-contracts";
import { mount, signal, Text, View } from "nsh";

import { createHost, Host } from "../../src/services/host";
import { LeaderSelect } from "../../src/components/leader-select";
import { ModelSelect } from "../../src/components/host-model-picker";
import { Label, LayoutSelect, Screen } from "../../src/ui";

const choices = [
  { value: "alpha", title: "Alpha" },
  { value: "beta", title: "Beta" },
  { value: "gamma", title: "Gamma" },
];

const branchChoices = [
  { value: "", title: "Reset to automatic" },
  { value: "origin/main", title: "origin/main" },
  {
    value:
      "origin/feature/very-long-branch-name-that-must-truncate-on-one-line",
    title:
      "origin/feature/very-long-branch-name-that-must-truncate-on-one-line",
  },
  { value: "origin/release-2.0", title: "origin/release-2.0" },
];

const skillChoices = [
  { value: "macbook", title: "MacBook Pro", suffix: "Primary" },
  { value: "linux-box", title: "Linux Box" },
];

const providersConfig: ProvidersView = {
  revision: "r1",
  providers: [
    {
      id: "llm",
      name: "Gateway",
      kind: "openai-compatible",
      baseUrl: "",
      hasApiKey: true,
      models: [
        { id: "claude-sonnet", name: "Claude Sonnet" },
        { id: "gpt-5", name: "GPT-5" },
      ],
    },
  ],
};

function App() {
  const host = createHost();
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      ...state.targets,
      providers: {
        version: 1,
        revisions: {},
        sections: { config: providersConfig },
      },
    },
  }));
  const desktopValue = signal("alpha");
  const branchValue = signal("origin/main");
  const phoneValue = signal("alpha");
  const skillValue = signal("macbook");
  const desktopModel = signal("llm:claude-sonnet");
  const phoneModel = signal("llm:claude-sonnet");
  const creatingAgent = signal(false);
  return (
    <Host.Provider value={host}>
      <View style={{ padding: 16, gap: 12 }}>
        <LayoutSelect
          accessibilityLabel="Desktop select"
          items={choices}
          value={desktopValue()}
          onChange={({ value }) => {
            desktopValue.set(value ?? "alpha");
          }}
          trigger={<Label>{desktopValue()}</Label>}
        />
        <Text>{`desktop:${desktopValue()}`}</Text>
        <LayoutSelect
          accessibilityLabel="Toolbar version"
          items={choices}
          value={desktopValue()}
          onChange={({ value }) => {
            desktopValue.set(value ?? "alpha");
          }}
        />

        <LayoutSelect
          accessibilityLabel="Branch select"
          searchable
          mono
          menuWidth={288}
          searchPlaceholder="Search branches"
          searchAccessibilityLabel="Search branches"
          emptyText="No matching remote branches"
          items={branchChoices}
          value={branchValue()}
          onChange={({ value }) => {
            branchValue.set(value ?? "");
          }}
          trigger={<Label>{branchValue() || "auto"}</Label>}
        />
        <Text>{`branch:${branchValue()}`}</Text>

        <View testID="desktop-model">
          <ModelSelect value={desktopModel()} onChange={desktopModel.set} />
        </View>
        <Text>{`desktop-model:${desktopModel()}`}</Text>

        <Screen.Provider value={() => "phone"}>
          <LayoutSelect
            accessibilityLabel="Phone select"
            items={choices}
            value={phoneValue()}
            onChange={({ value }) => {
              phoneValue.set(value ?? "alpha");
            }}
            trigger={<Label>{phoneValue()}</Label>}
          />
          <View testID="phone-model">
            <ModelSelect value={phoneModel()} onChange={phoneModel.set} />
          </View>
        </Screen.Provider>
        <Text>{`phone:${phoneValue()}`}</Text>
        <Text>{`skill:${skillValue()}`}</Text>
        <Text>{`phone-model:${phoneModel()}`}</Text>
        <LayoutSelect
          accessibilityLabel="Styled select"
          searchable
          items={choices}
          itemStyle={[{ minHeight: 48 }, false, [{ minHeight: 40 }, null]]}
          trigger={<Label>Styled</Label>}
        />
        <LeaderSelect
          value={undefined}
          machineId={undefined}
          candidates={() => []}
          onChange={() => {}}
          onCreateAgent={() => {
            creatingAgent.set(true);
          }}
        />
        <If when={creatingAgent()}>
          <Text>Creating agent</Text>
        </If>
      </View>
    </Host.Provider>
  );
}

mount(() => <App />);

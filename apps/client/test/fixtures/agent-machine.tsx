import type { Layout } from "../../src/components";
import { Button, Screen } from "../../src/components";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";
import { AgentEditor } from "../../src/pages/settings/agents/editor";
import { SshPromptDialog } from "../../src/pages/settings/ssh/ssh-prompt-dialog";
import { Host } from "../../src/services/host";
import { placesFakeHost } from "./places-fake";

// The agent editor on the host of `places-fake.ts` (whose variants this fixture's URL names): the
// creator, or the editor of the agent saved on lab (whose link may be down: "edit-lab"). With
// "refuse-runtime-unavailable" in the URL, a button asks for what the host refuses, through the
// host's `action` (the error bar's path), and the error is written out. Every call is logged
// after it. It once shared a fixture with the new-group dialog, which is gone with the wizard.
function Fixture() {
  const variant = UrlScheme.url() ?? "";
  const { host, calls } = placesFakeHost(variant);
  // With "agent" in the URL, the agent creator.
  const creator = variant.includes("agent");
  // With "refuse-runtime-unavailable" in the URL, a button asks for what the host refuses.
  const refusing = /refuse-(runtime-unavailable|fixed|unknown-runtime)/.test(
    variant,
  );
  const width = windowSize().width;
  const layout = (): Layout =>
    width < 600 ? "phone" : width < 1200 ? "tablet" : "desktop";
  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <View
          style={{ flex: 1, padding: 24, gap: 12, alignItems: "flex-start" }}
        >
          {/* "edit-lab": the editor of the agent saved on lab (whose link may be down). */}
          <If when={variant.includes("edit-lab")}>
            <AgentEditor id="a-lab" phone={false} onClose={() => {}} />
          </If>
          <If when={creator && !variant.includes("edit-lab")}>
            <AgentEditor phone={false} onClose={() => {}} />
          </If>
          <If when={refusing}>
            <Button
              label="Make a Codex agent on lab"
              onPress={() =>
                void host.action(() =>
                  host.call("agents", "create", {
                    name: "Codex on lab",
                    runtime: "codex",
                    machineId: "m-lab",
                  }),
                )
              }
            />
          </If>
        </View>
      </Screen.Provider>
      <SshPromptDialog phone={layout() === "phone"} />
      <Text>{host.error()}</Text>
      <Text>{calls().join("\n")}</Text>
    </Host.Provider>
  );
}

mount(Fixture);

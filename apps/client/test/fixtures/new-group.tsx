import type { Layout } from "../../src/components";
import { Button, Screen } from "../../src/components";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";
import { NewGroup } from "../../src/pages/new-group";
import { AgentEditor } from "../../src/pages/settings/agents/editor";
import { SshPromptDialog } from "../../src/pages/settings/ssh/ssh-prompt-dialog";
import { Host } from "../../src/services/host";
import { placesFakeHost } from "./places-fake";

// A new group on the host of `places-fake.ts` (whose variants this fixture's URL names): from
// the sidebar, with no project picked, or from a project's page with it picked already. What is
// opened is written as `Opened: <ids>`; every call is logged after it.
function Fixture() {
  const variant = UrlScheme.url() ?? "";
  const { host, calls } = placesFakeHost(variant);
  const open = signal<"" | "new" | "alpha">("");
  // With "agent" in the URL, the agent creator instead of the group dialog.
  const creator = variant.includes("agent");
  // With "refuse-runtime-unavailable" in the URL, a button asks for what the host refuses, through the host's
  // `action` (the error bar's path), and the error is written out.
  const refusing = /refuse-(runtime-unavailable|fixed|unknown-runtime)/.test(
    variant,
  );
  const opened = signal<string[]>([]);
  const width = windowSize().width;
  const layout = (): Layout =>
    width < 600 ? "phone" : width < 1200 ? "tablet" : "desktop";
  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <View
          style={{ flex: 1, padding: 24, gap: 12, alignItems: "flex-start" }}
        >
          <Button label="New group" onPress={() => open.set("new")} />
          {/* "edit-lab": the editor of the agent saved on lab (whose link may be down). */}
          <If when={variant.includes("edit-lab")}>
            <AgentEditor id="a-lab" phone={false} onClose={() => {}} />
          </If>
          <If when={creator && !variant.includes("edit-lab")}>
            <AgentEditor phone={false} onClose={() => {}} />
          </If>
          <Button
            label="New group in alpha"
            onPress={() => open.set("alpha")}
          />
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
      <If when={open() !== ""}>
        <NewGroup
          layout={layout()}
          scene={variant.includes("scene=group") ? "group" : "chat"}
          projectId={open() === "alpha" ? "p-local-alpha" : undefined}
          onClose={() => open.set("")}
          onOpen={(id) => {
            open.set("");
            opened.update((all) => [...all, id]);
          }}
        />
      </If>
      <SshPromptDialog phone={layout() === "phone"} />
      <Text>{`Opened: ${opened().join(",")}`}</Text>
      <Text>{host.error()}</Text>
      <Text>{calls().join("\n")}</Text>
    </Host.Provider>
  );
}

mount(Fixture);

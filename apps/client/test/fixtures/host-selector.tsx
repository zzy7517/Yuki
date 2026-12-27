import { type Layout, Screen } from "../../src/ui";

import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";
import { ToastStack } from "../../src/components/toast";
import { HostSelector } from "../../src/pages/hosts/host-selector";
import { SshPromptDialog } from "../../src/pages/settings/ssh/ssh-prompt-dialog";
import { Host } from "../../src/services/host";
import { sshFakeHost } from "./ssh-fake";

// The host picker, over the host of `ssh-fake.ts` (whose variants this fixture's URL names):
// this computer, then each SSH host with how its connection stands. What it picks is written
// as `pick <machineId>` (the primary machine's id for this computer), and the trigger names
// what is picked.
function Fixture() {
  const variant = UrlScheme.url() ?? "";
  const { host, calls } = sshFakeHost(variant);
  const value = signal<string | undefined>(undefined);
  const width = windowSize().width;
  const layout = (): Layout =>
    width < 600 ? "phone" : width < 1200 ? "tablet" : "desktop";
  const picks = signal<string[]>([]);
  /** What came of a connection the picker brought up: `settled <host id> <status>`. */
  const settled = signal<string[]>([]);
  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <View style={{ flex: 1, padding: 24 }}>
          <HostSelector
            layout={layout()}
            value={value()}
            onChange={(machineId) => {
              value.set(machineId);
              picks.update((all) => [...all, String(machineId)]);
            }}
            // What came of a connection brought up here is written too: up, or given up.
            onSettled={
              variant.includes("settled")
                ? (one) => {
                    settled.update((all) => [
                      ...all,
                      `settled ${one.id} ${one.connection?.status ?? "none"}`,
                    ]);
                  }
                : undefined
            }
          />
        </View>
      </Screen.Provider>
      {/* What came of a connection the picker brought up is a toast (`App.tsx` draws these). */}
      <SshPromptDialog phone={layout() === "phone"} />
      <ToastStack phone={() => layout() === "phone"} />
      <Text>
        {[
          ...calls(),
          ...picks().map((one) => `pick ${one}`),
          ...settled(),
        ].join("\n")}
      </Text>
    </Host.Provider>
  );
}

mount(Fixture);

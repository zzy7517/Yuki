import type { Layout } from "../../src/components";
import { Screen } from "../../src/components";
import { NotificationHost } from "../../src/components/notifications";
import { mount, Text, UrlScheme, View, windowSize } from "nsh";
import { LogsSettings } from "../../src/pages/settings/logs";
import { Settings } from "../../src/pages/settings/settings";
import { SshPromptDialog } from "../../src/pages/settings/ssh/ssh-prompt-dialog";
import { Host } from "../../src/services/host";
import { sshFakeHost } from "./ssh-fake";

// Settings › Machines on a host with SSH hosts (`ssh-fake.ts`, whose variants this fixture's
// URL names): from a row a connection is brought up or taken down, and what came of it is read
// off the row; from its menu a connection is tested, the host edited, its details shown, or it
// is forgotten. The dialog that asks for the word ssh waits for is drawn once over everything,
// as the app draws it.
const noop = () => {};

function Fixture() {
  const variant = UrlScheme.url() ?? "";
  const standaloneLogs = variant.includes("standalone-logs");
  const { host, calls } = sshFakeHost(variant);
  const width = windowSize().width;
  const layout = (): Layout =>
    width < 600 ? "phone" : width < 1200 ? "tablet" : "desktop";
  return (
    <Host.Provider value={host}>
      {/* What a menu reads to know a sheet from a popup, as the app provides it. */}
      <Screen.Provider value={layout}>
        <View style={{ flex: 1 }}>
          <If
            when={standaloneLogs}
            else={
              <Settings
                initial={variant.includes("initial-logs") ? "Logs" : "Machines"}
                layout={layout()}
                theme="light"
                chatWidth="standard"
                chatRail
                paletteId="default"
                onTheme={noop}
                onPalette={noop}
                onChatWidth={noop}
                onChatRail={noop}
                onFonts={noop}
                onConnect={noop}
                onTask={noop}
                onClose={noop}
              />
            }
          >
            <LogsSettings layout={layout()} onMachines={noop} onBack={noop} />
          </If>
        </View>
        <NotificationHost />
      </Screen.Provider>
      {/* Drawn once over everything, as the app draws it (`App.tsx`). */}
      <SshPromptDialog phone={layout() === "phone"} />
      <Text>{calls().join("\n")}</Text>
    </Host.Provider>
  );
}

mount(Fixture);

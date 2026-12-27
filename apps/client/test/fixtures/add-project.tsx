import { type Layout, Button, Screen } from "../../src/ui";

import {
  effect,
  keymap,
  mount,
  signal,
  Text,
  UrlScheme,
  View,
  windowSize,
} from "nsh";

import { NotificationHost } from "../../src/components/notifications";
import { AddProjectDialog } from "../../src/pages/projects/add/add-project-dialog";
import { AddProjectMenu } from "../../src/pages/projects/add/add-project-menu";
import { SshPromptDialog } from "../../src/pages/settings/ssh/ssh-prompt-dialog";
import { Host } from "../../src/services/host";
import { placesFakeHost } from "./places-fake";

// Adding a project on the host of `places-fake.ts` (whose variants this fixture's URL names):
// the menu the Projects page's `+` opens, and the dialog the empty state opens on its start.
// What is added is written as `Added: <ids>`; every call is logged after it. The word ssh
// waits for is asked by the dialog the app draws once over everything (`App.tsx`).
function Fixture() {
  const variant = UrlScheme.url() ?? "";
  const { host, calls } = placesFakeHost(variant);
  const started = signal(false);
  // With "drops" in the URL: the connection of `lab` taken down (D) and brought back (R). Keys,
  // not buttons: the dialog the app opens covers the window, and nsh 0.9 refuses a press on a
  // view it covers, as a finger there would not reach one.
  effect(() => {
    if (!variant.includes("drops")) {
      return;
    }
    const drop = keymap.bind(
      "d",
      () => void host.call("sshHosts", "disconnect", { hostId: "s-lab" }),
      { when: "always" },
    );
    const raise = keymap.bind(
      "r",
      () => void host.call("sshHosts", "connect", { hostId: "s-lab" }),
      { when: "always" },
    );
    return () => {
      drop();
      raise();
    };
  });
  const added = signal<string[]>([]);
  const width = windowSize().width;
  const layout = (): Layout =>
    width < 600 ? "phone" : width < 1200 ? "tablet" : "desktop";
  const onAdded = (id: string) => {
    added.update((all) => [...all, id]);
  };
  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <View
          style={{ flex: 1, padding: 24, gap: 12, alignItems: "flex-start" }}
        >
          <AddProjectMenu
            layout={layout()}
            iconOnly={false}
            tone="primary"
            trigger={{}}
            onAdded={onAdded}
          />
          <Button
            label="Add a project"
            onPress={() => {
              started.set(true);
            }}
          />
          <Text>{`Added: ${added().join(",")}`}</Text>
        </View>
      </Screen.Provider>
      <If when={started()}>
        <AddProjectDialog
          layout={layout()}
          empty
          onClose={() => {
            started.set(false);
          }}
          onAdded={(id) => {
            started.set(false);
            onAdded(id);
          }}
        />
      </If>
      {/* Drawn once over everything, as the app draws it. */}
      <SshPromptDialog phone={layout() === "phone"} />
      <NotificationHost />
      <Text>{calls().join("\n")}</Text>
    </Host.Provider>
  );
}

mount(Fixture);

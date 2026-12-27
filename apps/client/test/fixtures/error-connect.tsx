import { Button, Fonts, Palette, SafeArea, Screen } from "../../src/ui";
import { colorScheme, mount, Text, windowSize } from "nsh";
import { palette } from "../../src/components";
import { NotificationHost } from "../../src/components/notifications";
import { Host } from "../../src/services/host";
import { placesFakeHost } from "./places-fake";

// The host's error banner over an action refused because its machine is not connected (lab, here,
// with no connection up): the banner offers the way to connect it, as a row's button would. The
// fake's calls are written as lines.
function Fixture() {
  const { host, calls } = placesFakeHost("refuse-offline-lab-down");
  const layout = () => (windowSize().width < 600 ? "phone" : "desktop");
  const c = () => palette(colorScheme());
  const fonts = () => ({ interface: "", mono: "" });
  return (
    <Host.Provider value={host}>
      <Palette.Provider value={c}>
        <Fonts.Provider value={fonts}>
          <Screen.Provider value={layout}>
            <SafeArea>
              <Button
                label="Try"
                onPress={() =>
                  void host.action(() =>
                    host.call("conversations", "create", {
                      projectId: "p-lab",
                      agentIds: ["a-lab"],
                      stewardId: "a-lab",
                    }),
                  )
                }
              />
              <Text>{calls().join("\n")}</Text>
            </SafeArea>
            <NotificationHost />
          </Screen.Provider>
        </Fonts.Provider>
      </Palette.Provider>
    </Host.Provider>
  );
}

mount(Fixture);

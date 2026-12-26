import { mount, signal, View, windowSize } from "nsh";
import type { Layout } from "../../src/components";
import { Palette, palette, Screen } from "../../src/components";
import { GlobalLeaderHome } from "../../src/pages/chat/global-leader-home";
import { createHost, Host } from "../../src/services/host";
import {
  useDesktopFrame,
  useStartupWindowBoundsGuard,
} from "../../src/ui/desktop-frame";

function Fixture() {
  const layout = (): Layout =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";
  const win = useDesktopFrame();
  useStartupWindowBoundsGuard(win);
  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: ["agents.resolveRuntime", "conversations.ensureGlobalLeader"],
    targets: {
      ...state.targets,
      agents: { sections: { list: [] }, revisions: {}, version: 1 },
      conversations: {
        sections: { list: [], globalLeader: null },
        revisions: {},
        version: 1,
      },
    },
  }));
  const c = signal(palette("light", "default"));
  return (
    <Host.Provider value={host}>
      <Palette.Provider value={c}>
        <Screen.Provider value={layout}>
          <View style={{ flex: 1, minHeight: 0 }}>
            <GlobalLeaderHome layout={layout()} onCreateAgent={() => {}} />
          </View>
        </Screen.Provider>
      </Palette.Provider>
    </Host.Provider>
  );
}

mount(Fixture);

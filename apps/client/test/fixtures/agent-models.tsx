import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";
import { Palette, palette, Screen } from "../../src/components";
import { WindowTheme } from "../../src/components/window-style";
import { AgentEditor } from "../../src/pages/settings/agents/editor";
import { createHost, Host } from "../../src/services/host";

const studio = {
  id: "studio",
  name: "Studio",
  kind: "primary",
  status: "online",
};
const lab = { id: "lab", name: "Lab", kind: "ssh", status: "online" };
const claude = {
  id: "claude",
  label: "Claude Code",
  status: "available",
  models: [{ id: "opus", name: "Opus", default: true, efforts: [] }],
};

function Fixture() {
  const variant = UrlScheme.url() ?? "";
  const skin = variant.includes("win98")
    ? "win98"
    : variant.includes("xp")
      ? "xp"
      : "default";
  const phone = windowSize().width < 600;
  const saved = signal("");
  const host = createHost();
  const list = (list: unknown[]) => ({
    version: 1,
    revisions: {},
    sections: { list },
  });
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: [
      "sshHosts.connect",
      ...(variant.includes("idle") ? [] : ["agents.runtimes"]),
    ],
    targets: {
      machines: list([studio, lab]),
      agents: list([
        { id: "saved", name: "Saved", runtime: "claude", machineId: "studio" },
      ]),
    },
  }));
  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    if (action === "create") {
      saved.set(JSON.stringify(args));
      return {} as T;
    }
    const { machineId, fresh } = args as { machineId: string; fresh?: boolean };
    await new Promise((done) =>
      setTimeout(done, machineId === "lab" ? 1000 : 3000),
    );
    if (machineId === "lab" || variant.includes("empty"))
      return { runtimes: [{ ...claude, models: [] }] } as T;
    if (variant.includes("fail")) throw new Error("Probe failed");
    if (variant.includes("retry") && !fresh)
      return { runtimes: [{ ...claude, status: "error" }] } as T;
    return {
      runtimes: [
        ...(variant.includes("codex-only") ? [] : [claude]),
        {
          id: "codex",
          label: "Codex",
          status: "available",
          models: [{ id: "gpt", name: "GPT", default: true, efforts: [] }],
        },
      ],
    } as T;
  };
  return (
    <Host.Provider value={host}>
      <Screen.Provider value={() => (phone ? "phone" : "desktop")}>
        <Palette.Provider value={() => palette("light", skin)}>
          <WindowTheme
            paletteId={() => skin}
            fonts={() => ({ interface: "", mono: "" })}
          >
            <View style={{ flex: 1 }}>
              <Text>{saved()}</Text>
              <AgentEditor
                id={variant.includes("edit") ? "saved" : undefined}
                phone={phone}
                onClose={() => {}}
              />
            </View>
          </WindowTheme>
        </Palette.Provider>
      </Screen.Provider>
    </Host.Provider>
  );
}

mount(Fixture);

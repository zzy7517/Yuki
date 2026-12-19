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
  const codex = {
    id: "codex",
    label: "Codex",
    status: "available",
    models: [{ id: "gpt", name: "GPT", default: true, efforts: [] }],
  };
  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    if (action === "create") {
      saved.set(JSON.stringify(args));
      return {} as T;
    }
    const { machineId, fresh, runtime, ids } = (args ?? {}) as {
      machineId?: string;
      fresh?: boolean;
      runtime?: string;
      ids?: boolean;
    };
    // Names only: the form asks each runtime on its own after this.
    if (ids) {
      return { runtimes: [], ids: ["claude", "codex"] } as T;
    }
    const pack = () => {
      if (machineId === "lab" || variant.includes("empty")) {
        return [{ ...claude, models: [] }];
      }
      if (variant.includes("retry") && !fresh) {
        return [{ ...claude, status: "error" }];
      }
      return [...(variant.includes("codex-only") ? [] : [claude]), codex];
    };
    const oneOf = (list: { id: string }[]) => {
      if (!runtime) {
        return { runtimes: list };
      }
      const one = list.find((item) => item.id === runtime);
      return {
        runtimes: [
          one ?? {
            id: runtime,
            label: runtime,
            status: "missing",
            models: [],
          },
        ],
      };
    };
    // Codex's models stay out until long after Claude's, unless the caller
    // still asks for the whole machine at once (that call waits for both).
    if (variant.includes("partial")) {
      if (runtime === "codex") {
        await new Promise((done) => setTimeout(done, 10_000));
        return { runtimes: [codex] } as T;
      }
      await new Promise((done) => setTimeout(done, runtime ? 200 : 10_000));
      return oneOf([claude, codex]) as T;
    }
    await new Promise((done) =>
      setTimeout(done, machineId === "lab" ? 1000 : 3000),
    );
    if (variant.includes("fail") && machineId !== "lab") {
      throw new Error("Probe failed");
    }
    return oneOf(pack()) as T;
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

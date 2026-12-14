import type { WireSocketEvents } from "@eta/client-contracts/wire";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";
import { Palette, palette, Screen } from "../../src/components";
import { WindowTheme } from "../../src/components/window-style";
import { AgentEditor } from "../../src/pages/settings/agents/editor";
import { createHost, follow, Host } from "../../src/services/host";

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

function Editor(props: { builtIn: boolean; edit: boolean; phone: boolean }) {
  if (props.builtIn) {
    follow(() => "providers");
    follow(() => "llm");
  }
  return (
    <AgentEditor
      id={props.edit ? "saved" : undefined}
      phone={props.phone}
      machineId="studio"
      onClose={() => {}}
      onModelServices={() => {}}
    />
  );
}

function Fixture() {
  const variant = UrlScheme.url() ?? "";
  const builtIn = variant.includes("builtin");
  const skin = variant.includes("win98")
    ? "win98"
    : variant.includes("xp")
      ? "xp"
      : "default";
  const phone = windowSize().width < 600;
  let socket: WireSocketEvents;
  const saved = signal("");
  const host = createHost({
    openSocket: (_address, events) => {
      socket = events;
      return { send: () => {}, close: () => {} };
    },
  });
  host.start({ origin: "http://fixture.invalid" });
  const send = (frame: unknown) => socket.message(JSON.stringify(frame));
  const snapshot = (sections: object) => ({ sections, revisions: {} });
  send({
    type: "hello",
    ops: [
      "sshHosts.connect",
      ...(variant.includes("idle") ? [] : ["agents.runtimes"]),
      ...(builtIn ? ["providers.save", "llm.refresh"] : []),
    ].map((name) => ({ name })),
    mounted: [],
    state: {
      machines: snapshot({ list: [studio, lab] }),
      agents: snapshot({
        list: [
          {
            id: "saved",
            name: "Saved",
            runtime: "claude",
            machineId: "studio",
          },
        ],
      }),
    },
  });
  // Deliver the two model subscriptions separately, while the machine is still answering.
  if (builtIn) {
    setTimeout(
      () =>
        send({
          type: "state",
          target: "providers",
          version: 1,
          snapshot: snapshot({ config: { providers: [] } }),
        }),
      1000,
    );
    setTimeout(
      () =>
        send({
          type: "state",
          target: "llm",
          version: 1,
          snapshot: snapshot({ models: [] }),
        }),
      2000,
    );
  }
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
    return { runtimes: [claude] } as T;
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
              <Editor
                builtIn={builtIn}
                edit={variant.includes("edit")}
                phone={phone}
              />
            </View>
          </WindowTheme>
        </Palette.Provider>
      </Screen.Provider>
    </Host.Provider>
  );
}

mount(Fixture);

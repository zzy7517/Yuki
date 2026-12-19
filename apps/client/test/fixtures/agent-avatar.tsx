import type { AgentView } from "@eta/client-contracts";
import { mount, signal, Storage, Text, View } from "nsh";
import { Button, Palette, palette, Screen } from "../../src/components";
import { AgentFace } from "../../src/components/agent-face";
import { ToastStack } from "../../src/components/toast";
import { WindowTheme } from "../../src/components/window-style";
import { AgentEditor } from "../../src/pages/settings/agents/editor";
import { createHost, Host } from "../../src/services/host";

function Fixture(props: {
  seeds: string[];
  save: string;
  phone: boolean;
  runtime: string;
  skin: "default" | "win98" | "xp";
}) {
  const host = createHost();
  const sent = signal<string[]>([]);
  const editing = signal(true);
  const agent = signal({
    id: "a1",
    name: "Ada",
    instructions: "",
    persona: "",
    runtime: props.runtime,
    model: null,
    thinkingLevel: null,
    machineId: "local",
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    avatarSeed: props.seeds[0] ?? null,
    avatarSeeds: props.seeds,
  } as unknown as AgentView);
  const put = (next: AgentView) => {
    agent.set(next);
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: ["conversations.inventory"],
      targets: {
        ...state.targets,
        agents: { version: 1, revisions: {}, sections: { list: [next] } },
      },
    }));
  };
  put(agent());
  host.call = (async (target: string, action: string, args: unknown) => {
    if (target !== "agents" || action !== "update") {
      return undefined;
    }
    const { avatarSeed, name } = args as { avatarSeed?: string; name?: string };
    sent.set([...sent(), avatarSeed ?? `name=${name}`]);
    if (props.save === "fail") {
      throw new Error("disk full");
    }
    if (props.save === "hold") {
      return new Promise(() => {});
    }
    const current = agent();
    put({
      ...current,
      name: name ?? current.name,
      avatarSeed: avatarSeed ?? current.avatarSeed,
      avatarSeeds:
        avatarSeed === undefined
          ? current.avatarSeeds
          : [
              avatarSeed,
              ...current.avatarSeeds.filter((s) => s !== avatarSeed),
            ].slice(0, 8),
    });
    return { agent: agent() };
  }) as typeof host.call;
  return (
    <Host.Provider value={host}>
      <Screen.Provider value={() => (props.phone ? "phone" : "desktop")}>
        <Palette.Provider value={() => palette("light", props.skin)}>
          <WindowTheme
            paletteId={() => props.skin}
            fonts={() => ({ interface: "", mono: "" })}
          >
            <View style={{ flex: 1 }}>
              <Text>{`Sent: ${sent().join(" ")}`}</Text>
              <Text>{`Kept: ${agent().avatarSeeds.join(" ")}`}</Text>
              <ToastStack phone={() => props.phone} />
              <If
                when={editing()}
                else={
                  <View>
                    <AgentFace id="a1" testID="saved-face" />
                    <Button label="Reopen" onPress={() => editing.set(true)} />
                    <Button
                      label="Switch runtime"
                      onPress={() => put({ ...agent(), runtime: "vibe" })}
                    />
                  </View>
                }
              >
                <AgentEditor
                  id="a1"
                  phone={props.phone}
                  onClose={() => editing.set(false)}
                />
              </If>
            </View>
          </WindowTheme>
        </Palette.Provider>
      </Screen.Provider>
    </Host.Provider>
  );
}

// Keep the commas in image data URLs intact.
void Promise.all([
  Storage.getItem("seeds"),
  Storage.getItem("save"),
  Storage.getItem("phone"),
  Storage.getItem("runtime"),
  Storage.getItem("skin"),
]).then(([seeds, save, phone, runtime, skin]) =>
  mount(() => (
    <Fixture
      seeds={seeds ? JSON.parse(seeds) : []}
      save={save ?? "ok"}
      phone={phone === "1"}
      runtime={runtime ?? "acp.custom"}
      skin={skin === "win98" || skin === "xp" ? skin : "default"}
    />
  )),
);

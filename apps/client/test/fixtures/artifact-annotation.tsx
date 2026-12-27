import { Button, Fonts, Palette, SafeArea } from "../../src/ui";
import type { Wire, WireState } from "@yuki/client-transport";
import { colorScheme, mount, signal, Text, UrlScheme, View } from "nsh";
import { palette } from "../../src/components";
import { ArtifactsPage } from "../../src/pages/artifacts/artifacts";
import { ArtifactAnnotationBox } from "../../src/pages/chat/artifact-annotation-box";
import { createArtifactViewerState } from "../../src/pages/chat/artifact-viewer-state";
import { Host, createHost } from "../../src/services/host";

function Viewer(props: { worker: boolean }) {
  const viewer = createArtifactViewerState({
    artifactId: "demo",
    conversationId: "chat",
    taskId: props.worker ? "task" : undefined,
  });
  return (
    <View>
      <If when={viewer.textData() !== undefined}>
        <Button
          label="Select"
          onPress={() => {
            viewer.annotating.set(true);
            viewer.pickAnchor({
              selector: "#save",
              tag: "button",
              excerpt: "Save",
              x: 0.1,
              y: 0.2,
              ...(props.worker ? { width: 0.3, height: 0.5 } : {}),
            });
          }}
        />
      </If>
      <Button
        label="Select source"
        onPress={() => {
          viewer.pickSourceLine(1, ["<button>Save</button>"]);
        }}
      />
      <ArtifactAnnotationBox state={viewer} phone={() => false} />
    </View>
  );
}

function Fixture() {
  const host = createHost();
  const calls = signal<string[]>([]);
  const scenario = UrlScheme.url() ?? "";
  const worker = scenario.includes("worker");
  const target = <T,>(sections: T) => ({ sections, revisions: {}, version: 1 });
  const versions = [{ version: 2, filename: "index.html" }];
  const artifact = {
    id: "demo",
    title: "Demo",
    kind: "html",
    currentVersion: 2,
    conversationId: "chat",
    taskId: worker ? "task" : null,
    archivedAt: null,
    updatedAt: 1_800_000_000_000,
    size: 21,
    summary: "",
  };
  const targets: WireState["targets"] = {
    "artifacts.demo": target({ meta: { ...artifact, versions }, versions }),
    "tasks.task": target({
      task: {
        id: "task",
        executionConversationId: "execution",
        assigneeAgentId: "worker",
        status: "in_progress",
      },
    }),
    "conversations.execution": target({
      members: [{ agentId: "worker", status: "idle" }],
    }),
  };
  // On a cold start only the library list has been followed by the workspace.
  host.subscriptionWire.set({
    subscribe(name: string) {
      calls.update((prev) => [...prev, `subscribe ${name}`]);
      const snapshot = targets[name];
      let active = true;
      if (snapshot) {
        queueMicrotask(() => {
          if (!active) {
            return;
          }
          host.state.update((state) => ({
            ...state,
            targets: { ...state.targets, [name]: snapshot },
          }));
        });
      }
      return () => {
        active = false;
      };
    },
  } as Wire);
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: [
      ...(scenario.includes("readonly") ? [] : ["conversations.send"]),
      "tasks.list",
      "artifacts.list",
      "artifacts.readText",
      ...(scenario.includes("legacy") ? [] : ["artifacts.comments"]),
    ],
    targets: {
      ...state.targets,
      artifacts: target({ list: [artifact] }),
    },
  }));
  host.call = async <T,>(
    target: string,
    action: string,
    args?: unknown,
  ): Promise<T> => {
    if (action === "readText") {
      return {
        artifactId: "demo",
        version: 2,
        text: "<button>Save</button>",
      } as T;
    }
    calls.update((prev) => [
      ...prev,
      `${target}.${action} ${JSON.stringify(args)}`,
    ]);
    return {} as T;
  };
  const colors = () => palette(colorScheme(), "default");
  const fonts = signal({ interface: "", mono: "" });
  return (
    <Host.Provider value={host}>
      <Palette.Provider value={colors}>
        <Fonts.Provider value={fonts}>
          <SafeArea style={{ backgroundColor: colors().canvas }}>
            <If
              when={scenario.includes("library")}
              else={<Viewer worker={worker} />}
            >
              <ArtifactsPage layout="desktop" />
            </If>
            <Text>{calls().join("\n")}</Text>
          </SafeArea>
        </Fonts.Provider>
      </Palette.Provider>
    </Host.Provider>
  );
}

mount(Fixture);

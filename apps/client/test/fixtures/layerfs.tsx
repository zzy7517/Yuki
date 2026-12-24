import { mount, signal, Text, UrlScheme, View } from "nsh";
import { LayerPanel } from "../../src/pages/settings/layerfs-panel";
import { createHost, Host } from "../../src/services/host";

function Fixture() {
  const host = createHost();
  const url = UrlScheme.url() ?? "";
  const guided = url.includes("guide");
  const askScenario = url.includes("ask");
  const chatScenario = url.includes("chat");
  const local = signal("local");
  const shown = signal(true);
  let fail = url.includes("fail");
  let release: (() => void) | undefined;
  let reads = 0;
  const failures = url.includes("retry")
    ? ["downloadFailed", "checksumFailed", "verifyFailed"]
    : [];
  const states = new Map<string, string>();
  const calls = signal<string[]>([]);
  const opened = signal<string[]>([]);
  const sent = signal("");
  const openTask = (id: string) =>
    opened.update((all) => [...all, "opened:" + id]);
  const openChat = (id: string) =>
    opened.update((all) => [...all, "opened-chat:" + id]);
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: [
      ...(guided ? ["layerfs.guide"] : []),
      "layerfs.status",
      "layerfs.install",
      "layerfs.disable",
      "conversations.ensureGlobalLeader",
      "conversations.send",
      "tasks.create",
      ...(chatScenario ? ["layerfs.installChat"] : []),
      ...(url.includes("old") ? [] : ["layerfs.installTask"]),
    ],
    targets: {
      ...state.targets,
      machines: {
        version: 1,
        revisions: {},
        sections: {
          list: [
            { id: "local", name: "local", kind: "primary", status: "online" },
            { id: "dev", name: "dev", kind: "ssh", status: "online" },
            { id: "blocked", name: "blocked", kind: "ssh", status: "online" },
          ],
        },
      },
    },
  }));
  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    const given = (args ?? {}) as {
      machineId?: string;
      conversationId?: string;
      title?: string;
      description?: string;
      projectId?: string;
      agentId?: string;
      locale?: string;
    };
    const id = given.machineId ?? given.conversationId ?? "";
    calls.update((all) => [
      ...all,
      target + "." + action + (id ? " " + id : ""),
    ]);
    if (action === "installChat") {
      if (fail) {
        fail = false;
        throw new Error("offline");
      }
      if (url.includes("need-agent") && !given.agentId)
        return { kind: "agent" } as T;
      sent.set([given.machineId, given.title, given.locale].join(" "));
      return {
        kind: "chat",
        conversationId: "chat-" + given.machineId,
        created: true,
      } as T;
    }
    if (action === "installTask") {
      if (fail) {
        fail = false;
        throw new Error("offline");
      }
      if (url.includes("slow"))
        await new Promise<void>((done) => {
          release = done;
        });
      if (url.includes("choose") && !given.projectId)
        return {
          kind: "project",
          choices: [
            { id: "site", name: "Website" },
            { id: "app", name: "Mobile" },
          ],
        } as T;
      if (url.includes("worker"))
        return { kind: "worker", projectId: "site" } as T;
      sent.set([given.projectId, given.title, given.description].join(" "));
      states.set("local", "automatic");
      return { kind: "task", taskId: "task-37", created: true } as T;
    }
    if (action === "install" && failures.length) return failures.shift() as T;
    if (action === "install" || action === "disable")
      states.set(id, action === "install" ? "enabled" : "disabled");
    if (states.has(id))
      return (
        action === "guide" ? { status: states.get(id) } : states.get(id)
      ) as T;
    if (action === "guide") {
      reads++;
      const checks = {
        system: "Ubuntu 24.04",
        manager: "apt",
        device: reads !== 2,
        helper: reads === 1 ? "missing" : "ready",
        installed: false,
        ...(reads === 1 && {
          storage: {
            sharedBytes: 1_048_576,
            overlays: { bytes: 524_288, count: 3 },
          },
        }),
      };
      return {
        status:
          reads <= 2 ? "needsFuse" : reads === 3 ? "noPackage" : "installable",
        checks,
      } as T;
    }
    if (action === "status")
      return (
        askScenario
          ? id === "blocked" && chatScenario
            ? "needsFuse"
            : "noPackage"
          : id === "local"
            ? "installable"
            : id === "blocked"
              ? "needsFuse"
              : "disabled"
      ) as T;
    return (action === "disable" ? "disabled" : "enabled") as T;
  };
  if (guided)
    return (
      <Host.Provider value={host}>
        <View style={{ flex: 1 }}>
          <LayerPanel machineId="dev" machineName="dev" online />
          <Text>{calls().join(" | ")}</Text>
        </View>
      </Host.Provider>
    );
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Text>{calls().join(" | ")}</Text>
        <Text>{opened().join(" | ")}</Text>
        <Text>{sent()}</Text>
        <If when={shown()}>
          <LayerPanel
            machineId={local()}
            projectId={url.includes("project") ? "site" : undefined}
            online
            onTask={openTask}
            onConversation={chatScenario ? openChat : undefined}
          />
        </If>
        <View testID="switch" onPress={() => local.set("dev")}>
          <Text>Switch</Text>
        </View>
        <View testID="leave" onPress={() => shown.set(false)}>
          <Text>Leave</Text>
        </View>
        <View testID="release" onPress={() => release?.()}>
          <Text>Release</Text>
        </View>
        <LayerPanel
          machineId="dev"
          online
          onTask={openTask}
          onConversation={chatScenario ? openChat : undefined}
        />
        <LayerPanel
          machineId="blocked"
          online
          onConversation={chatScenario ? openChat : undefined}
        />
        <LayerPanel machineId="unreachable" online={false} />
      </View>
    </Host.Provider>
  );
}
mount(() => <Fixture />);

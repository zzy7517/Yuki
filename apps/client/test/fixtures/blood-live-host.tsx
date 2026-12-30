import { cleanup, effect, mount, UrlScheme, Text, signal, View } from "nsh";
import { AppServices } from "../../src/app/app-services";
import { AppFrame, layout } from "../../src/app/app-frame";
import { createAppearancePreferences } from "../../src/app/appearance-preferences";
import { Workspace } from "../../src/app/workspace";
import { createHost } from "../../src/services/host";
import { Button } from "../../src/ui";

function Fixture() {
  const url = new URL(UrlScheme.url() ?? "");
  const origin = url.searchParams.get("origin") ?? "";
  const path = url.searchParams.get("path") ?? "";
  if (!/^http:\/\/127\.0\.0\.1:\d+$/u.test(origin)) {
    throw new Error("Expected loopback");
  }
  const host = createHost();
  host.start({ origin });
  cleanup(() => {
    host.start(null);
  });
  const appearance = createAppearancePreferences();
  const status = signal("Ready");
  const generation = signal(0);
  let online = false;
  effect(() => {
    const next = host.state().status === "open";
    if (next && !online) {
      generation.update((n) => n + 1);
    }
    online = next;
  });
  const controller = url.searchParams.get("controller") ?? "";
  if (!/^http:\/\/127\.0\.0\.1:\d+\/[a-z0-9-]+$/u.test(controller)) {
    throw new Error("Expected loopback controller");
  }
  async function restart() {
    const response = await fetch(controller, { method: "POST" });
    if (!response.ok) {
      throw new Error("Restart failed");
    }
  }
  async function perform(action: () => Promise<void>) {
    try {
      await action();
    } catch (error) {
      status.set(String(error));
    }
  }
  async function exercise() {
    const { agent } = await host.call("agents", "resolveRuntime", {
      runtime: "codex",
    });
    const { globalLeader } = await host.call(
      "conversations",
      "ensureGlobalLeader",
      { agentId: agent.id },
    );
    await host.call("conversations", "send", {
      conversationId: globalLeader.conversationId,
      text: "mounted",
    });
    const { project } = await host.call("projects", "create", {
      path,
      name: "Mounted project",
    });
    const { tasks } = await host.call("tasks", "create", {
      projectId: project.id,
      tasks: [{ title: "Mounted task", assignee: agent.id }],
    });
    const taskId = tasks.at(0)?.id;
    if (taskId === undefined || taskId === "") {
      throw new Error("Missing task");
    }
    const { conversation } = await host.call("conversations", "create", {
      projectId: project.id,
      agentIds: [agent.id],
      name: "Review files",
    });
    const target = { conversationId: conversation.id };
    const file = { ...target, path: "notes.txt" };
    const before = await host.call("taskWorkspace", "file", file);
    if (!before.edit) {
      throw new Error("No edit token");
    }
    await host.call("taskWorkspace", "save", {
      ...file,
      version: before.edit.version,
      text: "after\n",
    });
    const diff = await host.call("taskWorkspace", "diff", file);
    if (diff.plus !== 1 || diff.minus !== 1) {
      throw new Error("Unexpected diff");
    }
    const { terminalId } = await host.call(
      "taskWorkspace",
      "terminalOpen",
      target,
    );
    try {
      await host.call("taskWorkspace", "terminalAttach", {
        ...target,
        terminalId,
      });
    } finally {
      await host.call("taskWorkspace", "terminalClose", {
        ...target,
        terminalId,
      });
    }
    const { task } = await host.call("tasks", "enableSwarm", { taskId });
    if (
      task.executionConversationId === undefined ||
      task.executionConversationId === "" ||
      task.executionMode !== "swarm"
    ) {
      throw new Error("Missing swarm task");
    }
    const snapshot = await host.call("swarms", "get", {
      conversationId: task.executionConversationId,
    });
    if (!("swarm" in snapshot) || !snapshot.swarm) {
      throw new Error("Missing swarm");
    }
    const { swarm } = snapshot;
    const { post } = await host.call("swarms", "post", {
      swarmId: swarm.id,
      text: "Checked in",
    });
    status.set(post.text);
  }
  return (
    <AppServices host={host}>
      <AppFrame appearance={appearance}>
        {() => (
          <View style={{ flex: 1 }}>
            <Button
              label="Exercise host"
              onPress={() => void perform(exercise)}
            />
            <Button label="Restart" onPress={() => void perform(restart)} />
            <Text>{`Connected ${generation()}`}</Text>
            <Text>{status()}</Text>
            <If when={host.hasConnected()}>
              <Workspace
                layout={layout()}
                theme={appearance.theme()}
                onTheme={appearance.changeTheme}
                paletteId={appearance.paletteId()}
                onPalette={appearance.changePalette}
                chatWidth={appearance.chatWidth()}
                onChatWidth={appearance.changeChatWidth}
                chatRail={appearance.chatRail()}
                onChatRail={appearance.changeChatRail}
                onFonts={appearance.changeFonts}
              />
            </If>
          </View>
        )}
      </AppFrame>
    </AppServices>
  );
}

mount(Fixture);

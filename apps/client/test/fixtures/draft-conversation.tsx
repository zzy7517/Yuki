import { scriptedCall } from "./scripted-call";
import { Button } from "../../src/ui";
import type { MessageView } from "@yuki/client-contracts";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";

import { NotificationHost } from "../../src/components/notifications";
import { ConversationTimeline } from "../../src/pages/chat/conversation-timeline";
import { createHost, Host } from "../../src/services/host";

const draft: MessageView = {
  id: "draft-1",
  conversationId: "group",
  seq: 1,
  kind: "task_draft",
  author: "agent",
  status: "done",
  revision: 1,
  agentId: "Ada",
  text: "Legacy title",
  thinking: "",
  rootMessageId: null,
  replyToId: null,
  mentions: [],
  createdAt: 0,
  updatedAt: 0,
  data: {
    description:
      "## Scope\n\nKeep the order.\n\n## Acceptance criteria\n\nRead the last item.",
    workspace: "local",
  },
};

function Fixture() {
  const host = createHost();
  host.state.update((s) => ({
    ...s,
    status: "open",
    // A host that writes drafts is one that can decide them: the row's buttons say so.
    ops: [...s.ops, "tasks.confirmDraft", "tasks.discardDraft"],
  }));
  const sample = { ...draft };
  const scenario = UrlScheme.url();
  if (scenario === "yuki://fixture/rich") {
    sample.data = {
      title: "Exhibit labels",
      description:
        "## Scope\n\n" +
        Array.from({ length: 120 }, (_, i) => `Paragraph ${i + 1}`).join(
          "\n\n",
        ),
      assignee: "Lin",
      base: "review/labels",
      workspace: "worktree",
      status: "backlog",
      parentId: "parent",
      dependsOn: [
        { taskId: "first", requireDone: true },
        { taskId: "second", requireDone: false },
      ],
    };
  }
  // A description as agents and the old plain box wrote it: `*` bullets, `1)`, a table,
  // snake_case, a hard tab.
  if (scenario === "yuki://fixture/legacy") {
    sample.data = {
      title: "Login page",
      description:
        "Goal: the login page lays out right in Safari.\n\n### Steps\n* reproduce on Safari 18\n* fix `login_form` padding\n\n| browser | ok |\n| --- | --- |\n| Safari | no |\n\n1) keep snake_case names\n2) ship",
      workspace: "local",
    };
  }
  // A draft that names another agent than the one proposing it, on a project of a machine of its
  // own: what the form's executor and workspace pickers are chosen from.
  if (scenario === "yuki://fixture/pick") {
    sample.data = {
      title: "Legacy title",
      description: "## Scope\n\nKeep the order.",
      assignee: "Lin",
      workspace: "worktree",
      status: "todo",
    };
  }
  const inherited = scenario === "yuki://fixture/inherit-machine";
  if (scenario === "yuki://fixture/cross-project" || inherited) {
    sample.data = {
      title: "Train model",
      branchSlug: "train-model",
      description: "## Scope\n\nRun training on GPU.",
      assignee: "Bo",
      ...(inherited ? { parentId: "parent" } : { projectId: "gpu-repo" }),
      workspace: "worktree",
      status: "todo",
    };
  }
  if (scenario === "yuki://fixture/discarded") {
    sample.data = { ...sample.data, discarded: true };
  }
  if (scenario === "yuki://fixture/empty") {
    sample.data = {};
    sample.agentId = null;
    sample.text = "";
  }
  // Ada and Lin run here. Only Bo runs on the machine hosting GPU Repo.
  if (
    inherited ||
    scenario === "yuki://fixture/pick" ||
    scenario === "yuki://fixture/cross-project"
  ) {
    const cross = scenario === "yuki://fixture/cross-project";
    host.state.update((state) => ({
      ...state,
      targets: {
        ...state.targets,
        tasks: {
          version: 1,
          revisions: {},
          sections: {
            ...(inherited ? { settings: { branchPrefix: "yuki" } } : {}),
            list: inherited
              ? [
                  {
                    id: "parent",
                    number: 123,
                    projectId: "gpu-repo",
                    machineId: "far",
                  },
                ]
              : [],
          },
        },
        agents: {
          version: 1,
          revisions: {},
          sections: {
            list: [
              {
                id: "Ada",
                name: "Ada",
                runtime: "codex",
                machineId: "here",
                systemRole: null,
              },
              {
                id: "Lin",
                name: "Lin",
                runtime: "claude",
                machineId: "here",
                systemRole: null,
              },
              {
                id: "Bo",
                name: "Bo",
                runtime: "claude",
                machineId: "far",
                systemRole: null,
              },
            ],
          },
        },
        projects: {
          version: 1,
          revisions: {},
          sections: {
            list: [
              {
                id: "home-ada",
                name: "Ada",
                kind: "agent_home",
                ownerAgentId: "Ada",
                machineId: "here",
              },
              {
                id: "notes",
                name: "Notes",
                kind: "project",
                machineId: "here",
              },
              {
                id: "gpu-repo",
                name: "GPU Repo",
                kind: "project",
                git: true,
                mode: inherited ? "git" : "local",
                machineId: inherited ? null : "far",
              },
            ],
          },
        },
        conversations: {
          version: 1,
          revisions: {},
          sections: {
            list: [
              {
                id: "group",
                projectId: cross ? "home-ada" : "notes",
                projectIds: [cross ? "home-ada" : "notes"],
                kind: "group",
                name: "Group",
                archived: false,
              },
            ],
          },
        },
      },
    }));
  }
  const calls = signal<string[]>([]);
  const rows = signal<MessageView[]>([sample]);
  // What the page says of where the group works: two projects it is bound to, or the one.
  const projectNames =
    scenario === "yuki://fixture/two-projects"
      ? ["Notes", "Site"]
      : scenario === "yuki://fixture/one-project"
        ? ["Notes"]
        : undefined;
  // The host's reply to a confirmation, held until "Reply" is pressed: as over
  // the wire, the row's own update (now the task's card) comes first.
  let reply: (() => void) | undefined;
  async function replyToHost(
    target: string,
    action: string,
    args?: unknown,
  ): Promise<unknown> {
    calls.update((log) => [
      ...log,
      `${target}.${action} ${JSON.stringify(args)}`,
    ]);
    if (action !== "confirmDraft") {
      return undefined;
    }
    if (scenario === "yuki://fixture/refused") {
      throw new Error("no such task: base");
    }
    const edits = (args as { edits: { title: string; status: string } }).edits;
    rows.set([
      {
        ...sample,
        kind: "task_card",
        data: { taskId: "task-7" },
        revision: 2,
      },
    ]);
    await new Promise<void>((resolve) => {
      reply = resolve;
    });
    return {
      task: {
        id: "task-7",
        number: 7,
        title: edits.title,
        status: edits.status,
      },
      message: rows()[0],
    };
  }
  host.call = scriptedCall(replyToHost);
  const noop = () => {};
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <ConversationTimeline
          title="Group"
          accessible
          messages={{ rows: rows() }}
          members={[]}
          target="conversations.fixture"
          loaded
          noCachedMessages={false}
          phone={windowSize().width < 600}
          projectNames={projectNames}
          onAccessLost={noop}
          onTask={noop}
          onWidgetDraft={noop}
          onQuote={noop}
        />
        <Button label="Reply" onPress={() => reply?.()} />
        <Text>{`Calls: ${calls().length}`}</Text>
        <Each of={calls()} key="index">
          {(call) => <Text>{call()}</Text>}
        </Each>
        <NotificationHost />
      </View>
    </Host.Provider>
  );
}
mount(Fixture);

import type {
  AgentView,
  MachineView,
  MemberView,
  ProjectView,
  PromptShortcutView,
} from "@yuki/client-contracts";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";
import { Button } from "../../src/components";
import { NotificationHost } from "../../src/components/notifications";
import { Composer } from "../../src/pages/chat/composer";
import { createHost, Host } from "../../src/services/host";

const machine = (
  id: string,
  name: string,
  kind: MachineView["kind"],
): MachineView =>
  ({ id, name, kind, status: "online" }) as unknown as MachineView;
const project = (id: string, name: string): ProjectView =>
  ({
    id,
    name,
    kind: "project",
    archived: false,
    machineId: "m-local",
    directories: [],
  }) as unknown as ProjectView;
const prompt = (
  slug: string,
  name: string,
  body: string,
  extra: Partial<PromptShortcutView> = {},
): PromptShortcutView => ({
  id: `prm-${slug}`,
  name,
  slug,
  description: null,
  prompt: body,
  projectId: null,
  machineId: null,
  runtime: null,
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

const setsunaProject = project("proj-setsuna", "Setsuna");
const otherProject = project("proj-other", "Other");
const claudeAgent = {
  id: "agent-claude",
  name: "Ada",
  runtime: "claude",
  machineId: "m-local",
  runtimeOnly: false,
} as unknown as AgentView;
const members: MemberView[] = [
  {
    agentId: "agent-claude",
    status: "idle",
    sessionId: "sess-1",
    activeReplyId: null,
  } as unknown as MemberView,
];

function Fixture() {
  const url = UrlScheme.url() ?? "yuki://fixture/chat";
  const isTask = url.includes("task");
  const legacy = url.includes("legacy");
  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });
  host.everConnected.set(true);

  const sent = signal<string[]>([]);
  const commandCalls = signal(0);
  const prompts = signal<PromptShortcutView[]>([
    prompt(
      "bug-triage",
      "问题排查",
      "Investigate root cause:\n1. Reproduce\n2. Verify fix",
      {
        description: "Analyze root cause before fixing",
      },
    ),
    prompt(
      "setsuna-check",
      "Setsuna Check",
      "Run Setsuna verification checklist.",
      {
        projectId: "proj-setsuna",
        machineId: "m-local",
        runtime: "claude",
      },
    ),
    prompt("other-proj", "Other Project", "Other project body", {
      projectId: "proj-other",
    }),
    prompt("other-mach", "Other Machine", "Other machine body", {
      machineId: "m-dev",
    }),
    prompt("codex-only", "Codex Only", "Codex body", { runtime: "codex" }),
    prompt("compact", "Custom Compact", "WRONG HIJACKED PROMPT"),
  ]);

  const ops = [
    "conversations.send",
    "conversations.commands",
    ...(legacy ? [] : ["prompts.create", "prompts.update", "prompts.delete"]),
  ];

  const sync = () => {
    host.state.update((prev) => ({
      ...prev,
      status: "open",
      ops,
      targets: {
        ...prev.targets,
        agents: {
          version: 1,
          revisions: {},
          sections: { list: [claudeAgent], deleted: [] },
        },
        machines: {
          version: 1,
          revisions: {},
          sections: {
            list: [
              machine("m-local", "MacBook", "primary"),
              machine("m-dev", "dev", "ssh"),
            ],
          },
        },
        projects: {
          version: 1,
          revisions: {},
          sections: {
            singleLeader: true,
            list: [setsunaProject, otherProject],
            deleted: [],
          },
        },
        ...(legacy
          ? {}
          : {
              prompts: {
                version: 1,
                revisions: {},
                sections: { list: prompts() },
              },
            }),
      },
    }));
  };
  sync();

  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    const data = (args ?? {}) as Record<string, unknown>;
    if (target === "conversations" && action === "commands") {
      commandCalls.update((n) => n + 1);
      return {
        status: "ok",
        commands: [
          { name: "compact", description: "Compact session context" },
          { name: "clear", description: "Clear session" },
        ],
      } as T;
    }
    if (target === "conversations" && action === "send") {
      sent.update((all) => [...all, String(data.text ?? "")]);
      return {
        message: {
          id: `msg-${sent().length}`,
          conversationId: String(data.conversationId ?? "conv-1"),
        },
      } as T;
    }
    return undefined as T;
  };

  const width = windowSize().width;
  const wideLayout = width < 1200 ? "tablet" : "desktop";
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1, justifyContent: "flex-end" }}>
        <Button
          label="Delete bug-triage"
          onPress={() => {
            prompts.update((all) =>
              all.filter((item) => item.slug !== "bug-triage"),
            );
            sync();
          }}
        />
        <Text>{`SentCount: ${sent().length}`}</Text>
        <Text>{`Sent: ${JSON.stringify(sent())}`}</Text>
        <Text>{`CommandCalls: ${commandCalls()}`}</Text>
        <Composer
          id={isTask ? "task-chat-1" : "chat-1"}
          name={isTask ? "Task #1" : "Setsuna"}
          members={members}
          leader="agent-claude"
          group={false}
          commandsEnabled={isTask ? false : true}
          agentPicker={
            isTask
              ? { kind: "task", project: setsunaProject, allowSwitch: true }
              : { kind: "project" }
          }
          projectId={isTask ? undefined : "proj-setsuna"}
          layout={width < 600 ? "phone" : wideLayout}
          writing={false}
          held={[]}
        />
        <NotificationHost />
      </View>
    </Host.Provider>
  );
}

mount(Fixture);

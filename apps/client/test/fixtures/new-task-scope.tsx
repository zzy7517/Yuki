import type {
  BoardTaskView,
  ConversationSummary,
} from "@yuki/client-contracts";
import { mount, signal, Text, UrlScheme, View } from "nsh";
import { NewTask } from "../../src/pages/tasks/new-task";
import { createHost, Host } from "../../src/services/host";

// New task dialog with two agents (Ada, Lin), one group containing only Lin,
// and one parent task belonging to that group.
const now = Date.now();

const designGroup = {
  id: "grp-lin",
  projectId: "proj-1",
  kind: "group",
  name: "Design",
  archived: false,
  stewardId: null,
  participants: [
    { agentId: "lin", sessionId: null, lastSeq: 0, status: "idle" },
    { agentId: "ada", sessionId: null, lastSeq: 0, status: "idle" },
  ],
  lastSeq: 0,
  readSeq: 0,
  unread: 0,
  preview: "",
  lastMessageAt: null,
  createdAt: now,
  updatedAt: now,
} as unknown as ConversationSummary;

const soloChat = {
  ...designGroup,
  id: "solo",
  name: "Solo notes",
  participants: [
    { agentId: "lin", sessionId: null, lastSeq: 0, status: "idle" },
  ],
} as unknown as ConversationSummary;

const designParent = {
  id: "parent-1",
  number: 7,
  title: "Design pass",
  status: "todo",
  createdBy: { kind: "agent", agentId: "lin" },
  assigneeAgentId: "lin",
  conversationId: "grp-lin",
  runStatus: null,
  comments: 0,
  createdAt: now,
  updatedAt: now,
} as unknown as BoardTaskView;

function Fixture() {
  const review = UrlScheme.url()?.includes("review");
  const multi = UrlScheme.url()?.includes("multi-dir");
  const host = createHost();
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: ["tasks.create", ...(review === true ? ["tasks.skipBugReview"] : [])],
    targets: {
      ...state.targets,
      ...(review === true
        ? {
            machines: {
              version: 1,
              revisions: {},
              sections: { list: [{ id: "here", kind: "primary" }] },
            },
          }
        : {}),
      agents: {
        version: 1,
        revisions: {},
        sections: {
          list: [
            { id: "ada", name: "Ada", runtime: "claude" },
            { id: "lin", name: "Lin", runtime: "codex" },
          ],
        },
      },
      projects: {
        version: 1,
        revisions: {},
        sections: {
          list: [
            ...(multi === true
              ? [
                  {
                    id: "proj-1",
                    name: "Design system",
                    kind: "project",
                    directories: ["web", "sdk", "ops"].map((id) => ({
                      id,
                      name: id,
                      display: `~/${id}`,
                      git: id === "sdk",
                    })),
                  },
                ]
              : []),
            { id: "home", kind: "agent_home" },
            {
              id: "repo",
              name: "Code",
              kind: "project",
              machineId: review === true ? "here" : undefined,
            },
          ],
        },
      },
      conversations: {
        version: 1,
        revisions: {},
        sections: {
          list: [
            multi === true
              ? { ...designGroup, directoryIds: ["web", "sdk"] }
              : designGroup,
            soloChat,
            {
              ...soloChat,
              id: "dm",
              name: "Telegram",
              projectId: "home",
              stewardId: "lin",
            },
          ],
        },
      },
      tasks: {
        version: 1,
        revisions: {},
        sections: {
          list: [designParent],
          ...(multi === true ? { settings: { branchPrefix: "yuki" } } : {}),
        },
      },
    },
  }));
  const calls = signal<string[]>([]);
  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    calls.update((log) => [
      ...log,
      `${target}.${action} ${JSON.stringify(args)}`,
    ]);
    return undefined as T;
  };
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Text>{`Calls: ${calls().join(", ")}`}</Text>
        <NewTask
          phone={UrlScheme.url()?.includes("phone") ?? false}
          conversation={
            UrlScheme.url()?.includes("from-solo") === true
              ? "solo"
              : UrlScheme.url()?.includes("free") === true
                ? "dm"
                : undefined
          }
          projectId={
            UrlScheme.url()?.includes("project") === true ? "proj-1" : undefined
          }
          onOpen={() => {}}
          onClose={() => {}}
        />
      </View>
    </Host.Provider>
  );
}

mount(() => <Fixture />);

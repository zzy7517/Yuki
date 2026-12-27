import { type Layout, Fonts, Palette, SafeArea } from "../../src/ui";
import { expectPresent } from "../../../../test/expect-present";
import type {
  AgentView,
  ConversationSummary,
  InboxItemView,
  MachineView,
  MessageView,
  ProjectView,
  ScheduleRunView,
  ScheduleView,
} from "@yuki/client-contracts";
import { palette } from "../../src/components";
import {
  colorScheme,
  mount,
  signal,
  Text,
  UrlScheme,
  View,
  windowSize,
} from "nsh";
import { Workspace } from "../../src/app/workspace";

import { NotificationHost } from "../../src/components/notifications";
import { Host, createHost } from "../../src/services/host";
import { inboxTrail } from "../../src/services/inbox-trail";
import { inboxSectionFolded } from "../../src/services/inbox/view";

const now = Date.parse("2026-06-01T09:05:00.000Z");

const primaryMachine: MachineView = {
  id: "m-local",
  kind: "primary",
  name: "studio",
  status: "online",
  fingerprint: null,
  home: "/home/dev",
  os: "linux",
  createdAt: now - 10_000,
  lastSeenAt: now,
  version: null,
  platform: "linux-x64",
  install: null,
  protocol: null,
  updateError: null,
  tailnetNode: null,
  build: null,
};

const sshMachine: MachineView = {
  ...primaryMachine,
  id: "m-ssh",
  kind: "ssh",
  name: "prod-box",
};

const agent: AgentView = {
  id: "agent-1",
  name: "Reviewer",
  runtime: "claude",
  machineId: "m-local",
  machineName: "studio",
  avatar: null,
  status: "idle",
  home: "/home/dev/.yuki/agents/agent-1",
  model: null,
  thinkingLevel: null,
  canLead: true,
  isHomeLeader: true,
  createdAt: now - 10_000,
  updatedAt: now - 10_000,
} as unknown as AgentView;

const project: ProjectView = {
  id: "proj-1",
  kind: "project",
  name: "Demo Repo",
  path: "/repo/demo",
  machineId: "m-local",
  machineName: "studio",
  git: true,
  archived: false,
  leaderAgentId: "agent-1",
  directories: [
    {
      id: "dir-1",
      machineId: "m-local",
      path: "/repo/demo",
      git: true,
    },
  ],
} as unknown as ProjectView;

const schedChat: ConversationSummary = {
  id: "sched-chat-1",
  projectId: "proj-1",
  kind: "group",
  name: "Daily repo check · 2026-06-01 09:00",
  archived: false,
  stewardId: "agent-1",
  participants: [
    { agentId: "agent-1", sessionId: null, lastSeq: 2, status: "idle" },
  ],
  lastSeq: 2,
  readSeq: 1,
  unread: 1,
  preview: "All checks green on main.",
  lastMessageAt: now,
  createdAt: now - 60_000,
  updatedAt: now,
};

const schedMessages: MessageView[] = [
  {
    id: "m-1",
    conversationId: "sched-chat-1",
    seq: 1,
    author: "user",
    agentId: null,
    kind: "message",
    data: {},
    text: "Check repo status and report",
    createdAt: now - 60_000,
  } as unknown as MessageView,
  {
    id: "m-2",
    conversationId: "sched-chat-1",
    seq: 2,
    author: "agent",
    agentId: "agent-1",
    kind: "message",
    data: {},
    text: "All checks green on main.",
    createdAt: now,
  } as unknown as MessageView,
];

const initialSchedule: ScheduleView = {
  id: "sched-1",
  name: "Daily repo check",
  prompt: "Check repo status and report",
  projectId: "proj-1",
  directoryId: "dir-1",
  machineId: "m-local",
  cwd: "/repo/demo",
  agentId: "agent-1",
  runtimeId: "claude",
  model: null,
  thinkingLevel: null,
  cron: "0 9 * * *",
  timezone: "Asia/Shanghai",
  isolation: "local",
  archiveOnFinish: false,
  maxRuns: null,
  status: "active",
  nextRunAt: now + 86_400_000,
  lastRunAt: now,
  lastRunStatus: "succeeded",
  runCount: 1,
  pausedAt: null,
  lastError: null,
  remoteSyncedAt: null,
  createdAt: now - 86_400_000,
  updatedAt: now,
};

const initialRuns: ScheduleRunView[] = [
  {
    id: "run-1",
    scheduleId: "sched-1",
    trigger: "schedule",
    scheduledFor: now - 60_000,
    startedAt: now - 59_000,
    finishedAt: now,
    status: "succeeded",
    conversationId: "sched-chat-1",
    agentId: "agent-1",
    runtimeId: "claude",
    cwd: "/repo/demo",
    output: "All checks green on main.",
    error: null,
  },
];

const scheduleInboxItem: InboxItemView = {
  id: "schedule:run-1",
  taskId: null,
  kind: "schedule",
  unread: true,
  archived: false,
  snoozeUntil: null,
  held: 0,
  woke: null,
  title: "Daily repo check",
  number: null,
  detail: "All checks green on main.",
  status: "succeeded",
  actorAgentId: "agent-1",
  conversationId: "sched-chat-1",
  messageId: null,
  at: now,
  surfacedAt: now,
};

const target = <T,>(sections: T) => ({
  sections,
  revisions: {},
  version: 1,
});

const secondSchedule: ScheduleView = {
  ...initialSchedule,
  id: "sched-2",
  name: "Fast schedule",
  prompt: "Fast check",
  createdByKind: "agent",
  createdByAgentId: "agent-1",
};

const fastRuns: ScheduleRunView[] = [
  {
    ...expectPresent(initialRuns[0]),
    id: "run-fast-2",
    scheduleId: "sched-2",
    output: "Fast schedule output",
  },
];

const staleSlowRuns: ScheduleRunView[] = [
  {
    ...expectPresent(initialRuns[0]),
    id: "run-slow-1",
    scheduleId: "sched-1",
    output: "Stale slow output",
  },
];

function Fixture() {
  const variant = UrlScheme.url() ?? "";
  const legacy = variant.includes("legacy");
  const runsRace = variant.includes("runs-race");
  const calls = signal<string[]>([]);
  const record = (name: string, payload: unknown) => {
    calls.update((list) => [
      ...list,
      `${name} ${JSON.stringify(payload ?? {})}`,
    ]);
  };

  const host = createHost();
  const list = signal<ScheduleView[]>(
    runsRace ? [initialSchedule, secondSchedule] : [initialSchedule],
  );
  const inboxItems = signal<InboxItemView[]>([scheduleInboxItem]);
  let releaseSlowRuns: (() => void) | undefined;

  const syncHost = () => {
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: legacy
        ? ["conversations.send", "inbox.read"]
        : [
            "conversations.send",
            "inbox.read",
            "schedules.create",
            "schedules.update",
            "schedules.pause",
            "schedules.resume",
            "schedules.delete",
            "schedules.runNow",
            "schedules.runs",
          ],
      targets: {
        ...state.targets,
        machines: target({ list: [primaryMachine, sshMachine] }),
        agents: target({ list: [agent] }),
        projects: target({ list: [project] }),
        conversations: target({ list: [schedChat] }),
        "conversations.sched-chat-1": target({
          info: schedChat,
          members: schedChat.participants,
          timeline: { messages: schedMessages, hasMore: false, held: [] },
        }),
        inbox: target({ items: inboxItems(), archived: [] }),
        ...(legacy ? {} : { schedules: target({ list: list() }) }),
      },
    }));
  };
  syncHost();

  host.address.set({ origin: "http://example.invalid" });
  host.everConnected.set(true);
  inboxSectionFolded.set(false);
  inboxTrail.set(null);

  host.call = async <T,>(
    targetName: string,
    action: string,
    args?: unknown,
  ): Promise<T> => {
    const payload = (args ?? {}) as Record<string, unknown>;
    record(`${targetName}.${action}`, payload);
    if (targetName === "schedules") {
      if (action === "pause") {
        list.update((items) =>
          items.map((item) =>
            item.id === payload.id
              ? { ...item, status: "paused", nextRunAt: null }
              : item,
          ),
        );
        syncHost();
        return { schedule: list()[0] } as T;
      }
      if (action === "resume") {
        list.update((items) =>
          items.map((item) =>
            item.id === payload.id
              ? { ...item, status: "active", nextRunAt: now + 86_400_000 }
              : item,
          ),
        );
        syncHost();
        return { schedule: list()[0] } as T;
      }
      if (action === "create") {
        const created: ScheduleView = {
          ...initialSchedule,
          id: `sched-${list().length + 1}`,
          name: String(payload.name ?? "New"),
          prompt: String(payload.prompt ?? ""),
          cron: String(payload.cron ?? "0 9 * * *"),
          timezone: String(payload.timezone ?? "UTC"),
          runCount: 0,
          lastRunAt: null,
          lastRunStatus: null,
        };
        list.update((items) => [created, ...items]);
        syncHost();
        return { schedule: created } as T;
      }
      if (action === "delete") {
        list.update((items) => items.filter((item) => item.id !== payload.id));
        syncHost();
        return { deleted: true } as T;
      }
      if (action === "runs") {
        if (runsRace) {
          if (payload.id === "sched-1") {
            return new Promise<T>((resolve) => {
              releaseSlowRuns = () => {
                resolve({ runs: staleSlowRuns } as T);
                setTimeout(() => {
                  record("runs.slow_resolved", {});
                }, 20);
              };
            });
          }
          if (payload.id === "sched-2") {
            setTimeout(() => {
              releaseSlowRuns?.();
            }, 30);
            return { runs: fastRuns } as T;
          }
        }
        return { runs: initialRuns } as T;
      }
      if (action === "runNow") {
        return { schedule: list()[0], run: initialRuns[0] } as T;
      }
    }
    if (targetName === "inbox" && action === "read") {
      inboxItems.update((items) =>
        items.map((item) =>
          item.id === payload.id ? { ...item, unread: false } : item,
        ),
      );
      syncHost();
      return {} as T;
    }
    return {} as T;
  };

  const width = () => windowSize().width;
  const layout = (): Layout =>
    width() < 600 ? "phone" : width() < 1200 ? "tablet" : "desktop";
  const fonts = signal({ interface: "", mono: "" });
  const c = () => palette(colorScheme(), "default");

  return (
    <Host.Provider value={host}>
      <Palette.Provider value={c}>
        <Fonts.Provider value={fonts}>
          <SafeArea style={{ backgroundColor: c().canvas }}>
            <View style={{ flex: 1 }}>
              <Workspace
                layout={layout()}
                theme="light"
                paletteId="default"
                chatWidth="standard"
                chatRail={false}
                onTheme={() => {}}
                onPalette={() => {}}
                onChatWidth={() => {}}
                onChatRail={() => {}}
                onFonts={() => {}}
              />
            </View>
            <NotificationHost />
            <Text testID="calls">{calls().join("\n")}</Text>
          </SafeArea>
        </Fonts.Provider>
      </Palette.Provider>
    </Host.Provider>
  );
}

mount(Fixture);

import type {
  AgentView,
  ConversationSummary,
  ProjectView,
  SwarmSnapshotView,
  SwarmSummaryMemberView,
  SwarmSummaryView,
} from "@yuki/client-contracts";
import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import { isRecord } from "@yuki/json";
import { colorScheme, mount, signal, Storage, Text, View } from "nsh";
import { palette } from "../../src/components";
import { ChatList } from "../../src/navigation/chat-list";
import { createHost, Host } from "../../src/services/host";
import { createConversationSwarm } from "../../src/services/swarms";
import { Button, Fonts, Palette, Screen, type Layout } from "../../src/ui";

const now = 1_770_000_000_000;
const minutes = (count: number): number => now - count * 60_000;
const noop = (): void => {};
const fixtureColors = () => palette(colorScheme());

const agents: AgentView[] = [
  {
    id: "ada",
    name: "Ada",
    instructions: "",
    persona: "",
    model: null,
    runtime: "claude",
    thinkingLevel: null,
    machineId: "m1",
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    home: "/home/ada",
    homeProjectId: "home-ada",
    status: "idle",
    createdAt: minutes(60),
    updatedAt: minutes(60),
  },
  {
    id: "bo",
    name: "Bo",
    instructions: "",
    persona: "",
    model: null,
    runtime: "codex",
    thinkingLevel: null,
    machineId: "m1",
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    home: "/home/bo",
    homeProjectId: "home-ada",
    status: "idle",
    createdAt: minutes(60),
    updatedAt: minutes(60),
  },
];

const projects: ProjectView[] = [
  {
    id: "p-site",
    machineId: "m1",
    path: "/workspace/site",
    display: "~/workspace/site",
    name: "site",
    kind: "project",
    ownerAgentId: null,
    archived: false,
    createdAt: minutes(60),
    updatedAt: minutes(60),
  },
  {
    id: "home-ada",
    machineId: "m1",
    path: "/home/ada",
    display: "~/ada",
    name: "Ada",
    kind: "agent_home",
    ownerAgentId: "ada",
    archived: false,
    createdAt: minutes(60),
    updatedAt: minutes(60),
  },
];

function makeChat(
  id: string,
  name: string,
  extra: Partial<ConversationSummary> = {},
): ConversationSummary {
  return {
    id,
    projectId: "p-site",
    kind: "group",
    name,
    archived: false,
    stewardId: "ada",
    participants: [
      { agentId: "ada", sessionId: null, lastSeq: 1, status: "idle" },
    ],
    lastSeq: 1,
    readSeq: 1,
    unread: 0,
    preview: "",
    lastMessageAt: minutes(10),
    createdAt: minutes(20),
    updatedAt: minutes(10),
    ...extra,
  };
}

function makeSummaryMember(
  name: string,
  conversationId: string,
  extra: Partial<SwarmSummaryMemberView> = {},
): SwarmSummaryMemberView {
  return {
    name,
    role: name === "coordinator" ? "coordinator" : "worker",
    conversationId,
    agentId: name === "api" ? "bo" : "ada",
    runtime: name === "api" ? "codex" : "claude",
    model: name === "api" ? "gpt-5" : "claude-sonnet",
    parent: name === "coordinator" ? null : "coordinator",
    group: null,
    state: "waiting",
    done: false,
    killed: false,
    ...extra,
  };
}

function makeSwarmSummary(
  id: string,
  title: string,
  coordinatorConversationId: string,
  members: SwarmSummaryMemberView[],
  updatedAt: number,
): SwarmSummaryView {
  return {
    id,
    title,
    coordinatorConversationId,
    conversationIds: members
      .filter((member) => !member.killed && member.conversationId !== "")
      .map((member) => member.conversationId),
    members,
    done: null,
    counts: {
      members: members.length,
      working: members.filter((m) => m.state === "working").length,
      waiting: members.filter((m) => m.state === "waiting").length,
      blocked: members.filter((m) => m.state === "blocked").length,
      starting: 0,
      stopped: 0,
      done: members.filter((m) => m.role === "worker" && m.done).length,
      workers: members.filter((m) => m.role === "worker").length,
    },
    asks: [],
    stalls: 0,
    createdAt: updatedAt - 10_000,
    updatedAt,
  };
}

function makeSnapshot(
  etag: string,
  seq: number,
  text: string,
): SwarmSnapshotView {
  return {
    etag,
    me: "coordinator",
    swarm: {
      id: "sw-site",
      title: "Auth hardening",
      coordinatorConversationId: "conv-coord",
      createdAt: minutes(20),
      updatedAt: minutes(1),
      done: null,
      counts: {
        members: 4,
        working: 1,
        waiting: 2,
        blocked: 1,
        starting: 0,
        stopped: 0,
        done: 0,
        workers: 3,
      },
      stalls: 0,
      asks: [],
    },
    members: [
      {
        name: "coordinator",
        role: "coordinator",
        conversationId: "conv-coord",
        agentId: "ada",
        runtime: "claude",
        model: "claude-sonnet",
        parent: null,
        group: null,
        state: "waiting",
        done: false,
        posts: 1,
        lastPostAt: minutes(5),
        activity: null,
        unread: 0,
        brief: null,
        channels: [],
        workdir: null,
        joinedAt: minutes(20),
      },
      {
        name: "api",
        role: "worker",
        conversationId: "conv-api",
        agentId: "bo",
        runtime: "codex",
        model: "gpt-5",
        parent: "coordinator",
        group: null,
        state: "working",
        done: false,
        posts: seq,
        lastPostAt: minutes(1),
        activity: "Auditing token verifier",
        unread: 0,
        brief: "Audit auth routes",
        channels: [],
        workdir: null,
        joinedAt: minutes(19),
      },
    ],
    posts: [
      {
        seq,
        agent: "api",
        text,
        time: minutes(1),
        to: ["coordinator"],
        refs: [],
      },
    ],
    total: seq,
    edges: [{ from: "api", to: "coordinator", count: seq, last: seq }],
    channels: [],
    plan: null,
  };
}

const op = (target: string, action: string) => ({
  name: `${target}.${action}`,
  target,
  action,
});

function SwarmSyncProbe(props: {
  host: ReturnType<typeof createHost>;
  conversationId: () => string;
  active: () => boolean;
  onEmitEvent: () => void;
  onMode: (mode: "ok" | "unchanged" | "empty" | "error") => void;
}) {
  const swarm = createConversationSwarm({
    host: props.host,
    conversationId: props.conversationId,
    active: props.active,
  });
  const snapshotRef = () => swarm.snapshot();
  let lastRef: SwarmSnapshotView | null = null;
  let refChanges = 0;
  const refChangeCount = (): number => {
    const current = snapshotRef();
    if (current !== lastRef) {
      lastRef = current;
      refChanges += 1;
    }
    return refChanges;
  };
  return (
    <View style={{ gap: 4, padding: 8 }}>
      <Text testID="sync-enabled">{`enabled:${String(swarm.enabled())}`}</Text>
      <Text testID="sync-etag">{`etag:${snapshotRef()?.etag ?? "none"}`}</Text>
      <Text testID="sync-panel">{`panel:${String(swarm.panelOpen())}`}</Text>
      <Text testID="sync-refs">{`refs:${String(refChangeCount())}`}</Text>
      <Text testID="sync-arrivals">{`arrivals:${[...swarm.arrivedSeqs().keys()].join(",")}`}</Text>
      <Button
        label="Open panel"
        onPress={() => {
          swarm.openPanel("board");
        }}
      />
      <Button label="Emit changed" onPress={props.onEmitEvent} />
      <Button
        label="Mode unchanged"
        onPress={() => {
          props.onMode("unchanged");
        }}
      />
      <Button
        label="Mode empty"
        onPress={() => {
          props.onMode("empty");
        }}
      />
      <Button
        label="Mode error"
        onPress={() => {
          props.onMode("error");
        }}
      />
      <Button
        label="Mode ok"
        onPress={() => {
          props.onMode("ok");
        }}
      />
    </View>
  );
}

async function main() {
  const [storedLayout, storedScenario, storedSelected] = await Promise.all([
    Storage.getItem("layout"),
    Storage.getItem("scenario"),
    Storage.getItem("selected"),
  ]);
  const resolvedLayout: Layout =
    storedLayout === "phone" || storedLayout === "tablet"
      ? storedLayout
      : "desktop";
  const scenario = storedScenario ?? "nested";
  const legacy = scenario === "legacy";
  const orphan = scenario === "orphan";
  const syncMode = scenario === "sync";
  const leaderSwarm = scenario === "leader-swarm";

  const conversations: ConversationSummary[] = leaderSwarm
    ? [
        makeChat("conv-leader", "Leader", {
          projectId: "home-ada",
          type: "free",
          lastMessageAt: minutes(1),
          updatedAt: minutes(1),
        }),
        makeChat("conv-leader-worker", "Leader worker", {
          projectId: "home-ada",
          type: "free",
          unread: 1,
          participants: [
            {
              agentId: "bo",
              sessionId: "s-lw",
              lastSeq: 1,
              status: "working",
            },
          ],
          lastMessageAt: minutes(2),
          updatedAt: minutes(2),
        }),
      ]
    : [
        makeChat("conv-coord", "Login audit", {
          archived: orphan,
          lastMessageAt: minutes(1),
          updatedAt: minutes(1),
        }),
        makeChat("conv-api", "API audit", {
          unread: 2,
          participants: [
            {
              agentId: "bo",
              sessionId: "s-api",
              lastSeq: 2,
              status: "working",
            },
          ],
          lastMessageAt: minutes(2),
          updatedAt: minutes(2),
        }),
        makeChat("conv-web", "Web audit", {
          lastMessageAt: minutes(3),
          updatedAt: minutes(3),
        }),
        makeChat("conv-helper", "CSS fix", {
          lastMessageAt: minutes(4),
          updatedAt: minutes(4),
        }),
        makeChat("conv-docs", "Docs", {
          lastMessageAt: minutes(5),
          updatedAt: minutes(5),
        }),
        makeChat("conv-free-lead", "Free lead", {
          projectId: "home-ada",
          type: "free",
          lastMessageAt: minutes(6),
          updatedAt: minutes(6),
        }),
        makeChat("conv-free-worker", "Research helper", {
          projectId: "home-ada",
          type: "free",
          unread: 3,
          participants: [
            {
              agentId: "ada",
              sessionId: "s-free",
              lastSeq: 3,
              status: "working",
            },
          ],
          lastMessageAt: minutes(7),
          updatedAt: minutes(7),
        }),
        makeChat("conv-free-solo", "Quick note", {
          projectId: "home-ada",
          type: "free",
          lastMessageAt: minutes(8),
          updatedAt: minutes(8),
        }),
      ];

  const swarms: SwarmSummaryView[] = leaderSwarm
    ? [
        makeSwarmSummary(
          "sw-leader",
          "Leader dispatch",
          "conv-leader",
          [
            makeSummaryMember("coordinator", "conv-leader"),
            makeSummaryMember("scout", "conv-leader-worker", {
              state: "working",
            }),
          ],
          minutes(1),
        ),
      ]
    : [
        makeSwarmSummary(
          "sw-site",
          "Auth hardening",
          "conv-coord",
          [
            makeSummaryMember("coordinator", "conv-coord"),
            makeSummaryMember("api", "conv-api", { state: "working" }),
            makeSummaryMember("web", "conv-web", { state: "waiting" }),
            makeSummaryMember("web-css", "conv-helper", {
              parent: "web",
              state: "blocked",
            }),
          ],
          minutes(1),
        ),
        makeSwarmSummary(
          "sw-free",
          "Research sprint",
          "conv-free-lead",
          [
            makeSummaryMember("coordinator", "conv-free-lead"),
            makeSummaryMember("research", "conv-free-worker", {
              state: "working",
            }),
          ],
          minutes(2),
        ),
      ];

  const fonts = signal({ interface: "", mono: "" });

  function Fixture() {
    const subscribed = signal<string[]>([]);
    const calls = signal<string[]>([]);
    const selected = signal(storedSelected ?? "");
    const active = signal(true);
    let deliverMessage: ((frame: string) => void) | undefined = undefined;
    let replyMode: "ok" | "unchanged" | "empty" | "error" = "ok";
    let version = 1;

    const host = createHost({
      openSocket: (_address, events) => {
        deliverMessage = events.message;
        events.open();
        events.message(
          JSON.stringify({
            type: "hello",
            protocolVersion: PROTOCOL_VERSION,
            mounted: [],
            ops: legacy
              ? [op("conversations", "update")]
              : [
                  op("conversations", "update"),
                  ...(leaderSwarm
                    ? [op("conversations", "ensureGlobalLeader")]
                    : []),
                  op("swarms", "list"),
                  op("swarms", "get"),
                  op("swarms", "post"),
                  op("swarms", "kill"),
                  op("swarms", "end"),
                ],
            state: {
              agents: { sections: { list: agents }, revisions: {} },
              projects: {
                sections: { list: projects, singleLeader: true },
                revisions: {},
              },
              conversations: {
                sections: {
                  list: conversations,
                  ...(leaderSwarm
                    ? {
                        globalLeader: {
                          agentId: "ada",
                          conversationId: "conv-leader",
                        },
                      }
                    : {}),
                },
                revisions: {},
              },
              inbox: { sections: { list: [] }, revisions: {} },
              tasks: { sections: { list: [] }, revisions: {} },
              ...(legacy
                ? {}
                : {
                    swarms: {
                      sections: { list: swarms },
                      revisions: {},
                    },
                  }),
            },
          }),
        );
        return {
          close: () => {},
          send: (raw) => {
            const parsed: unknown = JSON.parse(raw);
            if (!isRecord(parsed) || typeof parsed.op !== "string") {
              return;
            }
            if (
              parsed.op === "subscribe" &&
              typeof parsed.target === "string"
            ) {
              const target = parsed.target;
              subscribed.update((prev) =>
                prev.includes(target) ? prev : [...prev, target],
              );
              return;
            }
            if (
              parsed.op === "call" &&
              typeof parsed.target === "string" &&
              typeof parsed.action === "string" &&
              typeof parsed.requestId === "string"
            ) {
              const target = parsed.target;
              const action = parsed.action;
              const requestId = parsed.requestId;
              const args = isRecord(parsed.args) ? parsed.args : {};
              const cid =
                typeof args.conversationId === "string"
                  ? args.conversationId
                  : "";
              const etag = typeof args.etag === "string" ? args.etag : "";
              calls.update((prev) => [
                ...prev,
                `${target}.${action}:${cid}:${etag}`,
              ]);
              if (target === "swarms" && action === "get") {
                if (replyMode === "error") {
                  events.message(
                    JSON.stringify({
                      type: "reply",
                      ok: false,
                      requestId,
                      error: "temporary error",
                    }),
                  );
                  return;
                }
                if (replyMode === "empty") {
                  events.message(
                    JSON.stringify({
                      type: "reply",
                      ok: true,
                      requestId,
                      result: { swarm: null },
                    }),
                  );
                  return;
                }
                if (replyMode === "unchanged" && etag !== "") {
                  events.message(
                    JSON.stringify({
                      type: "reply",
                      ok: true,
                      requestId,
                      result: { unchanged: true, etag },
                    }),
                  );
                  return;
                }
                const nextTag = `etag-${String(version)}`;
                const result = makeSnapshot(
                  nextTag,
                  version,
                  `Update ${String(version)}`,
                );
                version += 1;
                events.message(
                  JSON.stringify({
                    type: "reply",
                    ok: true,
                    requestId,
                    result,
                  }),
                );
              }
            }
          },
        };
      },
    });

    host.start({ origin: "http://swarm-test.invalid" });

    return (
      <Palette.Provider value={fixtureColors}>
        <Fonts.Provider value={fonts}>
          <Screen.Provider value={() => resolvedLayout}>
            <Host.Provider value={host}>
              <View style={{ flex: 1 }}>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    padding: 4,
                  }}
                >
                  <Text testID="selected-id">{`selected:${selected()}`}</Text>
                  <Text testID="wire-subs">{`subs:${subscribed().join(",")}`}</Text>
                  <Text testID="wire-calls">{`calls:${calls().join("|")}`}</Text>
                </View>
                <If
                  when={syncMode}
                  else={
                    <View style={{ flex: 1 }}>
                      <ChatList
                        layout={resolvedLayout}
                        selected={selected()}
                        onConversation={(id) => {
                          selected.set(id);
                        }}
                        onCreate={noop}
                        onArchived={noop}
                        onPalette={noop}
                      />
                    </View>
                  }
                >
                  <View style={{ gap: 4, padding: 8 }}>
                    <Button
                      label="Select docs"
                      onPress={() => {
                        selected.set("conv-docs");
                      }}
                    />
                    <Button
                      label="Select coord"
                      onPress={() => {
                        selected.set("conv-coord");
                      }}
                    />
                    <Button
                      label="Toggle active"
                      onPress={() => {
                        active.set(!active());
                      }}
                    />
                    <SwarmSyncProbe
                      host={host}
                      conversationId={selected}
                      active={active}
                      onEmitEvent={() => {
                        deliverMessage?.(
                          JSON.stringify({
                            type: "event",
                            target: "swarms",
                            name: "swarm_changed",
                            data: {
                              swarmId: "sw-site",
                              conversationIds: ["conv-coord", "conv-api"],
                            },
                          }),
                        );
                      }}
                      onMode={(mode) => {
                        replyMode = mode;
                      }}
                    />
                  </View>
                </If>
              </View>
            </Host.Provider>
          </Screen.Provider>
        </Fonts.Provider>
      </Palette.Provider>
    );
  }

  mount(() => <Fixture />);
}

await main();

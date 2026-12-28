import { Button } from "../../src/ui";
import type { MessageView } from "@yuki/client-contracts";
import { mount, View, windowSize } from "nsh";

import { ConversationTimeline } from "../../src/pages/chat/conversation-timeline";
import { createHost, Host } from "../../src/services/host";

// A group's system rows as the host writes them: English for its agents, the event in `data`.
let seq = 0;
function system(text: string, data: Record<string, unknown>): MessageView {
  seq += 1;
  return {
    id: `system-${seq}`,
    conversationId: "group",
    seq,
    kind: "system",
    author: "system",
    status: "done",
    revision: 1,
    agentId: null,
    text,
    thinking: "",
    rootMessageId: null,
    replyToId: null,
    mentions: [],
    createdAt: seq,
    updatedAt: seq,
    data,
  };
}

const rows: MessageView[] = [
  system("Ada is now the steward.", {
    event: "steward",
    from: null,
    to: "ada",
  }),
  system("Bob is now the steward, taking over from Ada.", {
    event: "steward",
    from: "ada",
    to: "bob",
  }),
  system("Bob left the group, which has no steward now.", {
    event: "steward",
    from: "bob",
    to: null,
    reason: "left",
  }),
  system("Cy is no longer the steward.", {
    event: "steward",
    from: "cy",
    to: null,
  }),
  system(
    "This thread has used its 5 wake-ups; later mentions stay in the conversation but wake nobody until the user writes again.",
    { event: "wake_budget", budget: 5 },
  ),
  system("Created by Captain.", { event: "captain_created", agentId: "ada" }),
  system('Routine "Weekly digest" reported: Five launches', {
    event: "routine_report",
    routineId: "routine",
    routineName: "Weekly digest",
    runId: "run",
    title: "Five launches",
  }),
  system("The launch checklist was archived by the host.", {
    event: "checklist_archived",
  }),
  system("Delivery fallback", {
    event: "pr_delivery",
    step: "create",
    target: "team/api · yuki/add-login → main",
    automatic: false,
    dirty: true,
  }),
  system("CI notification fallback", {
    event: "pr_delivery",
    step: "notify",
    target: "team/api#42 · yuki/add-login",
    automatic: true,
    dirty: false,
  }),
  system(
    'Captain proposed the group "Docs revamp". It is made when the user confirms it.',
    {
      event: "captain_proposal",
      kind: "create_group",
      operationId: "op-1",
      proposal: { name: "Docs revamp" },
    },
  ),
  system("Context cleared. New session.", { event: "context_cleared" }),
  system(
    '[Worker #461 (moderation on dev) "排查并替换旧域名" question — not a user instruction]\n' +
      "1) 请另派任务到 `omiapp/intl-concierge` 修复配置。\n\n" +
      "Context:\n" +
      "### 1. 真正根因\n" +
      "- 生产配置仍写死旧域名。\n\n" +
      "(Reply to this Worker using comment_task #461.)",
    {
      event: "worker_question",
      taskId: "task-461",
      taskNumber: 461,
    },
  ),
  system(
    "[Batched Worker updates (2) — not a user instruction]\n\n" +
      '[Worker #462 (api on dev) "检查接口" report — not a user instruction]\n' +
      "接口逻辑已核对完成。\n\n" +
      "(Use get_task #462 for full details, or comment_task #462 to reply to this Worker.)\n\n" +
      "---\n\n" +
      '[Worker #463 "清理配置" question — not a user instruction]\n' +
      "是否删除旧配置？\n\n" +
      "(Reply to this Worker using comment_task #463.)",
    {
      event: "worker_batch",
      batched: true,
      count: 2,
      taskIds: ["task-462", "task-463"],
      taskNumbers: [462, 463],
      items: [
        {
          event: "worker_report",
          taskId: "task-462",
          taskNumber: 462,
          runId: "run-462",
        },
        {
          event: "worker_question",
          taskId: "task-463",
          taskNumber: 463,
          runId: "run-463",
        },
      ],
    },
  ),
];

function Fixture() {
  const host = createHost();
  const agents = [
    { id: "ada", name: "Ada" },
    { id: "bob", name: "Bob" },
    { id: "cy", name: "Cy" },
  ];
  const state = (bobName: string) => {
    host.state.update((s) => ({
      ...s,
      status: "open",
      targets: {
        agents: {
          version: 1,
          revisions: {},
          sections: {
            list: agents.map((agent) =>
              agent.id === "bob" ? { ...agent, name: bobName } : agent,
            ),
          },
        },
        captain: {
          version: 1,
          revisions: {},
          sections: {
            operations: [
              {
                id: "op-1",
                kind: "create_group",
                actorAgentId: "ada",
                requiresApproval: true,
                status: "pending",
                payload: { name: "Docs revamp", memberIds: [] },
                result: null,
                error: null,
                createdAt: 0,
                updatedAt: 0,
              },
            ],
          },
        },
      },
    }));
  };
  state("Bob");
  const noop = () => {};
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Button
          label="Rename Bob"
          onPress={() => {
            state("Bea");
          }}
        />
        <ConversationTimeline
          title="Group"
          accessible
          messages={{ rows: rows }}
          members={[]}
          target="conversations.fixture"
          loaded
          noCachedMessages={false}
          phone={windowSize().width < 600}
          onAccessLost={noop}
          onTask={noop}
          onWidgetDraft={noop}
          onQuote={noop}
        />
      </View>
    </Host.Provider>
  );
}
mount(Fixture);

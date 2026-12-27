import { Button, Label } from "../../src/ui";
import type { MessageView, ViewMessageRow } from "@yuki/client-contracts";
import { mount, signal, UrlScheme, View } from "nsh";

import { TaskDetail } from "../../src/pages/tasks/task-detail";
import { createHost, Host } from "../../src/services/host";

const at = (time: string) => Date.parse(`2026-12-20T${time}+08:00`);
const queued = at("18:03:33");
const started = at("19:02:42");
const first = "请核对项目入口";
const second = "目标是去掉单独的项目leader哈。";
const notes = ["18:04:11", "18:05:40", "18:06:22", "18:06:33", "18:07:36"];
const task = {
  id: "review",
  number: 163,
  title: "评审",
  description: "等待依赖后评审",
  projectId: "project",
  executionConversationId: "review-chat",
  createdBy: { kind: "agent", agentId: "codex" },
  assigneeAgentId: "pi",
  status: "in_progress",
  runs: [],
  artifacts: [],
};

function message(
  seq: number,
  id: string,
  time: number,
  text: string,
  agentId: string | null,
  data: MessageView["data"],
): MessageView {
  return {
    seq,
    id,
    conversationId: "review-chat",
    kind: "message",
    author: agentId !== null && agentId !== "" ? "agent" : "user",
    agentId,
    text,
    data,
    rootMessageId: id,
    replyToId: null,
    status: "done",
    thinking: "",
    revision: 1,
    mentions: [],
    createdAt: time,
    updatedAt: time,
  };
}

const progress = ["开始核对入口。", "再检查设置。", "最后确认移除结果。"];
const calls = ["check-entry", "check-settings", "check-removal"].map((cmd) => ({
  id: cmd,
  name: "commandExecution",
  input: { cmd },
  status: "completed",
}));

function transcript(stream: boolean): ViewMessageRow[] {
  const rows: ViewMessageRow[] = [];
  function append(message: ViewMessageRow["message"]) {
    const seq = rows.length + 1;
    rows.push({ seq, entryId: String(seq), at: message.timestamp, message });
  }
  append({ role: "user", content: "briefing", timestamp: started });
  for (const [i, call] of calls.entries()) {
    if (i === 2 && !stream) {
      break;
    }
    const time = at(["19:03:00", "19:03:25", "19:03:45"][i]);
    append({
      role: "assistant",
      timestamp: time,
      content: [
        { type: "text", text: progress[i] },
        {
          type: "toolCall",
          id: call.id,
          name: call.name,
          arguments: call.input,
        },
      ],
      api: "openai-responses",
      provider: "openai",
      model: "test",
      stopReason: "toolUse",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    if (i === 2) {
      break;
    }
    append({
      role: "toolResult",
      timestamp: time + 1,
      toolCallId: call.id,
      toolName: call.name,
      isError: false,
      content: [{ type: "text", text: "ok" }],
    });
    append({
      role: "user",
      content: i ? second : first,
      timestamp: at(i ? "19:03:40" : "19:03:20"),
    });
  }
  return rows;
}

function Fixture() {
  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });
  const stopped = signal("");
  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    if (action === "stop" || action === "interrupt") {
      stopped.set(`${target}.${action} ${JSON.stringify(args)}`);
    }
    return { stopped: [] } as T;
  };
  const mode = UrlScheme.url()?.split("/").at(-1) ?? "waiting";
  const causal = mode === "causal";
  const legacy239 = mode === "legacy-239";
  function show(phase: "waiting" | "starting" | "live" | "stream" | "done") {
    const waiting = phase === "waiting";
    const starting = phase === "starting";
    const pending = waiting || starting;
    const done = phase === "done";
    const working = !pending && !done;
    const reply: MessageView = {
      ...message(
        causal ? 7 : 2,
        "reserved",
        causal ? started : queued,
        done ? "评审完成" : "",
        "pi",
        {
          taskRunId: "run",
          taskRole: "executor",
          ...(working ? { runFrom: 0 } : {}),
          ...(done
            ? {
                taskReport: true,
                activity: calls,
                processDeferred: true,
                process: calls.flatMap(({ id }, i) => [
                  ...(i ? [{ type: "steer" }] : []),
                  { type: "text", text: progress[i] },
                  { type: "tool", id },
                ]),
              }
            : {}),
        },
      ),
      rootMessageId: "request",
      replyToId: "request",
      status: done ? "done" : pending ? "queued" : "working",
      updatedAt: done ? at("19:05:00") : pending ? queued : started,
    };
    const record = { taskRole: "leader", delivery: "record" };
    const preSteer = { taskRole: "leader", joined: [] };
    const preQueue = { taskRole: "leader", delivery: "queue" };
    const join = {
      joined: ["pi"],
      joinedReplies: { pi: "reserved" },
      woke: [],
    };
    const preNotes = notes.map((time, i) =>
      message(
        (causal ? 2 : 3) + i,
        time,
        at(time),
        `评审留言 ${i + 1}`,
        i === 3 && (causal || legacy239) ? null : "codex",
        causal || legacy239
          ? i === 0
            ? preSteer
            : i === 1
              ? record
              : i === 2
                ? preQueue
                : i === 3
                  ? { woke: ["pi"], joined: [] }
                  : { taskRole: "leader" }
          : record,
      ),
    );
    const messages = causal
      ? [
          message(1, "request", queued, task.description, null, {
            woke: ["pi"],
          }),
          ...preNotes,
          ...(pending ? [] : [reply]),
        ]
      : [
          message(1, "request", queued, task.description, null, {
            woke: ["pi"],
          }),
          reply,
          ...preNotes,
        ];
    if (working || done) {
      messages.push(
        message(8, "first", at("19:03:20"), first, null, join),
        message(9, "second", at("19:03:40"), second, null, join),
      );
    }
    if (done) {
      messages.push(
        message(10, "after", at("19:06:00"), "验收留言", "codex", record),
      );
    }
    const activity = [
      { kind: "run_queued", runId: "run", createdAt: queued },
      ...(pending
        ? []
        : [{ kind: "run_started", runId: "run", createdAt: started }]),
    ];
    const runStatus = waiting
      ? "queued"
      : starting
        ? "starting"
        : done
          ? "completed"
          : "running";
    const taskState = {
      ...task,
      runStatus,
      runs: [
        {
          id: "run",
          agentId: null,
          status: runStatus,
          queueReason: waiting ? "waiting_deps" : null,
          machineId: null,
          sessionId: pending ? null : "session",
          continuesRunId: null,
          workspace: null,
          nudged: false,
          error: null,
          createdAt: queued,
          startedAt: waiting ? null : started,
          finishedAt: done ? at("19:05:00") : null,
        },
      ],
    };
    const version = { version: 1, revisions: {} };
    host.state.update((state) => ({
      ...state,
      status: "open",
      targets: {
        tasks: { ...version, sections: { list: [taskState] } },
        "tasks.review": {
          ...version,
          sections: {
            task: taskState,
            ...(legacy239
              ? { activity }
              : { runStarts: pending ? {} : { run: started } }),
          },
        },
        projects: {
          ...version,
          sections: {
            list: [{ id: "project", name: "project", kind: "project" }],
          },
        },
        agents: {
          ...version,
          sections: {
            list: ["pi", "codex"].map((id) => ({
              id,
              name: id,
              runtime: id,
              status: "idle",
              avatarSeed: id,
            })),
          },
        },
        conversations: {
          ...version,
          sections: {
            globalLeader: { conversationId: "door", agentId: "codex" },
          },
        },
        "conversations.review-chat": {
          ...version,
          sections: {
            info: {
              id: "review-chat",
              projectId: "project",
              kind: "group",
              stewardId: "pi",
              name: "评审",
            },
            members: [
              {
                agentId: "pi",
                sessionId: "session",
                lastSeq: 1,
                status: working ? "working" : pending ? "queued" : "idle",
                activeReplyId: working ? reply.id : undefined,
              },
            ],
            timeline: { messages, held: [], hasMore: false },
          },
        },
        "sessions.session": {
          ...version,
          sections: {
            core: { running: working },
            transcript: {
              messages: working ? transcript(phase === "stream") : [],
            },
          },
        },
      },
    }));
  }
  show(mode === "done" || legacy239 ? "done" : "waiting");
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: "row" }}>
          <Button
            label="Starting"
            onPress={() => {
              show("starting");
            }}
          />
          <Button
            label="Start"
            onPress={() => {
              show("live");
            }}
          />
          <Button
            label="Stream"
            onPress={() => {
              show("stream");
            }}
          />
          <Button
            label="Disconnect"
            onPress={() => {
              host.state.update((s) => ({
                ...s,
                status: "reconnecting",
                targets: {},
              }));
            }}
          />
          <Button
            label="Finish"
            onPress={() => {
              show("done");
            }}
          />
          <Label>{stopped()}</Label>
        </View>
        <TaskDetail
          id="review"
          layout="desktop"
          onClose={() => {}}
          onTask={() => {}}
        />
      </View>
    </Host.Provider>
  );
}
mount(Fixture);

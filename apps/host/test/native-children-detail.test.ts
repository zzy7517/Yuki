/*
 * Native subagent routing, bounded SQLite persistence, sanitization, authorization,
 * on-demand streaming, and SSH reconnect (Ring replay, nativeWorkPrefix eviction, session.gap).
 */
import { sqlText, sqlNullableText } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import type {
  AgentMessage,
  AgentResults,
  NativeChildDetail,
  NativeChildDetailMeta,
  NativeChildStep,
  NativeChildView,
  TaskResults,
} from "@yuki/client-contracts";
import {
  antigravityTaskViews,
  vibeTaskViews,
} from "../src/sessions/acp-children";
import { join } from "node:path";
import { assert, describe, expect, it } from "vitest";
import { section, until } from "./client";
import { Live, type SessionRecord } from "../src/sessions";
import { childStepsRevision, MAX_CHILD_STREAMS } from "../src/sessions/views";
import { DEFAULT_STEP_LIMITS } from "../src/sessions/native-child-steps";
import { NativeChildren } from "../src/sessions/native-children";
import {
  loadNativeChildRecord,
  loadNativeChildViews,
  saveNativeChildRecord,
} from "../src/sessions/native-child-store";
import { puppet, registryOf, type Say, World } from "./world";
import { fakeClaude, longTurns, standing } from "./ssh-agents-helpers";
import { anotherBuild, usual, yard } from "./sshyard";

const end = (emit: (body: Say) => void) => {
  emit({ kind: "turn_ended", outcome: { kind: "completed" } });
};

function openLive(
  p: ReturnType<typeof puppet>,
  runtime: string,
  extra: Partial<ConstructorParameters<typeof Live>[0]> = {},
) {
  const record: SessionRecord = {
    id: "sess-1",
    agentId: "agent-1",
    conversationId: "conv-1",
    projectId: null,
    taskId: "task-1",
    purpose: "chat",
    runtime,
    nativeId: "native-1",
    cwd: "/tmp",
    model: null,
    retired: false,
    createdAt: 0,
    updatedAt: 0,
    lastSeq: 0,
    context: null,
    remoteSeq: null,
  };
  const commits: AgentMessage[] = [];
  const live = new Live({
    record,
    session: p.session,
    resumed: false,
    instructed: false,
    warn: () => undefined,
    onCommit: (_live, rows) => {
      commits.push(...rows);
    },
    onChange: () => undefined,
    onIdle: () => undefined,
    onContext: () => undefined,
    ...extra,
  });
  return { live, commits, record };
}

describe("native subagent routing across runtimes", () => {
  it("routes two concurrent Codex subthreads independently without polluting parent transcript or usage, and appends rounds on reopen", async () => {
    const p = puppet("codex");
    const { live, commits } = openLive(p, "codex");
    let say: (body: Say) => void = () => undefined;
    p.play((emit) => {
      say = emit;
      emit({
        kind: "text_delta",
        text: "Parent orchestrating.",
        messageId: "p1",
      });
      emit({
        kind: "usage",
        usage: { tokens: { input: 100, output: 20 } },
      });
      // Two concurrent Codex child threads
      emit({
        kind: "task_started",
        taskId: "thread-a",
        childSessionId: "thread-a",
        taskType: "agent",
        description: "Worker Alpha",
        background: true,
      });
      emit({
        kind: "task_started",
        taskId: "thread-b",
        childSessionId: "thread-b",
        taskType: "agent",
        description: "Worker Beta",
        background: true,
      });
      emit({
        kind: "model",
        sessionId: "thread-a",
        model: "gpt-5-codex-a",
      });
      emit({
        kind: "text_delta",
        sessionId: "thread-a",
        text: "Alpha round 1 text",
        messageId: "a-m1",
      });
      emit({
        kind: "tool_call_started",
        sessionId: "thread-a",
        callId: "a-call-1",
        tool: "shell",
        input: '{"cmd":"ls alpha"}',
      });
      emit({
        kind: "tool_call_ended",
        sessionId: "thread-a",
        callId: "a-call-1",
        content: [{ type: "text", text: "alpha.ts" }],
        result: "ok",
        exitCode: 0,
      });
      emit({
        kind: "model",
        sessionId: "thread-b",
        model: "gpt-5-codex-b",
      });
      emit({
        kind: "text_delta",
        sessionId: "thread-b",
        text: "Beta exclusive text",
        messageId: "b-m1",
      });
      emit({
        kind: "tool_call_started",
        sessionId: "thread-b",
        callId: "b-call-1",
        tool: "read_file",
        input: '{"path":"beta.ts"}',
      });
      emit({
        kind: "tool_call_ended",
        sessionId: "thread-b",
        callId: "b-call-1",
        content: [{ type: "text", text: "export const beta = 1;" }],
        result: "ok",
      });
      emit({
        kind: "task_ended",
        taskId: "thread-a",
        status: "completed",
        summary: "Alpha round 1 done",
      });
      emit({
        kind: "task_ended",
        taskId: "thread-b",
        status: "completed",
        summary: "Beta done",
      });
      end(emit);
    });

    try {
      await live.prompt("run two codex subthreads");

      // Parent transcript must contain only parent prose, never child text or child tool calls.
      const parentAssistantText = commits
        .filter((row) => row.role === "assistant")
        .flatMap((row) =>
          row.content.flatMap((block) =>
            block.type === "text" ? [block.text] : [],
          ),
        )
        .join("");
      expect(parentAssistantText).toBe("Parent orchestrating.");
      expect(parentAssistantText).not.toContain("Alpha");
      expect(parentAssistantText).not.toContain("Beta");
      expect(commits.some((row) => row.role === "toolResult")).toBe(false);

      // Verify both children are isolated and distinct.
      const views = live.nativeChildren.view();
      expect(views).toHaveLength(2);
      const alpha = expectPresent(
        views.find((item) => item.name === "Worker Alpha"),
      );
      const beta = expectPresent(
        views.find((item) => item.name === "Worker Beta"),
      );
      expect(alpha.model).toBe("gpt-5-codex-a");
      expect(beta.model).toBe("gpt-5-codex-b");

      const alphaDetail1 = expectPresent(
        live.nativeChildren.detail("sess-1", alpha.id, "stream-a", true),
      );
      const betaDetail = expectPresent(
        live.nativeChildren.detail("sess-1", beta.id, "stream-b", true),
      );
      expect(
        alphaDetail1.steps.some(
          (step) => step.kind === "text" && step.text.includes("Alpha round 1"),
        ),
      ).toBe(true);
      expect(
        alphaDetail1.steps.some(
          (step) => step.kind === "tool" && step.callId === "a-call-1",
        ),
      ).toBe(true);
      expect(JSON.stringify(alphaDetail1.steps)).not.toContain("Beta");
      expect(
        betaDetail.steps.some(
          (step) =>
            step.kind === "text" && step.text.includes("Beta exclusive"),
        ),
      ).toBe(true);
      expect(
        betaDetail.steps.some(
          (step) => step.kind === "tool" && step.callId === "b-call-1",
        ),
      ).toBe(true);
      expect(JSON.stringify(betaDetail.steps)).not.toContain("Alpha");

      // Reopen Alpha across rounds: completed -> running -> completed, reusing same childKey!
      say({
        kind: "task_updated",
        sessionId: "thread-a",
        taskId: "thread-a",
        status: "running",
      });
      say({
        kind: "text_delta",
        sessionId: "thread-a",
        text: "Alpha round 2 text",
        messageId: "a-m2",
      });
      say({
        kind: "tool_call_started",
        sessionId: "thread-a",
        callId: "a-call-2",
        tool: "shell",
        input: '{"cmd":"pnpm test"}',
      });
      say({
        kind: "tool_call_ended",
        sessionId: "thread-a",
        callId: "a-call-2",
        content: [{ type: "text", text: "all green" }],
        result: "ok",
        exitCode: 0,
      });
      say({
        kind: "task_ended",
        taskId: "thread-a",
        status: "completed",
        summary: "Alpha round 2 done",
      });

      const viewsAfter = live.nativeChildren.view();
      expect(viewsAfter).toHaveLength(2);
      const alphaAfter = expectPresent(
        viewsAfter.find((item) => item.id === alpha.id),
      );
      expect(alphaAfter.rounds).toBe(2);
      expect(alphaAfter.status).toBe("completed");
      const alphaDetail2 = expectPresent(
        live.nativeChildren.detail("sess-1", alpha.id, "stream-a", true),
      );
      expect(
        alphaDetail2.steps.some(
          (step) =>
            step.round === 1 &&
            step.kind === "text" &&
            step.text.includes("Alpha round 1"),
        ),
      ).toBe(true);
      expect(
        alphaDetail2.steps.some(
          (step) =>
            step.round === 1 &&
            step.kind === "tool" &&
            step.callId === "a-call-1",
        ),
      ).toBe(true);
      expect(
        alphaDetail2.steps.some(
          (step) =>
            step.round === 2 &&
            step.kind === "text" &&
            step.text.includes("Alpha round 2"),
        ),
      ).toBe(true);
      expect(
        alphaDetail2.steps.some(
          (step) =>
            step.round === 2 &&
            step.kind === "tool" &&
            step.callId === "a-call-2",
        ),
      ).toBe(true);
    } finally {
      await live.release();
    }
  });

  it("streams Claude foreground, post-turn background, and nested grandchild subagents without flattening", async () => {
    const p = puppet("claude");
    const { live } = openLive(p, "claude");
    let say: (body: Say) => void = () => undefined;
    p.play((emit) => {
      say = emit;
      // Foreground child
      emit({
        kind: "tool_call_started",
        callId: "call-fg",
        tool: "Agent",
      });
      emit({
        kind: "task_started",
        taskId: "task-fg",
        toolCallId: "call-fg",
        taskType: "agent",
        description: "Foreground Reviewer",
        background: false,
      });
      // Nested grandchild under foreground child
      emit({
        kind: "tool_call_started",
        agentPath: ["call-fg"],
        callId: "call-grand",
        tool: "Agent",
      });
      emit({
        kind: "task_started",
        agentPath: ["call-fg"],
        taskId: "task-grand",
        toolCallId: "call-grand",
        taskType: "agent",
        description: "Grandchild Inspector",
        background: false,
      });
      emit({
        kind: "text_delta",
        agentPath: ["call-fg"],
        text: "Foreground parent note",
        messageId: "fg-1",
      });
      emit({
        kind: "text_delta",
        agentPath: ["call-fg", "call-grand"],
        text: "Grandchild deep finding",
        messageId: "gr-1",
      });
      emit({
        kind: "tool_call_started",
        agentPath: ["call-fg", "call-grand"],
        callId: "gr-read",
        tool: "Read",
        input: '{"file":"auth.ts"}',
      });
      emit({
        kind: "tool_call_ended",
        agentPath: ["call-fg", "call-grand"],
        callId: "gr-read",
        content: [{ type: "text", text: "ok" }],
        result: "ok",
      });
      emit({
        kind: "task_ended",
        agentPath: ["call-fg"],
        taskId: "task-grand",
        status: "completed",
      });
      emit({
        kind: "tool_call_ended",
        agentPath: ["call-fg"],
        callId: "call-grand",
        content: [{ type: "text", text: "grandchild done" }],
        result: "ok",
      });
      emit({
        kind: "task_ended",
        taskId: "task-fg",
        status: "completed",
      });
      emit({
        kind: "tool_call_ended",
        callId: "call-fg",
        content: [{ type: "text", text: "fg done" }],
        result: "ok",
      });

      // Background child that continues running after parent turn finishes
      emit({
        kind: "tool_call_started",
        callId: "call-bg",
        tool: "Agent",
      });
      emit({
        kind: "task_started",
        taskId: "task-bg",
        toolCallId: "call-bg",
        taskType: "agent",
        description: "Background Runner",
        background: true,
      });
      emit({
        kind: "tool_call_ended",
        callId: "call-bg",
        content: [{ type: "text", text: "started in background" }],
        result: "ok",
      });
      end(emit);
    });

    try {
      await live.prompt("spawn foreground + grandchild + background");
      expect(live.running).toBe(false);
      expect(live.hasWork).toBe(true);

      // Post-turn background child emits streaming text and tool calls
      say({
        kind: "text_delta",
        agentPath: ["call-bg"],
        text: "Background streaming update",
        messageId: "bg-1",
      });
      say({
        kind: "tool_call_started",
        agentPath: ["call-bg"],
        callId: "bg-bash",
        tool: "Bash",
        input: '{"command":"pnpm test"}',
      });
      say({
        kind: "tool_call_ended",
        agentPath: ["call-bg"],
        callId: "bg-bash",
        content: [{ type: "text", text: "12 passed" }],
        result: "ok",
        exitCode: 0,
      });
      say({
        kind: "task_ended",
        taskId: "task-bg",
        status: "completed",
        summary: "Background done",
      });
      expect(live.hasWork).toBe(false);

      const views = live.nativeChildren.view();
      expect(views).toHaveLength(3);
      const fg = expectPresent(
        views.find((item) => item.name === "Foreground Reviewer"),
      );
      const grand = expectPresent(
        views.find((item) => item.name === "Grandchild Inspector"),
      );
      const bg = expectPresent(
        views.find((item) => item.name === "Background Runner"),
      );

      expect(fg.depth).toBe(0);
      expect(fg.parentId).toBeUndefined();
      expect(grand.depth).toBe(1);
      expect(grand.parentId).toBe(fg.id);
      expect(bg.depth).toBe(0);
      expect(bg.background).toBe(true);

      const fgDetail = expectPresent(
        live.nativeChildren.detail("sess-1", fg.id, "s-fg", true),
      );
      const grandDetail = expectPresent(
        live.nativeChildren.detail("sess-1", grand.id, "s-gr", true),
      );
      const bgDetail = expectPresent(
        live.nativeChildren.detail("sess-1", bg.id, "s-bg", true),
      );

      expect(JSON.stringify(fgDetail.steps)).toContain(
        "Foreground parent note",
      );
      expect(JSON.stringify(fgDetail.steps)).not.toContain(
        "Grandchild deep finding",
      );
      expect(JSON.stringify(fgDetail.steps)).not.toContain("gr-read");

      expect(JSON.stringify(grandDetail.steps)).toContain(
        "Grandchild deep finding",
      );
      expect(
        grandDetail.steps.some(
          (step) => step.kind === "tool" && step.callId === "gr-read",
        ),
      ).toBe(true);

      expect(JSON.stringify(bgDetail.steps)).toContain(
        "Background streaming update",
      );
      expect(
        bgDetail.steps.some(
          (step) =>
            step.kind === "tool" &&
            step.callId === "bg-bash" &&
            step.output === "12 passed",
        ),
      ).toBe(true);
    } finally {
      await live.release();
    }
  });

  it("marks Mistral Vibe agents.spawn as summary_only with noTerminalEvent, ignoring agents.list and failed spawns", async () => {
    const listEvents = vibeTaskViews({
      sessionUpdate: "tool_call",
      toolCallId: "list-1",
      _meta: { tool_name: "agents.list" },
    });
    const failedSpawnEvents = vibeTaskViews({
      sessionUpdate: "tool_call",
      toolCallId: "spawn-fail",
      status: "failed",
      _meta: { tool_name: "agents.spawn" },
    });
    const okSpawnEvents = vibeTaskViews({
      sessionUpdate: "tool_call",
      toolCallId: "spawn-ok",
      _meta: {
        tool_name: "agents.spawn",
        effect_kind: "subagent",
        agent: "explore",
        task: "Check routes",
        child_session_id: "vibe-child-1",
      },
    });
    expect(listEvents).toEqual([]);
    expect(failedSpawnEvents).toEqual([]);
    expect(okSpawnEvents).toHaveLength(1);

    const p = puppet("vibe");
    const { live } = openLive(p, "vibe");
    let say: (body: Say) => void = () => undefined;
    p.play((emit) => {
      say = emit;
      for (const body of [
        ...listEvents,
        ...failedSpawnEvents,
        ...okSpawnEvents,
      ]) {
        emit({ ...body });
      }
    });
    try {
      const turn = live.prompt("delegate in vibe");
      await until(
        () => live.nativeChildren.view().length === 1,
        "vibe subagent running while turn is active",
      );
      expect(live.nativeChildren.view()[0]).toMatchObject({
        name: "Check routes",
        status: "running",
        background: true,
        capability: "summary_only",
        noTerminalEvent: true,
        runtime: "vibe",
      });
      end(say);
      await turn;
      expect(live.hasWork).toBe(false);
      expect(live.nativeChildren.view()[0]).toMatchObject({
        name: "Check routes",
        status: "completed",
        background: true,
        capability: "summary_only",
        noTerminalEvent: true,
        runtime: "vibe",
      });
    } finally {
      await live.release();
    }
  });

  it("projects concurrent Antigravity invoke_subagent launches as summary_only with noTerminalEvent, ignores refusals/lists, settles kill/kill_all mid-turn, and converges remaining children when parent turn ends", async () => {
    const listEvents = antigravityTaskViews({
      sessionUpdate: "tool_call_update",
      toolCallId: "agy-list-1",
      name: "manage_subagents",
      status: "completed",
      rawInput: { Action: "list" },
    });
    const inProgressEvents = antigravityTaskViews({
      sessionUpdate: "tool_call",
      toolCallId: "agy-call-1",
      name: "invoke_subagent",
      status: "in_progress",
      rawInput: {
        Role: "Fixer B1 Pipe Relay",
        TypeName: "self",
        Prompt: "Fix relay framing",
      },
    });
    const failedEvents = antigravityTaskViews({
      sessionUpdate: "tool_call_update",
      toolCallId: "agy-denied",
      name: "invoke_subagent",
      status: "failed",
      rawInput: { Role: "Denied Worker", TypeName: "self" },
    });
    const ok1 = antigravityTaskViews({
      sessionUpdate: "tool_call_update",
      toolCallId: "agy-call-1",
      name: "invoke_subagent",
      status: "completed",
      rawInput: {
        Role: "Fixer B1 Pipe Relay",
        TypeName: "self",
        Prompt: "Fix relay framing",
      },
    });
    const ok2 = antigravityTaskViews({
      sessionUpdate: "tool_call_update",
      toolCallId: "agy-call-2",
      name: "invoke_subagent",
      status: "completed",
      rawInput: {
        Role: "Fixer B2 Memory Runtimes",
        TypeName: "research",
        Prompt: "Audit memory lifecycle",
        Model: "flash",
      },
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text: 'Created the following subagent:\n{"conversationId":"agy-child-2"}',
          },
        },
      ],
    });
    expect(listEvents).toEqual([]);
    expect(inProgressEvents).toEqual([]);
    expect(failedEvents).toEqual([]);
    expect(ok1).toHaveLength(1);
    expect(ok2).toHaveLength(1);

    const p = puppet("antigravity");
    const { live } = openLive(p, "antigravity");
    let say: (body: Say) => void = () => undefined;
    p.play((emit) => {
      say = emit;
      emit({
        kind: "tool_call_started",
        callId: "agy-call-1",
        tool: "invoke_subagent",
        input: JSON.stringify({
          Role: "Fixer B1 Pipe Relay",
          TypeName: "self",
          Prompt: "Fix relay framing",
        }),
      });
      emit({ kind: "tool_call_ended", callId: "agy-call-1", result: "ok" });
      for (const body of [...listEvents, ...failedEvents, ...ok1]) {
        emit({ ...body });
      }
      emit({
        kind: "tool_call_started",
        callId: "agy-call-2",
        tool: "invoke_subagent",
        input: JSON.stringify({
          Role: "Fixer B2 Memory Runtimes",
          TypeName: "research",
          Prompt: "Audit memory lifecycle",
          Model: "flash",
        }),
      });
      emit({ kind: "tool_call_ended", callId: "agy-call-2", result: "ok" });
      for (const body of ok2) {
        emit({ ...body });
      }
    });
    try {
      const turn = live.prompt("launch parallel antigravity subagents");
      await until(
        () => live.nativeChildren.view().length === 2,
        "two antigravity subagents running during parent turn",
      );
      const views = live.nativeChildren.view();
      expect(views).toHaveLength(2);
      expect(views[0]).toMatchObject({
        name: "Fixer B1 Pipe Relay",
        status: "running",
        background: true,
        capability: "summary_only",
        noTerminalEvent: true,
        runtime: "antigravity",
        summary: "[self] Fix relay framing",
      });
      expect(views[1]).toMatchObject({
        name: "Fixer B2 Memory Runtimes",
        status: "running",
        background: true,
        model: "flash",
        capability: "summary_only",
        noTerminalEvent: true,
        runtime: "antigravity",
        summary: "[research] Audit memory lifecycle",
      });

      // Reconnect recovery from nativeWorkPrefix (evicted ring start) restores the child with prefix_evicted.
      const reconnected = new NativeChildren("antigravity", {
        reattaching: true,
        replayFromSeq: 50,
      });
      const taskStarted = expectPresent(ok1[0]);
      if (taskStarted.kind !== "task_started") {
        throw new TypeError("Expected a task_started event");
      }
      reconnected.seePrefix(
        {
          ...taskStarted,
          sessionId: "native-1",
          agentPath: [],
          seq: 5,
          receivedAt: 100,
        },
        "native-1",
      );
      expect(reconnected.view()).toMatchObject([
        {
          name: "Fixer B1 Pipe Relay",
          status: "running",
          capability: "summary_only",
          noTerminalEvent: true,
          runtime: "antigravity",
          truncated: true,
          truncationReasons: ["prefix_evicted"],
        },
      ]);

      // Kill child 2 by childSessionId mid-turn, then kill_all settles remaining child 1.
      for (const body of antigravityTaskViews({
        sessionUpdate: "tool_call_update",
        toolCallId: "agy-kill-2",
        name: "manage_subagents",
        status: "completed",
        rawInput: { Action: "kill", ConversationIds: ["agy-child-2"] },
      })) {
        say({ ...body });
      }
      expect(live.nativeChildren.view().map((v) => [v.name, v.status])).toEqual(
        [
          ["Fixer B1 Pipe Relay", "running"],
          ["Fixer B2 Memory Runtimes", "stopped"],
        ],
      );

      say({
        kind: "tool_call_started",
        callId: "agy-kill-all",
        tool: "manage_subagents",
        input: JSON.stringify({ Action: "kill_all" }),
      });
      say({ kind: "tool_call_ended", callId: "agy-kill-all", result: "ok" });
      expect(live.nativeChildren.view().map((v) => [v.name, v.status])).toEqual(
        [
          ["Fixer B1 Pipe Relay", "stopped"],
          ["Fixer B2 Memory Runtimes", "stopped"],
        ],
      );
      // Native task step list stays synchronized with settled children too.
      expect(live.tasks().every((task) => task.status === "cancelled")).toBe(
        true,
      );

      // Launch a third child without explicit kill, then complete parent turn -> settles to completed.
      say({
        kind: "task_started",
        taskId: "agy-child-3",
        childSessionId: "agy-child-3",
        toolCallId: "agy-call-3",
        taskType: "agent",
        description: "Final Auditor",
        background: true,
      });
      expect(
        live.nativeChildren.view().find((v) => v.name === "Final Auditor")
          ?.status,
      ).toBe("running");

      end(say);
      await turn;
      expect(live.running).toBe(false);
      // Without native terminal events, SessionWork must not pin hasWork forever
      // and leak idle processes or block draining SessionBroker generations.
      expect(live.hasWork).toBe(false);
      expect(live.nativeChildren.view().map((v) => [v.name, v.status])).toEqual(
        [
          ["Fixer B1 Pipe Relay", "stopped"],
          ["Fixer B2 Memory Runtimes", "stopped"],
          ["Final Auditor", "completed"],
        ],
      );
      expect(
        live.tasks().find((task) => task.id === "agy-child-3")?.status,
      ).toBe("completed");
    } finally {
      await live.release();
    }
  });

  it("converges Antigravity children to stopped on turn abort, process exit, and release, and settles Claude children on process close", async () => {
    // 1. Aborted Antigravity parent turn -> stopped.
    const pAbort = puppet("antigravity");
    const { live: abortLive } = openLive(pAbort, "antigravity");
    pAbort.play((emit) => {
      emit({
        kind: "task_started",
        taskId: "agy-abort-1",
        toolCallId: "agy-abort-1",
        taskType: "agent",
        description: "Aborted Researcher",
        background: true,
      });
    });
    try {
      const turn = abortLive.prompt("start then abort");
      await until(
        () => abortLive.nativeChildren.view().length === 1,
        "antigravity child started before abort",
      );
      await abortLive.abort();
      await turn;
      expect(abortLive.nativeChildren.view()).toMatchObject([
        { name: "Aborted Researcher", status: "stopped" },
      ]);
    } finally {
      await abortLive.release();
    }

    // 2. Process exit / closed settles remaining non-terminal children even for live_stream runtimes.
    const pExit = puppet("claude");
    const { live: exitLive } = openLive(pExit, "claude");
    pExit.play((emit) => {
      emit({
        kind: "task_started",
        taskId: "claude-bg-exit",
        toolCallId: "call-exit",
        taskType: "agent",
        description: "Orphaned Background Worker",
        background: true,
      });
      end(emit);
    });
    try {
      await exitLive.prompt("spawn background worker");
      // Claude background child stays running after normal parent turn end.
      expect(exitLive.nativeChildren.view()).toMatchObject([
        { name: "Orphaned Background Worker", status: "running" },
      ]);
      // Once the session process closes/exits, it converges to stopped.
      exitLive.closed("process exited");
      expect(exitLive.nativeChildren.view()).toMatchObject([
        { name: "Orphaned Background Worker", status: "stopped" },
      ]);
    } finally {
      await exitLive.release();
    }
  });

  it("enforces output truncation, step/byte caps, and redacts sensitive fields without leaking raw frames", () => {
    const tracker = new NativeChildren("claude", {
      limits: {
        maxSteps: 10,
        maxToolOutputChars: 120,
        maxTotalBytes: 2048,
      },
    });
    tracker.see(
      {
        kind: "task_started",
        taskId: "t-sec",
        taskType: "agent",
        toolCallId: "c-sec",
        description: "Audit with sk-secret1234567890abcdef",
        sessionId: "root",
        agentPath: [],
        seq: 1,
        receivedAt: 1000,
      },
      "root",
    );
    const id = expectPresent(tracker.view()[0]).id;
    tracker.see(
      {
        kind: "tool_call_started",
        callId: "tc-1",
        tool: "http",
        input: JSON.stringify({
          url: "https://example.com",
          authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload",
          apiKey: "sk-1234567890abcdefghij",
          password: "my-password",
        }),
        sessionId: "root",
        agentPath: ["c-sec"],
        seq: 2,
        receivedAt: 1001,
      },
      "root",
    );
    tracker.see(
      {
        kind: "tool_call_ended",
        callId: "tc-1",
        content: [
          {
            type: "text",
            text: `Token: ghp_123456789012345678901234567890 ${"x".repeat(500)}`,
          },
        ],
        result: "ok",
        sessionId: "root",
        agentPath: ["c-sec"],
        seq: 3,
        receivedAt: 1002,
      },
      "root",
    );

    const detail = expectPresent(
      tracker.detail("sess-1", id, "stream-1", true),
    );
    const serialized = JSON.stringify(detail);
    expect(serialized).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(serialized).not.toContain("sk-1234567890abcdefghij");
    expect(serialized).not.toContain("sk-secret1234567890abcdef");
    expect(serialized).not.toContain("ghp_123456789012345678901234567890");
    expect(serialized).not.toContain("my-password");
    expect(serialized).toContain("[REDACTED]");

    const toolStep = expectPresent(
      detail.steps.find(
        (step): step is Extract<NativeChildStep, { kind: "tool" }> =>
          step.kind === "tool",
      ),
    );
    expect(toolStep.outputTruncated).toBe(true);
    expect((toolStep.output ?? "").length).toBeLessThanOrEqual(120);
    // Per-step output clipping marks only the step itself, not the child-wide retention banner.
    expect(detail.truncated).toBe(false);
    expect(detail.truncationReasons).toEqual([]);

    // Push many more steps to verify step_limit + byte cap enforcement
    for (let i = 0; i < 20; i++) {
      tracker.see(
        {
          kind: "tool_call_started",
          callId: `tc-extra-${i}`,
          tool: "shell",
          input: JSON.stringify({ cmd: `echo ${"y".repeat(200)}` }),
          sessionId: "root",
          agentPath: ["c-sec"],
          seq: 10 + i,
          receivedAt: 1010 + i,
        },
        "root",
      );
    }
    const capped = expectPresent(
      tracker.detail("sess-1", id, "stream-1", true),
    );
    expect(capped.steps.length).toBeLessThanOrEqual(10);
    expect(
      Buffer.byteLength(JSON.stringify(capped.steps), "utf8"),
    ).toBeLessThanOrEqual(2048 + 512);
    expect(capped.truncated).toBe(true);
    expect(
      capped.truncationReasons.includes("size_limit") ||
        capped.truncationReasons.includes("step_limit"),
    ).toBe(true);
    expect(DEFAULT_STEP_LIMITS.maxSteps).toBe(200);
    expect(DEFAULT_STEP_LIMITS.maxToolOutputChars).toBe(4000);
    expect(DEFAULT_STEP_LIMITS.maxTotalBytes).toBe(128 * 1024);
  });

  it("V2: keeps serialized steps within maxTotalBytes when merging escaped text or updating tool output", () => {
    // 1. Small budget with JSON-escaped control characters merged into the same message.
    const small = new NativeChildren("codex", {
      limits: {
        maxChildren: 1,
        maxSteps: 30,
        maxStepTextChars: 24,
        maxToolInputChars: 8,
        maxToolOutputChars: 24,
        maxTotalBytes: 150,
      },
    });
    small.see(
      {
        kind: "task_started",
        sessionId: "root",
        agentPath: [],
        taskId: "t-v2-small",
        toolCallId: "c-v2-small",
        childSessionId: "child-v2-small",
        taskType: "agent",
        seq: 0,
        receivedAt: 1,
      },
      "root",
    );
    const smallId = small.view()[0]?.id;
    expect(smallId).toBeDefined();
    if (smallId === undefined) {
      throw new Error("missing small child");
    }
    const ctrl10 = "\u0001".repeat(10);
    small.see(
      {
        kind: "text_delta",
        sessionId: "child-v2-small",
        agentPath: [],
        messageId: "m",
        text: ctrl10,
        seq: 1,
        receivedAt: 1,
      },
      "root",
    );
    small.see(
      {
        kind: "text_delta",
        sessionId: "child-v2-small",
        agentPath: [],
        messageId: "m",
        text: ctrl10,
        seq: 2,
        receivedAt: 1,
      },
      "root",
    );
    const smallPersisted = small.persisted(smallId);
    expect(smallPersisted).toBeDefined();
    if (smallPersisted === undefined) {
      throw new Error("missing small persisted record");
    }
    expect(
      Buffer.byteLength(JSON.stringify(smallPersisted.steps), "utf8"),
    ).toBeLessThanOrEqual(150);
    expect(smallPersisted.truncated).toBe(true);
    expect(smallPersisted.truncationReasons).toContain("size_limit");

    // 2. Default 128 KiB budget under repeated merged control/quote chunks.
    const large = new NativeChildren("codex", {
      limits: { maxChildren: 1 },
    });
    large.see(
      {
        kind: "task_started",
        sessionId: "root",
        agentPath: [],
        taskId: "t-v2-large",
        toolCallId: "c-v2-large",
        childSessionId: "child-v2-large",
        taskType: "agent",
        seq: 0,
        receivedAt: 1,
      },
      "root",
    );
    const largeId = large.view()[0]?.id;
    expect(largeId).toBeDefined();
    if (largeId === undefined) {
      throw new Error("missing large child");
    }
    const ctrl = "\u0001".repeat(7998);
    const quote = '"'.repeat(7998);
    const feed: readonly (readonly [string, string])[] = [
      ["m1", "ab"],
      ["m2", ctrl],
      ["m3", "ab"],
      ["m3", ctrl],
      ["m4", "ab"],
      ["m4", quote],
      ["m5", "ab"],
      ["m5", ctrl],
    ];
    feed.forEach(([messageId, text], index) => {
      large.see(
        {
          kind: "text_delta",
          sessionId: "child-v2-large",
          agentPath: [],
          messageId,
          text,
          seq: index + 1,
          receivedAt: 1,
        },
        "root",
      );
    });
    const largePersisted = large.persisted(largeId);
    expect(largePersisted).toBeDefined();
    if (largePersisted === undefined) {
      throw new Error("missing large persisted record");
    }
    expect(
      Buffer.byteLength(JSON.stringify(largePersisted.steps), "utf8"),
    ).toBeLessThanOrEqual(DEFAULT_STEP_LIMITS.maxTotalBytes);
    expect(largePersisted.truncated).toBe(true);
    expect(largePersisted.truncationReasons).toContain("size_limit");

    // 3. Tool output with escaped control characters updated in place also stays within budget.
    const toolTracker = new NativeChildren("claude", {
      limits: {
        maxChildren: 1,
        maxSteps: 10,
        maxToolOutputChars: 200,
        maxTotalBytes: 220,
      },
    });
    toolTracker.see(
      {
        kind: "task_started",
        sessionId: "root",
        agentPath: [],
        taskId: "t-v2-tool",
        toolCallId: "c-v2-tool",
        taskType: "agent",
        seq: 0,
        receivedAt: 1,
      },
      "root",
    );
    const toolId = toolTracker.view()[0]?.id;
    expect(toolId).toBeDefined();
    if (toolId === undefined) {
      throw new Error("missing tool child");
    }
    toolTracker.see(
      {
        kind: "tool_call_started",
        callId: "tc-1",
        tool: "sh",
        sessionId: "root",
        agentPath: ["c-v2-tool"],
        seq: 1,
        receivedAt: 2,
      },
      "root",
    );
    toolTracker.see(
      {
        kind: "tool_call_ended",
        callId: "tc-1",
        content: [{ type: "text", text: "\u0001".repeat(40) }],
        result: "ok",
        sessionId: "root",
        agentPath: ["c-v2-tool"],
        seq: 2,
        receivedAt: 3,
      },
      "root",
    );
    const toolPersisted = toolTracker.persisted(toolId);
    expect(toolPersisted).toBeDefined();
    if (toolPersisted === undefined) {
      throw new Error("missing tool persisted record");
    }
    expect(
      Buffer.byteLength(JSON.stringify(toolPersisted.steps), "utf8"),
    ).toBeLessThanOrEqual(220);
    expect(toolPersisted.truncated).toBe(true);
    expect(toolPersisted.truncationReasons).toContain("size_limit");
  });

  it("keeps child-wide truncationReasons empty for per-step clipping until total byte or step limits are hit", () => {
    const tracker = new NativeChildren("codex", {
      limits: {
        maxSteps: 50,
        maxStepTextChars: 120,
        maxToolInputChars: 120,
        maxToolOutputChars: 120,
        maxTotalBytes: 8 * 1024,
      },
    });
    tracker.see(
      {
        kind: "task_started",
        taskId: "child-review",
        childSessionId: "child-review",
        taskType: "agent",
        description: "/root/review",
        background: true,
        sessionId: "root",
        agentPath: [],
        seq: 1,
        receivedAt: 1000,
      },
      "root",
    );
    const id = expectPresent(tracker.view()[0]).id;

    // 1. Per-step text clipping (single chunk and streamed continuation) within total budget.
    tracker.see(
      {
        kind: "text_delta",
        messageId: "m-1",
        text: "a".repeat(200),
        sessionId: "child-review",
        agentPath: [],
        seq: 2,
        receivedAt: 1001,
      },
      "root",
    );
    const seqAfterFirstText = expectPresent(
      tracker.detail("sess-1", id, "s1", true),
    ).seq;
    tracker.see(
      {
        kind: "text_delta",
        messageId: "m-2",
        text: "b".repeat(120),
        sessionId: "child-review",
        agentPath: [],
        seq: 3,
        receivedAt: 1002,
      },
      "root",
    );
    const seqBeforeOverflowDelta = expectPresent(
      tracker.detail("sess-1", id, "s1", true),
    ).seq;
    tracker.see(
      {
        kind: "text_delta",
        messageId: "m-2",
        text: "overflow",
        sessionId: "child-review",
        agentPath: [],
        seq: 4,
        receivedAt: 1003,
      },
      "root",
    );
    const afterTextClip = expectPresent(
      tracker.detail("sess-1", id, "s1", true),
    );
    expect(afterTextClip.seq).toBeGreaterThan(seqAfterFirstText);
    expect(afterTextClip.seq).toBeGreaterThan(seqBeforeOverflowDelta);
    expect(
      afterTextClip.steps.every(
        (step) => step.kind === "text" && step.truncated === true,
      ),
    ).toBe(true);
    expect(afterTextClip.truncated).toBe(false);
    expect(afterTextClip.truncationReasons).toEqual([]);

    // 2. Per-step tool input & output clipping within total budget (mirrors /root/review).
    tracker.see(
      {
        kind: "tool_call_started",
        callId: "exec-1",
        tool: "commandExecution",
        input: JSON.stringify({ cmd: "c".repeat(240) }),
        sessionId: "child-review",
        agentPath: [],
        seq: 5,
        receivedAt: 1004,
      },
      "root",
    );
    tracker.see(
      {
        kind: "tool_call_ended",
        callId: "exec-1",
        content: [{ type: "text", text: "d".repeat(500) }],
        result: "ok",
        exitCode: 0,
        sessionId: "child-review",
        agentPath: [],
        seq: 6,
        receivedAt: 1005,
      },
      "root",
    );

    const afterStepClips = expectPresent(
      tracker.detail("sess-1", id, "s1", true),
    );
    const toolStep = expectPresent(
      afterStepClips.steps.find(
        (step): step is Extract<NativeChildStep, { kind: "tool" }> =>
          step.kind === "tool" && step.callId === "exec-1",
      ),
    );
    expect(toolStep.outputTruncated).toBe(true);
    expect((toolStep.output ?? "").length).toBe(120);
    expect(afterStepClips.truncated).toBe(false);
    expect(afterStepClips.truncationReasons).toEqual([]);
    expect(expectPresent(tracker.view()[0]).truncated).toBeUndefined();
    expect(expectPresent(tracker.view()[0]).truncationReasons).toBeUndefined();

    // 3. Exhausting maxTotalBytes genuinely triggers child-wide size_limit.
    for (let i = 0; i < 40; i++) {
      tracker.see(
        {
          kind: "tool_call_started",
          callId: `exec-fill-${i}`,
          tool: "commandExecution",
          input: `cmd-${i}`,
          sessionId: "child-review",
          agentPath: [],
          seq: 100 + i * 2,
          receivedAt: 2000 + i * 2,
        },
        "root",
      );
      tracker.see(
        {
          kind: "tool_call_ended",
          callId: `exec-fill-${i}`,
          content: [{ type: "text", text: "z".repeat(120) }],
          result: "ok",
          exitCode: 0,
          sessionId: "child-review",
          agentPath: [],
          seq: 101 + i * 2,
          receivedAt: 2001 + i * 2,
        },
        "root",
      );
    }
    const exhausted = expectPresent(tracker.detail("sess-1", id, "s1", true));
    expect(exhausted.truncated).toBe(true);
    expect(exhausted.truncationReasons).toContain("size_limit");
  });
});

describe("SQLite persistence, restart/idle/letGoTask recovery, cascade delete, and authorization", () => {
  it("persists subagent history across letGoTask & host restart, blocks cross-task/invalid requests, streams on-demand, and cascades on task delete", async () => {
    const p = puppet("claude");
    p.play((emit) => {
      emit({
        kind: "tool_call_started",
        callId: "call-sub-1",
        tool: "Agent",
      });
      emit({
        kind: "task_started",
        taskId: "sub-1",
        toolCallId: "call-sub-1",
        taskType: "agent",
        description: "Inspect database",
        background: false,
      });
      emit({
        kind: "text_delta",
        agentPath: ["call-sub-1"],
        text: "Found schema table",
        messageId: "sub-m1",
      });
      emit({
        kind: "tool_call_started",
        agentPath: ["call-sub-1"],
        callId: "sub-tool-1",
        tool: "Read",
        input: '{"path":"schema.sql"}',
      });
      emit({
        kind: "tool_call_ended",
        agentPath: ["call-sub-1"],
        callId: "sub-tool-1",
        content: [{ type: "text", text: "CREATE TABLE ..." }],
        result: "ok",
      });
      emit({
        kind: "task_ended",
        taskId: "sub-1",
        status: "completed",
        summary: "Schema verified",
      });
      emit({
        kind: "tool_call_ended",
        callId: "call-sub-1",
        content: [{ type: "text", text: "Schema verified" }],
        result: "ok",
      });
      emit({ kind: "text_delta", text: "Main task done", messageId: "m-main" });
      end(emit);
    });

    let world = await World.start({
      timer: false,
      taskRuns: true,
      runtimes: registryOf(p.runtime),
    });
    try {
      const { project } = await world.project();
      const worker = await world.agent("Worker");
      const createdA = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            { title: "Task A", description: "Check DB", assignee: worker.id },
          ],
        },
      );
      const createdB = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          status: "backlog",
          tasks: [
            { title: "Task B", description: "Other task", assignee: worker.id },
          ],
        },
      );
      const taskA = expectPresent(createdA.tasks[0]);
      const taskB = expectPresent(createdB.tasks[0]);

      await until(
        () =>
          world.host.store.readValue(
            sqlText,
            "SELECT status FROM task_run WHERE task_id = ? ORDER BY rowid DESC LIMIT 1",
            taskA.id,
          ) === "completed",
        "Task A run completed",
        8000,
      );
      const sessionId = expectPresent(
        world.host.store.readValue(
          sqlNullableText,
          "SELECT session_id FROM task_run WHERE task_id = ? ORDER BY rowid DESC LIMIT 1",
          taskA.id,
        ),
      );

      // Verify sessions.nativeChildDetail is advertised in hello.ops
      expect(world.client.state().ops).toContain("sessions.nativeChildDetail");

      // Subscribe to sessions.<id> and check lightweight nativeChildren summary (no steps field!)
      await world.follow(`sessions.${sessionId}`);
      const summaryList = section<NativeChildView[]>(
        world.client,
        `sessions.${sessionId}`,
        "nativeChildren",
      );
      assert.isDefined(summaryList);
      expect(summaryList).toHaveLength(1);
      expect(summaryList[0]).toMatchObject({
        name: "Inspect database",
        status: "completed",
        summary: "Schema verified",
      });
      expect(
        "steps" in (summaryList[0] as unknown as Record<string, unknown>),
      ).toBe(false);

      const childKey = expectPresent(summaryList[0]).id;

      // Cross-task & invalid sessionId & invalid childKey requests MUST be rejected
      await expect(
        world.call("sessions", "nativeChildDetail", {
          session: "nonexistent-session",
          childKey,
        }),
      ).rejects.toThrow(/not found/iu);
      await expect(
        world.call("sessions", "nativeChildDetail", {
          session: sessionId,
          taskId: taskB.id,
          childKey,
        }),
      ).rejects.toThrow(/does not belong/iu);
      await expect(
        world.call("sessions", "nativeChildDetail", {
          session: sessionId,
          taskId: taskA.id,
          childKey: "wrong-child-key",
        }),
      ).rejects.toThrow(/not found/iu);

      // Valid request returns detail snapshot + streamTarget and allows subscribing
      const detail = await world.call<NativeChildDetail>(
        "sessions",
        "nativeChildDetail",
        {
          session: sessionId,
          taskId: taskA.id,
          childKey,
        },
      );
      expect(detail.child.name).toBe("Inspect database");
      expect(detail.steps.some((step) => step.kind === "text")).toBe(true);
      expect(detail.steps.some((step) => step.kind === "tool")).toBe(true);
      await world.follow(detail.streamTarget);
      const streamMeta = section<NativeChildDetailMeta>(
        world.client,
        detail.streamTarget,
        "meta",
      );
      expect(streamMeta?.childKey).toBe(childKey);

      // Release live process via letGoTask (simulating worktree cleanup / idle release)
      world.host.product.sessions.letGoTask(taskA.id);
      await until(
        () => world.host.product.sessions.live(sessionId) === undefined,
        "session released by letGoTask",
      );

      // Still readable after process release without reopening a process!
      const afterLetGo = await world.call<NativeChildDetail>(
        "sessions",
        "nativeChildDetail",
        {
          session: sessionId,
          taskId: taskA.id,
          childKey,
        },
      );
      expect(afterLetGo.live).toBe(false);
      expect(afterLetGo.steps).toEqual(detail.steps);
      expect(world.host.product.sessions.live(sessionId)).toBeUndefined();

      // Restart the entire host and verify SQLite history survives!
      const dataDir = world.dataDir;
      await world.halt();
      world = await World.start({
        dataDir,
        timer: false,
        taskRuns: true,
        runtimes: registryOf(p.runtime),
      });
      await world.call("sessions", "resync", { session: sessionId });
      await world.follow(`sessions.${sessionId}`);
      const afterRestartList = section<NativeChildView[]>(
        world.client,
        `sessions.${sessionId}`,
        "nativeChildren",
      );
      expect(afterRestartList).toMatchObject([
        { id: childKey, name: "Inspect database", status: "completed" },
      ]);
      const afterRestartDetail = await world.call<NativeChildDetail>(
        "sessions",
        "nativeChildDetail",
        {
          session: sessionId,
          taskId: taskA.id,
          childKey,
        },
      );
      expect(afterRestartDetail.live).toBe(false);
      expect(afterRestartDetail.steps).toEqual(detail.steps);
      expect(world.host.product.sessions.live(sessionId)).toBeUndefined();

      // Verify persisted rows exist, then delete Task A and verify cascade cleanup!
      expect(loadNativeChildViews(world.host.store, sessionId)).toHaveLength(1);
      expect(
        loadNativeChildRecord(world.host.store, sessionId, childKey),
      ).toBeDefined();
      await world.call("tasks", "delete", { taskId: taskA.id });
      expect(loadNativeChildViews(world.host.store, sessionId)).toEqual([]);
      expect(
        loadNativeChildRecord(world.host.store, sessionId, childKey),
      ).toBeUndefined();
    } finally {
      await world.stop();
    }
  });

  it("converges Antigravity subagents in memory, SQLite, and wire on task completion, cancellation, and host restart recovery", async () => {
    const p = puppet("antigravity");
    p.play((emit) => {
      for (const spec of [
        {
          callId: "call-r1",
          role: "Lody Preview Diff GenUI Researcher",
          convId: "conv-r1",
        },
        {
          callId: "call-r2",
          role: "Lody UX Workflow Researcher",
          convId: "conv-r2",
        },
        {
          callId: "call-r3",
          role: "Lody Architecture & Setsuna Gap Researcher",
          convId: undefined,
        },
      ]) {
        emit({
          kind: "tool_call_started",
          callId: spec.callId,
          tool: "invoke_subagent",
          input: JSON.stringify({
            Role: spec.role,
            TypeName: "research",
            Prompt: `Investigate ${spec.role}`,
          }),
        });
        emit({ kind: "tool_call_ended", callId: spec.callId, result: "ok" });
        emit({
          kind: "task_started",
          taskId: spec.convId ?? spec.callId,
          ...(spec.convId !== undefined && spec.convId !== ""
            ? { childSessionId: spec.convId }
            : {}),
          toolCallId: spec.callId,
          taskType: "agent",
          nativeType: "research",
          description: spec.role,
          background: true,
        });
      }
      emit({
        kind: "text_delta",
        text: "Synthesized all three research reports.",
        messageId: "agy-main-1",
      });
      end(emit);
    });

    let world = await World.start({
      timer: false,
      taskRuns: true,
      runtimes: registryOf(p.runtime),
    });
    try {
      const { project } = await world.project();
      const worker = await world.agent("AgyWorker", "antigravity");
      const created = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "Research Lody (#395 repro)",
              description: "Launch three researchers and finish.",
              assignee: worker.id,
            },
          ],
        },
      );
      const task = expectPresent(created.tasks[0]);
      await until(
        () =>
          world.host.store.readValue(
            sqlText,
            "SELECT status FROM task_run WHERE task_id = ? ORDER BY rowid DESC LIMIT 1",
            task.id,
          ) === "completed",
        "Antigravity task run completed",
        8000,
      );
      const sessionId = expectPresent(
        world.host.store.readValue(
          sqlNullableText,
          "SELECT session_id FROM task_run WHERE task_id = ? ORDER BY rowid DESC LIMIT 1",
          task.id,
        ),
      );

      // All 3 Antigravity subagents converged to completed in memory, SQLite, and client wire!
      await world.follow(`sessions.${sessionId}`);
      const afterRun = section<NativeChildView[]>(
        world.client,
        `sessions.${sessionId}`,
        "nativeChildren",
      );
      expect(afterRun).toHaveLength(3);
      expect(afterRun?.every((item) => item.status === "completed")).toBe(true);
      expect(
        loadNativeChildViews(world.host.store, sessionId).every(
          (item) => item.status === "completed",
        ),
      ).toBe(true);

      // Simulate legacy/crashed stale "running" rows in SQLite after session release,
      // then move task to cancelled -> settleTaskNativeChildren converges persisted rows & pushes wire!
      world.host.product.sessions.letGoTask(task.id);
      await until(
        () => world.host.product.sessions.live(sessionId) === undefined,
        "Antigravity session released",
      );
      world.host.store.run(
        "UPDATE session_native_child SET status = 'running' WHERE session_id = ?",
        sessionId,
      );
      await world.call("tasks", "update", {
        taskId: task.id,
        status: "cancelled",
      });
      await until(
        () =>
          (
            section<NativeChildView[]>(
              world.client,
              `sessions.${sessionId}`,
              "nativeChildren",
            ) ?? []
          ).every((item) => item.status === "stopped"),
        "cancelled task settles persisted running subagents to stopped",
        5000,
      );
      expect(
        loadNativeChildViews(world.host.store, sessionId).every(
          (item) => item.status === "stopped",
        ),
      ).toBe(true);

      // Simulate legacy stale "running" rows from an earlier host crash on an in_review task,
      // restart the host -> product.recover() -> recoverNativeChildren() converges them to completed!
      world.host.store.run(
        "UPDATE task SET status = 'in_review' WHERE id = ?",
        task.id,
      );
      world.host.store.run(
        "UPDATE session_native_child SET status = 'running' WHERE session_id = ?",
        sessionId,
      );
      const dataDir = world.dataDir;
      await world.halt();
      world = await World.start({
        dataDir,
        timer: false,
        taskRuns: true,
        runtimes: registryOf(p.runtime),
      });
      const recovered = loadNativeChildViews(world.host.store, sessionId);
      expect(recovered).toHaveLength(3);
      expect(recovered.every((item) => item.status === "completed")).toBe(true);
      await world.call("sessions", "resync", { session: sessionId });
      await world.follow(`sessions.${sessionId}`);
      expect(
        section<NativeChildView[]>(
          world.client,
          `sessions.${sessionId}`,
          "nativeChildren",
        )?.every((item) => item.status === "completed"),
      ).toBe(true);
    } finally {
      await world.stop();
    }
  });

  it("streams live incremental patches on streamTarget and unsubscribing does not stop background subagent execution", async () => {
    const p = puppet("claude");
    let say: (body: Say) => void = () => undefined;
    p.play((emit) => {
      say = emit;
      emit({
        kind: "tool_call_started",
        callId: "call-live",
        tool: "Agent",
      });
      emit({
        kind: "task_started",
        taskId: "sub-live",
        toolCallId: "call-live",
        taskType: "agent",
        description: "Streaming worker",
        background: true,
      });
      emit({
        kind: "tool_call_ended",
        callId: "call-live",
        content: [{ type: "text", text: "running in background" }],
        result: "ok",
      });
      emit({
        kind: "text_delta",
        text: "Started background worker.",
        messageId: "p-live",
      });
      end(emit);
    });

    const world = await World.start({
      timer: false,
      taskRuns: true,
      runtimes: registryOf(p.runtime),
    });
    try {
      const { project } = await world.project();
      const worker = await world.agent("Worker");
      const created = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "Stream Task",
              description: "Stream",
              assignee: worker.id,
            },
          ],
        },
      );
      const task = expectPresent(created.tasks[0]);
      await until(
        () =>
          world.host.store.readValue(
            sqlText,
            "SELECT status FROM task_run WHERE task_id = ? ORDER BY rowid DESC LIMIT 1",
            task.id,
          ) === "completed",
        "stream task parent turn completed",
      );
      const sessionId = expectPresent(
        world.host.store.readValue(
          sqlNullableText,
          "SELECT session_id FROM task_run WHERE task_id = ? ORDER BY rowid DESC LIMIT 1",
          task.id,
        ),
      );
      await world.follow(`sessions.${sessionId}`);
      const list = expectPresent(
        section<NativeChildView[]>(
          world.client,
          `sessions.${sessionId}`,
          "nativeChildren",
        ),
      );
      const childKey = expectPresent(list[0]).id;

      const detail = await world.call<NativeChildDetail>(
        "sessions",
        "nativeChildDetail",
        { session: sessionId, taskId: task.id, childKey },
      );
      expect(detail.live).toBe(true);
      const unsub = world.client.wire.subscribe(detail.streamTarget);
      await until(
        () =>
          section<NativeChildDetailMeta>(
            world.client,
            detail.streamTarget,
            "meta",
          )?.childKey === childKey,
        "streamTarget initial snapshot",
      );

      say({
        kind: "text_delta",
        agentPath: ["call-live"],
        text: "Chunk one ",
        messageId: "m-live-1",
      });
      say({
        kind: "text_delta",
        agentPath: ["call-live"],
        text: "Chunk two",
        messageId: "m-live-1",
      });
      await until(() => {
        const committed =
          section<NativeChildStep[]>(
            world.client,
            detail.streamTarget,
            "committed",
          ) ?? [];
        const tail =
          section<NativeChildStep[]>(
            world.client,
            detail.streamTarget,
            "tail",
          ) ?? [];
        return [...committed, ...tail].some(
          (step) =>
            step.kind === "text" && step.text.includes("Chunk one Chunk two"),
        );
      }, "live streaming text patch delivered");

      // Unsubscribe (simulating closing the read-only tab): background child continues running!
      unsub();
      expect(world.host.product.sessions.live(sessionId)?.hasWork).toBe(true);

      say({
        kind: "text_delta",
        agentPath: ["call-live"],
        text: " after close",
        messageId: "m-live-1",
      });
      say({
        kind: "task_ended",
        taskId: "sub-live",
        status: "completed",
        summary: "Finished after tab close",
      });

      // Re-opening later restores the full history including progress made while closed!
      const reopened = await world.call<NativeChildDetail>(
        "sessions",
        "nativeChildDetail",
        { session: sessionId, taskId: task.id, childKey },
      );
      expect(reopened.child.status).toBe("completed");
      expect(
        reopened.steps.some(
          (step) =>
            step.kind === "text" &&
            step.text.includes("Chunk one Chunk two after close"),
        ),
      ).toBe(true);
    } finally {
      await world.stop();
    }
  });
});

describe("SSH reconnect: Ring replay, nativeWorkPrefix eviction, and session.gap", {
  timeout: 120_000,
}, () => {
  it("recovers two concurrent background subagents via rejoinBackground & nativeWorkPrefix with explicit prefix_evicted truncation", async () => {
    const builds = await anotherBuild();
    const lab = await yard(
      { runs: true, retainBytes: 4500, bundle: builds.bundle },
      usual,
    );
    let world = lab.world;
    try {
      fakeClaude(lab);
      // Enough pieces so early task_started records are evicted from the 4500-byte ring
      longTurns(join(lab.home, "repo"), 16, {
        BACKGROUND: true,
        BACKGROUND_CONCURRENT: true,
      });
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await lab.addProject(host.machineId, "~/repo");
      const { agent } = await world.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "Far", runtime: "claude", machineId: host.machineId },
      );
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "SSH Concurrent Subagents",
              description: "Run two background subagents.",
              assignee: agent.id,
            },
          ],
        },
      );
      const task = expectPresent(tasks[0]);
      await until(
        () =>
          world.host.store.readValue(
            sqlText,
            "SELECT status FROM task_run WHERE task_id = ? ORDER BY rowid DESC LIMIT 1",
            task.id,
          ) === "completed",
        "initial SSH run completed",
        15_000,
      );
      const session = expectPresent(
        world.host.store.readValue(
          sqlNullableText,
          "SELECT session_id FROM task_run WHERE task_id = ? ORDER BY rowid DESC LIMIT 1",
          task.id,
        ),
      );
      const target = `sessions.${session}`;
      await world.follow(target);
      const list = () =>
        section<NativeChildView[]>(world.client, target, "nativeChildren") ??
        [];
      await until(
        () => list().length === 2,
        "two concurrent subagents visible before restart",
        8000,
      );
      expect(list().map((item) => item.status)).toEqual(["running", "running"]);

      // Simulate missing local history for one child (as if it started while host was offline
      // and fell out of the daemon's ring buffer before host reconnected)
      const secondKey = expectPresent(list()[1]).id;
      world.host.store.run(
        "DELETE FROM session_native_child WHERE session_id = ? AND child_key = ?",
        session,
        secondKey,
      );

      // Restart host -> rejoinBackground attaches to remote daemon, restoring via Ring + nativeWorkPrefix
      await world.halt();
      world = await lab.again();
      await standing(world, host.id, "connected");
      await world.follow(target);
      await until(
        () =>
          list().length === 2 &&
          list().every((item) => item.status === "running"),
        "both concurrent subagents restored after SSH rejoin",
        10_000,
      );

      // The child whose start fell out of the Ring must explicitly report prefix_evicted truncation
      const restoredSecond = expectPresent(
        list().find((item) => item.id === secondKey),
      );
      expect(restoredSecond.truncated).toBe(true);
      expect(restoredSecond.truncationReasons).toContain("prefix_evicted");

      const restoredDetail = await world.call<NativeChildDetail>(
        "sessions",
        "nativeChildDetail",
        {
          session,
          taskId: task.id,
          childKey: secondKey,
        },
      );
      expect(restoredDetail.truncated).toBe(true);
      expect(restoredDetail.truncationReasons).toContain("prefix_evicted");

      // Finish both background subagents and verify completion updates arrive cleanly
      await world.sendTask(task.id, { text: "finish background work" });
      await until(
        () => list().every((item) => item.status === "completed"),
        "both concurrent subagents completed after rejoin",
        15_000,
      );
      const finalDetail = await world.call<NativeChildDetail>(
        "sessions",
        "nativeChildDetail",
        {
          session,
          taskId: task.id,
          childKey: secondKey,
        },
      );
      expect(finalDetail.child.status).toBe("completed");
      expect(
        finalDetail.steps.some(
          (step) =>
            step.kind === "text" && step.text.includes("Final from bg-agent-2"),
        ),
      ).toBe(true);
    } finally {
      await lab.close();
      builds.close();
    }
  });

  it("explicitly marks session_gap truncation when the remote daemon reports session.gap", async () => {
    const p = puppet("claude");
    let triggerGap: ((sessionId: string) => void) | undefined;
    const { live } = openLive(p, "claude", {
      remote: true,
      gapped: (handler) => {
        triggerGap = handler;
        return () => {
          triggerGap = undefined;
        };
      },
    });
    p.play((emit) => {
      emit({
        kind: "task_started",
        taskId: "bg-gap",
        toolCallId: "call-gap",
        taskType: "agent",
        description: "Gap test worker",
        background: true,
      });
      end(emit);
    });
    try {
      await live.prompt("start");
      const childKey = expectPresent(live.nativeChildren.view()[0]).id;
      expect(
        expectPresent(live.nativeChildren.view()[0]).truncated,
      ).toBeUndefined();

      // Remote daemon emits session.gap for this session
      triggerGap?.(live.session.id);

      const afterGap = expectPresent(live.nativeChildren.view()[0]);
      expect(afterGap.truncated).toBe(true);
      expect(afterGap.truncationReasons).toContain("session_gap");
      const detail = expectPresent(
        live.nativeChildren.detail("sess-1", childKey, "stream-gap", false),
      );
      expect(detail.truncated).toBe(true);
      expect(detail.truncationReasons).toContain("session_gap");
    } finally {
      await live.release();
    }
  });

  it("enforces maxTotalBytes on tool_call_input / tool_call_input_delta and clears rawToolInputs on task_ended", () => {
    const tracker = new NativeChildren("claude", {
      limits: {
        maxToolInputChars: 4000,
        maxTotalBytes: 600,
      },
    });
    tracker.see(
      {
        kind: "task_started",
        taskId: "t-budget",
        taskType: "agent",
        toolCallId: "c-budget",
        description: "Budget check",
        sessionId: "root",
        agentPath: [],
        seq: 1,
        receivedAt: 1000,
      },
      "root",
    );
    const id = expectPresent(tracker.view()[0]).id;
    tracker.see(
      {
        kind: "tool_call_started",
        callId: "tc-full",
        tool: "shell",
        sessionId: "root",
        agentPath: ["c-budget"],
        seq: 2,
        receivedAt: 1001,
      },
      "root",
    );
    tracker.see(
      {
        kind: "tool_call_input",
        callId: "tc-full",
        input: JSON.stringify({ cmd: "a".repeat(2000) }),
        sessionId: "root",
        agentPath: ["c-budget"],
        seq: 3,
        receivedAt: 1002,
      },
      "root",
    );
    const afterFull = expectPresent(tracker.detail("sess-1", id, "s1", true));
    expect(
      Buffer.byteLength(JSON.stringify(afterFull.steps), "utf8"),
    ).toBeLessThanOrEqual(600);
    expect(afterFull.truncated).toBe(true);
    expect(afterFull.truncationReasons).toContain("size_limit");

    // Verify tool_call_input_delta also respects maxTotalBytes.
    const deltaTracker = new NativeChildren("claude", {
      limits: {
        maxToolInputChars: 4000,
        maxTotalBytes: 600,
      },
    });
    deltaTracker.see(
      {
        kind: "task_started",
        taskId: "t-delta",
        taskType: "agent",
        toolCallId: "c-delta",
        description: "Delta budget check",
        sessionId: "root",
        agentPath: [],
        seq: 1,
        receivedAt: 2000,
      },
      "root",
    );
    const deltaId = expectPresent(deltaTracker.view()[0]).id;
    deltaTracker.see(
      {
        kind: "tool_call_started",
        callId: "tc-delta",
        tool: "shell",
        sessionId: "root",
        agentPath: ["c-delta"],
        seq: 2,
        receivedAt: 2001,
      },
      "root",
    );
    deltaTracker.see(
      {
        kind: "tool_call_input_delta",
        callId: "tc-delta",
        delta: JSON.stringify({ cmd: "b".repeat(2000) }),
        sessionId: "root",
        agentPath: ["c-delta"],
        seq: 3,
        receivedAt: 2002,
      },
      "root",
    );
    const afterDelta = expectPresent(
      deltaTracker.detail("sess-1", deltaId, "s2", true),
    );
    expect(
      Buffer.byteLength(JSON.stringify(afterDelta.steps), "utf8"),
    ).toBeLessThanOrEqual(600);
    expect(afterDelta.truncated).toBe(true);
    expect(afterDelta.truncationReasons).toContain("size_limit");

    // Verify task_ended clears rawToolInputs so a reopened round with the same callId starts clean.
    const reuseTracker = new NativeChildren("codex");
    reuseTracker.see(
      {
        kind: "task_started",
        taskId: "thread-reuse",
        childSessionId: "thread-reuse",
        taskType: "agent",
        description: "Reuse worker",
        sessionId: "root",
        agentPath: [],
        seq: 1,
        receivedAt: 3000,
      },
      "root",
    );
    const reuseId = expectPresent(reuseTracker.view()[0]).id;
    reuseTracker.see(
      {
        kind: "tool_call_started",
        callId: "tc-reuse",
        tool: "shell",
        sessionId: "thread-reuse",
        agentPath: [],
        seq: 2,
        receivedAt: 3001,
      },
      "root",
    );
    reuseTracker.see(
      {
        kind: "tool_call_input_delta",
        callId: "tc-reuse",
        delta: '{"stale":',
        sessionId: "thread-reuse",
        agentPath: [],
        seq: 3,
        receivedAt: 3002,
      },
      "root",
    );
    reuseTracker.see(
      {
        kind: "task_ended",
        taskId: "thread-reuse",
        status: "completed",
        sessionId: "root",
        agentPath: [],
        seq: 4,
        receivedAt: 3003,
      },
      "root",
    );
    reuseTracker.see(
      {
        kind: "task_updated",
        taskId: "thread-reuse",
        status: "running",
        sessionId: "thread-reuse",
        agentPath: [],
        seq: 5,
        receivedAt: 3004,
      },
      "root",
    );
    reuseTracker.see(
      {
        kind: "tool_call_started",
        callId: "tc-reuse",
        tool: "shell",
        sessionId: "thread-reuse",
        agentPath: [],
        seq: 6,
        receivedAt: 3005,
      },
      "root",
    );
    reuseTracker.see(
      {
        kind: "tool_call_input_delta",
        callId: "tc-reuse",
        delta: '{"fresh":true}',
        sessionId: "thread-reuse",
        agentPath: [],
        seq: 7,
        receivedAt: 3006,
      },
      "root",
    );
    const round2Tool = expectPresent(
      reuseTracker.detail("sess-1", reuseId, "s3", true),
    ).steps.find(
      (step): step is Extract<NativeChildStep, { kind: "tool" }> =>
        step.kind === "tool" && step.round === 2 && step.callId === "tc-reuse",
    );
    expect(round2Tool?.input).toEqual({ fresh: true });
  });

  it("recomputes tailRev and committedRev across every step so non-trailing running tool updates push patches", async () => {
    const stepA1: NativeChildStep = {
      seq: 10,
      round: 1,
      at: 1,
      kind: "tool",
      callId: "a",
      name: "Read",
      status: "running",
    };
    const stepB: NativeChildStep = {
      seq: 11,
      round: 1,
      at: 2,
      kind: "tool",
      callId: "b",
      name: "Bash",
      status: "running",
    };
    const stepA2: NativeChildStep = {
      ...stepA1,
      seq: 12,
      input: { path: "x" },
    };
    expect(childStepsRevision([stepA1, stepB])).not.toBe(
      childStepsRevision([stepA2, stepB]),
    );

    const p = puppet("claude");
    let say: (body: Say) => void = () => undefined;
    p.play((emit) => {
      say = emit;
      emit({ kind: "tool_call_started", callId: "call-bg", tool: "Agent" });
      emit({
        kind: "task_started",
        taskId: "bg-concurrent",
        toolCallId: "call-bg",
        taskType: "agent",
        description: "Concurrent tools worker",
        background: true,
      });
      emit({
        kind: "tool_call_started",
        agentPath: ["call-bg"],
        callId: "tool-first",
        tool: "Read",
      });
      emit({
        kind: "tool_call_started",
        agentPath: ["call-bg"],
        callId: "tool-second",
        tool: "Bash",
      });
      emit({
        kind: "tool_call_ended",
        callId: "call-bg",
        content: [{ type: "text", text: "started" }],
        result: "ok",
      });
      end(emit);
    });

    const world = await World.start({
      timer: false,
      taskRuns: true,
      runtimes: registryOf(p.runtime),
    });
    try {
      const { project } = await world.project();
      const worker = await world.agent("Worker");
      const created = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "TailRev Task",
              description: "check",
              assignee: worker.id,
            },
          ],
        },
      );
      const task = expectPresent(created.tasks[0]);
      await until(
        () =>
          world.host.store.readValue(
            sqlNullableText,
            "SELECT session_id FROM task_run WHERE task_id = ? ORDER BY rowid DESC LIMIT 1",
            task.id,
          ) !== undefined,
        "session created",
        8000,
      );
      const sessionId = expectPresent(
        world.host.store.readValue(
          sqlNullableText,
          "SELECT session_id FROM task_run WHERE task_id = ? ORDER BY rowid DESC LIMIT 1",
          task.id,
        ),
      );
      await world.follow(`sessions.${sessionId}`);
      await until(
        () =>
          (section<NativeChildView[]>(
            world.client,
            `sessions.${sessionId}`,
            "nativeChildren",
          )?.length ?? 0) === 1,
        "child visible",
        8000,
      );
      const childKey = expectPresent(
        expectPresent(
          section<NativeChildView[]>(
            world.client,
            `sessions.${sessionId}`,
            "nativeChildren",
          ),
        )[0],
      ).id;
      const detail = await world.call<NativeChildDetail>(
        "sessions",
        "nativeChildDetail",
        { session: sessionId, taskId: task.id, childKey },
      );
      await world.follow(detail.streamTarget);
      await until(
        () =>
          (section<NativeChildStep[]>(world.client, detail.streamTarget, "tail")
            ?.length ?? 0) === 2,
        "both concurrent tools in tail",
        5000,
      );

      // Update the FIRST (non-trailing) running tool while the second remains last in `tail`.
      say({
        kind: "tool_call_input",
        agentPath: ["call-bg"],
        callId: "tool-first",
        input: '{"path":"non-trailing-updated.ts"}',
      });
      await until(
        () => {
          const tail =
            section<NativeChildStep[]>(
              world.client,
              detail.streamTarget,
              "tail",
            ) ?? [];
          const first = tail.find(
            (step): step is Extract<NativeChildStep, { kind: "tool" }> =>
              step.kind === "tool" && step.callId === "tool-first",
          );
          return (
            typeof first?.input === "object" &&
            first.input !== null &&
            "path" in first.input &&
            first.input.path === "non-trailing-updated.ts"
          );
        },
        "non-trailing tool input patch delivered",
        5000,
      );

      say({
        kind: "task_ended",
        taskId: "bg-concurrent",
        status: "completed",
      });
    } finally {
      await world.stop();
    }
  });

  it("evicts least-recently-used inactive child streams past MAX_CHILD_STREAMS while preserving active watchers", async () => {
    const p = puppet("claude");
    const world = await World.start({
      timer: false,
      runtimes: registryOf(p.runtime),
    });
    try {
      const { project } = await world.project();
      const worker = await world.agent("Worker");
      const created = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          status: "backlog",
          tasks: [
            { title: "LRU Streams", description: "cap", assignee: worker.id },
          ],
        },
      );
      const task = expectPresent(created.tasks[0]);
      const sessionId = "sess-lru-test";
      world.host.store.run(
        `INSERT INTO session (
           id, agent_id, conversation_id, project_id, task_id, purpose, runtime,
           native_id, cwd, model, retired, created_at, updated_at, last_seq
         ) VALUES (?, ?, NULL, ?, ?, 'chat', 'claude', 'nat-lru', ?, NULL, 0, 1, 1, 0)`,
        sessionId,
        worker.id,
        project.id,
        task.id,
        project.path,
      );
      world.host.store.run(
        `INSERT INTO task_run (id, task_id, agent_id, session_id, status, created_at, started_at)
         VALUES ('run-lru', ?, ?, ?, 'completed', 1, 1)`,
        task.id,
        worker.id,
        sessionId,
      );

      const total = MAX_CHILD_STREAMS + 2;
      for (let i = 0; i < total; i++) {
        saveNativeChildRecord(
          world.host.store,
          sessionId,
          {
            childKey: `child-${i}`,
            parentKey: null,
            depth: 0,
            name: `Worker ${i}`,
            status: "completed",
            capability: "live_stream",
            noTerminalEvent: false,
            rounds: 1,
            stepCount: 0,
            seq: 1,
            sourceSeq: 1,
            truncated: false,
            truncationReasons: [],
            steps: [],
            address: `addr-${i}`,
            startedAt: 1000 + i,
            updatedAt: 1000 + i,
          },
          total + 10,
        );
      }

      const targets: string[] = [];
      for (let i = 0; i < MAX_CHILD_STREAMS; i++) {
        const d = await world.call<NativeChildDetail>(
          "sessions",
          "nativeChildDetail",
          { session: sessionId, taskId: task.id, childKey: `child-${i}` },
        );
        targets.push(d.streamTarget);
      }

      // Keep child-2 actively watched; touch child-0 so it becomes MRU (leaving child-1 as LRU inactive).
      await world.follow(expectPresent(targets[2]));
      const touched0 = await world.call<NativeChildDetail>(
        "sessions",
        "nativeChildDetail",
        { session: sessionId, taskId: task.id, childKey: "child-0" },
      );
      expect(touched0.streamTarget).toBe(targets[0]);

      // Opening stream MAX_CHILD_STREAMS must evict child-1 (LRU inactive); opening one more skips watched child-2 and evicts child-3.
      await world.call<NativeChildDetail>("sessions", "nativeChildDetail", {
        session: sessionId,
        taskId: task.id,
        childKey: `child-${MAX_CHILD_STREAMS}`,
      });
      await world.call<NativeChildDetail>("sessions", "nativeChildDetail", {
        session: sessionId,
        taskId: task.id,
        childKey: `child-${MAX_CHILD_STREAMS + 1}`,
      });

      const kept0 = await world.call<NativeChildDetail>(
        "sessions",
        "nativeChildDetail",
        { session: sessionId, taskId: task.id, childKey: "child-0" },
      );
      const kept2 = await world.call<NativeChildDetail>(
        "sessions",
        "nativeChildDetail",
        { session: sessionId, taskId: task.id, childKey: "child-2" },
      );
      expect(kept0.streamTarget).toBe(targets[0]);
      expect(kept2.streamTarget).toBe(targets[2]);

      const reopened1 = await world.call<NativeChildDetail>(
        "sessions",
        "nativeChildDetail",
        { session: sessionId, taskId: task.id, childKey: "child-1" },
      );
      const reopened3 = await world.call<NativeChildDetail>(
        "sessions",
        "nativeChildDetail",
        { session: sessionId, taskId: task.id, childKey: "child-3" },
      );
      expect(reopened1.streamTarget).not.toBe(targets[1]);
      expect(reopened3.streamTarget).not.toBe(targets[3]);
    } finally {
      await world.stop();
    }
  });
});

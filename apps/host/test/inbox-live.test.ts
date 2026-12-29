/**
 * The inbox rows a client holds, against the tasks they open: current title, number and status
 * after changes that are not a new notification, including a run starting, a restart, and two
 * tasks at once.
 */
import { expectPresent } from "../../../test/expect-present";
import type {
  BoardTaskDetail,
  ConversationResults,
  InboxItemView,
  TaskDetailSections,
  TaskResults,
} from "@yuki/client-contracts";
import {
  Wire,
  fromWebSocket,
  initialWireState,
  type WebSocketLike,
  type WireState,
} from "@yuki/client-transport";
import type { ScriptedTurn } from "./fixtures/oar-free-testing";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { section, until } from "./client";
import { World, registryOf, runtimeOf, type Turn } from "./world";

const items = (world: World): InboxItemView[] =>
  section<InboxItemView[]>(world.client, "inbox", "items") ?? [];

const openItems = (world: World): InboxItemView[] =>
  items(world).filter(
    (row) =>
      !row.archived &&
      (row.snoozeUntil === null || row.snoozeUntil <= Date.now()),
  );

const openUnread = (world: World): number =>
  openItems(world).filter((row) => row.unread).length;

const rowOf = (world: World, taskId: string): InboxItemView | undefined =>
  items(world).find((row) => row.taskId === taskId);

const openRowOf = (world: World, taskId: string): InboxItemView | undefined =>
  openItems(world).find((row) => row.taskId === taskId);

const detail = (world: World, id: string): BoardTaskDetail | undefined =>
  section<TaskDetailSections["task"]>(world.client, `tasks.${id}`, "task");

async function page(world: World, id: string): Promise<BoardTaskDetail> {
  world.client.wire.subscribe(`tasks.${id}`);
  await until(() => detail(world, id) !== undefined, `the page of ${id}`);
  return expectPresent(detail(world, id));
}

async function toolsOf(turn: ScriptedTurn) {
  const server = turn.options.mcpServers?.[0];
  if (server === undefined) {
    throw new Error("the host's tools were not served");
  }
  if (!("url" in server)) {
    throw new Error("the host's tools were not served over http");
  }
  let id = 0;
  const ask = async <T>(method: string, params: Record<string, unknown>) => {
    const response = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(server.headers ?? {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    const reply = (await response.json()) as {
      result: T;
      error?: { message: string };
    };
    if (reply.error !== undefined) {
      throw new Error(reply.error.message);
    }
    return reply.result;
  };
  return {
    async names() {
      const listed = await ask<{ tools: { name: string }[] }>("tools/list", {});
      return listed.tools.map((tool) => tool.name);
    },
    async call(name: string, args: Record<string, unknown>) {
      const result = await ask<{
        content: { type: string; text?: string }[];
        isError?: boolean;
      }>("tools/call", { name, arguments: args });
      return {
        text: result.content
          .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
          .join("\n"),
        refused: result.isError === true,
      };
    },
  };
}

function repository(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  git("init", "--quiet", "-b", "main");
  git("config", "user.name", "Tests");
  git("config", "user.email", "tests@example.invalid");
  writeFileSync(join(dir, "README.md"), "# Repo\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "First");
}

function draftTitle(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null || !("title" in data)) {
    return undefined;
  }
  return typeof data.title === "string" ? data.title : undefined;
}

async function drafted(
  world: World,
  conversationId: string,
  title: string,
  status: "todo" | "backlog" = "backlog",
) {
  const { replies } = await world.send({
    conversationId,
    text: `Please draft ${title}`,
  });
  await world.settled(conversationId, expectPresent(replies[0]).id, "done");
  await world.follow(`conversations.${conversationId}`);
  const draft = world
    .timeline(conversationId)
    .find((row) => row.kind === "task_draft" && draftTitle(row.data) === title);
  expect(draft, `no draft named ${title}`).toBeDefined();
  const { task } = await world.call<TaskResults["confirmDraft"]>(
    "tasks",
    "confirmDraft",
    {
      conversationId,
      messageId: expectPresent(draft).id,
      edits: { status },
    },
  );
  return task;
}

describe("inbox rows follow the task they open", () => {
  it("updates title and status without a new notification, and still opens that task", async () => {
    const pending = ["First title", "Second title"];
    const turn: Turn = async (scripted) => {
      const tools = await toolsOf(scripted);
      const title = pending.shift() ?? "Inbox facts";
      const said = await tools.call("draft_task", {
        title,
        goal: "Keep the inbox in step.",
        acceptance: "The row matches the task.",
        status: "backlog",
      });
      scripted.say(said.text);
    };
    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", turn, "Claude Code")),
      taskRuns: false,
    });
    try {
      const agent = await world.agent("Ada");
      const dir = join(world.dataDir, "repo");
      mkdirSync(dir, { recursive: true });
      const { project } = await world.project(dir);
      const conversation = await world.conversation(project.id, [agent.id]);
      await world.follow("inbox");

      const first = await drafted(world, conversation.id, "First title");
      const second = await drafted(world, conversation.id, "Second title");
      await until(
        () => rowOf(world, first.id)?.kind === "created",
        "the first task's inbox row",
      );
      const created = rowOf(world, first.id);
      expect(created).toMatchObject({
        title: "First title",
        number: first.number,
        status: "backlog",
        taskId: first.id,
      });
      await world.call("inbox", "markRead", {
        ids: [expectPresent(created).id],
        unread: false,
      });
      await until(
        () => rowOf(world, first.id)?.unread === false,
        "the first row to read as read",
      );
      const read = rowOf(world, first.id);
      expect(read).toBeDefined();

      await world.call("tasks", "update", {
        taskId: first.id,
        title: "Renamed first",
        status: "in_progress",
      });
      await world.call("tasks", "update", {
        taskId: second.id,
        title: "Renamed second",
        status: "blocked",
      });
      await until(
        () =>
          rowOf(world, first.id)?.title === "Renamed first" &&
          rowOf(world, first.id)?.status === "in_progress" &&
          rowOf(world, second.id)?.title === "Renamed second" &&
          rowOf(world, second.id)?.status === "blocked",
        "both inbox rows to follow their tasks",
      );

      const firstPage = await page(world, first.id);
      const secondPage = await page(world, second.id);
      expect(rowOf(world, first.id)).toMatchObject({
        taskId: firstPage.id,
        number: firstPage.number,
        title: firstPage.title,
        status: firstPage.status,
        kind: "created",
        detail: "Created a task",
        unread: false,
        at: expectPresent(read).at,
      });
      expect(rowOf(world, second.id)).toMatchObject({
        taskId: secondPage.id,
        number: secondPage.number,
        title: secondPage.title,
        status: secondPage.status,
        kind: "created",
      });

      const dataDir = world.dataDir;
      await world.halt();
      const again = await World.start({
        dataDir,
        runtimes: registryOf(runtimeOf("claude", turn, "Claude Code")),
        taskRuns: false,
      });
      try {
        await again.follow("inbox");
        await until(
          () => rowOf(again, first.id)?.status === "in_progress",
          "the inbox after the host starts again",
        );
        const restored = await page(again, first.id);
        expect(rowOf(again, first.id)).toMatchObject({
          taskId: restored.id,
          number: restored.number,
          title: restored.title,
          status: restored.status,
          kind: "created",
          unread: false,
        });
      } finally {
        await again.halt();
      }
    } finally {
      await world.stop();
    }
  }, 30_000);

  it("hides newly started tasks and continued reviews, and surfaces review, failure, and restart state", async () => {
    let releaseHold = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let phase: "hold" | "finish" | "fail" = "hold";
    const turn: Turn = async (scripted) => {
      const tools = await toolsOf(scripted);
      if ((await tools.names()).includes("finish_task")) {
        if (phase === "fail") {
          throw new Error("the model could not be reached");
        }
        scripted.say("Working.");
        if (phase === "hold") {
          await Promise.race([
            held,
            new Promise<void>((resolve) => {
              scripted.signal.addEventListener("abort", () => resolve(), {
                once: true,
              });
            }),
          ]);
        }
        if (phase === "finish") {
          const said = await tools.call("finish_task", {
            summary: "Ready for review.",
          });
          scripted.say(said.text);
        }
        return;
      }
      const said = await tools.call("draft_task", {
        title: "Run then review",
        goal: "Start, report, continue.",
        acceptance: "The inbox follows.",
      });
      scripted.say(said.text);
    };
    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", turn, "Claude Code")),
    });
    try {
      const agent = await world.agent("Ada");
      const dir = join(world.dataDir, "repo");
      repository(dir);
      const { project } = await world.project(dir);
      const conversation = await world.conversation(project.id, [agent.id]);
      await world.follow("inbox");
      const made = await drafted(
        world,
        conversation.id,
        "Run then review",
        "todo",
      );
      await page(world, made.id);
      await until(
        () => detail(world, made.id)?.status === "in_progress",
        "the task to start",
      );
      // Confirming a draft with status todo archives the draft and never creates an open task row.
      await until(
        () => openItems(world).length === 0,
        "draft to leave and started task to stay out of inbox",
      );
      expect(rowOf(world, made.id)).toBeUndefined();
      expect(openUnread(world)).toBe(0);

      phase = "finish";
      releaseHold();
      await until(
        () => openRowOf(world, made.id)?.kind === "review",
        "the review row",
      );
      expect(openRowOf(world, made.id)).toMatchObject({
        status: "in_review",
        taskId: made.id,
        unread: true,
      });
      expect(openUnread(world)).toBe(1);

      // Moving from review back to in_progress archives the handled review without resurrecting report comment.
      await world.call("tasks", "update", {
        taskId: made.id,
        status: "in_progress",
      });
      await until(
        () => openRowOf(world, made.id) === undefined,
        "the continued review row to leave open inbox",
      );
      expect(rowOf(world, made.id)?.archived).toBe(true);
      expect(openUnread(world)).toBe(0);

      phase = "fail";
      await world.call("tasks", "rerun", { taskId: made.id });
      await until(
        () => openRowOf(world, made.id)?.kind === "failed",
        "the failed run's row",
      );
      const failedPage = await page(world, made.id);
      expect(openRowOf(world, made.id)).toMatchObject({
        taskId: failedPage.id,
        number: failedPage.number,
        title: failedPage.title,
        status: failedPage.status,
        kind: "failed",
        unread: true,
      });
      expect(openUnread(world)).toBe(1);
    } finally {
      releaseHold();
      await world.stop();
    }
  }, 40_000);

  it("clears handled review and question on user reply, keeps pending drafts and failed replies, and persists across restart", async () => {
    let releaseContinue = (): void => undefined;
    let holdContinue = new Promise<void>((resolve) => {
      releaseContinue = resolve;
    });
    const resetHold = () => {
      holdContinue = new Promise<void>((resolve) => {
        releaseContinue = resolve;
      });
    };
    let step:
      | "first_review"
      | "hold_then_ask"
      | "hold_then_second_review"
      | "fail_start" = "first_review";

    const turn: Turn = async (scripted) => {
      const tools = await toolsOf(scripted);
      const names = await tools.names();
      if (names.includes("finish_task")) {
        if (step === "fail_start") {
          throw new Error("startup environment exploded");
        }
        if (step === "first_review") {
          const said = await tools.call("finish_task", {
            summary: "First pass ready.",
          });
          scripted.say(said.text);
          return;
        }
        if (step === "hold_then_ask") {
          scripted.say("Continuing after review.");
          await Promise.race([
            holdContinue,
            new Promise<void>((resolve) => {
              scripted.signal.addEventListener("abort", () => resolve(), {
                once: true,
              });
            }),
          ]);
          await tools.call("draft_task", {
            title: "Follow-up subtask draft",
            goal: "Track a side item.",
            acceptance: "Draft stays in inbox until confirmed.",
          });
          const asked = await tools.call("ask_user", {
            question: "Which target should we deploy?",
            options: ["staging", "prod"],
          });
          scripted.say(asked.text);
          return;
        }
        if (step === "hold_then_second_review") {
          scripted.say("Applying your answer.");
          await Promise.race([
            holdContinue,
            new Promise<void>((resolve) => {
              scripted.signal.addEventListener("abort", () => resolve(), {
                once: true,
              });
            }),
          ]);
          const said = await tools.call("finish_task", {
            summary: "Second pass ready.",
          });
          scripted.say(said.text);
          return;
        }
        return;
      }
      const said = await tools.call("draft_task", {
        title: "Direct start task",
        goal: "Start directly without inbox flash.",
        acceptance: "Never flashes on startup.",
      });
      scripted.say(said.text);
    };

    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", turn, "Claude Code")),
    });
    try {
      const agent = await world.agent("Ada");
      const otherAgent = await world.agent("Bo");
      const dir = join(world.dataDir, "repo");
      repository(dir);
      const { project } = await world.project(dir);
      const conversation = await world.conversation(project.id, [agent.id]);
      await world.follow("inbox");

      // Turn on direct task creation: agent-created todo task starts immediately with zero inbox flash.
      await world.call("tasks", "setSettings", { createTasksDirectly: true });
      const { replies } = await world.send({
        conversationId: conversation.id,
        text: "Create the direct task",
      });
      await world.settled(
        conversation.id,
        expectPresent(replies[0]).id,
        "done",
      );
      await world.follow("tasks");
      const directTask = (
        section<{ id: string; title: string }[]>(
          world.client,
          "tasks",
          "list",
        ) ?? []
      ).find((one) => one.title === "Direct start task");
      expect(directTask).toBeDefined();
      const taskPage = await page(world, expectPresent(directTask).id);
      const execChatId = expectPresent(taskPage.executionConversationId);

      // Wait for first review to land.
      await until(
        () => openRowOf(world, expectPresent(directTask).id)?.kind === "review",
        "first review notification",
      );
      expect(openUnread(world)).toBe(1);

      // A failed user reply (wrong expectedAgentId) must NOT mis-clear the open review row.
      await expect(
        world.call("conversations", "send", {
          conversationId: execChatId,
          text: "Should fail",
          expectedAgentId: otherAgent.id,
        }),
      ).rejects.toThrow(/recipient changed/iu);
      expect(openRowOf(world, expectPresent(directTask).id)?.kind).toBe(
        "review",
      );
      expect(openUnread(world)).toBe(1);

      // Valid user reply in task chat while in_review queues and resumes: review row leaves open inbox.
      step = "hold_then_ask";
      await world.call("conversations", "send", {
        conversationId: execChatId,
        text: "Please continue and also check deployment target.",
      });
      await until(
        () =>
          detail(world, expectPresent(directTask).id)?.status ===
            "in_progress" &&
          openRowOf(world, expectPresent(directTask).id) === undefined,
        "continued task to run and clear review from inbox",
      );
      expect(openUnread(world)).toBe(0);

      // Release continued run: worker drafts a separate task AND asks a question.
      // Turn off direct creation so draft_task creates a waiting draft row in inbox.
      await world.call("tasks", "setSettings", { createTasksDirectly: false });
      releaseContinue();
      await until(
        () =>
          openRowOf(world, expectPresent(directTask).id)?.kind === "question" &&
          openItems(world).some((row) => row.kind === "draft"),
        "both new question and separate draft row in inbox",
      );
      const questionRow = expectPresent(
        openRowOf(world, expectPresent(directTask).id),
      );
      const draftRow = expectPresent(
        openItems(world).find((row) => row.kind === "draft"),
      );
      expect(questionRow.unread).toBe(true);
      expect(draftRow.unread).toBe(true);
      expect(draftRow.draft?.title).toBe(draftRow.title);
      expect(draftRow.draft?.description).toContain(
        "Draft stays in inbox until confirmed.",
      );
      expect(openUnread(world)).toBe(2);

      // Invalid answer (unoffered option) fails and MUST NOT clear the pending question.
      await expect(
        world.call("inbox", "answer", {
          id: expectPresent(questionRow.messageId),
          response: { kind: "selection", selections: ["invalid-env"] },
        }),
      ).rejects.toThrow(/not offered/iu);
      expect(openRowOf(world, expectPresent(directTask).id)?.kind).toBe(
        "question",
      );
      expect(openUnread(world)).toBe(2);

      // Valid answer settles question and resumes task: task row leaves inbox, while separate draft STAYS open.
      resetHold();
      step = "hold_then_second_review";
      await world.call("inbox", "answer", {
        id: expectPresent(questionRow.messageId),
        response: { kind: "selection", selections: ["staging"] },
      });
      await until(
        () =>
          detail(world, expectPresent(directTask).id)?.status ===
            "in_progress" &&
          openRowOf(world, expectPresent(directTask).id) === undefined,
        "answered question to clear while task resumes",
      );
      expect(openItems(world).map((row) => row.id)).toEqual([draftRow.id]);
      expect(openUnread(world)).toBe(1);

      // Release continued run -> finishes again -> new unread review appears alongside the draft.
      releaseContinue();
      await until(
        () => openRowOf(world, expectPresent(directTask).id)?.kind === "review",
        "second review notification after continuation",
      );
      expect(openRowOf(world, expectPresent(directTask).id)?.unread).toBe(true);
      expect(openUnread(world)).toBe(2);

      // Create another task whose startup fails immediately -> appears as failed in inbox.
      step = "fail_start";
      const { tasks: failedBatch } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "Startup fails", assignee: agent.id }],
        },
      );
      const startupFail = expectPresent(failedBatch[0]);
      await until(
        () => openRowOf(world, startupFail.id)?.kind === "failed",
        "startup failure notification",
      );
      expect(openUnread(world)).toBe(3);

      // Continue the first task again so it is archived before restart, and verify restart does not revive it.
      resetHold();
      step = "hold_then_second_review";
      await world.call("tasks", "update", {
        taskId: expectPresent(directTask).id,
        status: "in_progress",
      });
      await until(
        () => openRowOf(world, expectPresent(directTask).id) === undefined,
        "second review to archive when moved back to in_progress",
      );
      expect(openUnread(world)).toBe(2);

      const dataDir = world.dataDir;
      await world.halt();
      const again = await World.start({
        dataDir,
        runtimes: registryOf(runtimeOf("claude", turn, "Claude Code")),
        taskRuns: false,
      });
      try {
        await again.follow("inbox");
        await until(
          () => openRowOf(again, startupFail.id)?.kind === "failed",
          "unresolved items after host restart",
        );
        // Continued task did not revive; startup failure and unconfirmed draft stay open.
        expect(openRowOf(again, expectPresent(directTask).id)).toBeUndefined();
        expect(rowOf(again, expectPresent(directTask).id)?.archived).toBe(true);
        expect(
          openItems(again)
            .map((row) => row.kind)
            .sort(),
        ).toEqual(["draft", "failed"]);
        expect(openUnread(again)).toBe(2);
      } finally {
        await again.halt();
      }
    } finally {
      releaseContinue();
      await world.stop();
    }
  }, 45_000);

  it("never flashes on queued startup or chat-answered question, and clears failed run on reply", async () => {
    let releaseBlocker = (): void => undefined;
    const blockerHeld = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });
    let markBlockerEntered = (): void => undefined;
    const blockerEntered = new Promise<void>((resolve) => {
      markBlockerEntered = resolve;
    });
    let releaseFollowUp = (): void => undefined;
    let followUpHeld = new Promise<void>((resolve) => {
      releaseFollowUp = resolve;
    });
    const resetFollowUp = () => {
      followUpHeld = new Promise<void>((resolve) => {
        releaseFollowUp = resolve;
      });
    };
    let mode: "blocker" | "comment_then_ask" | "fail_once" | "hold_finish" =
      "blocker";

    const turn: Turn = async (scripted) => {
      const tools = await toolsOf(scripted);
      const names = await tools.names();
      if (!names.includes("finish_task")) {
        const said = await tools.call("draft_task", {
          title: "No flash direct",
          goal: "Verify no flash on direct creation.",
          acceptance: "Zero transient inbox items.",
        });
        scripted.say(said.text);
        return;
      }
      if (mode === "blocker") {
        markBlockerEntered();
        scripted.say("Holding upstream task.");
        await Promise.race([
          blockerHeld,
          new Promise<void>((resolve) => {
            scripted.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          }),
        ]);
        await tools.call("finish_task", { summary: "Upstream done." });
        return;
      }
      if (mode === "comment_then_ask") {
        await tools.call("comment_task", { body: "Intermediate note" });
        const asked = await tools.call("ask_user", {
          question: "Continue with default config?",
        });
        scripted.say(asked.text);
        return;
      }
      if (mode === "fail_once") {
        mode = "hold_finish";
        throw new Error("transient runner error");
      }
      scripted.say("Resumed after reply.");
      await Promise.race([
        followUpHeld,
        new Promise<void>((resolve) => {
          scripted.signal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        }),
      ]);
      await tools.call("finish_task", { summary: "Finished cleanly." });
    };

    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", turn, "Claude Code")),
    });
    try {
      const agent = await world.agent("Ada");
      const dir = join(world.dataDir, "repo");
      repository(dir);
      const { project } = await world.project(dir);
      const conversation = await world.conversation(project.id, [agent.id]);
      await world.follow("inbox");

      // Record every inbox snapshot delivered over WebSocket so any transient flash is caught.
      const snapshots: InboxItemView[][] = [];
      let watcherState = initialWireState();
      let watcherReady = (): void => undefined;
      const greeted = new Promise<void>((resolve) => {
        watcherReady = resolve;
      });
      const watcher = new Wire({
        open: (events) =>
          fromWebSocket(
            new WebSocket(
              `${world.host.url.replace("http://", "ws://")}/ws`,
            ) as unknown as WebSocketLike,
            events,
          ),
        store: {
          getState: () => watcherState,
          setState: (
            update:
              | Partial<WireState>
              | ((current: WireState) => Partial<WireState>),
          ) => {
            const before = watcherState.targets.inbox?.sections.items;
            watcherState = {
              ...watcherState,
              ...(typeof update === "function" ? update(watcherState) : update),
            };
            const after = watcherState.targets.inbox?.sections.items as
              | InboxItemView[]
              | undefined;
            if (after !== undefined && after !== before) {
              snapshots.push(after.map((one) => ({ ...one })));
            }
          },
        },
        observer: { hello: watcherReady },
      });
      watcher.connect();
      try {
        await greeted;
        watcher.subscribe("inbox");
        await until(
          () => (watcherState.targets.inbox?.version ?? 0) > 0,
          "inbox watcher to subscribe",
        );

        // 1. Create an upstream blocker task and a dependent task that queues (`waiting_deps`).
        const { tasks: batch } = await world.call<TaskResults["create"]>(
          "tasks",
          "create",
          {
            projectId: project.id,
            tasks: [
              { title: "Upstream task", assignee: agent.id },
              { title: "Queued dependent", assignee: agent.id, after: [0] },
            ],
          },
        );
        const upstream = expectPresent(batch[0]);
        const dependent = expectPresent(batch[1]);
        await page(world, upstream.id);
        await page(world, dependent.id);
        await blockerEntered;
        await until(
          () =>
            detail(world, upstream.id)?.status === "in_progress" &&
            detail(world, dependent.id)?.runStatus === "queued" &&
            detail(world, dependent.id)?.queueReason === "waiting_deps",
          "upstream to run and dependent task to queue on upstream",
        );
        expect(openRowOf(world, upstream.id)).toBeUndefined();
        expect(openRowOf(world, dependent.id)).toBeUndefined();
        expect(openUnread(world)).toBe(0);

        // 2. Direct agent task creation must never flash an open inbox row while starting.
        snapshots.length = 0;
        mode = "comment_then_ask";
        await world.call("tasks", "setSettings", { createTasksDirectly: true });
        const { replies } = await world.send({
          conversationId: conversation.id,
          text: "Start directly",
        });
        await world.settled(
          conversation.id,
          expectPresent(replies[0]).id,
          "done",
        );
        await world.follow("tasks");
        const direct = expectPresent(
          (
            section<{ id: string; title: string }[]>(
              world.client,
              "tasks",
              "list",
            ) ?? []
          ).find((one) => one.title === "No flash direct"),
        );
        await until(
          () => openRowOf(world, direct.id)?.kind === "question",
          "question row after comment_task + ask_user",
        );
        // No WebSocket snapshot ever showed kind="created" or executor progress kind="comment"
        // for the directly started todo task before ask_user landed.
        expect(
          snapshots.some((snap) =>
            snap.some(
              (r) =>
                r.taskId === direct.id &&
                !r.archived &&
                (r.kind === "created" || r.kind === "comment"),
            ),
          ),
        ).toBe(false);

        // 3. Replying in chat cancels the question and queues a follow-up that fails once:
        // must NEVER flash back the earlier "Intermediate note" comment.
        snapshots.length = 0;
        mode = "fail_once";
        const directPage = await page(world, direct.id);
        await world.call("conversations", "send", {
          conversationId: expectPresent(directPage.executionConversationId),
          text: "Yes, use the default config.",
        });
        await until(
          () => openRowOf(world, direct.id)?.kind === "failed",
          "failed run notification after reply",
        );
        expect(
          snapshots.some((snap) =>
            snap.some(
              (r) =>
                r.taskId === direct.id && !r.archived && r.kind === "comment",
            ),
          ),
        ).toBe(false);
        expect(openUnread(world)).toBe(1);

        // 4. Replying in chat after failure queues & resumes -> clears the failed row while running,
        // and an executor progress comment during the resumed run must NOT re-open the inbox.
        snapshots.length = 0;
        resetFollowUp();
        await world.call("conversations", "send", {
          conversationId: expectPresent(directPage.executionConversationId),
          text: "Retry now, the environment is fixed.",
        });
        await until(
          () =>
            detail(world, direct.id)?.runStatus === "running" &&
            openRowOf(world, direct.id) === undefined,
          "failed row to clear once follow-up run resumes",
        );
        expect(openUnread(world)).toBe(0);

        // Finish the resumed run -> surfaces review cleanly.
        releaseFollowUp();
        await until(
          () => openRowOf(world, direct.id)?.kind === "review",
          "review after recovered run finishes",
        );
        expect(openUnread(world)).toBe(1);
      } finally {
        watcher.close();
      }
    } finally {
      releaseBlocker();
      releaseFollowUp();
      await world.stop();
    }
  }, 45_000);

  it("keeps executor progress notes out of inbox across direct start, draft confirm, follow-up resume, and reconnect", async () => {
    let releaseWork = (): void => undefined;
    let workHeld = new Promise<void>((resolve) => {
      releaseWork = resolve;
    });
    const resetWork = () => {
      workHeld = new Promise<void>((resolve) => {
        releaseWork = resolve;
      });
    };
    let progressPosted = (): void => undefined;
    let waitProgress = new Promise<void>((resolve) => {
      progressPosted = resolve;
    });
    const resetProgress = () => {
      waitProgress = new Promise<void>((resolve) => {
        progressPosted = resolve;
      });
    };
    let runCount = 0;

    const turn: Turn = async (scripted) => {
      const tools = await toolsOf(scripted);
      const names = await tools.names();
      if (!names.includes("finish_task")) {
        const said = await tools.call("draft_task", {
          title: "Confirmed with progress",
          goal: "Confirm draft and emit progress note.",
          acceptance: "Progress note never enters inbox.",
        });
        scripted.say(said.text);
        return;
      }
      runCount += 1;
      const note = await tools.call("comment_task", {
        body: `Progress update #${runCount}: starting work.`,
      });
      expect(note.refused).toBe(false);
      progressPosted();
      scripted.say(`Working pass #${runCount}.`);
      await Promise.race([
        workHeld,
        new Promise<void>((resolve) => {
          scripted.signal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        }),
      ]);
      await tools.call("finish_task", {
        summary: `Completed pass #${runCount}.`,
      });
    };

    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", turn, "Claude Code")),
    });
    try {
      const agent = await world.agent("Ada");
      const dir = join(world.dataDir, "repo");
      repository(dir);
      const { project } = await world.project(dir);
      const conversation = await world.conversation(project.id, [agent.id]);
      await world.follow("inbox");

      const snapshots: InboxItemView[][] = [];
      let watcherState = initialWireState();
      let watcherReady = (): void => undefined;
      const greeted = new Promise<void>((resolve) => {
        watcherReady = resolve;
      });
      const openWatcher = () => {
        const watcher = new Wire({
          open: (events) =>
            fromWebSocket(
              new WebSocket(
                `${world.host.url.replace("http://", "ws://")}/ws`,
              ) as unknown as WebSocketLike,
              events,
            ),
          store: {
            getState: () => watcherState,
            setState: (
              update:
                | Partial<WireState>
                | ((current: WireState) => Partial<WireState>),
            ) => {
              const before = watcherState.targets.inbox?.sections.items;
              watcherState = {
                ...watcherState,
                ...(typeof update === "function"
                  ? update(watcherState)
                  : update),
              };
              const after = watcherState.targets.inbox?.sections.items as
                | InboxItemView[]
                | undefined;
              if (after !== undefined && after !== before) {
                snapshots.push(after.map((one) => ({ ...one })));
              }
            },
          },
          observer: { hello: watcherReady },
        });
        watcher.connect();
        return watcher;
      };

      const watcher = openWatcher();
      try {
        await greeted;
        watcher.subscribe("inbox");
        await until(
          () => (watcherState.targets.inbox?.version ?? 0) > 0,
          "watcher subscribed to inbox",
        );

        // 1. Direct user creation -> starts -> posts first progress comment -> inbox stays empty.
        snapshots.length = 0;
        const { tasks: created } = await world.call<TaskResults["create"]>(
          "tasks",
          "create",
          {
            projectId: project.id,
            tasks: [{ title: "Direct progress task", assignee: agent.id }],
          },
        );
        const directTask = expectPresent(created[0]);
        await waitProgress;
        await page(world, directTask.id);
        await until(
          () => (detail(world, directTask.id)?.comments ?? 0) >= 1,
          "first progress comment recorded on direct task",
        );
        expect(openRowOf(world, directTask.id)).toBeUndefined();
        expect(openUnread(world)).toBe(0);
        expect(
          snapshots.some((snap) =>
            snap.some((r) => r.taskId === directTask.id && !r.archived),
          ),
        ).toBe(false);

        // Finish direct task -> review appears.
        releaseWork();
        await until(
          () => openRowOf(world, directTask.id)?.kind === "review",
          "review row after direct task finishes",
        );
        expect(openUnread(world)).toBe(1);

        // 2. User follow-up message resumes task -> worker posts progress comment -> stays out of inbox.
        snapshots.length = 0;
        resetWork();
        resetProgress();
        const directPage = await page(world, directTask.id);
        await world.call("conversations", "send", {
          conversationId: expectPresent(directPage.executionConversationId),
          text: "Please also verify reconnect behavior.",
        });
        await waitProgress;
        await until(
          () =>
            detail(world, directTask.id)?.status === "in_progress" &&
            openRowOf(world, directTask.id) === undefined,
          "resumed task with progress comment to stay out of inbox",
        );
        expect(openUnread(world)).toBe(0);
        expect(
          snapshots.some((snap) =>
            snap.some(
              (r) =>
                r.taskId === directTask.id &&
                !r.archived &&
                r.kind === "comment",
            ),
          ),
        ).toBe(false);

        // Reconnect a fresh WebSocket client while the task is running with progress comments:
        // hello snapshot and subscribed state must show 0 open inbox items and 0 unread.
        let freshState = initialWireState();
        let freshGreeted = (): void => undefined;
        const freshHello = new Promise<void>((resolve) => {
          freshGreeted = resolve;
        });
        const fresh = new Wire({
          open: (events) =>
            fromWebSocket(
              new WebSocket(
                `${world.host.url.replace("http://", "ws://")}/ws`,
              ) as unknown as WebSocketLike,
              events,
            ),
          store: {
            getState: () => freshState,
            setState: (
              update:
                | Partial<WireState>
                | ((current: WireState) => Partial<WireState>),
            ) => {
              freshState = {
                ...freshState,
                ...(typeof update === "function" ? update(freshState) : update),
              };
            },
          },
          observer: { hello: freshGreeted },
        });
        fresh.connect();
        try {
          await freshHello;
          const helloItems =
            (freshState.targets.inbox?.sections.items as
              | InboxItemView[]
              | undefined) ?? [];
          expect(helloItems.filter((r) => !r.archived)).toEqual([]);
        } finally {
          fresh.close();
        }

        // Complete resumed direct task and mark done so inbox is clean for draft-confirm check.
        releaseWork();
        await until(
          () => openRowOf(world, directTask.id)?.kind === "review",
          "second review after resumed run",
        );
        await world.call("tasks", "update", {
          taskId: directTask.id,
          status: "done",
        });
        await until(() => openItems(world).length === 0, "done task cleared");

        // 3. Confirming a draft -> starts -> posts progress comment -> draft archives, task never flashes.
        resetWork();
        resetProgress();
        snapshots.length = 0;
        const confirmed = await drafted(
          world,
          conversation.id,
          "Confirmed with progress",
          "todo",
        );
        await waitProgress;
        await page(world, confirmed.id);
        await until(
          () => (detail(world, confirmed.id)?.comments ?? 0) >= 1,
          "progress comment on confirmed draft task",
        );
        expect(openRowOf(world, confirmed.id)).toBeUndefined();
        expect(openItems(world)).toEqual([]);
        expect(openUnread(world)).toBe(0);
        expect(
          snapshots.some((snap) =>
            snap.some((r) => r.taskId === confirmed.id && !r.archived),
          ),
        ).toBe(false);

        releaseWork();
        await until(
          () => openRowOf(world, confirmed.id)?.kind === "review",
          "review row after confirmed draft finishes",
        );
      } finally {
        watcher.close();
      }
    } finally {
      releaseWork();
      await world.stop();
    }
  }, 45_000);

  it("keeps worker-to-worker messages and leader steers out of inbox without shadowing ask_user, preserves blocked finish_task reports, and cleans stale progress rows on restart", async () => {
    let blockedFinish = false;
    let askMode = false;
    let senderTargetNumber: number | null = null;
    let leaderSteerNumber: number | null = null;
    let releaseTarget = (): void => undefined;
    const targetHeld = new Promise<void>((resolve) => {
      releaseTarget = resolve;
    });
    let targetEntered = (): void => undefined;
    const waitTargetEntered = new Promise<void>((resolve) => {
      targetEntered = resolve;
    });

    const turn: Turn = async (scripted) => {
      const tools = await toolsOf(scripted);
      const names = await tools.names();
      if (!names.includes("finish_task")) {
        if (leaderSteerNumber !== null) {
          const targetRef = `#${leaderSteerNumber}`;
          leaderSteerNumber = null;
          const said = await tools.call("comment_task", {
            task: targetRef,
            body: "Keep the change minimal.",
            delivery: "steer",
          });
          scripted.say(said.text);
        }
        return;
      }
      if (blockedFinish) {
        blockedFinish = false;
        const said = await tools.call("finish_task", {
          status: "blocked",
          summary: "Blocked on external API token.",
        });
        scripted.say(said.text);
        return;
      }
      if (senderTargetNumber !== null) {
        const targetRef = `#${senderTargetNumber}`;
        senderTargetNumber = null;
        await tools.call("message_worker", {
          task: targetRef,
          body: "FYI: dependency contract is ready.",
          delivery: "steer",
        });
        scripted.say("Notified peer worker.");
        return;
      }
      if (askMode) {
        askMode = false;
        await tools.call("comment_task", {
          body: "Inspecting target repository.",
        });
        const asked = await tools.call("ask_user", {
          question: "Approve schema migration?",
          options: ["yes", "no"],
        });
        scripted.say(asked.text);
        return;
      }
      await tools.call("comment_task", { body: "Running target work." });
      targetEntered();
      scripted.say("Holding target run.");
      await Promise.race([
        targetHeld,
        new Promise<void>((resolve) => {
          scripted.signal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        }),
      ]);
      await tools.call("finish_task", { summary: "Target complete." });
    };

    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", turn, "Claude Code")),
    });
    try {
      const agent = await world.agent("Ada");
      const peer = await world.agent("Bo");
      const dir = join(world.dataDir, "repo");
      repository(dir);
      const { project } = await world.project(dir);
      await world.follow("inbox");

      // 1. Worker-to-worker message and Leader steer to a running task do not open an inbox row.
      const { globalLeader } = await world.call<
        ConversationResults["ensureGlobalLeader"]
      >("conversations", "ensureGlobalLeader", { agentId: peer.id });
      await world.follow(`conversations.${globalLeader.conversationId}`);
      const { tasks: targetBatch } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "Peer target task", assignee: agent.id }],
        },
      );
      const targetTask = expectPresent(targetBatch[0]);
      await waitTargetEntered;
      expect(openRowOf(world, targetTask.id)).toBeUndefined();

      leaderSteerNumber = targetTask.number;
      const { replies: leaderReplies } = await world.send({
        conversationId: globalLeader.conversationId,
        text: "Steer the target task",
      });
      await world.settled(
        globalLeader.conversationId,
        expectPresent(leaderReplies[0]).id,
        "done",
      );
      await page(world, targetTask.id);
      await until(
        () => (detail(world, targetTask.id)?.comments ?? 0) >= 2,
        "leader steer delivered to running target",
      );
      expect(openRowOf(world, targetTask.id)).toBeUndefined();
      expect(openUnread(world)).toBe(0);

      senderTargetNumber = targetTask.number;
      const { tasks: senderBatch } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "Peer sender task", assignee: peer.id }],
        },
      );
      const senderTask = expectPresent(senderBatch[0]);
      await page(world, senderTask.id);
      await until(
        () => detail(world, senderTask.id)?.runStatus === "completed",
        "peer sender task to finish messaging target",
      );
      await until(
        () => (detail(world, targetTask.id)?.comments ?? 0) >= 3,
        "peer message delivered to running target",
      );
      // Only the sender's settled reply is ready for review. Its message
      // to the running target doesn't create a second notification.
      await until(
        () => openRowOf(world, senderTask.id)?.kind === "review",
        "review for the sender's reply",
      );
      expect(openRowOf(world, targetTask.id)).toBeUndefined();
      expect(openUnread(world)).toBe(1);
      const senderReview = world.host.product.tasks.inbox.review(senderTask.id);
      expect(senderReview?.summary).toBe("Notified peer worker.");

      // 2. Worker-to-worker message to a task waiting on `ask_user` does NOT shadow the question.
      askMode = true;
      const { tasks: askBatch } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "Waiting on user task", assignee: agent.id }],
        },
      );
      const askTask = expectPresent(askBatch[0]);
      await until(
        () => openRowOf(world, askTask.id)?.kind === "question",
        "ask_user question in inbox",
      );
      const originalQuestionId = expectPresent(
        openRowOf(world, askTask.id),
      ).messageId;

      senderTargetNumber = askTask.number;
      const { tasks: sender2Batch } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "Peer sender 2", assignee: peer.id }],
        },
      );
      await page(world, expectPresent(sender2Batch[0]).id);
      await until(
        () =>
          detail(world, expectPresent(sender2Batch[0]).id)?.runStatus ===
          "completed",
        "second peer message sent",
      );
      await page(world, askTask.id);
      await until(
        () => (detail(world, askTask.id)?.comments ?? 0) >= 3,
        "peer message recorded on blocked task",
      );
      expect(openRowOf(world, askTask.id)).toMatchObject({
        kind: "question",
        messageId: originalQuestionId,
        unread: true,
      });

      // 3. `finish_task` with status "blocked" still notifies the user via its report comment.
      blockedFinish = true;
      const { tasks: blockedBatch } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "Blocked report task", assignee: agent.id }],
        },
      );
      const blockedTask = expectPresent(blockedBatch[0]);
      await until(
        () => openRowOf(world, blockedTask.id)?.kind === "comment",
        "blocked finish_task report in inbox",
      );
      expect(openRowOf(world, blockedTask.id)).toMatchObject({
        status: "blocked",
        detail: "Blocked on external API token.",
        unread: true,
      });

      // 4. Simulate a stale pre-upgrade progress-comment row on a running task, then restart:
      // Tasks.register re-syncs inbox and clears the stale progress row while preserving real items.
      releaseTarget();
      await until(
        () => openRowOf(world, targetTask.id)?.kind === "review",
        "target task finished",
      );
      await world.call("tasks", "update", {
        taskId: targetTask.id,
        status: "in_progress",
      });
      await until(
        () => openRowOf(world, targetTask.id) === undefined,
        "target review archived",
      );
      // Inject a stale open comment row as an older host build would have written for progress_note.
      world.host.product.tasks.inbox.note({
        id: targetTask.id,
        taskId: targetTask.id,
        kind: "comment",
        sourceId: "legacy-progress-row",
        title: targetTask.title,
        number: targetTask.number,
        detail: "Running target work.",
        status: "in_progress",
        actorAgentId: agent.id,
        conversationId: null,
        messageId: null,
        at: Date.now(),
      });
      await until(
        () => openRowOf(world, targetTask.id)?.kind === "comment",
        "injected stale comment row visible before restart",
      );

      const dataDir = world.dataDir;
      await world.halt();
      const again = await World.start({
        dataDir,
        runtimes: registryOf(runtimeOf("claude", turn, "Claude Code")),
        taskRuns: false,
      });
      try {
        await again.follow("inbox");
        await until(
          () => openRowOf(again, askTask.id)?.kind === "question",
          "inbox loaded after restart",
        );
        expect(openRowOf(again, targetTask.id)).toBeUndefined();
        expect(rowOf(again, targetTask.id)?.archived).toBe(true);
        expect(again.host.product.tasks.inbox.review(senderTask.id)).toEqual(
          senderReview,
        );
        expect(openRowOf(again, askTask.id)?.kind).toBe("question");
        expect(openRowOf(again, blockedTask.id)?.kind).toBe("comment");
      } finally {
        await again.halt();
      }
    } finally {
      releaseTarget();
      await world.stop();
    }
  }, 45_000);

  it("keeps archived-chat draft attribution intact and archives draft inbox rows when their archived chat is deleted", async () => {
    const turn: Turn = async (scripted) => {
      const tools = await toolsOf(scripted);
      const said = await tools.call("draft_task", {
        title: "Old archived draft",
        goal: "Verify archived and deleted chat draft behavior.",
        acceptance: "Draft stays open while archived and leaves when deleted.",
        status: "todo",
      });
      scripted.say(said.text);
    };
    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", turn, "Claude Code")),
      taskRuns: false,
    });
    try {
      const agent = await world.agent("Ada");
      const dir = join(world.dataDir, "repo");
      mkdirSync(dir, { recursive: true });
      const { project } = await world.project(dir);
      const conversation = await world.conversation(project.id, [agent.id]);
      await world.follow("inbox");

      const { replies } = await world.send({
        conversationId: conversation.id,
        text: "Draft an item",
      });
      await world.settled(
        conversation.id,
        expectPresent(replies[0]).id,
        "done",
      );
      await until(
        () => openItems(world).some((row) => row.kind === "draft"),
        "pending draft inbox row",
      );
      const draftRow = expectPresent(
        openItems(world).find((row) => row.kind === "draft"),
      );
      expect(draftRow.actorAgentId).toBe(agent.id);
      expect(draftRow.draft?.title).toBe("Old archived draft");

      // Archiving the chat keeps the conversation openable and preserves actorAgentId on the inbox row.
      await world.call("conversations", "update", {
        conversationId: conversation.id,
        archived: true,
      });
      await until(
        () =>
          openItems(world).find((row) => row.id === draftRow.id)?.draft ===
          undefined,
        "archived chat draft drops active NeedsYou payload",
      );
      const whileArchived = openItems(world).find(
        (row) => row.id === draftRow.id,
      );
      expect(whileArchived?.actorAgentId).toBe(agent.id);
      expect(whileArchived?.conversationId).toBe(conversation.id);

      // Soft-deleting the archived chat archives its orphaned draft inbox row immediately and across restarts.
      await world.call("conversations", "deleteArchived", {
        conversationIds: [conversation.id],
      });
      await until(
        () =>
          items(world).find((row) => row.id === draftRow.id)?.archived === true,
        "deleted chat draft archived in inbox",
      );
      expect(openItems(world)).toEqual([]);
      expect(world.host.product.tasks.overview()).not.toContain("draft");

      const dataDir = world.dataDir;
      await world.halt();
      const again = await World.start({
        dataDir,
        runtimes: registryOf(runtimeOf("claude", turn, "Claude Code")),
        taskRuns: false,
      });
      try {
        await again.follow("inbox");
        await until(
          () =>
            items(again).find((row) => row.id === draftRow.id)?.archived ===
            true,
          "deleted chat draft stays archived after restart",
        );
        expect(openItems(again)).toEqual([]);
      } finally {
        await again.halt();
      }
    } finally {
      await world.stop();
    }
  }, 30_000);
});

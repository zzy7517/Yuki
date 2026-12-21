/**
 * The inbox rows a client holds, against the tasks they open: current title, number and status
 * after changes that are not a new notification, including a run starting, a restart, and two
 * tasks at once.
 */
import type {
  BoardTaskDetail,
  InboxItemView,
  TaskDetailSections,
  TaskResults,
} from "@yuki/client-contracts";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { section, until } from "./client";
import { World, registryOf, runtimeOf, type Turn } from "./world";

const items = (world: World): InboxItemView[] =>
  section<InboxItemView[]>(world.client, "inbox", "items") ?? [];

const rowOf = (world: World, taskId: string): InboxItemView | undefined =>
  items(world).find((row) => row.taskId === taskId);

const detail = (world: World, id: string): BoardTaskDetail | undefined =>
  section<TaskDetailSections["task"]>(world.client, `tasks.${id}`, "task");

async function page(world: World, id: string): Promise<BoardTaskDetail> {
  world.client.wire.subscribe(`tasks.${id}`);
  await until(() => detail(world, id) !== undefined, `the page of ${id}`);
  return detail(world, id)!;
}

async function toolsOf(turn: ScriptedTurn) {
  const server = turn.options.mcpServers?.[0];
  if (server === undefined) throw new Error("the host's tools were not served");
  if (!("url" in server))
    throw new Error("the host's tools were not served over http");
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
    if (reply.error !== undefined) throw new Error(reply.error.message);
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
  if (typeof data !== "object" || data === null || !("title" in data))
    return undefined;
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
  await world.settled(conversationId, replies[0]!.id, "done");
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
      messageId: draft!.id,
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
        ids: [created!.id],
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
        at: read!.at,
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

  it("shows a started run, a later review, a continued run, and a failure", async () => {
    let releaseHold = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let phase: "hold" | "finish" | "fail" = "hold";
    const turn: Turn = async (scripted) => {
      const tools = await toolsOf(scripted);
      if ((await tools.names()).includes("finish_task")) {
        if (phase === "fail") throw new Error("the model could not be reached");
        scripted.say("Working.");
        if (phase === "hold") {
          await Promise.race([
            held,
            new Promise<void>((resolve) =>
              scripted.signal.addEventListener("abort", () => resolve(), {
                once: true,
              }),
            ),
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
      await until(
        () =>
          rowOf(world, made.id)?.status === "in_progress" &&
          rowOf(world, made.id)?.kind === "created",
        "the inbox row to show the run without a new event",
      );
      expect(rowOf(world, made.id)).toMatchObject({
        taskId: made.id,
        number: made.number,
        title: "Run then review",
      });

      phase = "finish";
      releaseHold();
      await until(
        () => rowOf(world, made.id)?.kind === "review",
        "the review row",
      );
      expect(rowOf(world, made.id)).toMatchObject({
        status: "in_review",
        taskId: made.id,
      });
      await world.call("inbox", "markRead", {
        ids: [made.id],
        unread: false,
      });
      await world.call("tasks", "update", {
        taskId: made.id,
        status: "in_progress",
      });
      await until(
        () =>
          rowOf(world, made.id)?.status === "in_progress" &&
          rowOf(world, made.id)?.kind === "review",
        "the continued task to stay the review event",
      );
      expect(rowOf(world, made.id)?.unread).toBe(false);

      phase = "fail";
      await world.call("tasks", "rerun", { taskId: made.id });
      await until(
        () => rowOf(world, made.id)?.kind === "failed",
        "the failed run's row",
      );
      const failedPage = await page(world, made.id);
      expect(rowOf(world, made.id)).toMatchObject({
        taskId: failedPage.id,
        number: failedPage.number,
        title: failedPage.title,
        status: failedPage.status,
        kind: "failed",
      });
    } finally {
      releaseHold();
      await world.stop();
    }
  }, 40_000);
});

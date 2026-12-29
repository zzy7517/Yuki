import type { BoardTaskView } from "@yuki/client-contracts";
import { expect, open, test } from "nsh/test";
import { expectPresent } from "../../../test/expect-present";
import {
  classifyLeaderTask,
  partitionLeaderTasks,
} from "../src/pages/chat/leader-tasks-model";
import { localDay, overviewOf } from "../src/pages/tasks/overview-model";

const fixture = "./fixtures/task-swarm-surfaces.tsx";
const cardsFixture = "./fixtures/task-swarm-surfaces-cards.tsx";

async function openFixture(options: {
  scenario: "needs-you" | "leader-and-overview";
  layout?: "desktop" | "tablet" | "phone";
  width?: number;
  height?: number;
}) {
  const app = await open(fixture, {
    platform: "linux",
    width: options.width ?? 1280,
    height: options.height ?? 900,
    locale: "en-US",
    clock: {},
    storage: {
      scenario: options.scenario,
      layout: options.layout ?? "desktop",
    },
  });
  await expectPresent(app.clock).runFor(100);
  return app;
}

async function openCardsFixture() {
  const app = await open(cardsFixture, {
    platform: "linux",
    width: 1280,
    height: 900,
    locale: "en-US",
    clock: {},
  });
  await expectPresent(app.clock).runFor(100);
  return app;
}

test("classifyLeaderTask, partitionLeaderTasks, and overviewOf keep idle-Coordinator active-worker Swarm tasks in running", () => {
  const now = 1_770_000_000_000;
  const swarmIdleCoord: BoardTaskView = {
    id: "t-swarm",
    number: 12,
    title: "Auth overhaul",
    status: "in_progress",
    createdBy: { kind: "agent", agentId: "ada" },
    assigneeAgentId: "ada",
    originConversationId: "conv-leader",
    conversationId: "conv-leader",
    projectId: "p-site",
    executionMode: "swarm",
    runId: null,
    runStatus: null,
    comments: 0,
    createdAt: now - 10_000,
    updatedAt: now - 1000,
  };
  const singleIdle: BoardTaskView = {
    ...swarmIdleCoord,
    id: "t-single",
    number: 13,
    title: "Fix CSS",
    executionMode: "single",
    runStatus: "completed",
  };
  const emptyQuestions = {
    taskIds: new Set<string>(),
    sessionIds: new Set<string>(),
  };
  const activeSwarms = new Set(["t-swarm"]);

  // Without activeSwarmTaskIds, an idle-Coordinator Swarm task falls into queued/paused.
  expect(classifyLeaderTask(swarmIdleCoord, emptyQuestions).group).toBe(
    "queued",
  );
  // With activeSwarmTaskIds, it classifies into running while single idle stays queued.
  expect(
    classifyLeaderTask(swarmIdleCoord, emptyQuestions, false, activeSwarms)
      .group,
  ).toBe("running");
  expect(
    classifyLeaderTask(singleIdle, emptyQuestions, false, activeSwarms).group,
  ).toBe("queued");

  const parts = partitionLeaderTasks({
    tasks: [swarmIdleCoord, singleIdle],
    archived: [],
    conversationId: "conv-leader",
    inboxItems: [],
    pendingInteractions: [],
    activeSwarmTaskIds: activeSwarms,
  });
  expect(parts.running.map((entry) => entry.task.id)).toEqual(["t-swarm"]);
  expect(parts.queued.map((entry) => entry.task.id)).toEqual(["t-single"]);

  const overview = overviewOf(
    [swarmIdleCoord, singleIdle],
    [],
    emptyQuestions,
    localDay(now),
    activeSwarms,
  );
  expect(overview.counts.running).toBe(1);
  expect(overview.counts.queued).toBe(1);
  expect(
    overview
      .results("running", "", new Map([["p-site", "site"]]))
      .map((entry) => entry.task.id),
  ).toEqual(["t-swarm"]);
});

test("NeedsYou renders kind:swarm hero/drawer board CTA, Swarm draft badge, and routes worker decision to onConversation", async () => {
  const app = await openFixture({ scenario: "needs-you" });

  // 1. Spotlight hero defaults to newest action (`kind: "swarm"`) with board CTA.
  await app.waitFor("id:needs-hero-swarm-board");
  await app.press("id:needs-hero-swarm-board");
  expect(app.shows("text:focus:sw-active:t-swarm:board")).toBe(true);
  expect(app.shows("text:task:t-swarm")).toBe(true);

  // Opening the `kind: "swarm"` drawer shows the Swarm badge and board CTA.
  await app.press("id:needs-hero-body");
  await app.waitFor("id:needs-drawer-swarm-badge");
  await app.waitFor("id:needs-drawer-swarm-board");
  await app.press("id:needs-drawer-swarm-board");
  expect(app.shows("text:focus:sw-active:t-swarm:board")).toBe(true);
  expect(app.shows("text:task:t-swarm")).toBe(true);

  // 2. Step to the Swarm `kind: "draft"` item: shows Swarm badge in hero card AND drawer.
  await app.press("id:needs-hero-next");
  await app.waitFor("id:needs-draft-swarm-badge");
  await app.press("id:needs-hero-body");
  await app.waitFor("id:needs-drawer-body");
  expect(app.count("id:needs-draft-swarm-badge")).toBeGreaterThanOrEqual(1);
  await app.press("label:Close");

  // 3. Step to the Swarm worker `kind: "decision"` item and open source -> routes to onConversation(conv-api).
  await app.press("id:needs-hero-next");
  await app.waitFor("id:needs-hero-answer");
  await app.press("id:needs-hero-answer");
  await app.waitFor("id:needs-drawer-source");
  await app.press("id:needs-drawer-source");
  expect(app.shows("text:conv:conv-api")).toBe(true);

  app.dispose();
});

test("ConversationPanel LeaderTasks and TaskWorkspaceOverview classify active Swarm task as running and Full Stop calls tasks.stop with null runId", async () => {
  const app = await openFixture({ scenario: "leader-and-overview" });
  await app.waitFor("id:leader-tasks-group-running");
  await app.waitFor("id:overview-row-t-swarm");

  // Swarm task with idle Coordinator + working worker stays in Running with Swarm mark; single idle stays queued.
  expect(app.shows("id:leader-task-swarm-t-swarm")).toBe(true);
  expect(app.shows("id:leader-task-swarm-t-single")).toBe(false);
  expect(app.shows("id:leader-tasks-group-queued")).toBe(true);

  // Hovering the Swarm task row reveals "Stop swarm" micro-action even with runId: null and calls tasks.stop.
  await app.hover("id:leader-task-row-t-swarm");
  await app.waitFor("id:leader-task-action-t-swarm");
  expect(app.texts("id:leader-task-action-t-swarm")[0]).toBe("Stop swarm");
  await app.press("id:leader-task-action-t-swarm");
  await app.waitFor("text:calls:tasks.stop:t-swarm");

  // TaskWorkspaceOverview renders Swarm badge on Swarm row only and counts it under Running (1).
  expect(app.shows("id:overview-swarm-mark-t-swarm")).toBe(true);
  expect(app.shows("id:overview-swarm-mark-t-single")).toBe(false);
  expect(app.texts("id:overview-running").join(" ")).toContain("1");

  app.dispose();
});

test("Draft cards, TaskDraftDetail, TaskSummary, Task lists, and NewTask parent picker reflect Swarm mode", async () => {
  const app = await openCardsFixture();
  await app.waitFor("id:draft-swarm-badge");

  // 1. MessageDraft badge appears ONLY on the Swarm draft (1 of 2 drafts).
  expect(app.count("id:draft-swarm-badge")).toBe(1);

  // 2. TaskSummary & all 3 task list layouts render TaskSwarmMark on Swarm task only.
  expect(app.shows("id:task-card-swarm-t-swarm")).toBe(true);
  expect(app.shows("id:task-card-swarm-t-single")).toBe(false);
  expect(app.shows("id:table-task-swarm-mark-t-swarm")).toBe(true);
  expect(app.shows("id:table-task-swarm-mark-t-single")).toBe(false);
  expect(app.shows("id:tablet-task-swarm-mark-t-swarm")).toBe(true);
  expect(app.shows("id:tablet-task-swarm-mark-t-single")).toBe(false);
  expect(app.shows("id:phone-task-swarm-mark-t-swarm")).toBe(true);
  expect(app.shows("id:phone-task-swarm-mark-t-single")).toBe(false);

  // 3. TaskDraftDetail displays Execution mode: Swarm ONLY for Swarm drafts.
  await app.press("label:Open swarm draft detail");
  await app.waitFor("text:Execution mode");
  expect(app.shows("text:Execution mode")).toBe(true);
  await app.press("label:Cancel");

  await app.press("label:Open single draft detail");
  await app.waitFor("text:Confirm task draft");
  expect(app.shows("text:Execution mode")).toBe(false);
  await app.press("label:Cancel");

  // 4. NewTask excludes Swarm tasks from Belongs to (parent picker) while keeping them in Waits for (dependencies).
  await app.press("label:Open new task");
  await app.waitFor("label:Belongs to");

  await app.press("label:Belongs to");
  await app.waitFor("label:#13 Fix CSS");
  expect(app.shows("label:#12 Auth overhaul")).toBe(false);
  await app.press("label:None");

  await app.press("label:Waits for");
  await app.waitFor("label:#12 Auth overhaul");
  expect(app.shows("label:#12 Auth overhaul")).toBe(true);

  app.dispose();
});

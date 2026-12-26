import { expect, it, vi } from "vitest";
import type { GlobalLeaderView, TaskResults } from "@yuki/client-contracts";
import { World, registryOf, runtimeOf, until } from "./world";
import { toolsOf } from "./tools";

it("recovers a pending question and report once after shutdown and an inbox write failure", async () => {
  const receipts: string[] = [];
  const prompts: string[] = [];
  const runtimes = registryOf(
    runtimeOf("claude", async (turn) => {
      const tools = await toolsOf(turn);
      const names = await tools?.names();
      if (!tools || names?.includes("finish_task") !== true) {
        prompts.push(turn.input);
        turn.say("Noted");
        return;
      }
      const question = await tools.call("ask_leader", {
        question: "Can we ship now?",
      });
      const report = await tools.call("report_to_leader", {
        body: "Tests ready",
      });
      receipts.push(question.text, report.text);
      turn.say("Done");
    }),
  );
  let world = await World.start({
    runtimes,
    leaderReportBatch: { batchWindowMs: 60_000 },
  });
  try {
    const { project } = await world.project();
    const leader = await world.agent("Leader");
    const worker = await world.agent("Worker");
    const { globalLeader } = await world.call<{
      globalLeader: GlobalLeaderView;
    }>("conversations", "ensureGlobalLeader", { agentId: leader.id });
    const { tasks } = await world.call<TaskResults["create"]>(
      "tasks",
      "create",
      {
        projectId: project.id,
        tasks: [{ title: "Ship it", assignee: worker.id }],
      },
    );
    const taskId = tasks[0]?.id;
    if (taskId === undefined) {
      throw new Error("Missing task");
    }
    await until(
      () =>
        world.host.product.tasks.board.detail(taskId)?.runs[0]?.status ===
        "completed",
      "worker to finish",
    );
    expect(receipts).toHaveLength(2);
    expect(prompts).toEqual([]);
    const dataDir = world.dataDir;
    const restart = async () => {
      await world.halt();
      world = await World.start({
        runtimes,
        dataDir,
        leaderReportBatch: { batchWindowMs: 25 },
      });
    };
    const messages = () =>
      world.host.store.all(
        "SELECT text FROM message WHERE conversation_id=? AND text LIKE '%Can we ship now?%'",
        globalLeader.conversationId,
      );
    world.host.store.db.exec(`
      CREATE TRIGGER reject_first_report BEFORE INSERT ON inbox_item
      WHEN NEW.id LIKE 'report:%'
      BEGIN SELECT RAISE(ABORT,'test inbox unavailable'); END;
    `);
    await restart();
    await until(
      () => world.logs.some((s) => s.includes("test inbox unavailable")),
      "first delivery attempt",
    );
    expect(messages()).toHaveLength(0);
    expect(prompts).toHaveLength(0);
    // An event that can no longer be claimed must roll the whole batch back too.
    world.host.store.db.exec(`
      DROP TRIGGER reject_first_report;
      CREATE TRIGGER refuse_claim BEFORE DELETE ON leader_outbox
      WHEN OLD.seq=(SELECT MAX(seq) FROM leader_outbox)
      BEGIN SELECT RAISE(IGNORE); END;
    `);
    await until(
      () => world.logs.some((s) => s.includes("already consumed")),
      "event claim conflict",
    );
    expect(messages()).toHaveLength(0);
    expect(world.host.store.value("SELECT COUNT(*) FROM leader_outbox")).toBe(
      2,
    );
    world.host.store.db.exec("DROP TRIGGER refuse_claim");
    await until(() => prompts.length === 1, "retried Leader prompt");
    expect(prompts[0]).toContain("Can we ship now?");
    expect(prompts[0]).toContain("Tests ready");
    expect(receipts.every((text) => text.includes("queued"))).toBe(true);
    await until(
      () => world.host.product.engine.timeline.active().length === 0,
      "Leader finished",
    );
    await restart();
    expect(messages()).toHaveLength(1);
    expect(world.host.store.value("SELECT COUNT(*) FROM leader_outbox")).toBe(
      0,
    );
    expect(
      world.host.store.value(
        "SELECT COUNT(*) FROM inbox_item WHERE id LIKE 'report:%'",
      ),
    ).toBe(1);
  } finally {
    await world.stop();
  }
});

it("restores a busy Leader's batch, then preserves the rate limit across another restart", async () => {
  const prompts: string[] = [];
  let index = 0;
  const runtimes = registryOf(
    runtimeOf("claude", async (turn) => {
      const tools = await toolsOf(turn);
      const names = await tools?.names();
      if (tools && names?.includes("finish_task") === true) {
        await tools.call("report_to_leader", { body: `Result ${++index}` });
      } else {
        prompts.push(turn.input);
      }
      turn.say("Done");
    }),
  );
  const options = {
    runtimes,
    leaderReportBatch: {
      batchWindowMs: 25,
      rateLimitMax: 1,
      rateLimitWindowMs: 60_000,
    },
  };
  let world = await World.start(options);
  try {
    const { project } = await world.project();
    const leader = await world.agent("Leader");
    const worker = await world.agent("Worker");
    await world.call("conversations", "ensureGlobalLeader", {
      agentId: leader.id,
    });
    const run = async (title: string) => {
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title, assignee: worker.id }],
        },
      );
      const id = tasks[0]?.id;
      if (id === undefined) {
        throw new Error("Missing task");
      }
      await until(
        () =>
          world.host.product.tasks.board.detail(id)?.runs[0]?.status ===
          "completed",
        "Worker completed",
      );
    };
    const restart = async () => {
      const dataDir = world.dataDir;
      await world.halt();
      world = await World.start({ ...options, dataDir });
    };
    const pending = () =>
      world.host.store.value("SELECT COUNT(*) FROM leader_outbox");
    const busy = vi
      .spyOn(world.host.product.engine, "isLaneBusy")
      .mockReturnValue(true);
    await run("First delivery");
    await until(() => busy.mock.calls.length > 0, "batch held for busy leader");
    expect(pending()).toBe(1);
    expect(prompts).toHaveLength(0);
    await restart();
    await until(
      () =>
        prompts.length === 1 &&
        world.host.product.engine.timeline.active().length === 0,
      "Leader received first report",
    );
    expect(prompts[0]).toContain("Result 1");
    expect(pending()).toBe(0);
    await run("Second delivery");
    await restart();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 100);
    });
    expect(prompts).toHaveLength(1);
    expect(pending()).toBe(1);
    // Advance the persisted window without a real minute of sleep.
    world.host.store.run("UPDATE leader_delivery SET at=0");
    await restart();
    await until(() => prompts.length === 2, "Leader received second report");
    expect(prompts[1]).toContain("Result 2");
    expect(pending()).toBe(0);
  } finally {
    await world.stop();
  }
}, 30_000);

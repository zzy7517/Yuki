import { expectPresent } from "../../../test/expect-present";
import type { ScriptedTurn } from "./fixtures/oar-free-testing";
import type { BoardTaskDetail, TaskResults } from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { toolsOf } from "./tools";
import { registryOf, runtimeOf, section, until, World } from "./world";

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "README.md"), "# repo\n");
  for (const args of [
    ["init", "--quiet", "-b", "main"],
    ["add", "."],
    ["commit", "--quiet", "-m", "Initial"],
  ]) {
    execFileSync(
      "git",
      [
        "-C",
        dir,
        "-c",
        "user.name=Tests",
        "-c",
        "user.email=tests@example.invalid",
        ...args,
      ],
      { encoding: "utf8" },
    );
  }
}

const askLeader = async (w: World, doorId: string, text: string) => {
  const sent = await w.send({ conversationId: doorId, text });
  const reply = expectPresent(sent.replies.at(-1));
  await w.settled(doorId, reply.id, "done");
  return w.timeline(doorId).find((row) => row.id === reply.id)?.text ?? "";
};

describe("LeaderFactsDelta integration with Global Leader turns", () => {
  let world: World | undefined = undefined;
  afterEach(async () => {
    await world?.stop();
    world = undefined;
  });

  it("injects bounded delta after user chats directly with a Worker, avoids proactive wakeups, and persists cursors across restart", async () => {
    const leaderInputs: string[] = [];
    const turn = async (said: ScriptedTurn) => {
      const tools = await toolsOf(said);
      const names = tools ? await tools.names() : [];
      if (names.includes("finish_task")) {
        if (said.input.includes("DIRECT_USER_INSTRUCTION")) {
          await expectPresent(tools).call("finish_task", {
            summary: "Applied exponential backoff per direct user guidance.",
            status: "in_review",
          });
          said.say("Applied exponential backoff per direct user guidance.");
          return;
        }
        if (said.input.includes("BLOCKED_FOLLOWUP")) {
          await expectPresent(tools).call("finish_task", {
            summary: "Blocked waiting for production API key.",
            status: "blocked",
          });
          said.say("Blocked waiting for production API key.");
          return;
        }
        said.say("Initial work in progress.");
        return;
      }

      leaderInputs.push(said.input);
      const last = said.input.trimEnd().split("\n").at(-1) ?? "";
      if (last === "RAW") {
        said.say(said.input);
        return;
      }
      said.say(`Leader ack: ${last}`);
    };

    world = await World.start({
      runtimes: registryOf(runtimeOf("claude", turn)),
    });
    const repoDir = join(world.dataDir, "repo-delta");
    initGitRepo(repoDir);
    const { project } = await world.project(repoDir);
    const leader = await world.agent("Leader", "claude");
    const worker = await world.agent("Worker", "claude");
    const opened = await world.call<{
      globalLeader: { conversationId: string; agentId: string };
    }>("conversations", "ensureGlobalLeader", { agentId: leader.id });
    const doorId = opened.globalLeader.conversationId;
    await world.follow(`conversations.${doorId}`);

    // The first ordinary reply puts the task in review without finish_task.
    const created = await world.call<TaskResults["create"]>("tasks", "create", {
      projectId: project.id,
      tasks: [
        {
          title: "Retry middleware",
          description: "Start investigating retries",
          assignee: worker.id,
        },
      ],
    });
    const taskId = expectPresent(created.tasks[0]).id;
    const taskNumber = expectPresent(created.tasks[0]).number;
    await world.follow(`tasks.${taskId}`);
    // Consecutive replies can leave the same task status. Wait for the specific run.
    const waitForRun = async (
      host: World,
      runNumber: number,
    ): Promise<void> => {
      await until(
        () =>
          section<BoardTaskDetail>(host.client, `tasks.${taskId}`, "task")
            ?.runs[runNumber - 1]?.status === "completed",
        `worker run ${runNumber} completed`,
      );
    };
    await waitForRun(world, 1);

    // Leader Turn 1: surfaces the initial Worker reply and commits the cursor.
    const turn1 = await askLeader(world, doorId, "RAW");
    expect(turn1).toContain("[projects — you are the global Leader");
    expect(turn1).toContain("<project_facts_delta>");
    expect(turn1).toContain('status="in_review"');
    expect(turn1).toContain("worker_reply: Initial work in progress.");

    // Leader Turn 1b (no new changes yet): delta is empty!
    const turn1b = await askLeader(world, doorId, "RAW");
    expect(turn1b).not.toContain("<project_facts_delta>");
    const leaderTurnsBeforeDirect = leaderInputs.length;

    // User directly opens the Worker's execution chat and gives a new instruction!
    const execChatId = expectPresent(
      expectPresent(
        section<BoardTaskDetail | undefined>(
          world.client,
          `tasks.${taskId}`,
          "task",
        ),
      ).executionConversationId,
    );
    await world.send({
      conversationId: execChatId,
      text: "DIRECT_USER_INSTRUCTION: Use exponential backoff instead of fixed delay",
    });
    await waitForRun(world, 2);

    // Leader was NOT proactively woken up by the user chatting directly with the Worker.
    expect(leaderInputs.length).toBe(leaderTurnsBeforeDirect);

    // Leader Turn 2 (user sends new message): receives `<project_facts_delta>` with the direct instruction & report!
    const turn2 = await askLeader(world, doorId, "RAW");
    expect(turn2).toContain("<project_facts_delta>");
    expect(turn2).toContain(`task="#${taskNumber}"`);
    expect(turn2).toContain('status="in_review"');
    expect(turn2).not.toContain("prev_status=");
    expect(turn2).toContain(
      "direct_user: DIRECT_USER_INSTRUCTION: Use exponential backoff instead of fixed delay",
    );
    expect(turn2).toContain(
      "worker_reply: Applied exponential backoff per direct user guidance.",
    );

    // Leader Turn 3 (no changes): delta is empty — nothing repeated.
    const turn3 = await askLeader(world, doorId, "RAW");
    expect(turn3).not.toContain("<project_facts_delta>");

    // Restart host: cursor persists in SQLite so Turn 4 still does NOT repeat old updates.
    const dataDir = world.dataDir;
    await world.halt();
    world = await World.start({
      dataDir,
      runtimes: registryOf(runtimeOf("claude", turn)),
    });
    await world.follow(`conversations.${doorId}`);
    await world.follow(`tasks.${taskId}`);
    const turn4 = await askLeader(world, doorId, "RAW");
    expect(turn4).not.toContain("<project_facts_delta>");

    // Another direct update moves task to blocked -> Turn 5 surfaces the new blocked delta!
    await world.call("tasks", "update", { taskId, status: "in_progress" });
    await world.send({
      conversationId: execChatId,
      text: "BLOCKED_FOLLOWUP: Please deploy to staging",
    });
    await waitForRun(world, 3);
    const turn5 = await askLeader(world, doorId, "RAW");
    expect(turn5).toContain("<project_facts_delta>");
    expect(turn5).toContain('status="blocked"');
    expect(turn5).toContain('prev_status="in_review"');
    expect(turn5).toContain("Blocked waiting for production API key.");
  }, 30_000);
});

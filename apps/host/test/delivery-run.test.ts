import {
  taskMessageMeta,
  type HistoryResult,
  type TaskResults,
  type WorkspaceDeliveryView,
} from "@yuki/client-contracts";
import {
  workspacePullRequestDetails,
  type WorkspacePullRequestDetailsReply,
} from "@yuki/reposcan/workspace-ops";
import { devNull } from "node:os";
import { join } from "node:path";
import { afterEach, assert, expect, it, onTestFinished, vi } from "vitest";
import { repository } from "./sshyard";
import {
  refused,
  registryOf,
  runtimeOf,
  until,
  World,
  type Turn,
} from "./world";

vi.mock(import("@yuki/reposcan/workspace-ops"), async (original) => ({
  ...(await original()),
  workspacePullRequestDetails: vi.fn(),
}));

afterEach(() => {
  vi.mocked(workspacePullRequestDetails).mockReset();
  vi.unstubAllEnvs();
});

async function requestDelivery(
  onDelivery?: Turn,
  action: "create" | "draft" | "push" | "start" = "draft",
) {
  vi.stubEnv("GIT_CONFIG_GLOBAL", devNull);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  const inputs: string[] = [];
  const worker = runtimeOf("claude", async (turn) => {
    inputs.push(turn.input);
    if (turn.input.includes("Yuki PR delivery")) {
      await onDelivery?.(turn);
    }
    turn.say("Ready.");
  });
  const world = await World.start({ runtimes: registryOf(worker) });
  const check = Promise.withResolvers<WorkspacePullRequestDetailsReply>();
  onTestFinished(async () => {
    check.resolve({ details: null, error: "unavailable" });
    await world.stop();
  });
  const repo = join(world.dataDir, "repo");
  repository(repo);
  const agent = await world.agent("Ada");
  const { project } = await world.project(repo);
  const chat = await world.conversation(project.id, [agent.id]);
  const {
    tasks: [task],
  } = await world.call<TaskResults["create"]>("tasks", "create", {
    conversationId: chat.id,
    tasks: [{ assignee: agent.id, title: "Update the readme" }],
  });
  assert.isDefined(task);
  const taskId = task.id;
  const detail = () => world.host.product.tasks.board.detail(taskId);
  await until(
    () => detail()?.runs[0]?.status === "completed",
    "the first Worker reply",
  );
  const branch = detail()?.workspace.branch;
  assert.isString(branch);
  const conversationId = detail()?.executionConversationId;
  assert.isDefined(conversationId);
  await world.follow(`conversations.${conversationId}`);
  const green = action === "start";
  const headSha = "a".repeat(40);
  const evidence: WorkspacePullRequestDetailsReply = {
    details: green
      ? {
          state: "open",
          number: 7,
          url: "https://github.com/example/repo/pull/7",
          headSha,
          baseBranch: "main",
          mergeState: "mergeable",
          checks: [{ name: "CI", state: "passed" }],
        }
      : null,
    delivery: {
      defaultBranch: "main",
      repo: "example/repo",
      remoteName: "origin",
      headSha,
      remoteSha: green ? headSha : null,
      worktree: green ? "clean" : "dirty",
      ciPassed: green,
      mergeReady: false,
      ciFailed: false,
    },
  };
  // Read and confirm normally, then hold the runner's final machine check.
  const review = vi
    .mocked(workspacePullRequestDetails)
    .mockResolvedValueOnce(evidence)
    .mockResolvedValueOnce(evidence)
    .mockReturnValue(check.promise);
  const target = { taskId, branch };
  const view = await world.call<WorkspaceDeliveryView>(
    "taskWorkspace",
    "delivery",
    target,
  );
  expect(view.actions).toContain(action);
  const submit = async () =>
    world.call<WorkspaceDeliveryView>("taskWorkspace", "requestDelivery", {
      ...target,
      action,
      token: view.token,
    });
  const started = await submit();

  await until(() => review.mock.calls.length >= 3, "the final preflight");
  const proceed = (result: WorkspacePullRequestDetailsReply = evidence) => {
    check.resolve(result);
  };
  const pause = async () => {
    await world.call("taskWorkspace", "requestDelivery", {
      ...target,
      action: "pause",
      token: started.token,
    });
  };
  return {
    world,
    taskId,
    detail,
    inputs,
    proceed,
    pause,
    submit,
    conversationId,
    source: chat.id,
  };
}

it.each(["create", "draft", "push"] as const)(
  "shows the Create PR request before the worker reply in task chat history (%s)",
  async (action) => {
    const { world, detail, inputs, proceed, source, submit, conversationId } =
      await requestDelivery(undefined, action);
    const history = async () => {
      const { messages } = await world.call<HistoryResult>(
        "conversations",
        "history",
        {
          conversationId,
        },
      );
      return messages;
    };
    // The last check is still waiting. The accepted request must already be visible.
    const queued = await history();
    const request = queued.at(-1);
    assert.isDefined(request);
    const branch = detail()?.workspace.branch;
    expect(request).toMatchObject({
      id: detail()?.runs[1]?.id,
      author: "system",
      kind: "system",
      data: {
        event: "pr_delivery",
        step: action,
        automatic: false,
        dirty: true,
        target: `example/repo · ${branch}${action === "push" ? "" : " → main"}`,
      },
    });
    expect(request.text).toContain(action === "push" ? "push" : "PR");
    await until(
      () => world.timeline(conversationId).at(-1)?.id === request.id,
      "the already open chat to show the request before the worker starts",
    );
    await refused(submit(), "stale_delivery");
    expect(JSON.stringify(request)).not.toContain(world.dataDir);
    expect(JSON.stringify(request)).not.toContain("Yuki PR delivery");
    expect(
      world.host.product.engine.timeline
        .after(source, 0)
        .some((row) => row.data.event === "pr_delivery"),
    ).toBe(false);
    proceed();
    await until(
      () => detail()?.runs[1]?.status === "completed",
      "the PR reply",
    );
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toContain("Yuki PR delivery");
    const messages = await history();
    expect(messages.filter((row) => row.data.event === "pr_delivery")).toEqual([
      request,
    ]);
    expect(messages.at(-1)).toMatchObject({
      text: "Ready.",
      replyToId: request.id,
    });
    expect(messages.at(-2)?.id).toBe(request.id);
  },
);

it("sends the CI result to the same agent through the task queue without a merge request", async () => {
  const { world, taskId, detail, inputs, proceed } = await requestDelivery(
    undefined,
    "start",
  );
  // Switching the saved links during preflight cannot switch the authorized PR.
  const current = { taskId, url: "https://github.com/example/repo/pull/7" };
  const other = "https://github.com/other/repo/pull/7";
  await world.call("tasks", "linkPullRequest", current);
  await world.call("tasks", "linkPullRequest", { taskId, url: other });
  await world.call("tasks", "linkPullRequest", { ...current, remove: true });
  expect(detail()?.pullRequestLinks).toEqual([other]);
  proceed();
  await until(
    () => detail()?.runs[1]?.status === "completed",
    "the CI notification",
  );
  const runs = detail()?.runs;
  expect(runs?.[1]?.sessionId).toBe(runs?.[0]?.sessionId);
  const notification = world.host.product.engine.timeline.get(
    runs?.[1]?.id ?? "",
  );
  expect(notification?.data).toMatchObject({
    event: "pr_delivery",
    step: "notify",
    automatic: true,
    target: `example/repo#7 · ${detail()?.workspace.branch}`,
  });
  expect(inputs[1]).toContain("CI passed");
  expect(inputs[1]).toContain("https://github.com/example/repo/pull/7");
  expect(inputs[1]).not.toContain(other);
  expect(inputs).toHaveLength(2);
  expect(inputs[1]).not.toContain("gh pr merge");
});

it("runs delivery in the original session and saves queued messages and live steers for a separate turn", async () => {
  const finish = Promise.withResolvers<void>();
  const steered: string[] = [];
  const { world, taskId, detail, inputs, proceed } = await requestDelivery(
    async (turn) => {
      await finish.promise;
      steered.push(...turn.steered);
    },
  );
  const text = "Explain the edits.";
  const followUp = "Check the spelling too.";
  const boardComment = "Include test results.";
  try {
    await world.sendTask(taskId, { text, mode: "queue" });
    proceed();
    await until(
      () => inputs.length >= 2,
      "the Worker to receive the PR request",
    );
    await world.host.product.tasks.board.postMessage(taskId, boardComment, {
      kind: "user",
      agentId: null,
    });
    const sent = await world.sendTask(taskId, { text: followUp });
    expect(sent.joined).toEqual([]);
  } finally {
    finish.resolve();
  }
  await until(
    () => detail()?.runs[2]?.status === "completed",
    "a separate reply",
  );
  const runs = detail()?.runs;
  expect(runs?.[1]?.status).toBe("completed");
  expect(runs?.[1]?.sessionId).toBe(runs?.[0]?.sessionId);
  expect(inputs).toHaveLength(3);
  expect(inputs[1]).toContain("Yuki PR delivery");
  expect(inputs[1]).toContain("draft GitHub PR");
  expect(inputs[1]).toContain("link_pull_request");
  expect(inputs[1]).not.toContain(text);
  expect(steered).toEqual([]);
  expect(inputs[2]).toContain(text);
  expect(inputs[2]).toContain(followUp);
  expect(inputs[2]).toContain(boardComment);
  expect(inputs[2]).not.toContain("Yuki PR delivery");
});

it.each(["pause", "switch branches"])(
  "preserves the queued user input and drops the PR request on %s",
  async (action) => {
    const { world, taskId, detail, inputs, proceed, pause } =
      await requestDelivery();
    const text = "Explain the edits.";
    await world.sendTask(taskId, { text, mode: "queue" });
    if (action === "pause") {
      await pause();
      proceed();
    } else {
      proceed({ details: null, error: "branch_changed" });
    }
    await until(
      () => detail()?.runs[2]?.status === "completed",
      "the queued reply",
    );
    const interrupted = detail()?.runs[1];
    assert.isDefined(interrupted);
    expect(interrupted.status).toBe("interrupted");
    const chatId = detail()?.executionConversationId;
    assert.isDefined(chatId);
    const stopped = world.host.product.engine.timeline
      .after(chatId, 0)
      .find((row) => taskMessageMeta(row.data).taskRunId === interrupted.id);
    assert.isDefined(stopped);
    expect(stopped.replyToId).toBe(interrupted.id);
    expect(taskMessageMeta(stopped.data).inputIds).toEqual([]);
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toContain(text);
    expect(inputs[1]).not.toContain("Yuki PR delivery");
  },
);

it.each(["run_failed", "run_interrupted"] as const)(
  "keeps queued messages out of a delivery recovered as %s before the reply starts",
  async (kind) => {
    const { world, taskId, conversationId, detail } = await requestDelivery();
    const run = detail()?.runs[1];
    assert.isDefined(run);
    await world.sendTask(taskId, { text: "Next turn", mode: "queue" });
    // Recovery has no live turn to supply the last consumed input sequence.
    world.host.product.tasks.board.runEvent(taskId, {
      kind,
      runId: run.id,
      body: "Connection lost",
    });
    const { messages } = await world.call<HistoryResult>(
      "conversations",
      "history",
      { conversationId },
    );
    const reply = messages.at(-1);
    assert.isDefined(reply);
    expect(reply.replyToId).toBe(run.id);
    expect(taskMessageMeta(reply.data).inputIds).toEqual([]);
  },
);

it("does not retry a failed PR request as an earlier user prompt", async () => {
  const { world, detail, inputs, proceed } = await requestDelivery(() => {
    throw new Error("The model is unavailable.");
  });
  proceed();
  await until(
    () => detail()?.runs[1]?.status === "failed",
    "the failed delivery",
  );
  const conversationId = detail()?.executionConversationId;
  assert.isDefined(conversationId);
  const reply = world.host.product.engine.timeline
    .after(conversationId, 0)
    .at(-1);
  assert.isDefined(reply);
  expect(reply.status).toBe("failed");
  expect(reply.replyToId).toBe(detail()?.runs[1]?.id);
  await refused(
    world.call("conversations", "retry", {
      conversationId,
      messageId: reply.id,
    }),
    "unknown_message",
  );
  expect(detail()?.runs).toHaveLength(2);
  expect(inputs).toHaveLength(2);
});

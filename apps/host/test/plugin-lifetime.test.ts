import { expectPresent } from "../../../test/expect-present";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import { CodeReviewPlugin, HostPluginManager } from "../src/plugins";
import type {
  HostPluginContext,
  PluginReviewSessionService,
  PluginWorkspaceService,
} from "../src/plugins/types";

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "plugin-lifetime-"));
  const wire = createWire();
  const manager = new HostPluginManager({
    dataDir,
    warn: vi.fn<(message: string) => void>(),
    wire,
  });
  onTestFinished(async () => {
    await manager.stop();
    wire.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { manager, wire };
}

const manifest = {
  id: "test.lifecycle",
  name: "Lifecycle",
  version: "1",
  description: "Own registrations for one activation",
  capabilities: ["wire:ops", "ui:actions", "prompt:note", "mcp:tools"],
} as const;

it("keeps wire operations private until asynchronous activation commits", async () => {
  const { manager, wire } = fixture();
  const ready = Promise.withResolvers<void>();
  manager.register({
    manifest,
    async activate(ctx) {
      ctx.registerWireOp("test", "pending", () => "ready");
      await ready.promise;
    },
  });
  const enabling = manager.enable(manifest.id);
  const pending = wire.descriptors();
  ready.resolve();
  await enabling;
  expect(pending).toHaveLength(0);
  expect(wire.descriptors()).toHaveLength(1);
});

it("revokes registrations and late cleanup callbacks on failed activation", async () => {
  const { manager, wire } = fixture();
  const activations: HostPluginContext[] = [];
  manager.register({
    manifest,
    activate(ctx) {
      activations.push(ctx);
      ctx.registerWireOp("test", "start", () => "ready");
      throw new Error("setup failed");
    },
  });
  await expect(manager.enable(manifest.id)).rejects.toThrow("setup failed");
  const captured = expectPresent(activations[0]);
  const late = vi.fn<() => void>();
  captured.track(late);
  expect(late).toHaveBeenCalledOnce();
  expect(() => captured.registerWireOp("test", "late", () => "late")).toThrow(
    /disabled|inactive/iu,
  );
  expect(wire.descriptors()).toHaveLength(0);
});

it("old handles cannot remove a replacement action or call tools after reactivation", async () => {
  const { manager } = fixture();
  const remove: (() => void)[] = [];
  const called = vi.fn(() => "ok");
  manager.register({
    manifest,
    activate(ctx) {
      remove.push(
        ctx.registerAction({
          id: "test:action",
          label: "Action",
          slots: ["tasks.toolbar"],
          run: () => ({ ok: true, kind: "notice" }),
        }),
      );
      ctx.registerSessionTools(() => [
        {
          name: "owned",
          description: "One generation",
          inputSchema: { type: "object", properties: {} },
          handler: called,
        },
      ]);
    },
  });
  await manager.enable(manifest.id);
  const tool = expectPresent(
    manager.sessionTools({ agentId: "a", conversationId: "c" })[0],
  );
  await manager.disable(manifest.id);
  await manager.enable(manifest.id);
  expectPresent(remove[0])();
  expect(manager.listActions()).toHaveLength(1);
  const result = await tool.handler(
    {},
    { signal: new AbortController().signal },
  );
  expect(result).toMatchObject({ isError: true });
  expect(called).not.toHaveBeenCalled();
});

it("drops an old prompt note after a new activation and seals a stopped manager", async () => {
  const { manager } = fixture();
  const note = Promise.withResolvers<string>();
  manager.register({
    manifest,
    activate(ctx) {
      ctx.registerPromptNote(async () => note.promise);
    },
  });
  await manager.enable(manifest.id);
  const notes = manager.promptNotes(
    { scopes: ["p"], writeScope: "p", role: "project_chat" },
    "q",
  );
  await manager.disable(manifest.id);
  await manager.enable(manifest.id);
  note.resolve("stale");
  expect(await notes).toEqual([]);
  await manager.stop();
  await expect(manager.enable(manifest.id)).rejects.toThrow(/stopp/iu);
});

const workspace: PluginWorkspaceService = {
  readPullRequestDiff: async () => ({ error: "unsupported" }),
  resolveTaskId: ({ taskId }) => taskId,
  listTasks: () => [],
  getTask: () => undefined,
  listWorkspaces: () => [],
  async readSnapshot({ taskId }) {
    const change = {
      path: "src/a.ts",
      from: null,
      change: "modified",
      plus: 1,
      minus: 0,
      staged: false,
      unstaged: true,
    } as const;
    const diff = {
      ...change,
      binary: false,
      truncated: false,
      hunks: [],
    };
    return {
      taskId,
      taskNumber: 1,
      taskTitle: "Test",
      taskStatus: "in_progress",
      executorAgentId: "worker",
      projectId: "p",
      directoryId: "d",
      repoPath: "repo",
      branch: "topic",
      baseRef: "main",
      headSha: "abc",
      changes: [change],
      status: {
        path: "repo",
        isGit: true,
        branch: "topic",
        changes: [change],
        plus: 1,
        minus: 0,
        truncated: false,
      },
      readDiff: async () => diff,
      readDiffs: async () => [diff],
      readProjectDocs: async () => [],
    };
  },
};

async function reviewer() {
  const { manager } = fixture();
  const plugin = new CodeReviewPlugin();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const runReadOnly = vi.fn<PluginReviewSessionService["runReadOnly"]>(
    async () => {
      started.resolve();
      await resume.promise;
      return {
        available: true,
        reviewerLabel: "Ada",
        reviewerModel: "review",
        text: JSON.stringify({ summary: "Reviewed", findings: [] }),
      };
    },
  );
  manager.attachServices({ workspace, reviewSession: { runReadOnly } });
  manager.register(plugin);
  await manager.enable(plugin.id);
  return {
    manager,
    plugin,
    runReadOnly,
    started: started.promise,
    resume: resume.resolve,
  };
}

it("shares identical in-flight reviews while keeping distinct file scopes and forced requests", async () => {
  const { plugin, runReadOnly, started, resume } = await reviewer();
  const input = { taskId: "one" };
  const first = plugin.runReview(input);
  const duplicate = plugin.runReview(input);
  await started;
  resume();
  const [one, two] = await Promise.all([first, duplicate]);
  expect(one).toEqual(two);
  expect(runReadOnly).toHaveBeenCalledOnce();
  await plugin.runReview(input);
  expect(runReadOnly).toHaveBeenCalledOnce();
  await plugin.runReview({ ...input, force: true });
  await plugin.runReview({ ...input, path: "src/a.ts" });
  expect(runReadOnly).toHaveBeenCalledTimes(3);
});

it("cancels the old review session and refuses its result after reactivation", async () => {
  const { plugin, manager, runReadOnly, started, resume } = await reviewer();
  const input = { taskId: "one" };
  const pending = plugin.runReview(input);
  await started;
  await manager.disable(plugin.id);
  await manager.enable(plugin.id);
  resume();
  await expect(pending).rejects.toMatchObject({
    problem: { code: "plugin_disabled" },
  });
  expect(expectPresent(runReadOnly.mock.calls[0])[0]).toMatchObject({
    signal: { aborted: true },
  });
  await plugin.runReview(input);
  expect(runReadOnly).toHaveBeenCalledTimes(2);
});

it("stops loading files when a workspace snapshot arrives after disable", async () => {
  const { plugin, manager, runReadOnly } = await reviewer();
  const snapshot = await workspace.readSnapshot({ taskId: "one" });
  const readDiffs = vi.fn(snapshot.readDiffs.bind(snapshot));
  const ready = Promise.withResolvers<void>();
  manager.attachServices({
    workspace: {
      ...workspace,
      readSnapshot: async () => {
        await ready.promise;
        return { ...snapshot, readDiffs };
      },
    },
  });
  const pending = plugin.runReview({ taskId: "one" });
  await manager.disable(plugin.id);
  ready.resolve();
  await expect(pending).rejects.toMatchObject({
    problem: { code: "plugin_disabled" },
  });
  expect(readDiffs).not.toHaveBeenCalled();
  expect(runReadOnly).not.toHaveBeenCalled();
});

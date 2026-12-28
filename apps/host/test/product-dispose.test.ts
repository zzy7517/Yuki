import { expectPresent } from "../../../test/expect-present";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MachineResourceService } from "../src/machine-resources";
import { RustAccelerationService } from "../src/rust-acceleration";
import { SshHosts } from "../src/ssh/hosts";
import { expect, it, vi } from "vitest";
import type { TaskResults } from "@yuki/client-contracts";
import { CLAUDE, registryOf, World } from "./world";

it("releases product operations before the host closes its wire", async () => {
  const world = await World.start({ runtimes: registryOf(), timer: false });
  try {
    const operations = [
      ["machines", "resources"],
      ["collaboration", "list"],
      ["collaboration", "cancel"],
      ["layerfs", "guide"],
      ["layerfs", "installChat"],
      ["projects", "createGit"],
      ["projects", "listRemoteBranches"],
      ["projects", "discoverCheckouts"],
      ["projects", "convertToGit"],
    ] as const;
    for (const [target, action] of operations) {
      expect(world.ops()).toContain(`${target}.${action}`);
    }

    const { engine } = world.host.product;
    const events = {
      tasks: world.host.product.tasks,
      overview: vi.fn(),
      onCreated: vi.fn(),
      onWorking: vi.fn(),
      onReply: vi.fn(),
      onEnd: vi.fn(),
      onUserMessage: vi.fn(),
    };
    expect(() => engine.connectProduct(events)).toThrow(/already connected/u);
    await world.host.product.dispose();
    const disconnect = engine.connectProduct(events);
    disconnect();
    for (const [target, action] of operations) {
      await expect(world.call(target, action, {})).rejects.toThrow(
        `unknown op: ${target}.${action}`,
      );
    }
  } finally {
    await world.stop();
  }
});

it("does not route a task chat through a disconnected product", async () => {
  const world = await World.start({
    runtimes: registryOf(CLAUDE),
    timer: false,
  });
  try {
    const { agent, conversation } = await world.chat();
    const { tasks } = await world.call<TaskResults["create"]>(
      "tasks",
      "create",
      {
        conversationId: conversation.id,
        status: "backlog",
        tasks: [{ title: "Check ownership", assignee: agent.id }],
      },
    );
    const { engine } = world.host.product;
    const taskId = expectPresent(tasks[0]).id;
    const chat = engine.conversations.require(
      expectPresent(engine.conversations.taskChatId(taskId)),
    );
    expect(engine.attachmentOwner(chat)).toEqual({ kind: "task", id: taskId });
    await world.host.product.dispose();
    expect(() => engine.attachmentOwner(chat)).toThrow(/not connected/u);
  } finally {
    await world.stop();
  }
});

it.each(["discoverCheckouts", "convertToGit"])(
  "rolls back only this product's project operations when projects.%s is already registered",
  async (action) => {
    const wireService = await import("@yuki/host-core/pipe/wire-service");
    const dataDir = mkdtempSync(join(tmpdir(), "yuki-project-conflict-"));
    const wire = wireService.createWire();
    const release = wire.handle("projects", action, () => ({}));
    const before = wire.descriptors();
    const factory = vi
      .spyOn(wireService, "createWire")
      .mockReturnValueOnce(wire);
    try {
      await expect(
        World.start({ dataDir, runtimes: registryOf(), timer: false }),
      ).rejects.toThrow(`op already registered: projects.${action}`);
      expect(
        wire.descriptors().filter((op) => op.target === "projects"),
      ).toEqual(before);
    } finally {
      factory.mockRestore();
      release();
      wire.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
);

it("releases the machine monitor and SSH when a later product registration fails", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "yuki-partial-product-"));
  const failure = new Error("failed to register Rust operations");
  const resources = vi.spyOn(MachineResourceService.prototype, "stop");
  const ssh = vi.spyOn(SshHosts.prototype, "dispose");
  vi.spyOn(
    RustAccelerationService.prototype,
    "register",
  ).mockImplementationOnce(() => {
    throw failure;
  });
  try {
    await expect(
      World.start({ dataDir, runtimes: registryOf(), timer: false }),
    ).rejects.toBe(failure);
    expect(resources).toHaveBeenCalledOnce();
    expect(ssh).toHaveBeenCalledOnce();
  } finally {
    vi.restoreAllMocks();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MachineResourceService } from "../src/machine-resources";
import { RustAccelerationService } from "../src/rust-acceleration";
import { SshHosts } from "../src/ssh/hosts";
import { expect, it, vi } from "vitest";
import { registryOf, World } from "./world";

it("releases product operations before the host closes its wire", async () => {
  const world = await World.start({ runtimes: registryOf(), timer: false });
  try {
    const operations = [
      ["machines", "resources"],
      ["collaboration", "list"],
      ["collaboration", "cancel"],
      ["layerfs", "guide"],
      ["layerfs", "installChat"],
    ] as const;
    for (const [target, action] of operations) {
      expect(world.ops()).toContain(`${target}.${action}`);
    }

    const { engine } = world.host.product;
    const events = {
      onWorking: vi.fn(),
      onReply: vi.fn(),
      onEnd: vi.fn(),
      onUserMessage: vi.fn(),
    };
    expect(() => engine.connectProduct(events)).toThrow(/already connected/);
    world.host.product.dispose();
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

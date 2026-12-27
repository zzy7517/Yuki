import { expect, it, vi } from "vitest";
import { registerBrowserOps } from "../src/pipe/browser-ops";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import { registryOf, World } from "./world";

it("releases task actions and subscriptions once, including partial browser registration", async () => {
  const world = await World.start({ runtimes: registryOf(), timer: false });
  try {
    const tasks = world.host.product.tasks;
    const wire = createWire();
    const handle = wire.handle;
    wire.handle = (target, action, ...args) => {
      if (action === "browserList") {
        throw new Error("registration interrupted");
      }
      return handle(target, action, ...args);
    };
    expect(() => registerBrowserOps(wire, tasks.browsers)).toThrow(
      "registration interrupted",
    );
    expect(wire.descriptors()).toEqual([]);

    const closed = vi.spyOn(tasks.browsers, "dispose");
    const operations = [
      ["tasks", "list"],
      ["workspaces", "scan"],
      ["taskWorkspace", "tree"],
      ["taskWorkspace", "browserList"],
      ["inbox", "markRead"],
    ] as const;
    for (const [target, action] of operations) {
      expect(world.ops()).toContain(`${target}.${action}`);
    }

    tasks.dispose();
    tasks.dispose();
    expect(closed).toHaveBeenCalledOnce();
    for (const [target, action] of operations) {
      await expect(world.call(target, action, {})).rejects.toThrow(
        `unknown op: ${target}.${action}`,
      );
    }
  } finally {
    await world.stop();
  }
});

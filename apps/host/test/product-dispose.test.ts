import { expect, it } from "vitest";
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

    world.host.product.dispose();
    for (const [target, action] of operations) {
      await expect(world.call(target, action, {})).rejects.toThrow(
        `unknown op: ${target}.${action}`,
      );
    }
  } finally {
    await world.stop();
  }
});

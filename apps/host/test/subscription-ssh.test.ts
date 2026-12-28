import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SubscriptionMachine } from "@yuki/client-contracts";
import { expect, it } from "vitest";
import { yard, usual } from "./sshyard";

it("reads only the SSH machine's native and automatically detected allowances", async () => {
  const lab = await yard({}, usual);
  try {
    const bin = join(lab.dir, "bin");
    mkdirSync(bin);
    for (const name of ["agy", "codex", "claude", "cursor-agent"]) {
      writeFileSync(
        join(bin, name),
        name === "cursor-agent"
          ? "#!/bin/sh\necho 2026.10.01\n"
          : "#!/bin/sh\nexit 1\n",
        { mode: 0o755 },
      );
    }
    lab.ssh.plan({ path: `${bin}:${process.env.PATH}` });
    const dir = join(lab.home, ".config", "magpie");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "quotas.json"),
      JSON.stringify({
        "zhipu/private@example.invalid": {
          at: new Date().toISOString(),
          quota: {
            provider: "zhipu",
            user: "private@example.invalid",
            windows: [{ name: "5 hours", used: 27 }],
          },
        },
        "codex/private@example.invalid": {
          at: new Date().toISOString(),
          quota: { provider: "codex", windows: [{ name: "7 days", used: 29 }] },
        },
      }),
    );
    const { host } = await lab.lab();
    await lab.connect(host.id);
    await lab.standing(host.id, "connected");
    const machineId = host.machineId;
    const native = await lab.world.call<SubscriptionMachine>(
      "subscription",
      "refresh",
      { machineId, source: "cursor" },
    );
    expect(native).toMatchObject({
      machineId,
      magpieDetected: true,
      useMagpie: true,
    });
    expect(native.readings.find((r) => r.source === "cursor")).toMatchObject({
      reason: "credentials_missing",
    });
    const set = (enabled: boolean) =>
      lab.world.call<SubscriptionMachine>("subscription", "setMagpie", {
        machineId,
        enabled,
      });
    expect(native.profileReadings).toMatchObject([
      {
        source: "magpie",
        brandId: "Zhipu",
        pools: [{ windows: [{ usedRatio: 0.27 }] }],
      },
    ]);
    const off = await set(false);
    expect(off.profileReadings).toBeUndefined();
    expect(off.useMagpie).toBe(false);
    const saved = await set(true);
    expect(saved.readings.find((r) => r.source === "codex")).toMatchObject({
      viaMagpie: true,
      pools: [{ windows: [{ usedRatio: 0.29 }] }],
    });
    expect(JSON.stringify(saved)).not.toContain("private");
    expect((await set(false)).readings.some((r) => r.viaMagpie)).toBe(false);
  } finally {
    await lab.close();
  }
}, 60_000);

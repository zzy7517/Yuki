import { describe, expect, it } from "vitest";
import { CLAUDE, registryOf, World } from "./world";
import { RuntimeAdmin } from "@yuki/runtimes";
import type { Runtime } from "@botiverse/oar";

describe("runtime administration", () => {
  it("publishes account and plan usage, isolates reader failures and requires explicit confirmation", async () => {
    let signOuts = 0;
    let fail = false;
    const runtime: Runtime = {
      ...CLAUDE,
      authStatus: async () => ({
        kind: "logged_in",
        source: "cli",
        account: {
          email: "test@example.invalid",
          plan: "max",
          accountId: "private",
        },
      }),
      accountUsage: async (_installation, opts) => {
        if (fail) {
          throw new Error("private");
        }
        expect(opts?.limitResetDetails).toBe(false);
        return {
          kind: "available",
          rateLimited: false,
          windows: [{ label: "5h", usedRatio: 0.4 }],
          limitResets: { available: 2 },
        };
      },
      logout: async () => {
        signOuts++;
        return { kind: "logged_out" };
      },
    };
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const result = await world.call("agents", "runtimeAccount", {
        runtime: "claude",
      });
      expect(result).toMatchObject({
        account: {
          auth: { email: "test@example.invalid", plan: "max" },
          usage: {
            windows: [{ label: "5h", usedRatio: 0.4 }],
            resetsAvailable: 2,
          },
        },
      });
      expect(JSON.stringify(result)).not.toContain("private");
      const logout = (args: unknown) =>
        world.call("agents", "runtimeAdmin", args);
      await expect(
        logout({ runtime: "claude", request: { action: "logout" } }),
      ).rejects.toThrow(/Confirmation/u);
      await expect(
        logout({
          runtime: "claude",
          machineId: "no-such-machine",
          request: { action: "logout", confirmed: true },
        }),
      ).rejects.toThrow();
      expect(signOuts).toBe(0);
      expect(
        await logout({
          runtime: "claude",
          request: { action: "logout", confirmed: true },
        }),
      ).toEqual({ kind: "done", status: "logged_out" });
      expect(signOuts).toBe(1);
      fail = true;
      expect(
        await world.call("agents", "runtimeAccount", { runtime: "claude" }),
      ).toMatchObject({
        account: {
          auth: { kind: "logged_in" },
          usage: { kind: "error", detail: "usage_unavailable" },
        },
      });
    } finally {
      await world.stop();
    }
  });

  it("previews only native install steps and never accepts an arbitrary install line or returns installer output", async () => {
    const admin = new RuntimeAdmin();
    let count = 0;
    const runtime: Runtime = {
      ...CLAUDE,
      installation: async () => ({ kind: "not_found" }),
      installLines: [{ line: "stable", description: "Stable" }],
      installPlan: async () => ({
        kind: "plan",
        source: "fixture",
        steps: [{ command: ["echo"], display: "step one" }],
        network: true,
        privileges: false,
      }),
      install: async (opts) => {
        if (opts?.line !== "stable") {
          throw new Error("unexpected line");
        }
        count++;
        return {
          kind: "installed",
          installation: {
            kind: "available",
            via: "executable",
            command: "claude",
          },
          output: "private",
        };
      },
    };
    expect(
      await admin.run(runtime, { action: "plan", line: "stable" }),
    ).toEqual({
      kind: "plan",
      source: "fixture",
      steps: ["step one"],
      line: "stable",
    });
    expect(
      await admin.run(runtime, {
        action: "install",
        line: "unknown",
        confirmed: true,
      }),
    ).toEqual({ kind: "failed", reason: "unknown_line" });
    expect(count).toBe(0);
    expect(
      await admin.run(runtime, {
        action: "install",
        line: "stable",
        confirmed: true,
      }),
    ).toEqual({ kind: "done", status: "installed" });
    expect(count).toBe(1);
  });

  it("presents device login to only its own runtime and uses single-use prompt IDs", async () => {
    const admin = new RuntimeAdmin();
    let response = "";
    const runtime: Runtime = {
      ...CLAUDE,
      login: async (_found, interaction, opts) => {
        if (opts?.openBrowser !== false) {
          throw new Error("browser");
        }
        interaction.onEvent({
          kind: "device_code",
          verificationUri: "https://example.invalid",
          userCode: "device",
        });
        response = await interaction.prompt({
          kind: "secret",
          message: "code",
        });
        return { kind: "logged_in" };
      },
    };
    const started = await admin.run(runtime, {
      action: "login",
      confirmed: true,
    });
    expect(started).toMatchObject({
      kind: "pending",
      code: "device",
      prompt: { kind: "secret" },
    });
    if (started.kind !== "pending" || !started.prompt) {
      throw new Error("login not started");
    }
    const {
      ticket,
      prompt: { id: promptId },
    } = started;
    expect(
      await admin.run({ ...runtime, id: "other" }, { action: "poll", ticket }),
    ).toEqual({ kind: "failed", reason: "expired" });
    expect(
      await admin.run(runtime, { action: "login", confirmed: true }),
    ).toEqual({ kind: "failed", reason: "busy" });
    const request = { action: "answer", ticket, promptId, answer: "private" };
    expect(JSON.stringify(await admin.run(runtime, request))).not.toContain(
      "private",
    );
    expect(response).toBe("private");
    expect((await admin.run(runtime, request)).kind).toBe("failed");
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    expect(await admin.run(runtime, { action: "poll", ticket })).toEqual({
      kind: "done",
      status: "logged_in",
    });
    expect(await admin.run(runtime, { action: "poll", ticket })).toEqual({
      kind: "failed",
      reason: "expired",
    });
    admin.dispose();
  });

  it("closes cancelled prompts and never forwards native errors", async () => {
    const admin = new RuntimeAdmin();
    let aborted = false;
    const runtime: Runtime = {
      ...CLAUDE,
      login: async (_found, interaction) => {
        interaction.signal?.addEventListener("abort", () => {
          aborted = true;
        });
        await interaction.prompt({ kind: "manual_code", message: "Paste" });
        return { kind: "cancelled" };
      },
      logout: async () => {
        throw new Error("sensitive");
      },
    };
    const login = await admin.run(runtime, {
      action: "login",
      confirmed: true,
    });
    if (login.kind !== "pending") {
      throw new Error("not pending");
    }
    expect(
      await admin.run(runtime, { action: "cancel", ticket: login.ticket }),
    ).toEqual({ kind: "done", status: "cancelled" });
    expect(aborted).toBe(true);
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    expect(
      await admin.run(runtime, { action: "logout", confirmed: true }),
    ).toEqual({ kind: "failed", reason: "runtime_error" });
  });

  it("distinguishes update checks from upgrades and can repair a version below the floor", async () => {
    const admin = new RuntimeAdmin();
    let upgrades = 0;
    const runtime: Runtime = {
      ...CLAUDE,
      installation: async () => ({
        kind: "unsupported",
        code: "version_unsupported",
        via: "executable",
        command: "claude",
        reason: "old",
        installedVersion: "1",
        requiredVersion: "2",
      }),
      checkUpdate: async () => ({
        kind: "ok",
        installed: "1",
        latest: "2",
        source: "fixture",
        updateAvailable: true,
      }),
      upgrade: async () => {
        upgrades++;
        return { kind: "upgraded", from: "1", to: "2", output: "private" };
      },
    };
    expect(await admin.run(runtime, { action: "check" })).toEqual({
      kind: "update",
      installed: "1",
      latest: "2",
      available: true,
    });
    expect(upgrades).toBe(0);
    expect(
      await admin.run(runtime, { action: "upgrade", confirmed: true }),
    ).toEqual({ kind: "done", status: "upgraded" });
    expect(upgrades).toBe(1);
  });
});

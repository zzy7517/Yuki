import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as oar from "@botiverse/oar";
import * as kernel from "@botiverse/oar/kernel";
import type { Registry } from "@yuki/runtimes";
import { scriptedRuntime } from "../../host/test/fixtures/oar-free-testing";
import { afterEach, describe, expect, it } from "vitest";
import { makeServices } from "../src/daemon/services";
import type { LoginShellCapture } from "../src/login-env";
import { paths } from "../src/self";

type Runtime = ReturnType<Registry["list"]>[number];
type SessionOptions = Parameters<Runtime["session"]>[1];

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("remote daemon isolated agent profiles", () => {
  it("materializes 0o700 profiles under ~/.yuki-remote/agent-profiles, injects env on admin/usage, and cleans up on remove", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "yuki-remote-profiles-"));
    dirs.push(scratch);
    const fakeHome = join(scratch, "user-home");
    await mkdir(join(fakeHome, ".claude", "skills", "remote-skill"), {
      recursive: true,
    });
    await writeFile(join(fakeHome, ".claude", "CLAUDE.md"), "# remote rules\n");
    await writeFile(
      join(fakeHome, ".claude", ".credentials.json"),
      '{"secret":"never-shared"}',
    );

    const observed: {
      authEnv?: SessionOptions["env"];
      usageEnv?: SessionOptions["env"];
      logoutEnv?: SessionOptions["env"];
    } = {};

    const baseClaude = scriptedRuntime({
      id: "claude",
      brand: { name: "Claude Code", icon: null },
      turn: async () => undefined,
    });
    const claudeRuntime: Runtime = {
      ...baseClaude,
      credentials: {
        scope: "single_account",
        management: "native",
        signInPaste: "code",
        usageDirectoryEnv: "CLAUDE_CONFIG_DIR",
        env: [],
        stores: [],
      },
      installation: async () => ({
        kind: "available",
        via: "executable",
        command: "claude",
      }),
      authStatus: async (_found, opts) => {
        observed.authEnv = opts?.env;
        return {
          kind: "logged_in",
          source: "cli",
          account: { email: "remote-work@example.invalid", plan: "max" },
        };
      },
      accountUsage: async (_found, opts) => {
        observed.usageEnv = opts?.env;
        return {
          kind: "available",
          rateLimited: false,
          plan: "max",
          windows: [{ label: "5h", usedRatio: 0.25, durationMs: 18_000_000 }],
        };
      },
      logout: async (_found, opts) => {
        observed.logoutEnv = opts?.env;
        return { kind: "logged_out" };
      },
    };

    const login: LoginShellCapture = {
      status: "captured",
      shell: "/bin/bash",
      ms: 2,
      timedOut: false,
      changed: ["HOME", "CLAUDE_CODE_OAUTH_TOKEN"],
      pathSegments: [],
      overlay: {
        HOME: fakeHome,
        CLAUDE_CODE_OAUTH_TOKEN: "ambient-remote-oauth",
      },
      env: {
        HOME: fakeHome,
        CLAUDE_CODE_OAUTH_TOKEN: "ambient-remote-oauth",
      },
    };

    const remotePaths = paths(join(scratch, ".yuki-remote"));
    const services = await makeServices({
      paths: remotePaths,
      login,
      registry: {
        get: (id) => (id === "claude" ? claudeRuntime : undefined),
        list: () => [claudeRuntime],
      },
      warn: () => undefined,
      oar,
      kernel,
    });

    const profileId = randomUUID();
    const prepared = await services.profilePrepare("claude", profileId, true);
    expect(prepared).toEqual({ ready: true });

    const profileHome = join(
      remotePaths.agentProfiles,
      "claude",
      profileId,
      "home",
    );
    if (process.platform !== "win32") {
      expect((await stat(profileHome)).mode & 0o777).toBe(0o700);
    }
    expect((await lstat(join(profileHome, "CLAUDE.md"))).isFile()).toBe(true);
    expect((await lstat(join(profileHome, "CLAUDE.md"))).isSymbolicLink()).toBe(
      false,
    );
    await expect(
      lstat(join(profileHome, ".credentials.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });

    const acct = await services.admin(
      "claude",
      { action: "account" },
      { id: profileId, sharedHostAssets: true },
    );
    expect(acct).toMatchObject({
      kind: "account",
      account: {
        auth: { kind: "logged_in", email: "remote-work@example.invalid" },
      },
    });
    expect(observed.authEnv?.CLAUDE_CONFIG_DIR).toBe(profileHome);
    expect(observed.authEnv?.CLAUDE_CODE_OAUTH_TOKEN).toBeNull();

    const usage = await services.accountUsage("claude", 10_000, {
      id: profileId,
      sharedHostAssets: true,
    });
    expect(usage).toMatchObject({
      kind: "snapshot",
      snapshot: { kind: "available", plan: "max" },
    });
    expect(observed.usageEnv?.CLAUDE_CONFIG_DIR).toBe(profileHome);
    expect(observed.usageEnv?.CLAUDE_CODE_OAUTH_TOKEN).toBeNull();

    const removed = await services.profileRemove("claude", profileId);
    expect(removed).toEqual({
      removed: true,
      credentialsCleared: true,
      cleanupStatus: "cleared",
    });
    expect(observed.logoutEnv?.CLAUDE_CONFIG_DIR).toBe(profileHome);
    await expect(lstat(profileHome)).rejects.toMatchObject({ code: "ENOENT" });
    services.closeAdmin();
  });
});

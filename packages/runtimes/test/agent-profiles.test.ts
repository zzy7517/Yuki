import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Runtime, SessionOptions } from "@botiverse/oar";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  accountUsageOf,
  AgentProfileStore,
  applyProfileEnvOverlay,
  buildProfileEnvOverlay,
  canonicalizeProfileHomePath,
  ProfileRemovedError,
  ProfileStorageError,
  RuntimeAdmin,
  syncAgentProfileSharedAssets,
} from "../src";

const dirs: string[] = [];
async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function stubRuntime(overrides: Partial<Runtime> = {}): Runtime {
  const base = scriptedRuntime({
    id: "claude",
    brand: { name: "Claude Code", icon: null },
    turn: async () => undefined,
  });
  return {
    ...base,
    installation: async () => ({
      kind: "available",
      via: "executable",
      command: "claude",
    }),
    credentials: {
      scope: "single_account",
      management: "native",
      signInPaste: "code",
      usageDirectoryEnv: "CLAUDE_CONFIG_DIR",
      env: [],
      stores: [],
    },
    ...overrides,
  };
}

describe("AgentProfileStore & environment isolation", () => {
  it("creates 0o700 real directories and strips trailing slashes for canonical paths", async () => {
    const root = await scratchDir("yuki-profiles-");
    const store = new AgentProfileStore(join(root, "agent-profiles"));
    const id = randomUUID();

    const prepared = await store.prepare("claude", id);
    expect(prepared.home.endsWith("/")).toBe(false);
    expect(prepared.home.endsWith("\\")).toBe(false);
    expect(prepared.env.CLAUDE_CONFIG_DIR).toBe(prepared.home);
    expect(canonicalizeProfileHomePath(`${prepared.home}///`)).toBe(
      prepared.home,
    );

    if (process.platform !== "win32") {
      expect((await stat(join(root, "agent-profiles"))).mode & 0o777).toBe(
        0o700,
      );
      expect(
        (await stat(join(root, "agent-profiles", "claude"))).mode & 0o777,
      ).toBe(0o700);
      expect((await stat(prepared.profileDir)).mode & 0o777).toBe(0o700);
      expect((await stat(prepared.home)).mode & 0o777).toBe(0o700);
    }
  });

  it("rejects symlinks on private root or profile home and rejects invalid IDs", async () => {
    const scratch = await scratchDir("yuki-profiles-symlink-");
    const realTarget = join(scratch, "real-target");
    await mkdir(realTarget, { recursive: true });
    const symlinkRoot = join(scratch, "linked-root");
    await symlink(realTarget, symlinkRoot);

    const badRootStore = new AgentProfileStore(symlinkRoot);
    await expect(
      badRootStore.prepare("claude", randomUUID()),
    ).rejects.toBeInstanceOf(ProfileStorageError);

    const store = new AgentProfileStore(join(scratch, "agent-profiles"));
    await expect(store.prepare("claude", "../escape")).rejects.toBeInstanceOf(
      ProfileStorageError,
    );

    const id = randomUUID();
    const profileDir = join(scratch, "agent-profiles", "claude", id);
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    await symlink(realTarget, join(profileDir, "home"));
    await expect(store.prepare("claude", id)).rejects.toBeInstanceOf(
      ProfileStorageError,
    );
  });

  it("scrubs inherited OAuth/API-key/routing vars while preserving verified binary locators", () => {
    const claudeHome = canonicalizeProfileHomePath("/tmp/yuki-claude-home/");
    const claudeEnv = buildProfileEnvOverlay("claude", claudeHome, {
      inherited: {
        CLAUDE_CODE_OAUTH_TOKEN: "secret-oauth",
        ANTHROPIC_API_KEY: "sk-ant-secret",
        ANTHROPIC_BASE_URL: "https://proxy.invalid",
        CLAUDE_CODE_USE_BEDROCK: "1",
        AWS_BEARER_TOKEN_BEDROCK: "bedrock-token",
        CLAUDE_CODE_EXECUTABLE: "/usr/local/bin/claude",
        CLAUDE_CUSTOM_FLAG: "ambient",
        PATH: "/usr/bin",
      },
    });
    expect(claudeEnv.CLAUDE_CONFIG_DIR).toBe("/tmp/yuki-claude-home");
    expect(claudeEnv.CLAUDE_CODE_OAUTH_TOKEN).toBeNull();
    expect(claudeEnv.ANTHROPIC_API_KEY).toBeNull();
    expect(claudeEnv.ANTHROPIC_BASE_URL).toBeNull();
    expect(claudeEnv.CLAUDE_CODE_USE_BEDROCK).toBeNull();
    expect(claudeEnv.AWS_BEARER_TOKEN_BEDROCK).toBeNull();
    expect(claudeEnv.CLAUDE_CUSTOM_FLAG).toBeNull();
    expect(claudeEnv.CLAUDE_CODE_EXECUTABLE).toBeUndefined();

    const codexHome = canonicalizeProfileHomePath("/tmp/yuki-codex-home/");
    const codexEnv = buildProfileEnvOverlay("codex", codexHome, {
      inherited: {
        OPENAI_API_KEY: "sk-openai",
        CODEX_API_KEY: "sk-codex",
        CODEX_PATH: "/usr/local/bin/codex",
      },
    });
    expect(codexEnv.CODEX_HOME).toBe("/tmp/yuki-codex-home");
    expect(codexEnv.OPENAI_API_KEY).toBeNull();
    expect(codexEnv.CODEX_API_KEY).toBeNull();
    expect(codexEnv.CODEX_PATH).toBeUndefined();

    const grokHome = canonicalizeProfileHomePath("/tmp/yuki-grok-home/");
    const grokEnv = buildProfileEnvOverlay("grok", grokHome, {
      inherited: {
        XAI_API_KEY: "xai-secret",
        GROK_PATH: "/usr/local/bin/grok",
        GROK_DISABLE_AUTOUPDATER: "1",
      },
    });
    expect(grokEnv.GROK_HOME).toBe("/tmp/yuki-grok-home");
    expect(grokEnv.XAI_API_KEY).toBeNull();
    expect(grokEnv.GROK_PATH).toBeUndefined();
    expect(grokEnv.GROK_DISABLE_AUTOUPDATER).toBeUndefined();

    const merged = applyProfileEnvOverlay(
      { CARGO_HOME: "/tmp/cargo", CLAUDE_CODE_OAUTH_TOKEN: "from-login-shell" },
      claudeEnv,
    );
    expect(merged.CARGO_HOME).toBe("/tmp/cargo");
    expect(merged.CLAUDE_CODE_OAUTH_TOKEN).toBeNull();
    expect(merged.CLAUDE_CONFIG_DIR).toBe("/tmp/yuki-claude-home");
  });

  it("logs out with isolated env on removal, wipes home, and refuses future launches", async () => {
    const root = await scratchDir("yuki-profiles-remove-");
    const store = new AgentProfileStore(join(root, "agent-profiles"));
    const id = randomUUID();
    const prepared = await store.prepare("claude", id);
    await writeFile(join(prepared.home, ".credentials.json"), '{"secret":1}');

    let logoutEnv: SessionOptions["env"] | undefined;
    const runtime = stubRuntime({
      logout: async (_found, options) => {
        logoutEnv = options?.env;
        return { kind: "logged_out" };
      },
    });

    const removed = await store.remove("claude", id, { runtimeImpl: runtime });
    expect(removed).toEqual({ removed: true, credentialsCleared: true });
    expect(logoutEnv?.CLAUDE_CONFIG_DIR).toBe(prepared.home);
    await expect(lstat(prepared.home)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(store.prepare("claude", id)).rejects.toBeInstanceOf(
      ProfileRemovedError,
    );
  });
});

describe("syncAgentProfileSharedAssets", () => {
  it("links only allowlisted host skills/instructions and never credentials or history", async () => {
    const scratch = await scratchDir("yuki-shared-assets-");
    const hostHome = join(scratch, "host-home");
    const profileDir = join(scratch, "profile");
    const profileHome = join(profileDir, "home");
    await mkdir(join(hostHome, ".claude", "skills", "my-skill"), {
      recursive: true,
    });
    await mkdir(join(hostHome, ".claude", "projects"), { recursive: true });
    await writeFile(join(hostHome, ".claude", "CLAUDE.md"), "# Host rules\n");
    await writeFile(
      join(hostHome, ".claude", ".credentials.json"),
      '{"token":"secret"}',
    );
    await writeFile(
      join(hostHome, ".claude", "settings.json"),
      '{"theme":"dark"}',
    );
    await mkdir(profileHome, { recursive: true, mode: 0o700 });
    await writeFile(join(profileHome, "CLAUDE.local.md"), "keep me");

    await syncAgentProfileSharedAssets({
      runtime: "claude",
      profileHome,
      profileDir,
      enabled: true,
      hostHomeDir: hostHome,
    });

    expect((await lstat(join(profileHome, "CLAUDE.md"))).isSymbolicLink()).toBe(
      true,
    );
    expect(await readlink(join(profileHome, "CLAUDE.md"))).toBe(
      join(hostHome, ".claude", "CLAUDE.md"),
    );
    expect((await lstat(join(profileHome, "skills"))).isSymbolicLink()).toBe(
      true,
    );
    // Credentials, settings, and session history are strictly excluded.
    await expect(
      lstat(join(profileHome, ".credentials.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      lstat(join(profileHome, "settings.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(join(profileHome, "projects"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    // Disabling cleans up managed links without touching profile-owned files.
    await syncAgentProfileSharedAssets({
      runtime: "claude",
      profileHome,
      profileDir,
      enabled: false,
      hostHomeDir: hostHome,
    });
    await expect(lstat(join(profileHome, "CLAUDE.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(lstat(join(profileHome, "skills"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await readFile(join(profileHome, "CLAUDE.local.md"), "utf8")).toBe(
      "keep me",
    );
  });

  it("links Codex user skill subdirectories while excluding .system and auth.json", async () => {
    const scratch = await scratchDir("yuki-codex-assets-");
    const hostHome = join(scratch, "host-home");
    const profileDir = join(scratch, "profile");
    const profileHome = join(profileDir, "home");
    await mkdir(join(hostHome, ".codex", "skills", "custom-skill"), {
      recursive: true,
    });
    await mkdir(join(hostHome, ".codex", "skills", ".system"), {
      recursive: true,
    });
    await writeFile(join(hostHome, ".codex", "AGENTS.md"), "# Codex rules\n");
    await writeFile(join(hostHome, ".codex", "auth.json"), '{"token":"no"}');
    await mkdir(profileHome, { recursive: true, mode: 0o700 });

    await syncAgentProfileSharedAssets({
      runtime: "codex",
      profileHome,
      profileDir,
      enabled: true,
      hostHomeDir: hostHome,
    });

    expect((await lstat(join(profileHome, "AGENTS.md"))).isSymbolicLink()).toBe(
      true,
    );
    expect(
      (
        await lstat(join(profileHome, "skills", "custom-skill"))
      ).isSymbolicLink(),
    ).toBe(true);
    await expect(
      lstat(join(profileHome, "skills", ".system")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(join(profileHome, "auth.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("falls back to marker-tracked file copy when symlink fails with EPERM and never overwrites user edits", async () => {
    const scratch = await scratchDir("yuki-copy-fallback-");
    const hostHome = join(scratch, "host-home");
    const profileDir = join(scratch, "profile");
    const profileHome = join(profileDir, "home");
    await mkdir(join(hostHome, ".claude"), { recursive: true });
    await mkdir(profileHome, { recursive: true, mode: 0o700 });
    await writeFile(join(hostHome, ".claude", "CLAUDE.md"), "v1");

    const denySymlink = (async () => {
      const err = new Error("EPERM") as NodeJS.ErrnoException;
      err.code = "EPERM";
      throw err;
    }) as unknown as typeof symlink;

    await syncAgentProfileSharedAssets({
      runtime: "claude",
      profileHome,
      profileDir,
      enabled: true,
      hostHomeDir: hostHome,
      createSymlink: denySymlink,
    });
    expect(await readFile(join(profileHome, "CLAUDE.md"), "utf8")).toBe("v1");

    // User edits the profile copy locally; disabling must not delete the modified file.
    await writeFile(join(profileHome, "CLAUDE.md"), "user customized");
    await syncAgentProfileSharedAssets({
      runtime: "claude",
      profileHome,
      profileDir,
      enabled: false,
      hostHomeDir: hostHome,
      createSymlink: denySymlink,
    });
    expect(await readFile(join(profileHome, "CLAUDE.md"), "utf8")).toBe(
      "user customized",
    );
  });
});

describe("RuntimeAdmin & accountUsageOf isolated profiles", () => {
  it("allows concurrent logins on separate profiles while isolating tickets and passing openBrowser: false", async () => {
    const admin = new RuntimeAdmin();
    const seenEnvs: Array<SessionOptions["env"]> = [];
    const runtime = stubRuntime({
      login: async (_found, interaction, options) => {
        expect(options?.openBrowser).toBe(false);
        seenEnvs.push(options?.env);
        interaction.onEvent({
          kind: "auth_url",
          url: `https://auth.invalid/${String(options?.env?.CLAUDE_CONFIG_DIR)}`,
        });
        await interaction.prompt({ kind: "manual_code", message: "Paste" });
        return { kind: "logged_in" };
      },
    });

    const p1 = randomUUID();
    const p2 = randomUUID();
    const r1 = await admin.run(
      runtime,
      { action: "login", confirmed: true },
      { profileId: p1, env: { CLAUDE_CONFIG_DIR: "/tmp/p1" } },
    );
    const r2 = await admin.run(
      runtime,
      { action: "login", confirmed: true },
      { profileId: p2, env: { CLAUDE_CONFIG_DIR: "/tmp/p2" } },
    );
    expect(r1.kind).toBe("pending");
    expect(r2.kind).toBe("pending");
    if (r1.kind !== "pending" || r2.kind !== "pending") return;

    // Cross-profile ticket polling is rejected.
    expect(
      await admin.run(
        runtime,
        { action: "poll", ticket: r1.ticket },
        { profileId: p2 },
      ),
    ).toEqual({ kind: "failed", reason: "expired" });

    admin.cancelProfile("claude", p1);
    admin.cancelProfile("claude", p2);
    expect(seenEnvs).toHaveLength(2);
    admin.dispose();
  });

  it("refuses to leak host default quota when runtime lacks usageDirectoryEnv", async () => {
    let readerCalls = 0;
    const unsupportedRuntime = stubRuntime({
      credentials: {
        scope: "single_account",
        management: "native",
        signInPaste: "none",
        env: [],
        stores: [],
      },
      accountUsage: async () => {
        readerCalls += 1;
        return {
          kind: "available",
          rateLimited: false,
          windows: [{ label: "5h", usedRatio: 0.9 }],
        };
      },
    });

    const read = await accountUsageOf(unsupportedRuntime, {
      timeoutMs: 5_000,
      env: { CLAUDE_CONFIG_DIR: "/tmp/p1" },
      isolatedProfile: true,
    });
    expect(read).toEqual({
      kind: "snapshot",
      snapshot: { kind: "unsupported", reason: "capability_unavailable" },
    });
    expect(readerCalls).toBe(0);

    const admin = new RuntimeAdmin();
    const acct = await admin.run(
      unsupportedRuntime,
      { action: "account" },
      { profileId: randomUUID(), env: { CLAUDE_CONFIG_DIR: "/tmp/p1" } },
    );
    expect(acct).toMatchObject({
      kind: "account",
      account: {
        usage: { kind: "unsupported", reason: "capability_unavailable" },
      },
    });
    expect(readerCalls).toBe(0);
  });
});

import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  accountUsageOf,
  AgentProfileStore,
  applyProfileEnvOverlay,
  buildProfileEnvOverlay,
  canonicalizeProfileHomePath,
  ProfileRemovedError,
  ProfileStorageError,
  type Registry,
  RuntimeAdmin,
  syncAgentProfileSharedAssets,
} from "../src";

type Runtime = ReturnType<Registry["list"]>[number];
type SessionOptions = Parameters<Runtime["session"]>[1];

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

interface StubRuntimeOverrides {
  readonly installation?: Runtime["installation"];
  readonly credentials?: Runtime["credentials"];
  readonly login?: Runtime["login"];
  readonly logout?: Runtime["logout"];
  readonly accountUsage?: Runtime["accountUsage"];
}

const unsupportedInventory = async (): Promise<{
  readonly kind: "unsupported";
  readonly code: "native_query_unavailable";
  readonly reason: string;
}> => ({
  kind: "unsupported",
  code: "native_query_unavailable",
  reason: "stub",
});

function stubRuntime(overrides: StubRuntimeOverrides = {}): Runtime {
  const runtime: Runtime = {
    id: "claude",
    brand: { name: "Claude Code", icon: null },
    execution: "in_process",
    placement: "auto",
    withPlacement: () => runtime,
    skills: unsupportedInventory,
    commands: unsupportedInventory,
    mcpServers: unsupportedInventory,
    tools: unsupportedInventory,
    session: async () => {
      throw new Error("stubRuntime.session is not expected in profile tests");
    },
    installation:
      overrides.installation ??
      (async () => ({
        kind: "available",
        via: "executable",
        command: "claude",
      })),
    credentials: overrides.credentials ?? {
      scope: "single_account",
      management: "native",
      signInPaste: "code",
      usageDirectoryEnv: "CLAUDE_CONFIG_DIR",
      env: [],
      stores: [],
    },
    ...(overrides.login !== undefined ? { login: overrides.login } : {}),
    ...(overrides.logout !== undefined ? { logout: overrides.logout } : {}),
    ...(overrides.accountUsage !== undefined
      ? { accountUsage: overrides.accountUsage }
      : {}),
  };
  return runtime;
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
    expect(removed).toEqual({
      removed: true,
      credentialsCleared: true,
      cleanupStatus: "cleared",
    });
    expect(logoutEnv?.CLAUDE_CONFIG_DIR).toBe(prepared.home);
    await expect(lstat(prepared.home)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(store.prepare("claude", id)).rejects.toBeInstanceOf(
      ProfileRemovedError,
    );
  });

  it("preserves target config-dir env var on Windows when inherited env has mixed-case variants", () => {
    // Mirrors win32 case-insensitive sequential environment overlay merging.
    const mergeWin32 = (
      overlay: Record<string, string | null>,
      inherited: Record<string, string>,
    ) => {
      const env: Record<string, string> = { ...inherited };
      for (const [key, value] of Object.entries(overlay)) {
        for (const name of Object.keys(env)) {
          if (name.toUpperCase() === key.toUpperCase()) {
            delete env[name];
          }
        }
        if (value === null) {
          delete env[key];
        } else {
          env[key] = value;
        }
      }
      return env;
    };
    const home = canonicalizeProfileHomePath("/tmp/profile-home");
    const codexOverlay = buildProfileEnvOverlay("codex", home, {
      inherited: { Codex_Home: "C:\\old-codex", OPENAI_API_KEY: "sk-old" },
      platform: "win32",
    });
    const mergedCodex = applyProfileEnvOverlay(
      { Codex_Home: "C:\\base-codex", KEEP_ME: "1" },
      codexOverlay,
      "win32",
    );
    const childCodex = mergeWin32(mergedCodex, {
      Codex_Home: "C:\\inherited-codex",
    });
    expect(childCodex.CODEX_HOME).toBe(home);
    expect(childCodex.Codex_Home).toBeUndefined();
    expect(childCodex.OPENAI_API_KEY).toBeUndefined();
    expect(childCodex.KEEP_ME).toBe("1");

    const claudeOverlay = buildProfileEnvOverlay("claude", home, {
      inherited: { Claude_Config_Dir: "C:\\old-claude" },
      platform: "win32",
    });
    const childClaude = mergeWin32(claudeOverlay, {
      Claude_Config_Dir: "C:\\inherited-claude",
    });
    expect(childClaude.CLAUDE_CONFIG_DIR).toBe(home);
    expect(childClaude.Claude_Config_Dir).toBeUndefined();
  });

  it("reports honest unverified/failed cleanup and preserves home for retry unless forced", async () => {
    const root = await scratchDir("yuki-cleanup-honest-");
    const store = new AgentProfileStore(join(root, "agent-profiles"));
    const id = randomUUID();
    const prepared = await store.prepare("claude", id);

    // Missing CLI => unverified, home preserved for retry, prepare() blocked.
    const missingCli = stubRuntime({
      installation: async () => ({ kind: "not_found" }),
      logout: async () => ({ kind: "logged_out" }),
    });
    const unverified = await store.remove("claude", id, {
      runtimeImpl: missingCli,
    });
    expect(unverified).toEqual({
      removed: false,
      credentialsCleared: false,
      cleanupStatus: "unverified",
    });
    expect((await lstat(prepared.home)).isDirectory()).toBe(true);
    await expect(store.prepare("claude", id)).rejects.toBeInstanceOf(
      ProfileRemovedError,
    );

    // Failed logout => failed, home still preserved.
    const failingLogout = stubRuntime({
      logout: async () => ({ kind: "failed", reason: "process_failed" }),
    });
    const failed = await store.remove("claude", id, {
      runtimeImpl: failingLogout,
    });
    expect(failed).toEqual({
      removed: false,
      credentialsCleared: false,
      cleanupStatus: "failed",
    });
    expect((await lstat(prepared.home)).isDirectory()).toBe(true);

    // Force delete wipes home while still reporting honest credentialsCleared: false.
    const forced = await store.remove("claude", id, {
      runtimeImpl: failingLogout,
      force: true,
    });
    expect(forced).toEqual({
      removed: true,
      credentialsCleared: false,
      cleanupStatus: "failed",
    });
    await expect(lstat(prepared.home)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

describe("syncAgentProfileSharedAssets", () => {
  it("syncs read-only snapshots of allowlisted host skills/instructions without mutating host originals", async () => {
    const scratch = await scratchDir("yuki-shared-assets-");
    const hostHome = join(scratch, "host-home");
    const profileDir = join(scratch, "profile");
    const profileHome = join(profileDir, "home");
    await mkdir(join(hostHome, ".claude", "skills", "my-skill"), {
      recursive: true,
    });
    await mkdir(join(hostHome, ".claude", "agents"), { recursive: true });
    await mkdir(join(hostHome, ".claude", "commands"), { recursive: true });
    await mkdir(join(hostHome, ".claude", "projects"), { recursive: true });
    await writeFile(join(hostHome, ".claude", "CLAUDE.md"), "# Host rules\n");
    await writeFile(
      join(hostHome, ".claude", "skills", "my-skill", "SKILL.md"),
      "skill body",
    );
    await writeFile(
      join(hostHome, ".claude", "agents", "extra.md"),
      "excluded",
    );
    await writeFile(
      join(hostHome, ".claude", "commands", "cmd.md"),
      "excluded",
    );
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

    // Verified copy (not symlink) prevents write-back to host original.
    expect((await lstat(join(profileHome, "CLAUDE.md"))).isSymbolicLink()).toBe(
      false,
    );
    expect(await readFile(join(profileHome, "CLAUDE.md"), "utf8")).toBe(
      "# Host rules\n",
    );
    expect(
      await readFile(
        join(profileHome, "skills", "my-skill", "SKILL.md"),
        "utf8",
      ),
    ).toBe("skill body");

    // Mutating inside profile home never modifies host original.
    await chmod(join(profileHome, "CLAUDE.md"), 0o600);
    await writeFile(join(profileHome, "CLAUDE.md"), "local override");
    expect(await readFile(join(hostHome, ".claude", "CLAUDE.md"), "utf8")).toBe(
      "# Host rules\n",
    );

    // Credentials, settings, projects, and non-allowlisted dirs are excluded.
    for (const excluded of [
      ".credentials.json",
      "settings.json",
      "projects",
      "agents",
      "commands",
    ]) {
      await expect(lstat(join(profileHome, excluded))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }

    // Disabling removes unmodified managed snapshots while preserving user edits & local files.
    await syncAgentProfileSharedAssets({
      runtime: "claude",
      profileHome,
      profileDir,
      enabled: false,
      hostHomeDir: hostHome,
    });
    await expect(
      lstat(join(profileHome, "skills", "my-skill", "SKILL.md")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(profileHome, "CLAUDE.md"), "utf8")).toBe(
      "local override",
    );
    expect(await readFile(join(profileHome, "CLAUDE.local.md"), "utf8")).toBe(
      "keep me",
    );
  });

  it("syncs Codex user skills respecting CODEX_HOME override while excluding .system and auth.json", async () => {
    const scratch = await scratchDir("yuki-codex-assets-");
    const hostHome = join(scratch, "host-home");
    const customCodex = join(scratch, "custom-codex");
    const profileDir = join(scratch, "profile");
    const profileHome = join(profileDir, "home");
    await mkdir(join(customCodex, "skills", "custom-skill"), {
      recursive: true,
    });
    await mkdir(join(customCodex, "skills", ".system"), { recursive: true });
    await writeFile(join(customCodex, "AGENTS.md"), "# Custom Codex rules\n");
    await writeFile(
      join(customCodex, "skills", "custom-skill", "SKILL.md"),
      "codex skill",
    );
    await writeFile(join(customCodex, "skills", ".system", "sys.md"), "system");
    await writeFile(join(customCodex, "auth.json"), '{"token":"no"}');
    await mkdir(profileHome, { recursive: true, mode: 0o700 });

    await syncAgentProfileSharedAssets({
      runtime: "codex",
      profileHome,
      profileDir,
      enabled: true,
      hostHomeDir: hostHome,
      hostEnv: { CODEX_HOME: customCodex },
    });

    expect(await readFile(join(profileHome, "AGENTS.md"), "utf8")).toBe(
      "# Custom Codex rules\n",
    );
    expect(
      await readFile(
        join(profileHome, "skills", "custom-skill", "SKILL.md"),
        "utf8",
      ),
    ).toBe("codex skill");
    await expect(
      lstat(join(profileHome, "skills", ".system")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(join(profileHome, "auth.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("rejects symlink intermediate directories and fails closed on corrupted marker files", async () => {
    const scratch = await scratchDir("yuki-shared-hardening-");
    const hostHome = join(scratch, "host-home");
    const escapeDir = join(scratch, "outside");
    const profileDir = join(scratch, "profile");
    const profileHome = join(profileDir, "home");
    await mkdir(join(hostHome, ".claude", "skills", "s1"), { recursive: true });
    await writeFile(
      join(hostHome, ".claude", "skills", "s1", "SKILL.md"),
      "hi",
    );
    await mkdir(escapeDir, { recursive: true });
    await mkdir(profileHome, { recursive: true, mode: 0o700 });
    await symlink(escapeDir, join(profileHome, "skills"));

    await expect(
      syncAgentProfileSharedAssets({
        runtime: "claude",
        profileHome,
        profileDir,
        enabled: true,
        hostHomeDir: hostHome,
      }),
    ).rejects.toThrow(/symlink intermediate path/iu);

    // Corrupted marker fails closed on disable instead of silently leaving files behind.
    const markersDir = join(profileDir, "shared-asset-markers");
    await mkdir(markersDir, { recursive: true, mode: 0o700 });
    await writeFile(join(markersDir, "broken.json"), "{not-valid-json");
    await expect(
      syncAgentProfileSharedAssets({
        runtime: "claude",
        profileHome,
        profileDir,
        enabled: false,
        hostHomeDir: hostHome,
      }),
    ).rejects.toThrow(/Corrupted shared asset marker/iu);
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
    if (r1.kind !== "pending" || r2.kind !== "pending") {
      return;
    }

    // Cross-profile ticket polling is rejected.
    expect(
      await admin.run(
        runtime,
        { action: "poll", ticket: r1.ticket },
        { profileId: p2 },
      ),
    ).toEqual({ kind: "failed", reason: "expired" });

    await admin.cancelProfile("claude", p1);
    await admin.cancelProfile("claude", p2);
    expect(seenEnvs).toHaveLength(2);
    admin.dispose();
  });

  it("blocks late login start when cancelProfile runs during installation probe", async () => {
    const admin = new RuntimeAdmin();
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    let loginCalls = 0;
    const runtime = stubRuntime({
      installation: async () => {
        await probeGate;
        return {
          kind: "available",
          via: "executable",
          command: "claude",
          source: "path",
          version: "2.1.337",
        };
      },
      login: async () => {
        loginCalls += 1;
        return { kind: "logged_in" };
      },
    });

    const profileId = randomUUID();
    const loginPromise = admin.run(
      runtime,
      { action: "login", confirmed: true },
      { profileId, env: { CLAUDE_CONFIG_DIR: "/tmp/p-race" } },
    );
    await admin.cancelProfile("claude", profileId);
    releaseProbe();
    const result = await loginPromise;
    expect(result).toEqual({ kind: "done", status: "cancelled" });
    expect(loginCalls).toBe(0);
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
      timeoutMs: 5000,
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

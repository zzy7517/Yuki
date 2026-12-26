/*
 * Isolated per-account runtime profile storage and environment construction.
 *
 * Shared by the host (for `<dataDir>/agent-profiles/<runtime>/<profileId>/`) and
 * the remote daemon (for `~/.yuki-remote/agent-profiles/<runtime>/<profileId>/`).
 * Every private root and child directory is enforced to mode `0o700` with symlinks
 * rejected. Credentials and filesystem paths never cross the wire.
 */
import type { Runtime, SessionOptions } from "@botiverse/oar";
import {
  isIsolatedProfileRuntime,
  type IsolatedProfileRuntime,
} from "@yuki/client-contracts";
import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { syncAgentProfileSharedAssets } from "./agent-profile-shared-assets";

declare const canonicalProfileHomeBrand: unique symbol;

/** Verified canonical non-symlink `<profileDir>/home` path with trailing separators stripped. */
export type CanonicalProfileHome = string & {
  readonly [canonicalProfileHomeBrand]: true;
};

/** OAR environment overlay (`string` sets, `null` removes from child environment). */
export type ProfileEnvOverlay = Record<string, string | null>;

export interface PreparedAgentProfile {
  readonly runtime: IsolatedProfileRuntime;
  readonly profileId: string;
  readonly profileDir: string;
  readonly home: CanonicalProfileHome;
  readonly env: ProfileEnvOverlay;
}

export interface RemoveAgentProfileResult {
  readonly removed: boolean;
  readonly credentialsCleared: boolean;
}

export class ProfileStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileStorageError";
  }
}

export class ProfileRemovedError extends Error {
  constructor(message = "This isolated account profile was removed.") {
    super(message);
    this.name = "ProfileRemovedError";
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidProfileId(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

/**
 * Strip trailing path separators while keeping filesystem roots (`/`, `C:\`).
 * Ensures macOS Keychain path-hash lookups for `CLAUDE_CONFIG_DIR` stay consistent.
 */
export function canonicalizeProfileHomePath(
  dirPath: string,
): CanonicalProfileHome {
  const resolved = path.resolve(dirPath);
  const root = path.parse(resolved).root;
  let end = resolved.length;
  while (
    end > root.length &&
    (resolved[end - 1] === "/" || resolved[end - 1] === "\\")
  ) {
    end -= 1;
  }
  return resolved.slice(0, end) as CanonicalProfileHome;
}

/**
 * Claude Code OAuth, API key, provider-routing, and model-override variables
 * scrubbed when launching an isolated profile so ambient shell credentials never
 * shadow `CLAUDE_CONFIG_DIR`.
 */
const CLAUDE_AUTH_ROUTING_KEYS = [
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
  "CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_CUSTOM_OAUTH_URL",
  "CLAUDE_CODE_OAUTH_CLIENT_ID",
  "CLAUDE_CODE_OAUTH_SCOPES",
  "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
  "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
  "CLAUDE_CODE_HOST_CREDS_FILE",
  "CLAUDE_CODE_API_BASE_URL",
  "CLAUDE_CODE_USE_GATEWAY",
  "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
  "CLAUDE_BG_AUTH_SNAPSHOT_PATH",
  "CLAUDE_CODE_FEDERATION_CACHE_DIR",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_UNIX_SOCKET",
  "ANTHROPIC_PROFILE",
  "ANTHROPIC_IDENTITY_TOKEN",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_WORKSPACE_ID",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_BEDROCK_MANTLE_BASE_URL",
  "ANTHROPIC_AWS_BASE_URL",
  "ANTHROPIC_AWS_API_KEY",
  "ANTHROPIC_AWS_WORKSPACE_ID",
  "ANTHROPIC_VERTEX_BASE_URL",
  "ANTHROPIC_GOOGLE_CLOUD_BASE_URL",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "ANTHROPIC_GOOGLE_CLOUD_PROJECT",
  "ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID",
  "ANTHROPIC_GOOGLE_CLOUD_LOCATION",
  "ANTHROPIC_FOUNDRY_BASE_URL",
  "ANTHROPIC_FOUNDRY_RESOURCE",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "CLAUDE_CODE_SKIP_VERTEX_AUTH",
  "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
  "CLAUDE_CODE_SKIP_MANTLE_AUTH",
  "CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH",
  "CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLOUD_ML_REGION",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
] as const;

const CODEX_AUTH_ROUTING_KEYS = [
  "CODEX_HOME",
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN",
  "CODEX_CONFIG",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_ORG_ID",
  "OPENAI_ORGANIZATION",
  "OPENAI_PROJECT",
  "MODEL_PROVIDER",
  "DEFAULT_AUTH_REQUEST",
] as const;

const GROK_AUTH_ROUTING_KEYS = [
  "GROK_HOME",
  "XAI_API_KEY",
  "XAI_BASE_URL",
] as const;

const CLAUDE_PRESERVED_LOCATORS = new Set(["CLAUDE_CODE_EXECUTABLE"]);
const CODEX_PRESERVED_LOCATORS = new Set(["CODEX_PATH"]);
const GROK_PRESERVED_LOCATORS = new Set([
  "GROK_PATH",
  "GROK_DISABLE_AUTOUPDATER",
]);

/**
 * Build an OAR `SessionOptions.env` overlay that isolates the given runtime to
 * `home` while scrubbing inherited OAuth/API-key/provider-routing variables.
 */
export function buildProfileEnvOverlay(
  runtime: IsolatedProfileRuntime,
  home: CanonicalProfileHome,
  options: {
    readonly inherited?: NodeJS.ProcessEnv;
    readonly scrubProcessInjection?: boolean;
  } = {},
): ProfileEnvOverlay {
  const inherited = options.inherited ?? process.env;
  const overlay: ProfileEnvOverlay = {};

  if (options.scrubProcessInjection === true) {
    for (const key of Object.keys(inherited)) {
      if (/^(DYLD_|NODE_OPTIONS$|LD_PRELOAD$|LD_LIBRARY_PATH$)/i.test(key)) {
        overlay[key] = null;
      }
    }
  }

  const canonical = canonicalizeProfileHomePath(home);

  switch (runtime) {
    case "claude": {
      for (const key of CLAUDE_AUTH_ROUTING_KEYS) overlay[key] = null;
      for (const key of Object.keys(inherited)) {
        if (
          /^(CLAUDE_|ANTHROPIC_)/i.test(key) &&
          !CLAUDE_PRESERVED_LOCATORS.has(key.toUpperCase())
        ) {
          overlay[key] = null;
        }
      }
      overlay.CLAUDE_CONFIG_DIR = canonical;
      return overlay;
    }
    case "codex": {
      for (const key of CODEX_AUTH_ROUTING_KEYS) overlay[key] = null;
      for (const key of Object.keys(inherited)) {
        if (
          /^(CODEX_|OPENAI_)/i.test(key) &&
          !CODEX_PRESERVED_LOCATORS.has(key.toUpperCase())
        ) {
          overlay[key] = null;
        }
      }
      overlay.CODEX_HOME = canonical;
      return overlay;
    }
    case "grok": {
      for (const key of GROK_AUTH_ROUTING_KEYS) overlay[key] = null;
      for (const key of Object.keys(inherited)) {
        if (
          /^(GROK_|XAI_)/i.test(key) &&
          !GROK_PRESERVED_LOCATORS.has(key.toUpperCase())
        ) {
          overlay[key] = null;
        }
      }
      overlay.GROK_HOME = canonical;
      return overlay;
    }
  }
}

/**
 * Merge an existing session env overlay with an isolated profile overlay so the
 * profile's credential isolation and scrubbing always take precedence over
 * ambient/login-shell overrides while preserving unrelated session vars (such as
 * LayerFS or Rust build acceleration).
 */
export function applyProfileEnvOverlay(
  base: SessionOptions["env"],
  profileOverlay: ProfileEnvOverlay,
): ProfileEnvOverlay {
  return {
    ...(base ?? {}),
    ...profileOverlay,
  };
}

class KeyedOperationLock {
  readonly #operations = new Map<string, Promise<unknown>>();

  exclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#operations.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(task);
    this.#operations.set(key, current);
    void current
      .finally(() => {
        if (this.#operations.get(key) === current) {
          this.#operations.delete(key);
        }
      })
      .catch(() => undefined);
    return current;
  }
}

interface StoredProfileRecord {
  readonly version: 1;
  readonly runtime: IsolatedProfileRuntime;
  readonly profileId: string;
  readonly state: "active" | "removed";
  readonly credentialsRemoved?: boolean;
}

function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined
    : undefined;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return false;
    throw error;
  }
}

async function ensurePrivateDirMode(dirPath: string): Promise<void> {
  if (process.platform === "win32") return;
  try {
    await chmod(dirPath, 0o700);
  } catch {
    // Best-effort on filesystems that ignore POSIX mode bits.
  }
}

async function ensurePrivateRoot(rootDir: string): Promise<string> {
  const existing = await lstat(rootDir).catch((error: unknown) => {
    if (errnoCode(error) === "ENOENT") return undefined;
    throw error;
  });
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new ProfileStorageError(
        "Agent profile storage root cannot be a symbolic link",
      );
    }
    await ensurePrivateDirMode(rootDir);
    return canonicalizeProfileHomePath(await realpath(rootDir));
  }
  await mkdir(rootDir, { recursive: true, mode: 0o700 });
  const created = await lstat(rootDir);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new ProfileStorageError(
      "Agent profile storage root cannot be a symbolic link",
    );
  }
  await ensurePrivateDirMode(rootDir);
  return canonicalizeProfileHomePath(await realpath(rootDir));
}

async function ensurePrivateChildDir(
  canonicalParent: string,
  childName: string,
  errorMessage: string,
): Promise<string> {
  const dirPath = path.join(canonicalParent, childName);
  await mkdir(dirPath, { mode: 0o700 }).catch((error: unknown) => {
    if (errnoCode(error) !== "EEXIST") throw error;
  });
  const statInfo = await lstat(dirPath);
  if (statInfo.isSymbolicLink() || !statInfo.isDirectory()) {
    throw new ProfileStorageError(errorMessage);
  }
  const resolved = canonicalizeProfileHomePath(await realpath(dirPath));
  if (resolved !== canonicalizeProfileHomePath(dirPath)) {
    throw new ProfileStorageError(errorMessage);
  }
  await ensurePrivateDirMode(dirPath);
  return resolved;
}

async function writeJsonAtomic(
  directory: string,
  fileName: string,
  payload: unknown,
): Promise<void> {
  const temporary = path.join(directory, `${fileName}-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(payload), {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporary, path.join(directory, fileName));
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readProfileRecord(
  filePath: string,
): Promise<StoredProfileRecord | undefined> {
  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return undefined;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new ProfileStorageError("Agent profile metadata cannot be a symlink");
  }
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as Record<
      string,
      unknown
    >;
    if (
      parsed.version !== 1 ||
      !isIsolatedProfileRuntime(parsed.runtime) ||
      !isValidProfileId(parsed.profileId) ||
      (parsed.state !== "active" && parsed.state !== "removed")
    ) {
      throw new ProfileStorageError("Invalid agent profile metadata");
    }
    return {
      version: 1,
      runtime: parsed.runtime,
      profileId: parsed.profileId,
      state: parsed.state,
      ...(typeof parsed.credentialsRemoved === "boolean"
        ? { credentialsRemoved: parsed.credentialsRemoved }
        : {}),
    };
  } catch (error) {
    if (error instanceof ProfileStorageError) throw error;
    throw new ProfileStorageError("Agent profile metadata could not be read");
  }
}

export interface AgentProfileStoreOptions {
  readonly hostHomeDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly inheritedEnv?: () => NodeJS.ProcessEnv;
}

/**
 * Manages isolated `<root>/<runtime>/<profileId>/home` directories on one
 * execution machine (either the primary host or an SSH remote daemon).
 */
export class AgentProfileStore {
  readonly #root: string;
  readonly #hostHomeDir: string | undefined;
  readonly #platform: NodeJS.Platform | undefined;
  readonly #inheritedEnv: () => NodeJS.ProcessEnv;
  readonly #lock = new KeyedOperationLock();

  constructor(rootDir: string, options: AgentProfileStoreOptions = {}) {
    this.#root = rootDir;
    this.#hostHomeDir = options.hostHomeDir;
    this.#platform = options.platform;
    this.#inheritedEnv = options.inheritedEnv ?? (() => process.env);
  }

  get root(): string {
    return this.#root;
  }

  async #profileDir(
    runtime: IsolatedProfileRuntime,
    profileId: string,
  ): Promise<string> {
    if (!isIsolatedProfileRuntime(runtime)) {
      throw new ProfileStorageError(
        `Runtime ${String(runtime)} does not support isolated account profiles`,
      );
    }
    if (!isValidProfileId(profileId)) {
      throw new ProfileStorageError("Invalid agent profile identifier");
    }
    const root = await ensurePrivateRoot(this.#root);
    const runtimeRoot = await ensurePrivateChildDir(
      root,
      runtime,
      "Agent profile runtime directory is not a private directory",
    );
    return await ensurePrivateChildDir(
      runtimeRoot,
      profileId,
      "Agent profile directory is not a private directory",
    );
  }

  /**
   * Ensure the profile directory and `0o700` home exist, synchronize optional
   * read-only shared host assets, and return the canonical isolation env overlay.
   */
  async prepare(
    runtime: IsolatedProfileRuntime,
    profileId: string,
    options: {
      readonly sharedHostAssets?: boolean;
      readonly syncSharedAssets?: boolean;
      readonly scrubProcessInjection?: boolean;
    } = {},
  ): Promise<PreparedAgentProfile> {
    return await this.#lock.exclusive(`${runtime}:${profileId}`, async () => {
      const profileDir = await this.#profileDir(runtime, profileId);
      if (await pathExists(path.join(profileDir, "removing.json"))) {
        throw new ProfileRemovedError();
      }
      const existing = await readProfileRecord(
        path.join(profileDir, "profile.json"),
      );
      if (existing) {
        if (existing.runtime !== runtime || existing.profileId !== profileId) {
          throw new ProfileStorageError("Agent profile metadata mismatch");
        }
        if (existing.state === "removed") {
          throw new ProfileRemovedError();
        }
      } else {
        await writeJsonAtomic(profileDir, "profile.json", {
          version: 1,
          runtime,
          profileId,
          state: "active",
        } satisfies StoredProfileRecord);
      }

      const home = (await ensurePrivateChildDir(
        profileDir,
        "home",
        "Agent profile home is not a private directory",
      )) as CanonicalProfileHome;

      if (options.syncSharedAssets !== false) {
        await syncAgentProfileSharedAssets({
          runtime,
          profileHome: home,
          profileDir,
          enabled: options.sharedHostAssets === true,
          ...(this.#hostHomeDir === undefined
            ? {}
            : { hostHomeDir: this.#hostHomeDir }),
          ...(this.#platform === undefined ? {} : { platform: this.#platform }),
        });
      }

      const env = buildProfileEnvOverlay(runtime, home, {
        inherited: this.#inheritedEnv(),
        ...(options.scrubProcessInjection === undefined
          ? {}
          : { scrubProcessInjection: options.scrubProcessInjection }),
      });

      return { runtime, profileId, profileDir, home, env };
    });
  }

  /**
   * Mark a profile removed, run the runtime's native logout inside its isolated
   * environment (cleaning up macOS Keychain / keyring / OAuth tokens), and delete
   * its `home/` and shared-asset markers while preserving conversation history in host DB.
   */
  async remove(
    runtime: IsolatedProfileRuntime,
    profileId: string,
    options: {
      readonly runtimeImpl?: Runtime;
      readonly timeoutMs?: number;
    } = {},
  ): Promise<RemoveAgentProfileResult> {
    if (!isIsolatedProfileRuntime(runtime)) {
      throw new ProfileStorageError(
        `Runtime ${String(runtime)} does not support isolated account profiles`,
      );
    }
    if (!isValidProfileId(profileId)) {
      throw new ProfileStorageError("Invalid agent profile identifier");
    }
    return await this.#lock.exclusive(`${runtime}:${profileId}`, async () => {
      if (!(await pathExists(this.#root))) {
        return { removed: true, credentialsCleared: true };
      }
      const root = await ensurePrivateRoot(this.#root);
      const rawDir = path.join(root, runtime, profileId);
      if (!(await pathExists(rawDir))) {
        return { removed: true, credentialsCleared: true };
      }
      const profileDir = await this.#profileDir(runtime, profileId);
      const existing = await readProfileRecord(
        path.join(profileDir, "profile.json"),
      );
      if (existing?.credentialsRemoved === true) {
        return { removed: true, credentialsCleared: true };
      }

      const tombstone = path.join(profileDir, "removing.json");
      if (!(await pathExists(tombstone))) {
        await writeJsonAtomic(profileDir, "removing.json", {
          version: 1,
          removing: true,
        });
      }
      await writeJsonAtomic(profileDir, "profile.json", {
        version: 1,
        runtime,
        profileId,
        state: "removed",
      } satisfies StoredProfileRecord);

      const home = canonicalizeProfileHomePath(path.join(profileDir, "home"));
      let credentialsCleared = true;

      if (options.runtimeImpl?.logout && (await pathExists(home))) {
        const homeStat = await lstat(home);
        if (!homeStat.isSymbolicLink() && homeStat.isDirectory()) {
          try {
            const found = await options.runtimeImpl.installation?.({
              timeoutMs: 15_000,
            });
            if (found?.kind === "available") {
              const env = buildProfileEnvOverlay(runtime, home, {
                inherited: this.#inheritedEnv(),
                scrubProcessInjection: true,
              });
              const result = await options.runtimeImpl.logout(found, {
                env,
                timeoutMs: options.timeoutMs ?? 30_000,
              });
              if (result.kind !== "logged_out") {
                credentialsCleared = false;
              }
            }
          } catch {
            credentialsCleared = false;
          }
        }
      }

      await rm(home, { recursive: true, force: true });
      await rm(path.join(profileDir, "shared-asset-markers"), {
        recursive: true,
        force: true,
      });
      await rm(tombstone, { force: true });
      await writeJsonAtomic(profileDir, "profile.json", {
        version: 1,
        runtime,
        profileId,
        state: "removed",
        credentialsRemoved: credentialsCleared,
      } satisfies StoredProfileRecord);

      return { removed: true, credentialsCleared };
    });
  }
}

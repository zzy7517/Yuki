/*
 * Isolated per-account runtime profile storage and environment construction.
 *
 * Shared by the host (for `<dataDir>/agent-profiles/<runtime>/<profileId>/`) and
 * the remote daemon (for `~/.yuki-remote/agent-profiles/<runtime>/<profileId>/`).
 * Every private root and child directory is enforced to mode `0o700` with symlinks
 * rejected. Credentials and filesystem paths never cross the wire.
 */
import {
  isIsolatedProfileRuntime,
  type IsolatedProfileRuntime,
} from "@yuki/client-contracts";
import type { ProfileLogoutRuntime, SessionEnvOverlay } from "./contracts";
import { lstat, mkdir, readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { syncAgentProfileSharedAssets } from "./agent-profile-shared-assets";
import {
  enforcePrivateDirMode,
  errnoCode,
  writeJsonAtomic,
} from "./profile-fs";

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

export type ProfileCleanupStatus = "cleared" | "unverified" | "failed";

export interface RemoveAgentProfileResult {
  readonly removed: boolean;
  readonly credentialsCleared: boolean;
  readonly cleanupStatus: ProfileCleanupStatus;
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
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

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
 * Per-runtime isolation policy: target config-dir env var, prefix sweep for
 * inherited ambient credentials/routing vars, binary locator vars to preserve,
 * and core explicit keys to scrub even when absent from `process.env` (e.g.
 * login-shell overlays). Target `envVar` is intentionally excluded from
 * `explicitScrubKeys` so it is always inserted last in the overlay.
 */
const PROFILE_ENV_POLICIES: Record<
  IsolatedProfileRuntime,
  {
    readonly envVar: string;
    readonly prefixPattern: RegExp;
    readonly preservedLocators: ReadonlySet<string>;
    readonly explicitScrubKeys: readonly string[];
  }
> = {
  claude: {
    envVar: "CLAUDE_CONFIG_DIR",
    prefixPattern: /^(CLAUDE_|ANTHROPIC_)/iu,
    preservedLocators: new Set(["CLAUDE_CODE_EXECUTABLE"]),
    explicitScrubKeys: [
      "CLAUDE_SECURESTORAGE_CONFIG_DIR",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
      "CLAUDE_CODE_API_BASE_URL",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_CUSTOM_HEADERS",
      "ANTHROPIC_PROFILE",
      "ANTHROPIC_MODEL",
      "AWS_BEARER_TOKEN_BEDROCK",
      "CLOUD_ML_REGION",
    ],
  },
  codex: {
    envVar: "CODEX_HOME",
    prefixPattern: /^(CODEX_|OPENAI_)/iu,
    preservedLocators: new Set(["CODEX_PATH"]),
    explicitScrubKeys: [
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
    ],
  },
  grok: {
    envVar: "GROK_HOME",
    prefixPattern: /^(GROK_|XAI_)/iu,
    preservedLocators: new Set(["GROK_PATH", "GROK_DISABLE_AUTOUPDATER"]),
    explicitScrubKeys: ["XAI_API_KEY", "XAI_BASE_URL"],
  },
};

/**
 * Build an OAR `SessionOptions.env` overlay that isolates the given runtime to
 * `home` while scrubbing inherited OAuth/API-key/provider-routing variables.
 *
 * On Windows, OAR merges overlay keys sequentially and case-insensitively, so
 * all `null` scrubs (including mixed-case variants such as `Codex_Home`) MUST
 * precede the final canonical `policy.envVar` assignment.
 */
export function buildProfileEnvOverlay(
  runtime: IsolatedProfileRuntime,
  home: CanonicalProfileHome,
  options: {
    readonly inherited?: NodeJS.ProcessEnv;
    readonly scrubProcessInjection?: boolean;
    readonly platform?: NodeJS.Platform;
  } = {},
): ProfileEnvOverlay {
  const inherited = options.inherited ?? process.env;
  const platform = options.platform ?? process.platform;
  const overlay: ProfileEnvOverlay = {};

  if (options.scrubProcessInjection === true) {
    for (const key of Object.keys(inherited)) {
      if (/^(DYLD_|NODE_OPTIONS$|LD_PRELOAD$|LD_LIBRARY_PATH$)/iu.test(key)) {
        overlay[key] = null;
      }
    }
  }

  const policy = PROFILE_ENV_POLICIES[runtime];
  const targetUpper = policy.envVar.toUpperCase();
  for (const key of policy.explicitScrubKeys) {
    overlay[key] = null;
  }
  for (const key of Object.keys(inherited)) {
    if (
      policy.prefixPattern.test(key) &&
      !policy.preservedLocators.has(key.toUpperCase())
    ) {
      if (platform === "win32" && key.toUpperCase() === targetUpper) {
        // OAR's win32 merger deletes every case-variant before setting `policy.envVar` below.
        continue;
      }
      if (key === policy.envVar) {
        continue;
      }
      overlay[key] = null;
    }
  }
  overlay[policy.envVar] = canonicalizeProfileHomePath(home);
  return overlay;
}

/**
 * Merge an existing session env overlay with an isolated profile overlay so the
 * profile's credential isolation and scrubbing always take precedence over
 * ambient/login-shell overrides while preserving unrelated session vars (such as
 * LayerFS or Rust build acceleration) and key ordering on Windows.
 */
export function applyProfileEnvOverlay(
  base: SessionEnvOverlay | undefined,
  profileOverlay: ProfileEnvOverlay,
  platform: NodeJS.Platform = process.platform,
): ProfileEnvOverlay {
  const merged: ProfileEnvOverlay = {};
  if (base) {
    const overrideKeys =
      platform === "win32"
        ? new Set(Object.keys(profileOverlay).map((key) => key.toUpperCase()))
        : new Set(Object.keys(profileOverlay));
    for (const [key, value] of Object.entries(base)) {
      const normalized = platform === "win32" ? key.toUpperCase() : key;
      if (overrideKeys.has(normalized)) {
        continue;
      }
      merged[key] = value;
    }
  }
  for (const [key, value] of Object.entries(profileOverlay)) {
    merged[key] = value;
  }
  return merged;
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

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function ensurePrivateRoot(
  rootDir: string,
  platform: NodeJS.Platform,
): Promise<string> {
  const existing = await lstat(rootDir).catch((error: unknown) => {
    if (errnoCode(error) === "ENOENT") {
      return;
    }
    throw error;
  });
  if (!existing) {
    await mkdir(rootDir, { recursive: true, mode: 0o700 });
  }
  const info = existing ?? (await lstat(rootDir));
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new ProfileStorageError(
      "Agent profile storage root cannot be a symbolic link",
    );
  }
  await enforcePrivateDirMode(
    rootDir,
    (message) => new ProfileStorageError(message),
    platform,
  );
  return canonicalizeProfileHomePath(await realpath(rootDir));
}

async function ensurePrivateChildDir(
  canonicalParent: string,
  childName: string,
  errorMessage: string,
  platform: NodeJS.Platform,
): Promise<string> {
  const dirPath = path.join(canonicalParent, childName);
  await mkdir(dirPath, { mode: 0o700 }).catch((error: unknown) => {
    if (errnoCode(error) !== "EEXIST") {
      throw error;
    }
  });
  const statInfo = await lstat(dirPath);
  if (statInfo.isSymbolicLink() || !statInfo.isDirectory()) {
    throw new ProfileStorageError(errorMessage);
  }
  const resolved = canonicalizeProfileHomePath(await realpath(dirPath));
  if (resolved !== canonicalizeProfileHomePath(dirPath)) {
    throw new ProfileStorageError(errorMessage);
  }
  await enforcePrivateDirMode(
    dirPath,
    (message) => new ProfileStorageError(message),
    platform,
  );
  return resolved;
}

async function readProfileRecord(
  filePath: string,
): Promise<StoredProfileRecord | undefined> {
  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return undefined;
    }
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
    if (error instanceof ProfileStorageError) {
      throw error;
    }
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
  readonly #platform: NodeJS.Platform;
  readonly #inheritedEnv: () => NodeJS.ProcessEnv;
  readonly #lock = new KeyedOperationLock();

  constructor(rootDir: string, options: AgentProfileStoreOptions = {}) {
    this.#root = rootDir;
    this.#hostHomeDir = options.hostHomeDir;
    this.#platform = options.platform ?? process.platform;
    this.#inheritedEnv =
      options.inheritedEnv ?? ((): NodeJS.ProcessEnv => process.env);
  }

  /**
   * Resolve the isolated home path for an existing active profile without
   * creating directories or syncing shared assets (for read-only usage queries).
   */
  async existingHome(
    runtime: IsolatedProfileRuntime,
    profileId: string,
  ): Promise<CanonicalProfileHome | undefined> {
    if (!isIsolatedProfileRuntime(runtime) || !isValidProfileId(profileId)) {
      return undefined;
    }
    if (!(await pathExists(this.#root))) {
      return undefined;
    }
    const root = await ensurePrivateRoot(this.#root, this.#platform);
    const homePath = path.join(root, runtime, profileId, "home");
    const info = await lstat(homePath).catch((error: unknown) => {
      if (errnoCode(error) === "ENOENT") {
        return;
      }
      throw error;
    });
    if (!info || info.isSymbolicLink() || !info.isDirectory()) {
      return undefined;
    }
    return canonicalizeProfileHomePath(await realpath(homePath));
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
    const root = await ensurePrivateRoot(this.#root, this.#platform);
    const runtimeRoot = await ensurePrivateChildDir(
      root,
      runtime,
      "Agent profile runtime directory is not a private directory",
      this.#platform,
    );
    return ensurePrivateChildDir(
      runtimeRoot,
      profileId,
      "Agent profile directory is not a private directory",
      this.#platform,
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
    return this.#lock.exclusive(`${runtime}:${profileId}`, async () => {
      const profileDir = await this.#profileDir(runtime, profileId);
      const recordPath = path.join(profileDir, "profile.json");
      const existing = await readProfileRecord(recordPath);
      if (existing) {
        if (existing.runtime !== runtime || existing.profileId !== profileId) {
          throw new ProfileStorageError("Agent profile metadata mismatch");
        }
        if (existing.state === "removed") {
          throw new ProfileRemovedError();
        }
      } else {
        await writeJsonAtomic(recordPath, {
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
        this.#platform,
      )) as CanonicalProfileHome;

      const inherited = this.#inheritedEnv();
      if (options.syncSharedAssets !== false) {
        try {
          await syncAgentProfileSharedAssets({
            runtime,
            profileHome: home,
            profileDir,
            enabled: options.sharedHostAssets === true,
            hostEnv: inherited,
            ...(this.#hostHomeDir === undefined
              ? {}
              : { hostHomeDir: this.#hostHomeDir }),
          });
        } catch (error) {
          if (error instanceof ProfileStorageError) {
            throw error;
          }
          throw new ProfileStorageError(
            error instanceof Error ? error.message : String(error),
          );
        }
      }

      const env = buildProfileEnvOverlay(runtime, home, {
        inherited,
        platform: this.#platform,
        ...(options.scrubProcessInjection === undefined
          ? {}
          : { scrubProcessInjection: options.scrubProcessInjection }),
      });

      return { runtime, profileId, profileDir, home, env };
    });
  }

  /**
   * Mark a profile removed, run the runtime's native logout inside its isolated
   * environment (cleaning up macOS Keychain / keyring / OAuth tokens), and wipe
   * `home/` once logout is verified (or when `force` is requested).
   *
   * Never reports `credentialsCleared: true` when logout was skipped or failed;
   * preserves `home/` on unverified/failed non-forced removal so a retry can
   * still execute native logout against the canonical path hash.
   */
  async remove(
    runtime: IsolatedProfileRuntime,
    profileId: string,
    options: {
      readonly runtimeImpl?: ProfileLogoutRuntime;
      readonly timeoutMs?: number;
      readonly force?: boolean;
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
    return this.#lock.exclusive(`${runtime}:${profileId}`, async () => {
      if (!(await pathExists(this.#root))) {
        return {
          removed: options.force === true,
          credentialsCleared: false,
          cleanupStatus: "unverified",
        };
      }
      const root = await ensurePrivateRoot(this.#root, this.#platform);
      const rawDir = path.join(root, runtime, profileId);
      if (!(await pathExists(rawDir))) {
        return {
          removed: options.force === true,
          credentialsCleared: false,
          cleanupStatus: "unverified",
        };
      }
      const profileDir = await this.#profileDir(runtime, profileId);
      const recordPath = path.join(profileDir, "profile.json");
      const existing = await readProfileRecord(recordPath);
      if (existing?.credentialsRemoved === true) {
        return {
          removed: true,
          credentialsCleared: true,
          cleanupStatus: "cleared",
        };
      }

      await writeJsonAtomic(recordPath, {
        version: 1,
        runtime,
        profileId,
        state: "removed",
      } satisfies StoredProfileRecord);

      const home = canonicalizeProfileHomePath(path.join(profileDir, "home"));
      let cleanupStatus: ProfileCleanupStatus = "unverified";

      if (await pathExists(home)) {
        const homeStat = await lstat(home);
        if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
          cleanupStatus = "failed";
        } else if (options.runtimeImpl?.logout) {
          try {
            const found = await options.runtimeImpl.installation?.({
              timeoutMs: 15_000,
            });
            if (found?.kind === "available") {
              const env = buildProfileEnvOverlay(runtime, home, {
                inherited: this.#inheritedEnv(),
                platform: this.#platform,
                scrubProcessInjection: true,
              });
              const result = await options.runtimeImpl.logout(found, {
                env,
                timeoutMs: options.timeoutMs ?? 30_000,
              });
              cleanupStatus =
                result.kind === "logged_out" ? "cleared" : "failed";
            } else {
              cleanupStatus = "unverified";
            }
          } catch {
            cleanupStatus = "failed";
          }
        } else {
          cleanupStatus = "unverified";
        }
      }

      const credentialsCleared = cleanupStatus === "cleared";
      const wipe = credentialsCleared || options.force === true;
      if (wipe) {
        await rm(home, { recursive: true, force: true });
        await rm(path.join(profileDir, "shared-asset-markers"), {
          recursive: true,
          force: true,
        });
      }
      await writeJsonAtomic(recordPath, {
        version: 1,
        runtime,
        profileId,
        state: "removed",
        credentialsRemoved: credentialsCleared,
      } satisfies StoredProfileRecord);

      return { removed: wipe, credentialsCleared, cleanupStatus };
    });
  }
}

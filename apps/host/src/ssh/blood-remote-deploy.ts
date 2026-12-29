/*
 * Wave 6 N5: SSH Native Blood Binary Deployment & Atomic Rollback.
 *
 * Pure, testable deployment state machine + executor interface for deploying
 * `yuki-server` to verified remote SSH hosts (Linux x64, glibc >= 2.34):
 * - Probes remote `uname -s`, `uname -m`, and `ldd --version`.
 * - Unverified or incompatible platforms (macOS Intel/Apple Silicon, musl, ARM,
 *   glibc < 2.34, unknown libc) cleanly fall back to the existing two-file JS
 *   remote deployment channel without touching remote native state.
 * - Verifies SHA-256 digest of the staged binary BEFORE atomic `mv` into a
 *   versioned cache directory (`<remoteRoot>/versions/blood-<sha256>/yuki-server`).
 * - Check the private candidate before publishing. A failed attempt can discard its
 *   staging directory but never rewinds another deployment's active symlink.
 */
import { createHash, randomUUID } from "node:crypto";
import { shellQuote } from "./run";
import { afterFence, FENCE } from "./shell-output";
import { HASH, type LinkAccess } from "./transfer";

/** Minimum glibc version required for the native Linux x64 Blood `yuki-server` binary. */
export const BLOOD_REMOTE_MIN_GLIBC = "2.34";

/** Raw platform probe output collected on the remote host. */
export interface RemotePlatformProbe {
  readonly unameS: string;
  readonly unameM: string;
  readonly lddVersionOutput: string;
}

export type RemoteLibcKind = "glibc" | "musl" | "unknown";

export interface ParsedLddInfo {
  readonly libc: RemoteLibcKind;
  readonly glibcVersion: string | null;
}

export type FallbackChannelReason =
  | "unsupported_os"
  | "unsupported_arch"
  | "musl_libc"
  | "unknown_libc"
  | "glibc_too_old";

export type PlatformNegotiation =
  | {
      readonly channel: "blood-native";
      readonly target: "linux-x64-glibc";
      readonly os: "linux";
      readonly arch: "x86_64";
      readonly libc: "glibc";
      readonly glibcVersion: string;
    }
  | {
      readonly channel: "two-file-js";
      readonly reason: FallbackChannelReason;
      readonly detail: string;
      readonly os: string;
      readonly arch: string;
      readonly libc: RemoteLibcKind;
      readonly glibcVersion: string | null;
    };

export interface KnownGoodGeneration {
  readonly sha256: string;
  readonly versionDir: string;
  readonly binaryPath: string;
  readonly version?: string | undefined;
}

export interface RemoteGenerationState {
  readonly active: KnownGoodGeneration | null;
  readonly drainingDirs: ReadonlySet<string>;
  readonly existingVersionDirs: readonly string[];
}

export interface StagedBinaryResult {
  readonly stagedPath: string;
  readonly remoteSha256: string;
}

export interface HealthCheckResult {
  readonly ok: boolean;
  readonly version: string;
  readonly detail: string;
}

export interface TwoFileFallbackResult {
  readonly channel: "two-file-js";
  readonly delegated: boolean;
  readonly note: string;
}

export type BloodRemoteDeployPhase =
  | "probing"
  | "fallback_two_file_js"
  | "inspecting_state"
  | "already_current"
  | "deferred"
  | "staging"
  | "verifying_sha256"
  | "rejected_sha256"
  | "promoting"
  | "health_checking"
  | "rolling_back"
  | "rolled_back"
  | "pruning"
  | "deployed";

export interface BloodRemoteDeployExecutor {
  probePlatform(): Promise<RemotePlatformProbe>;
  readState(remoteRoot: string): Promise<RemoteGenerationState>;
  stageBinary(
    remoteRoot: string,
    versionDir: string,
    bytes: Buffer,
  ): Promise<StagedBinaryResult>;
  cleanupStaging(stagedPath: string): Promise<void>;
  promoteAtomic(params: {
    readonly remoteRoot: string;
    readonly stagedPath: string;
    readonly versionDir: string;
    readonly targetBinaryPath: string;
    readonly sha256: string;
    readonly previous: KnownGoodGeneration | null;
  }): Promise<void>;
  healthCheck(
    binaryPath: string,
    socketPath: string | null,
  ): Promise<HealthCheckResult>;
  pruneInactiveGenerations?(params: {
    readonly activePath: string;
    readonly remoteRoot: string;
    readonly prunableDirs: readonly string[];
    readonly keepDirs: ReadonlySet<string>;
    readonly drainingDirs: ReadonlySet<string>;
  }): Promise<readonly string[]>;
  fallbackTwoFileJs?(
    negotiation: Extract<
      PlatformNegotiation,
      { readonly channel: "two-file-js" }
    >,
  ): Promise<TwoFileFallbackResult>;
}

export interface BloodRemoteDeployOptions {
  readonly remoteRoot: string;
  readonly binaryBytes: Buffer;
  readonly expectedSha256: string;
  readonly socketPath?: string | null | undefined;
  readonly executor: BloodRemoteDeployExecutor;
  /** On update an older daemon may still own live work. Keep that connection and its binary. */
  readonly handshake?: (
    binaryPath: string,
    active: KnownGoodGeneration | null,
  ) => Promise<"ready" | "defer">;
}

export type BloodRemoteDeployResult =
  | {
      readonly outcome: "deployed";
      readonly negotiation: Extract<
        PlatformNegotiation,
        { readonly channel: "blood-native" }
      >;
      readonly active: KnownGoodGeneration;
      readonly previous: KnownGoodGeneration | null;
      readonly prunedDirs: readonly string[];
      readonly preservedDrainingDirs: readonly string[];
      readonly transitions: readonly BloodRemoteDeployPhase[];
    }
  | {
      readonly outcome: "already_current" | "deferred";
      readonly negotiation: Extract<
        PlatformNegotiation,
        { readonly channel: "blood-native" }
      >;
      readonly active: KnownGoodGeneration;
      readonly preservedDrainingDirs: readonly string[];
      readonly transitions: readonly BloodRemoteDeployPhase[];
    }
  | {
      readonly outcome: "fallback_two_file_js";
      readonly negotiation: Extract<
        PlatformNegotiation,
        { readonly channel: "two-file-js" }
      >;
      readonly fallback: TwoFileFallbackResult;
      readonly transitions: readonly BloodRemoteDeployPhase[];
    }
  | {
      readonly outcome: "rejected_sha256";
      readonly negotiation: Extract<
        PlatformNegotiation,
        { readonly channel: "blood-native" }
      >;
      readonly expectedSha256: string;
      readonly actualSha256: string;
      readonly activePreserved: KnownGoodGeneration | null;
      readonly preservedDrainingDirs: readonly string[];
      readonly transitions: readonly BloodRemoteDeployPhase[];
    }
  | {
      readonly outcome: "rolled_back";
      readonly negotiation: Extract<
        PlatformNegotiation,
        { readonly channel: "blood-native" }
      >;
      readonly reason: string;
      readonly failedSha256: string;
      readonly rolledBackTo: KnownGoodGeneration | null;
      readonly preservedDrainingDirs: readonly string[];
      readonly transitions: readonly BloodRemoteDeployPhase[];
    };

/** Normalize a POSIX remote path (collapse duplicate slashes, trim trailing `/` except root). */
export function normalizeRemotePath(raw: string): string {
  const collapsed = raw.replaceAll(/\/+/gu, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/+$/u, "") : collapsed;
}

/** Parse `ldd --version` output to classify libc (`glibc` / `musl` / `unknown`) and glibc version. */
export function parseLddVersion(output: string): ParsedLddInfo {
  const text = output.trim();
  if (text === "") {
    return { libc: "unknown", glibcVersion: null };
  }
  if (/musl/iu.test(text)) {
    return { libc: "musl", glibcVersion: null };
  }
  const firstLine = (text.split(/\r?\n/u)[0] ?? "").trim();
  // Anchor strictly to GNU `ldd (<brand> glibc|GNU libc|EGLIBC ...) <major.minor[.patch]>`
  // so error output like `error: /opt/glibc-2.39/bin/ldd: permission denied` fails closed.
  const gnuMatch =
    /^ldd\s*\([^)]*(?:glibc|gnu libc|eglibc)[^)]*\)\s+(\d+\.\d+)(?:\.\d+)?$/iu.exec(
      firstLine,
    );
  if (gnuMatch?.[1] !== undefined) {
    return { libc: "glibc", glibcVersion: gnuMatch[1] };
  }
  return { libc: "unknown", glibcVersion: null };
}

/** Compare dotted numeric version tuples (`"2.35"` vs `"2.34"`). */
export function compareVersionTuple(a: string, b: string): number {
  const pa = a.split(".");
  const pb = b.split(".");
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const sa = pa[i] ?? "0";
    const sb = pb[i] ?? "0";
    if (!/^\d+$/u.test(sa) || !/^\d+$/u.test(sb)) {
      return -1;
    }
    const va = Math.trunc(Number(sa));
    const vb = Math.trunc(Number(sb));
    if (va !== vb) {
      return va < vb ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Pure platform/arch/glibc negotiation:
 * Only verified Linux x86_64 + glibc >= 2.34 targets use the native Blood binary channel;
 * every other platform (macOS Intel/ARM, musl, ARM Linux, older glibc, unknown libc)
 * cleanly falls back to the existing two-file JS remote channel.
 */
export function negotiateRemoteChannel(
  probe: RemotePlatformProbe,
): PlatformNegotiation {
  const os = probe.unameS.trim().toLowerCase();
  const arch = probe.unameM.trim().toLowerCase();
  const ldd = parseLddVersion(probe.lddVersionOutput);

  if (os !== "linux") {
    return {
      channel: "two-file-js",
      reason: "unsupported_os",
      detail: `remote OS '${probe.unameS.trim() || "unknown"}' is not verified for native Blood binary; falling back to two-file JS channel`,
      os,
      arch,
      libc: ldd.libc,
      glibcVersion: ldd.glibcVersion,
    };
  }
  if (arch !== "x86_64" && arch !== "amd64") {
    return {
      channel: "two-file-js",
      reason: "unsupported_arch",
      detail: `remote architecture '${probe.unameM.trim() || "unknown"}' is not verified for native Blood binary; falling back to two-file JS channel`,
      os,
      arch,
      libc: ldd.libc,
      glibcVersion: ldd.glibcVersion,
    };
  }
  if (ldd.libc === "musl") {
    return {
      channel: "two-file-js",
      reason: "musl_libc",
      detail: "remote host uses musl libc; falling back to two-file JS channel",
      os,
      arch,
      libc: "musl",
      glibcVersion: null,
    };
  }
  if (ldd.libc !== "glibc" || ldd.glibcVersion === null) {
    return {
      channel: "two-file-js",
      reason: "unknown_libc",
      detail:
        "could not verify glibc version on remote host; falling back to two-file JS channel",
      os,
      arch,
      libc: ldd.libc,
      glibcVersion: ldd.glibcVersion,
    };
  }
  if (compareVersionTuple(ldd.glibcVersion, BLOOD_REMOTE_MIN_GLIBC) < 0) {
    return {
      channel: "two-file-js",
      reason: "glibc_too_old",
      detail: `remote glibc ${ldd.glibcVersion} is older than required ${BLOOD_REMOTE_MIN_GLIBC}; falling back to two-file JS channel`,
      os,
      arch,
      libc: "glibc",
      glibcVersion: ldd.glibcVersion,
    };
  }
  return {
    channel: "blood-native",
    target: "linux-x64-glibc",
    os: "linux",
    arch: "x86_64",
    libc: "glibc",
    glibcVersion: ldd.glibcVersion,
  };
}

/**
 * Pure generation-pruning filter enforcing Postmortem 094/099:
 * NEVER returns the active generation, previous known-good generation,
 * or ANY generation marked draining.
 */
export function selectPrunableGenerations(
  existingVersionDirs: readonly string[],
  keepDirs: ReadonlySet<string>,
  drainingDirs: ReadonlySet<string>,
): readonly string[] {
  const normKeep = new Set([...keepDirs].map((d) => normalizeRemotePath(d)));
  const normDraining = new Set(
    [...drainingDirs].map((d) => normalizeRemotePath(d)),
  );
  const out: string[] = [];
  for (const dir of existingVersionDirs) {
    if (dir === "") {
      continue;
    }
    const normDir = normalizeRemotePath(dir);
    if (normKeep.has(normDir) || normDraining.has(normDir)) {
      continue;
    }
    out.push(normDir);
  }
  return out;
}

/** Versioned remote cache directory path for a verified binary digest. */
export function bloodVersionDirOf(remoteRoot: string, sha256: string): string {
  if (!HASH.test(sha256)) {
    throw new Error(`Invalid Blood remote binary sha256: ${sha256}`);
  }
  const cleanRoot = normalizeRemotePath(remoteRoot);
  return `${cleanRoot}/versions/blood-${sha256}`;
}

/**
 * Publish only verified candidates. Rollback never modifies the active pointer.
 */
export async function deployBloodRemoteBinary(
  options: BloodRemoteDeployOptions,
): Promise<BloodRemoteDeployResult> {
  const expectedSha256 = options.expectedSha256.toLowerCase();
  if (!HASH.test(expectedSha256)) {
    throw new Error(`Invalid expectedSha256 digest: ${options.expectedSha256}`);
  }
  const localDigest = createHash("sha256")
    .update(options.binaryBytes)
    .digest("hex");
  if (localDigest !== expectedSha256) {
    throw new Error(
      `Local binary digest ${localDigest} does not match expectedSha256 ${expectedSha256}`,
    );
  }

  const transitions: BloodRemoteDeployPhase[] = [];
  const { executor } = options;
  const remoteRoot = normalizeRemotePath(options.remoteRoot);
  const socketPath = options.socketPath ?? null;

  // 1. Platform / arch / glibc negotiation.
  transitions.push("probing");
  const probe = await executor.probePlatform();
  const negotiation = negotiateRemoteChannel(probe);
  if (negotiation.channel === "two-file-js") {
    transitions.push("fallback_two_file_js");
    const fallback: TwoFileFallbackResult =
      executor.fallbackTwoFileJs !== undefined
        ? await executor.fallbackTwoFileJs(negotiation)
        : {
            channel: "two-file-js",
            delegated: false,
            note: negotiation.detail,
          };
    return {
      outcome: "fallback_two_file_js",
      negotiation,
      fallback,
      transitions,
    };
  }

  // 2. Inspect currently active and draining generations (Postmortem 094/099).
  transitions.push("inspecting_state");
  const state = await executor.readState(remoteRoot);
  const preservedDrainingDirs = [...state.drainingDirs];

  // If the desired SHA-256 is already active AND passes health check, reuse in place.
  if (state.active !== null && state.active.sha256 === expectedSha256) {
    transitions.push("health_checking");
    const existingHealth = await executor.healthCheck(
      state.active.binaryPath,
      socketPath,
    );
    if (existingHealth.ok) {
      await options.handshake?.(state.active.binaryPath, state.active);
      transitions.push("already_current");
      return {
        outcome: "already_current",
        negotiation,
        active: {
          ...state.active,
          version: existingHealth.version,
        },
        preservedDrainingDirs,
        transitions,
      };
    }
  }

  // 3. Stage binary in an isolated staging path on the remote filesystem.
  const versionDir = bloodVersionDirOf(remoteRoot, expectedSha256);
  const targetBinaryPath = `${versionDir}/yuki-server`;
  transitions.push("staging");
  const staged = await executor.stageBinary(
    remoteRoot,
    versionDir,
    options.binaryBytes,
  );

  // 4. Verify SHA-256 on staged bytes BEFORE atomic promotion.
  transitions.push("verifying_sha256");
  const actualSha256 = staged.remoteSha256.trim().toLowerCase();
  if (actualSha256 !== expectedSha256) {
    await executor.cleanupStaging(staged.stagedPath);
    transitions.push("rejected_sha256");
    return {
      outcome: "rejected_sha256",
      negotiation,
      expectedSha256,
      actualSha256,
      activePreserved: state.active,
      preservedDrainingDirs,
      transitions,
    };
  }

  transitions.push("health_checking");
  let health: HealthCheckResult = { ok: false, version: "", detail: "" };
  try {
    health = await executor.healthCheck(staged.stagedPath, socketPath);
    if (
      health.ok &&
      (await options.handshake?.(staged.stagedPath, state.active)) ===
        "defer" &&
      state.active
    ) {
      await executor.cleanupStaging(staged.stagedPath);
      transitions.push("deferred");
      return {
        outcome: "deferred",
        negotiation,
        active: state.active,
        preservedDrainingDirs,
        transitions,
      };
    }
  } catch (error) {
    health = {
      ok: false,
      version: "",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (!health.ok) {
    transitions.push("rolling_back");
    await executor.cleanupStaging(staged.stagedPath);
    transitions.push("rolled_back");
    const current = await executor.readState(remoteRoot);
    return {
      outcome: "rolled_back",
      negotiation,
      reason: health.detail,
      failedSha256: expectedSha256,
      rolledBackTo: current.active,
      preservedDrainingDirs,
      transitions,
    };
  }

  transitions.push("promoting");
  try {
    await executor.promoteAtomic({
      remoteRoot,
      stagedPath: staged.stagedPath,
      versionDir,
      targetBinaryPath,
      sha256: expectedSha256,
      previous: state.active,
    });
  } catch (error) {
    await executor.cleanupStaging(staged.stagedPath);
    throw error;
  }

  let prunedDirs: readonly string[] = [];
  if (executor.pruneInactiveGenerations !== undefined) {
    transitions.push("pruning");
    const keepDirs = new Set<string>([versionDir, ...state.drainingDirs]);
    if (state.active !== null) {
      keepDirs.add(state.active.versionDir);
    }
    const prunableDirs = selectPrunableGenerations(
      state.existingVersionDirs,
      keepDirs,
      state.drainingDirs,
    );
    if (prunableDirs.length > 0) {
      prunedDirs = await executor.pruneInactiveGenerations({
        remoteRoot,
        prunableDirs,
        activePath: targetBinaryPath,
        keepDirs,
        drainingDirs: state.drainingDirs,
      });
    }
  }

  transitions.push("deployed");
  return {
    outcome: "deployed",
    negotiation,
    active: {
      sha256: expectedSha256,
      versionDir,
      binaryPath: targetBinaryPath,
      version: health.version,
    },
    previous: state.active,
    prunedDirs,
    preservedDrainingDirs,
    transitions,
  };
}

// ---------------------------------------------------------------- POSIX SSH Shell Executor

/** Read-only remote probe script collecting `uname -s`, `uname -m`, and `ldd --version`. */
export const BLOOD_PLATFORM_PROBE_SCRIPT = [
  `printf '%s\\n' ${shellQuote(FENCE)}`,
  `printf 'uname_s=%s\\n' "$(uname -s 2>/dev/null)"`,
  `printf 'uname_m=%s\\n' "$(uname -m 2>/dev/null)"`,
  `if ldd_out="$(ldd --version 2>&1)"; then printf 'ldd_line=%s\\n' "$(printf '%s\\n' "$ldd_out" | head -n 1)"; elif printf '%s' "$ldd_out" | grep -qi musl; then printf 'ldd_line=musl\\n'; else printf 'ldd_line=\\n'; fi`,
].join("\n");

/** Parse fenced stdout from `BLOOD_PLATFORM_PROBE_SCRIPT`. */
export function parseBloodPlatformProbeOutput(
  stdout: string,
): RemotePlatformProbe {
  const lines = afterFence(stdout) ?? [];
  const of = (key: string): string =>
    lines.find((l) => l.startsWith(`${key}=`))?.slice(key.length + 1) ?? "";
  return {
    unameS: of("uname_s"),
    unameM: of("uname_m"),
    lddVersionOutput: of("ldd_line"),
  };
}

// Each SSH command releases its kernel lock on exit, including lost connections.
function lockVersions(root: string): string[] {
  return [
    `exec 9>${shellQuote(`${root}/versions/.lock`)}`,
    "flock -x 9 || exit 1",
  ];
}

/**
 * Create a POSIX `LinkAccess`-backed executor that stages binaries privately (`umask 077`),
 * verifies `sha256sum` BEFORE atomic `mv`, updates the active pointer via atomic symlink swap,
 * runs `<binary> --version`, rolls back cleanly on failure, and never deletes any directory
 * containing a `.draining` marker (Postmortem 094/099).
 */
export function createLinkBloodRemoteExecutor(
  link: LinkAccess,
  options?: {
    readonly onFallbackTwoFileJs?:
      | ((
          negotiation: Extract<
            PlatformNegotiation,
            { readonly channel: "two-file-js" }
          >,
        ) => Promise<TwoFileFallbackResult>)
      | undefined;
  },
): BloodRemoteDeployExecutor {
  return {
    async probePlatform(): Promise<RemotePlatformProbe> {
      const res = await link.command(BLOOD_PLATFORM_PROBE_SCRIPT);
      return parseBloodPlatformProbeOutput(res.stdout);
    },

    async readState(remoteRoot: string): Promise<RemoteGenerationState> {
      const cleanRoot = normalizeRemotePath(remoteRoot);
      const rootQ = shellQuote(cleanRoot);
      const script = [
        `printf '%s\\n' ${shellQuote(FENCE)}`,
        `r=${rootQ}`,
        'if [ -L "$r/versions/current" ]; then',
        '  target="$(readlink "$r/versions/current" 2>/dev/null || true)"',
        String.raw`  printf "active=%s\n" "$target"`,
        "fi",
        'for d in "$r/versions"/blood-*; do',
        '  [ -d "$d" ] || continue',
        String.raw`  printf "dir=%s\n" "$d"`,
        String.raw`  if [ -f "$d/.draining" ]; then printf "draining=%s\n" "$d"; fi`,
        "done",
      ].join("\n");
      const res = await link.command(script);
      const lines = afterFence(res.stdout);
      if (res.code !== 0 || lines === null) {
        throw new Error("Cannot inspect Blood remote generations");
      }
      const activeRaw = lines
        .find((l) => l.startsWith("active="))
        ?.slice("active=".length);
      const existingVersionDirs = lines
        .filter((l) => l.startsWith("dir="))
        .map((l) => normalizeRemotePath(l.slice("dir=".length)))
        .filter(
          (dir) =>
            dir.startsWith(`${cleanRoot}/versions/blood-`) &&
            HASH.test(dir.slice(`${cleanRoot}/versions/blood-`.length)),
        );
      const drainingDirs = new Set(
        lines
          .filter((l) => l.startsWith("draining="))
          .map((l) => normalizeRemotePath(l.slice("draining=".length))),
      );
      let active: KnownGoodGeneration | null = null;
      if (activeRaw !== undefined && activeRaw !== "") {
        const normActive = normalizeRemotePath(activeRaw);
        const match = /\/versions\/blood-([0-9a-f]{64})\/yuki-server$/u.exec(
          normActive,
        );
        if (match?.[1] !== undefined) {
          if (
            normActive !==
            `${bloodVersionDirOf(cleanRoot, match[1])}/yuki-server`
          ) {
            throw new Error(
              "Blood remote active generation outside deployment directory",
            );
          }
          active = {
            sha256: match[1],
            versionDir: normActive.slice(0, -"/yuki-server".length),
            binaryPath: normActive,
          };
        }
      }
      return { active, drainingDirs, existingVersionDirs };
    },

    async stageBinary(
      remoteRoot: string,
      _versionDir: string,
      bytes: Buffer,
    ): Promise<StagedBinaryResult> {
      const cleanRoot = normalizeRemotePath(remoteRoot);
      const stageId = randomUUID();
      const stageDir = `${cleanRoot}/versions/.stage-${stageId}`;
      const stagedPath = `${stageDir}/yuki-server`;
      const script = [
        `printf '%s\\n' ${shellQuote(FENCE)}`,
        "umask 077",
        `mkdir -p ${shellQuote(`${cleanRoot}/versions`)} && chmod 700 ${shellQuote(`${cleanRoot}/versions`)} || exit 1`,
        `mkdir -m 700 ${shellQuote(stageDir)} || exit 1`,
        `trap ${shellQuote(`rm -rf ${shellQuote(stageDir)}`)} HUP TERM INT`,
        `cat > ${shellQuote(stagedPath)} || { rm -rf ${shellQuote(stageDir)}; exit 1; }`,
        `chmod 700 ${shellQuote(stagedPath)} || { rm -rf ${shellQuote(stageDir)}; exit 1; }`,
        // Redirect via stdin (`< file`) so GNU `sha256sum` never emits a leading `\` escape on paths containing `\`.
        `if command -v sha256sum >/dev/null 2>&1; then got="$(sha256sum < ${shellQuote(stagedPath)} | cut -d' ' -f1)"; elif command -v shasum >/dev/null 2>&1; then got="$(shasum -a 256 < ${shellQuote(stagedPath)} | cut -d' ' -f1)"; else got="no-sha256"; fi`,
        `printf 'sha256=%s\\n' "$got"`,
      ].join("\n");
      const stream = await link.stream(script);
      stream.stdin.on("error", () => {});
      stream.stdin.end(bytes);
      const timer = setTimeout(
        () => {
          stream.kill();
        },
        link.transferMs ?? 15 * 60_000,
      );
      const run = await stream.done.finally(() => {
        clearTimeout(timer);
      });
      if (run.code !== 0) {
        throw new Error(`Blood SSH upload failed (${run.code})`);
      }
      const lines = afterFence(run.stdout) ?? [];
      const remoteSha256 =
        lines
          .find((l) => l.startsWith("sha256="))
          ?.slice("sha256=".length)
          .trim() ?? "";
      return { stagedPath, remoteSha256 };
    },

    async cleanupStaging(stagedPath: string): Promise<void> {
      const stageDir = stagedPath.replace(/\/yuki-server$/u, "");
      if (!stageDir.includes("/.stage-")) {
        return;
      }
      await link.command(`rm -rf ${shellQuote(stageDir)}`);
    },

    async promoteAtomic({
      remoteRoot,
      stagedPath,
      versionDir,
      targetBinaryPath,
      previous,
    }): Promise<void> {
      const stageDir = stagedPath.replace(/\/yuki-server$/u, "");
      const currentLink = `${remoteRoot.replace(/\/+$/u, "")}/versions/current`;
      const tmpLink = `${remoteRoot.replace(/\/+$/u, "")}/versions/.current-${randomUUID()}`;
      const script = [
        "umask 077",
        ...lockVersions(remoteRoot),
        `if [ -L ${shellQuote(currentLink)} ]; then active="$(readlink ${shellQuote(currentLink)})" || exit 1; else active=''; fi`,
        `[ "$active" = ${shellQuote(previous?.binaryPath ?? "")} ] || [ "$active" = ${shellQuote(targetBinaryPath)} ] || exit 1`,
        `mkdir -p ${shellQuote(versionDir)} && chmod 700 ${shellQuote(versionDir)} || exit 1`,
        `mv -Tf ${shellQuote(stagedPath)} ${shellQuote(targetBinaryPath)} || exit 1`,
        `rm -rf ${shellQuote(stageDir)}`,
        `ln -s ${shellQuote(targetBinaryPath)} ${shellQuote(tmpLink)} || exit 1`,
        `mv -Tf ${shellQuote(tmpLink)} ${shellQuote(currentLink)} || { rm -f ${shellQuote(tmpLink)}; exit 1; }`,
      ].join("\n");
      const run = await link.command(script);
      if (run.code !== 0) {
        throw new Error(
          `Atomic promotion failed (${run.code}): ${run.stderr.trim()}`,
        );
      }
    },

    async healthCheck(
      binaryPath: string,
      socketPath: string | null,
    ): Promise<HealthCheckResult> {
      const digest = /\/blood-([0-9a-f]{64})\/yuki-server$/u.exec(
        binaryPath,
      )?.[1];
      const script = [
        `printf '%s\\n' ${shellQuote(FENCE)}`,
        ...(digest !== undefined
          ? [
              `[ "$(sha256sum < ${shellQuote(binaryPath)} | cut -d' ' -f1)" = ${digest} ] || exit 1`,
            ]
          : []),
        `out="$(${shellQuote(binaryPath)} --version 2>&1)" || { printf 'fail=%s\\n' "$out"; exit 1; }`,
        `printf 'version=%s\\n' "$out"`,
        ...(socketPath !== null
          ? [
              `if [ -S ${shellQuote(socketPath)} ]; then printf 'socket=present\\n'; else printf 'socket=absent\\n'; fi`,
            ]
          : []),
      ].join("\n");
      const run = await link.command(script);
      const lines = afterFence(run.stdout) ?? [];
      const version =
        lines
          .find((l) => l.startsWith("version="))
          ?.slice("version=".length)
          .trim() ?? "";
      if (run.code !== 0 || !version.startsWith("yuki-server ")) {
        const detail =
          lines.find((l) => l.startsWith("fail="))?.slice("fail=".length) ??
          (run.stderr.trim() || `exit ${run.code}`);
        return { ok: false, version, detail };
      }
      if (socketPath !== null && !lines.includes("socket=present")) {
        return { ok: false, version, detail: "Remote daemon socket missing" };
      }
      return { ok: true, version, detail: "ok" };
    },

    async pruneInactiveGenerations({
      remoteRoot,
      activePath,
      prunableDirs,
      drainingDirs,
    }): Promise<readonly string[]> {
      const pruned: string[] = [];
      for (const dir of prunableDirs) {
        if (drainingDirs.has(dir)) {
          continue;
        }
        const run = await link.command(
          [
            ...lockVersions(remoteRoot),
            `[ "$(readlink ${shellQuote(`${remoteRoot}/versions/current`)})" = ${shellQuote(activePath)} ] || exit 0`,
            `if [ -d ${shellQuote(dir)} ] && [ ! -f ${shellQuote(`${dir}/.draining`)} ]; then rm -rf ${shellQuote(dir)} && printf 'pruned\n'; fi`,
          ].join("\n"),
        );
        if (run.code === 0 && run.stdout.includes("pruned")) {
          pruned.push(dir);
        }
      }
      return pruned;
    },

    ...(options?.onFallbackTwoFileJs !== undefined
      ? { fallbackTwoFileJs: options.onFallbackTwoFileJs }
      : {}),
  };
}

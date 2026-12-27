import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildRustAccelerationEnv,
  detectRustAcceleration,
  installRustAcceleration,
  isNewerForkVersion,
  measureRustCacheUsage,
  parseSha256Sums,
  prependPathEntry,
  probeLoginShellPathShadowing,
  resolveRustSessionEnv,
  rollbackRustAcceleration,
  RustAccelerationError,
  targetTripleFor,
  uninstallRustAcceleration,
  updateRustAcceleration,
} from "../src/rust-acceleration";
import { ErrorCode } from "@yuki/remote-protocol";
import { Client, installed, remove, startDaemon, type Daemon } from "./yard";

const dirs: string[] = [];
const daemons: Daemon[] = [];

function scratch(prefix = "rust-accel-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const d of daemons.splice(0)) {
    await d.stop("SIGKILL");
    remove(d);
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Build a real `.tar.gz` containing a mock executable `cargo` script, plus its SHA-256. */
function makeFakeCargoArchive(
  workDir: string,
  options: {
    version: string;
    triple: string;
    outputLine?: string;
    badEntry?: boolean;
  },
): { asset: string; archive: Buffer; sha256: string; sums: string } {
  const stage = join(
    workDir,
    `pack-${options.version}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(stage, { recursive: true });
  const cargoPath = join(stage, "cargo");
  const line =
    options.outputLine ??
    `cargo 1.102.0 (abc1234 2026-12-14) (huacnlee/cargo ${options.version}, https://huacnlee.github.io/cargo/)`;
  writeFileSync(
    cargoPath,
    `#!/bin/sh\nif [ "$1" = "-V" ] || [ "$1" = "--version" ]; then\n  printf '%s\\n' '${line}'\n  exit 0\nfi\necho "mock cargo ${options.version}"\n`,
    { mode: 0o755 },
  );
  const asset = `cargo-${options.version}-${options.triple}.tar.gz`;
  const tarPath = join(workDir, asset);
  if (options.badEntry === true) {
    // Archive containing a `../escape` member to test path traversal rejection (`-P` keeps `../`).
    const nested = join(stage, "sub");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(stage, "escape.txt"), "bad");
    execFileSync("tar", ["-czPf", tarPath, "-C", nested, "../escape.txt"]);
  } else {
    execFileSync("tar", ["-czf", tarPath, "-C", stage, "cargo"]);
  }
  const archive = readFileSync(tarPath);
  const sha256 = createHash("sha256").update(archive).digest("hex");
  const sums = `${sha256}  ${asset}\n`;
  return { asset, archive, sha256, sums };
}

function makeMockFetch(
  latestVersion: () => string,
  packages: Map<string, { archive: Buffer; sums: string; asset: string }>,
): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url.endsWith("/releases/latest")) {
      const ver = latestVersion();
      return {
        ok: true,
        status: 200,
        url: `https://github.com/huacnlee/cargo/releases/tag/v${ver}`,
        text: async () => ver,
        arrayBuffer: async () => new ArrayBuffer(0),
      } as unknown as Response;
    }
    for (const [ver, pkg] of packages.entries()) {
      if (url.endsWith(`/releases/download/v${ver}/${pkg.asset}`)) {
        return new Response(new Uint8Array(pkg.archive), { status: 200 });
      }
      if (url.endsWith(`/releases/download/v${ver}/SHA256SUMS`)) {
        return new Response(pkg.sums, { status: 200 });
      }
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

describe("rust-acceleration core helpers", () => {
  it("compares huacnlee/cargo release versions and parses SHA256SUMS", () => {
    expect(isNewerForkVersion("0.103.0-3", "0.103.0-2")).toBe(true);
    expect(isNewerForkVersion("0.103.0-10", "0.103.0-9")).toBe(true);
    expect(isNewerForkVersion("0.103.0-1", "0.102.0-9")).toBe(true);
    expect(isNewerForkVersion("0.103.0-3", "0.103.0-3")).toBe(false);
    expect(isNewerForkVersion("0.102.0-9", "0.103.0-1")).toBe(false);

    const hash = "a".repeat(64);
    expect(
      parseSha256Sums(
        `${hash}  cargo-0.103.0-3-x86_64-unknown-linux-gnu.tar.gz\n`,
        "cargo-0.103.0-3-x86_64-unknown-linux-gnu.tar.gz",
      ),
    ).toBe(hash);
    expect(
      parseSha256Sums(
        `${hash} *cargo-0.103.0-3-x86_64-unknown-linux-gnu.tar.gz\n`,
        "cargo-0.103.0-3-x86_64-unknown-linux-gnu.tar.gz",
      ),
    ).toBe(hash);
    expect(
      parseSha256Sums(`${hash}  other.tar.gz\n`, "missing.tar.gz"),
    ).toBeNull();
  });

  it("maps supported platforms and rejects Linux musl", () => {
    expect(targetTripleFor("darwin", "arm64", "darwin")).toEqual({
      triple: "aarch64-apple-darwin",
      ext: "tar.gz",
    });
    expect(targetTripleFor("linux", "x64", "glibc")).toEqual({
      triple: "x86_64-unknown-linux-gnu",
      ext: "tar.gz",
    });
    expect(targetTripleFor("linux", "x64", "musl")).toHaveProperty(
      "unsupported",
    );
  });

  it("prepends PATH without duplicates and builds session env with auto-update & Cranelift off", () => {
    expect(prependPathEntry("/a/bin", "/usr/bin:/a/bin:/bin", ":")).toBe(
      "/a/bin:/usr/bin:/bin",
    );
    const baseEnv = { PATH: "/home/u/.cargo/bin:/usr/bin" };
    const env = buildRustAccelerationEnv(
      "/opt/yuki/versions/0.103.0-3/cargo",
      baseEnv,
      ":",
    );
    expect(env.PATH).toBe(
      "/opt/yuki/versions/0.103.0-3:/home/u/.cargo/bin:/usr/bin",
    );
    expect(env.CARGO).toBe("/opt/yuki/versions/0.103.0-3/cargo");
    expect(env.CARGO_FORK_AUTO_UPDATE).toBe("0");
    expect(env.CARGO_DEV_CRANELIFT).toBe("0");
    expect(baseEnv.PATH).toBe("/home/u/.cargo/bin:/usr/bin");
  });
});

describe("rust-acceleration private lifecycle (install, checksum failure, update, rollback, uninstall)", () => {
  it("installs into private dir, preserves old version on checksum/binary/archive failure, updates, rolls back, and uninstalls without touching official cargo", async () => {
    const root = scratch();
    const toolRoot = join(root, "tools", "cargo-fork");
    const home = join(root, "home");
    const officialBin = join(home, ".cargo", "bin");
    mkdirSync(officialBin, { recursive: true });
    const officialCargo = join(officialBin, "cargo");
    writeFileSync(
      officialCargo,
      `#!/bin/sh\necho "cargo 1.100.1 (official)"\n`,
      { mode: 0o755 },
    );

    // Seed fake ~/.cargo/targets cache to verify cache usage reporting.
    mkdirSync(join(home, ".cargo", "targets", "shared-deps"), {
      recursive: true,
    });
    mkdirSync(join(home, ".cargo", "targets", "demo-1234"), {
      recursive: true,
    });
    writeFileSync(
      join(home, ".cargo", "targets", "shared-deps", "a.rlib"),
      Buffer.alloc(1024),
    );
    writeFileSync(
      join(home, ".cargo", "targets", "demo-1234", "b.rlib"),
      Buffer.alloc(2048),
    );

    const env = { PATH: `${officialBin}:/usr/bin:/bin`, HOME: home };
    const triple = "x86_64-unknown-linux-gnu";
    const v2 = makeFakeCargoArchive(root, { version: "0.103.0-2", triple });
    const v3 = makeFakeCargoArchive(root, { version: "0.103.0-3", triple });
    const vBadSum = makeFakeCargoArchive(root, {
      version: "0.103.0-4",
      triple,
    });
    vBadSum.sums = `${"f".repeat(64)}  ${vBadSum.asset}\n`;
    const vBadBin = makeFakeCargoArchive(root, {
      version: "0.103.0-5",
      triple,
      outputLine: "cargo 1.100.1 (stock not fork)",
    });
    const vBadTar = makeFakeCargoArchive(root, {
      version: "0.103.0-6",
      triple,
      badEntry: true,
    });

    const packages = new Map([
      ["0.103.0-2", v2],
      ["0.103.0-3", v3],
      ["0.103.0-4", vBadSum],
      ["0.103.0-5", vBadBin],
      ["0.103.0-6", vBadTar],
    ]);
    let latest = "0.103.0-2";
    const fetchImpl = makeMockFetch(() => latest, packages);
    const common = {
      toolRoot,
      env,
      home,
      platform: "linux" as const,
      arch: "x64",
      libc: "glibc",
      fetchImpl,
      probeLoginShell: false,
    };

    // 1. Initial detection before install
    const initial = await detectRustAcceleration({
      ...common,
      checkLatest: true,
    });
    expect(initial.installed).toBe(false);
    expect(initial.official.cargoPath).toBe(officialCargo);
    expect(initial.official.cargoVersion).toBe("cargo 1.100.1 (official)");
    expect(initial.latestVersion).toBe("0.103.0-2");
    expect(initial.cache.exists).toBe(true);
    expect(initial.cache.sharedDepsBytes).toBe(1024);
    expect(initial.cache.projectsBytes).toBe(2048);
    expect(initial.cache.projectCount).toBe(1);

    // 2. Install v0.103.0-2
    const installed2 = await installRustAcceleration(common);
    expect(installed2.installed).toBe(true);
    expect(installed2.activeVersion).toBe("0.103.0-2");
    expect(installed2.previousVersion).toBeNull();
    expect(existsSync(join(toolRoot, "versions", "0.103.0-2", "cargo"))).toBe(
      true,
    );
    // Official cargo untouched!
    expect(readFileSync(officialCargo, "utf8")).toContain(
      "cargo 1.100.1 (official)",
    );

    // 3. Checksum mismatch during update must fail and KEEP v0.103.0-2 active!
    latest = "0.103.0-4";
    await expect(updateRustAcceleration(common)).rejects.toMatchObject({
      code: "checksum_mismatch",
    });
    const afterBadSum = await detectRustAcceleration(common);
    expect(afterBadSum.activeVersion).toBe("0.103.0-2");

    // 4. Invalid binary (missing huacnlee/cargo banner) must fail and KEEP v0.103.0-2!
    await expect(
      installRustAcceleration({ ...common, version: "0.103.0-5" }),
    ).rejects.toMatchObject({ code: "invalid_binary" });
    expect((await detectRustAcceleration(common)).activeVersion).toBe(
      "0.103.0-2",
    );

    // 5. Unsafe tar path traversal must fail and KEEP v0.103.0-2!
    await expect(
      installRustAcceleration({ ...common, version: "0.103.0-6" }),
    ).rejects.toMatchObject({ code: "unsafe_archive" });
    expect((await detectRustAcceleration(common)).activeVersion).toBe(
      "0.103.0-2",
    );

    // 6. Valid update to v0.103.0-3 records v0.103.0-2 as previousVersion
    latest = "0.103.0-3";
    const updated = await updateRustAcceleration(common);
    expect(updated.changed).toBe(true);
    expect(updated.probe.activeVersion).toBe("0.103.0-3");
    expect(updated.probe.previousVersion).toBe("0.103.0-2");

    // Re-updating when already at latest is a no-op
    const noOp = await updateRustAcceleration(common);
    expect(noOp.changed).toBe(false);

    // 7. Session env resolution points to active v0.103.0-3 without touching process.env
    const resolved = await resolveRustSessionEnv(common);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.version).toBe("0.103.0-3");
      expect(resolved.env.CARGO).toBe(
        join(toolRoot, "versions", "0.103.0-3", "cargo"),
      );
      expect(
        resolved.env.PATH?.startsWith(
          `${join(toolRoot, "versions", "0.103.0-3")}:`,
        ),
      ).toBe(true);
      expect(resolved.env.CARGO_FORK_AUTO_UPDATE).toBe("0");
      expect(resolved.env.CARGO_DEV_CRANELIFT).toBe("0");
    }

    // 8. Rollback back to v0.103.0-2
    const rolled = await rollbackRustAcceleration(common);
    expect(rolled.activeVersion).toBe("0.103.0-2");
    expect(rolled.previousVersion).toBe("0.103.0-3");

    // 9. Uninstall removes private toolRoot, leaves official cargo & cache intact
    const removed = await uninstallRustAcceleration(common);
    expect(removed.installed).toBe(false);
    expect(removed.activeVersion).toBeNull();
    expect(existsSync(toolRoot)).toBe(false);
    expect(existsSync(officialCargo)).toBe(true);
    expect((await measureRustCacheUsage(env, home)).exists).toBe(true);

    // Rollback after uninstall refuses cleanly
    await expect(rollbackRustAcceleration(common)).rejects.toBeInstanceOf(
      RustAccelerationError,
    );
  });

  it("detects login-shell PATH shadowing when profile scripts prepend stock cargo", async () => {
    const root = scratch("rust-shadow-");
    const forkDir = join(root, "fork");
    const stockDir = join(root, "stock");
    mkdirSync(forkDir, { recursive: true });
    mkdirSync(stockDir, { recursive: true });
    const forkCargo = join(forkDir, "cargo");
    const stockCargo = join(stockDir, "cargo");
    writeFileSync(forkCargo, "#!/bin/sh\necho fork\n", { mode: 0o755 });
    writeFileSync(stockCargo, "#!/bin/sh\necho stock\n", { mode: 0o755 });

    // Fake login shell that prepends stockDir before running `-lc <cmd>`, mimicking ~/.bashrc/.zprofile.
    const fakeShell = join(root, "fake-bash");
    writeFileSync(
      fakeShell,
      `#!/bin/sh\nexport PATH="${stockDir}:$PATH"\nshift\nexec /bin/sh -c "$1"\n`,
    );
    chmodSync(fakeShell, 0o755);

    const probe = await probeLoginShellPathShadowing(
      forkCargo,
      { SHELL: fakeShell, PATH: `${stockDir}:/usr/bin:/bin` },
      "linux",
    );
    expect(probe.shadowed).toBe(true);
    expect(probe.loginShellCargoPath).toBe(stockCargo);
  });
});

describe("remote daemon rust.* RPCs and remote execution-machine session injection", {
  timeout: 60_000,
}, () => {
  it("exposes rust.status and resolves session env on the remote machine without mutating daemon process.env", async () => {
    // Sandbox home, cargo/rustup dirs, and login shell so rust.status / session.start do
    // not walk a live ~/.cargo cache or execute slow host login-shell profiles.
    const home = scratch("rust-daemon-home-");
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      ZDOTDIR: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      CARGO_HOME: join(home, ".cargo"),
      RUSTUP_HOME: join(home, ".rustup"),
    };
    if (process.platform !== "win32") {
      const fakeShell = join(home, "fake-sh");
      writeFileSync(fakeShell, '#!/bin/sh\nshift\nexec /bin/sh -c "$1"\n', {
        mode: 0o755,
      });
      env.SHELL = fakeShell;
    }
    const d = await startDaemon({ env });
    daemons.push(d);
    const client = await Client.open(d.paths.socket);
    try {
      const hello = await client.ask<{ capabilities: string[] }>("hello", {});
      expect(hello.capabilities).toContain("rust.status");
      expect(hello.capabilities).toContain("rust.install");
      expect(hello.capabilities).toContain("rust.rollback");
      expect(hello.capabilities).toContain("rust.uninstall");

      // Initially not installed on the remote daemon's private dir
      const before = await client.ask<{
        installed: boolean;
        toolRoot: string;
      }>("rust.status", {});
      const remoteToolRoot = join(d.paths.root, "tools", "cargo-fork");
      expect(before.installed).toBe(false);
      expect(before.toolRoot).toBe(remoteToolRoot);
      const rollback = await client.refuse(
        "rust.rollback",
        {},
        ErrorCode.runtime_error,
      );
      expect(rollback.data).toEqual({ code: "rollback_unavailable" });

      // Starting a session with rustAcceleration enabled while missing reports status=missing cleanly
      const missingStart = await client.ask<{
        sessionId: string;
        rustAcceleration?: { status: string };
      }>("session.start", {
        hostId: "host-missing",
        runtimeId: "scripted",
        installation: installed,
        options: { cwd: d.paths.root },
        rustAcceleration: { enabled: true },
      });
      expect(missingStart.rustAcceleration?.status).toBe("missing");

      // Place a verified mock huacnlee/cargo binary in the remote daemon's private directory
      const verDir = join(remoteToolRoot, "versions", "0.103.0-3");
      mkdirSync(verDir, { recursive: true });
      const cargoBin = join(verDir, "cargo");
      writeFileSync(
        cargoBin,
        `#!/bin/sh\necho "cargo 1.102.0 (remote) (huacnlee/cargo 0.103.0-3, https://huacnlee.github.io/cargo/)"\n`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(remoteToolRoot, "state.json"),
        JSON.stringify({
          activeVersion: "0.103.0-3",
          previousVersion: null,
          installedVersions: [
            {
              version: "0.103.0-3",
              sha256: "a".repeat(64),
              installedAt: Date.now(),
              cargoVersion:
                "cargo 1.102.0 (remote) (huacnlee/cargo 0.103.0-3, https://huacnlee.github.io/cargo/)",
            },
          ],
        }),
      );

      const after = await client.ask<{
        installed: boolean;
        activeVersion: string | null;
        activeBinaryPath: string | null;
      }>("rust.status", {});
      expect(after.installed).toBe(true);
      expect(after.activeVersion).toBe("0.103.0-3");
      expect(after.activeBinaryPath).toBe(cargoBin);

      // Start session with rustAcceleration enabled -> resolved on remote execution machine!
      const activeStart = await client.ask<{
        sessionId: string;
        rustAcceleration?: {
          status: string;
          version?: string;
          binaryPath?: string;
        };
      }>("session.start", {
        hostId: "host-active",
        runtimeId: "scripted",
        installation: installed,
        options: { cwd: d.paths.root },
        rustAcceleration: { enabled: true },
      });
      expect(activeStart.rustAcceleration?.status).toBe("active");
      expect(activeStart.rustAcceleration?.version).toBe("0.103.0-3");
      expect(activeStart.rustAcceleration?.binaryPath).toBe(cargoBin);
    } finally {
      client.end();
    }
  });
});

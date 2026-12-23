import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import * as oar from "@botiverse/oar";
import * as kernel from "@botiverse/oar/kernel";
import { afterEach, describe, expect, it } from "vitest";
import { makeServices } from "../src/daemon/services";
import type { LoginShellCapture } from "../src/login-env";
import { paths } from "../src/self";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("makeServices login.overlay propagation", () => {
  it("never mutates global process.env while threading login.overlay to git and Rust acceleration helpers", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "yuki-services-env-"));
    dirs.push(scratch);

    const binDir = join(scratch, "overlay-bin");
    mkdirSync(binDir, { recursive: true });
    // Fake git binary placed ONLY in login.overlay.PATH, never in process.env.PATH.
    const fakeGit = join(binDir, "git");
    writeFileSync(
      fakeGit,
      `#!/bin/sh\nprintf 'overlay-git:%s\\n' "$YUKI_OVERLAY_SENTINEL"\n`,
    );
    chmodSync(fakeGit, 0o755);

    const fakeCargoHome = join(scratch, "overlay-cargo-home");
    const cargoBin = join(fakeCargoHome, "bin");
    mkdirSync(cargoBin, { recursive: true });
    const fakeCargo = join(cargoBin, "cargo");
    writeFileSync(fakeCargo, `#!/bin/sh\nprintf 'cargo 1.85.0 (stock)\\n'\n`);
    chmodSync(fakeCargo, 0o755);
    const fakeRustc = join(cargoBin, "rustc");
    writeFileSync(fakeRustc, `#!/bin/sh\nprintf 'rustc 1.85.0 (stock)\\n'\n`);
    chmodSync(fakeRustc, 0o755);

    const sentinelKey = "YUKI_OVERLAY_SENTINEL";
    delete process.env[sentinelKey];
    const originalPath = process.env.PATH;
    const originalCargoHome = process.env.CARGO_HOME;

    const overlayPath = [binDir, cargoBin, originalPath ?? ""]
      .filter(Boolean)
      .join(delimiter);

    const login: LoginShellCapture = {
      status: "captured",
      shell: "/bin/zsh",
      ms: 5,
      timedOut: false,
      changed: [sentinelKey, "CARGO_HOME", "PATH"],
      pathSegments: [binDir, cargoBin],
      overlay: {
        [sentinelKey]: "from-login-overlay",
        CARGO_HOME: fakeCargoHome,
        PATH: overlayPath,
      },
      env: {
        [sentinelKey]: "from-login-overlay",
        CARGO_HOME: fakeCargoHome,
        PATH: overlayPath,
      },
    };

    const services = await makeServices({
      paths: paths(join(scratch, "remote-root")),
      login,
      registry: { get: () => undefined, list: () => [] },
      warn: () => undefined,
      oar,
      kernel,
    });

    // Global process.env must remain completely untouched.
    expect(process.env[sentinelKey]).toBeUndefined();
    expect(process.env.PATH).toBe(originalPath);
    expect(process.env.CARGO_HOME).toBe(originalCargoHome);

    // services.env carries the merged overlay, and child helpers observe it cleanly.
    expect(services.env[sentinelKey]).toBe("from-login-overlay");
    expect(services.env.CARGO_HOME).toBe(fakeCargoHome);

    const gitAnswer = await services.git({
      args: ["--version"],
      cwd: scratch,
    });
    expect(gitAnswer.code).toBe(0);
    expect(gitAnswer.stdout.trim()).toBe("overlay-git:from-login-overlay");

    const rustProbe = await services.rustStatus(false);
    expect(rustProbe.official.cargoPath).toBe(fakeCargo);
    expect(rustProbe.official.rustcPath).toBe(fakeRustc);

    // Confirm process.env is still untouched after running service methods.
    expect(process.env[sentinelKey]).toBeUndefined();
    expect(process.env.PATH).toBe(originalPath);
    expect(process.env.CARGO_HOME).toBe(originalCargoHome);
  });
});

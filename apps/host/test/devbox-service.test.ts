import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { startHost } from "../src/host";

const linux = test.runIf(process.platform === "linux");

linux(
  "installs and upgrades a user unit without taking over unrelated files or deleting data",
  () => {
    const home = mkdtempSync(join(tmpdir(), "devbox home-"));
    try {
      const data = join(home, ".yuki-devbox");
      const config = join(home, "config");
      const unit = join(config, "systemd/user/yuki-devbox.service");
      const helper = join(home, ".local/bin/yuki-devbox");
      mkdirSync(data, { mode: 0o700 });
      writeFileSync(join(data, "keep"), "preserved");
      writeFileSync(
        join(home, "systemctl"),
        '#!/bin/sh\necho "$@" >> "$HOME/actions"\n',
        { mode: 0o700 },
      );
      writeFileSync(join(home, "loginctl"), "#!/bin/sh\necho yes\n", {
        mode: 0o700,
      });
      const script = fileURLToPath(
        new URL("../../../scripts/devbox.mjs", import.meta.url),
      );
      const run = (verb: string) =>
        spawnSync(process.execPath, [script, verb], {
          env: { HOME: home, XDG_CONFIG_HOME: config, PATH: home },
          encoding: "utf8",
        });
      for (const action of ["install", "install", "status"]) {
        const result = run(action);
        expect(result.status, result.stderr).toBe(0);
      }
      expect(readFileSync(unit, "utf8")).toContain(
        `"--devbox" "--port" "0" "--data-dir" "${data}"`,
      );
      expect(statSync(helper).mode & 0o777).toBe(0o700);
      expect(run("uninstall").status).toBe(0);
      expect(readFileSync(join(home, "actions"), "utf8")).toContain(
        "--user disable --now yuki-devbox.service",
      );
      expect(existsSync(unit)).toBe(false);
      expect(existsSync(helper)).toBe(false);
      expect(readFileSync(join(data, "keep"), "utf8")).toBe("preserved");
      for (const path of [unit, helper]) {
        writeFileSync(path, "unmanaged");
        expect(run("install").stderr).toContain("unmanaged");
        expect(run("uninstall").stderr).toContain("unmanaged");
        expect(readFileSync(path, "utf8")).toBe("unmanaged");
        rmSync(path);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

linux(
  "refuses a shared directory before creating a Devbox identity or lock",
  async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "devbox-mode-"));
    try {
      chmodSync(dataDir, 0o755);
      await expect(
        startHost({ devbox: true, dataDir, port: 0 }),
      ).rejects.toThrow(/private Linux/u);
      expect(readdirSync(dataDir)).toEqual([]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
);

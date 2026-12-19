import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanCheckEnv,
  runVerificationCheck,
  sanitizeVerificationText,
} from "../src/check-runner";

describe("runVerificationCheck and sanitizeVerificationText", () => {
  const dirs: string[] = [];

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "yuki-check-runner-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts tokens, URLs with passwords, key=value secrets, PEM keys, and ANSI escapes", () => {
    const secretAlpha = "supersecretalphatokenvalue";
    const secretPassword = "dbpasswordonlylettersvalue";
    const raw = [
      "\u001B[32mPASS\u001B[0m suite/auth.test.ts",
      `Authorization: Bearer ${secretAlpha}`,
      `API_SECRET=${secretAlpha}`,
      `Connecting to https://admin:${secretPassword}@db.internal.invalid/app`,
      "-----BEGIN PRIVATE KEY-----\nABCDEFsecretkeymaterialGHIJKL\n-----END PRIVATE KEY-----",
      "Done in 1.2s",
    ].join("\n");

    const sanitized = sanitizeVerificationText(raw);
    const strippedPlaceholders = sanitized
      .replaceAll("[REDACTED PRIVATE KEY]", "")
      .replaceAll("[REDACTED]", "");

    expect(strippedPlaceholders).not.toContain(secretAlpha);
    expect(strippedPlaceholders).not.toContain(secretPassword);
    expect(strippedPlaceholders).not.toContain("ABCDEFsecretkeymaterialGHIJKL");
    expect(sanitized).not.toContain("\u001B[");
    expect(sanitized).toContain("PASS suite/auth.test.ts");
    expect(sanitized).toContain("Done in 1.2s");
  });

  it("strips repository-pointing GIT_* variables while preserving CI=1", () => {
    const cleaned = cleanCheckEnv({
      PATH: "/usr/bin:/bin",
      GIT_DIR: "/wrong/repo/.git",
      GIT_WORK_TREE: "/wrong/repo",
      GIT_INDEX_FILE: "/wrong/repo/.git/index",
      LANG: "en_US.UTF-8",
    });
    expect(cleaned.GIT_DIR).toBeUndefined();
    expect(cleaned.GIT_WORK_TREE).toBeUndefined();
    expect(cleaned.GIT_INDEX_FILE).toBeUndefined();
    expect(cleaned.CI).toBe("1");
    expect(cleaned.GIT_TERMINAL_PROMPT).toBe("0");
    expect(cleaned.LANG).toBe("en_US.UTF-8");
  });

  it("captures exit codes, missing programs, missing directories, and kills timed-out process groups", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "sample.txt"), "hello\n");

    const ok = await runVerificationCheck({
      command: 'node -e "console.log(\\"verified ok\\")"',
      cwd: dir,
      env: { ...process.env, GIT_DIR: "/bad/git/dir" },
    });
    expect(ok.code).toBe(0);
    expect(ok.timedOut).toBe(false);
    expect(ok.missing).toBe(false);
    expect(ok.workspaceMissing).toBe(false);
    expect(ok.summary).toContain("verified ok");

    const fail = await runVerificationCheck({
      command:
        'node -e "console.error(\\"assertion broke\\"); process.exit(2)"',
      cwd: dir,
    });
    expect(fail.code).toBe(2);
    expect(fail.summary).toContain("assertion broke");

    const missingBin = await runVerificationCheck({
      command: "definitely_nonexistent_yuki_check_binary_xyz --run",
      cwd: dir,
    });
    expect(missingBin.missing).toBe(true);

    const missingDir = await runVerificationCheck({
      command: "echo hi",
      cwd: join(dir, "does-not-exist"),
    });
    expect(missingDir.workspaceMissing).toBe(true);

    const timedOut = await runVerificationCheck({
      command: 'node -e "setInterval(() => {}, 1000)"',
      cwd: dir,
      timeoutMs: 600,
    });
    expect(timedOut.timedOut).toBe(true);
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runCommand } from "../src/commands";
import { gitEnv, isMissingGitIdentity } from "../src/git";

it("recognizes the local Git's missing identity with no global or system configuration", async () => {
  const home = mkdtempSync(join(tmpdir(), "yuki-git-identity-"));
  try {
    const env = gitEnv({
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: home,
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: devNull,
    });
    const options = { cwd: home, env, timeout: 5000 };
    await runCommand("git", ["init", "-q"], options);
    for (const identity of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
      const result = await runCommand(
        "git",
        ["-c", "user.useConfigOnly=true", "var", identity],
        options,
      ).then(
        () => "",
        (error: unknown) =>
          error instanceof Error && "stderr" in error
            ? String(error.stderr)
            : "",
      );
      expect(isMissingGitIdentity(result), result).toBe(true);
    }
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
});

it.each([
  "Author identity unknown",
  "Committer identity unknown",
  "*** Please tell me who you are.",
  "fatal: unable to auto-detect email address (got 'test@host.(none)')",
  "fatal: empty ident name (for <test@example.invalid>) not allowed",
  "fatal: no email was given and auto-detection is disabled",
  "fatal: no name was given and auto-detection is disabled",
])("recognizes a Git identity diagnostic %s", (diagnostic) => {
  expect(isMissingGitIdentity(diagnostic)).toBe(true);
});

it.each([
  "hook: user.email must be from our company",
  "user.name does not match the signed commit",
  "fatal: unable to write new index file",
])("preserves an unrelated commit failure %s", (diagnostic) => {
  expect(isMissingGitIdentity(diagnostic)).toBe(false);
});

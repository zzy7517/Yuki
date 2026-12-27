import { describe, expect, it } from "vitest";
import {
  classifyRemoteGitFailure,
  classifyRemoteGitOutput,
  isValidBranchRef,
  NON_INTERACTIVE_SSH_COMMAND,
  nonInteractiveRemoteGitArgs,
  nonInteractiveSshCommandArgs,
  sanitizeGitErrorDetail,
} from "../src";

describe("shared remote Git safety rules", () => {
  it("validates branch refs against refspec injection, traversal, globs, and control chars", () => {
    for (const valid of [
      "main",
      "yuki/task-12",
      "feature/v1.0-rc_2",
      "origin/main",
      "release/2026.12",
    ]) {
      expect(isValidBranchRef(valid), valid).toBe(true);
    }

    for (const invalid of [
      "",
      "@",
      "-main",
      "--upload-pack=evil",
      "/main",
      "main/",
      "main.",
      "main.lock",
      "nested.lock/branch",
      ".hidden",
      "feature/.hidden",
      "feature//branch",
      "a..b",
      "main@{0}",
      "main:refs/heads/pwn",
      "main*",
      "main?x",
      "main[0]",
      String.raw`main\x`,
      "main~1",
      "main^2",
      "main branch",
      "main\nbranch",
      "main\0",
      "main\x7f",
    ]) {
      expect(isValidBranchRef(invalid), JSON.stringify(invalid)).toBe(false);
    }
  });

  it("builds non-interactive SSH git flags while preserving user custom core.sshCommand options", () => {
    expect(nonInteractiveSshCommandArgs()).toEqual([
      "-c",
      `core.sshCommand=${NON_INTERACTIVE_SSH_COMMAND}`,
    ]);
    expect(nonInteractiveSshCommandArgs("ssh -i /tmp/id_ed25519")).toEqual([
      "-c",
      "core.sshCommand=ssh -i /tmp/id_ed25519 -o BatchMode=yes",
    ]);
    expect(
      nonInteractiveSshCommandArgs("/usr/bin/ssh -p 2222 -o BatchMode=yes"),
    ).toEqual([]);
    expect(nonInteractiveSshCommandArgs("custom-ssh-wrapper")).toEqual([]);

    expect(nonInteractiveRemoteGitArgs()).toEqual([
      "-c",
      "protocol.ext.allow=never",
      "-c",
      "credential.interactive=never",
      "-c",
      "core.sshCommand=ssh -o BatchMode=yes",
    ]);
  });

  it("classifies auth, not_found, network, timeout, no_git uniformly across Git/SSH messages", () => {
    expect(
      classifyRemoteGitFailure({
        why: "missing",
        said: "git not found",
      }),
    ).toBe("no_git");
    expect(
      classifyRemoteGitFailure({
        why: "timeout",
        said: "did not answer in 15000 ms",
      }),
    ).toBe("timeout");

    const cases: [string, ReturnType<typeof classifyRemoteGitOutput>][] = [
      [
        "remote: Support for password authentication was removed on August 13, 2021.",
        "auth",
      ],
      ["remote: Invalid username or token.", "auth"],
      [
        "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
        "auth",
      ],
      [
        "fatal: unable to access 'https://git.example/a/b.git/': The requested URL returned error: 403",
        "auth",
      ],
      ["Host key verification failed.", "auth"],
      [
        "fatal: repository 'https://git.example/org/missing.git/' not found",
        "not_found",
      ],
      [
        "remote: The project you were looking for could not be found: project not found",
        "not_found",
      ],
      [
        "fatal: unable to access 'https://git.example/a/b.git/': The requested URL returned error: 404",
        "not_found",
      ],
      [
        "fatal: '/tmp/nope' does not appear to be a git repository\nfatal: Could not read from remote repository.",
        "not_found",
      ],
      [
        "ssh: connect to host github.com port 22: Connection timed out\nfatal: Could not read from remote repository.",
        "network",
      ],
      [
        "kex_exchange_identification: read: Connection reset by peer",
        "network",
      ],
      ["fatal: unexpected server error", "other"],
    ];

    for (const [said, expected] of cases) {
      expect(classifyRemoteGitOutput(said), said).toBe(expected);
    }

    expect(
      sanitizeGitErrorDetail(
        "fatal: Authentication failed for 'https://user:secret_tok@git.example/a/b.git'\nssh://git:pw@git.example/a/b.git",
      ),
    ).toBe(
      "fatal: Authentication failed for 'https://***@git.example/a/b.git'\nssh://***@git.example/a/b.git",
    );
  });
});

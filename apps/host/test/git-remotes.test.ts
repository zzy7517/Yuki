import { expectPresent } from "../../../test/expect-present";
import { describe, expect, it } from "vitest";
import type { GitReply } from "@yuki/reposcan";
import {
  classifyRemoteBranchFailure,
  listMachineRemoteBranches,
  prepareGitRemoteBase,
} from "../src/git-remotes";

describe("git-remotes hardening and shared time budget", () => {
  it("rejects invalid targetBranch refspecs and injects BatchMode=yes plus --quiet --no-write-fetch-head", async () => {
    const calls: (readonly string[])[] = [];
    const askGit = async (args: readonly string[]): Promise<GitReply> => {
      calls.push(args);
      return { ok: true, stdout: "" };
    };

    for (const badBranch of [
      "main:refs/heads/pwn",
      "a..b",
      "main*",
      "main branch",
      "main\nnext",
      "--upload-pack=evil",
    ]) {
      await expect(
        prepareGitRemoteBase(askGit, {
          checkoutPath: "/repo",
          remoteName: "origin",
          defaultBranch: "main",
          wantedBranch: badBranch,
        }),
      ).rejects.toThrow(/Invalid Git branch reference/u);
    }
    expect(calls).toHaveLength(0);

    // Default branch present -> targeted fetch with BatchMode=yes, --quiet, --no-write-fetch-head, --refmap=
    const targetedCalls: (readonly string[])[] = [];
    const targetedAsk = async (args: readonly string[]): Promise<GitReply> => {
      targetedCalls.push(args);
      if (args.includes("--is-shallow-repository")) {
        return { ok: true, stdout: "false\n" };
      }
      if (args.includes("core.sshCommand")) {
        return { ok: false, exitCode: 1, why: "refused", said: "unset" };
      }
      if (args.includes("rev-parse")) {
        return {
          ok: true,
          stdout: "1111111111111111111111111111111111111111\n",
        };
      }
      return { ok: true, stdout: "" };
    };
    const res1 = await prepareGitRemoteBase(targetedAsk, {
      checkoutPath: "/repo",
      remoteName: "origin",
      defaultBranch: "main",
    });
    expect(res1.baseRef).toBe("origin/main");
    const fetch1 = expectPresent(
      targetedCalls.find((args) => args.includes("fetch")),
    );
    expect(fetch1).toEqual([
      "-c",
      "protocol.ext.allow=never",
      "-c",
      "credential.interactive=never",
      "-c",
      "core.sshCommand=ssh -o BatchMode=yes",
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      "--refmap=",
      "--",
      "origin",
      "+refs/heads/main:refs/remotes/origin/main",
    ]);

    // No targetBranch -> bare remote fetch still includes BatchMode=yes, --quiet, --no-write-fetch-head, and preserves custom sshCommand
    const untargetedCalls: (readonly string[])[] = [];
    const untargetedAsk = async (
      args: readonly string[],
    ): Promise<GitReply> => {
      untargetedCalls.push(args);
      if (args.includes("--is-shallow-repository")) {
        return { ok: true, stdout: "true\n" };
      }
      if (args.includes("core.sshCommand")) {
        return { ok: true, stdout: "ssh -i /keys/custom\n" };
      }
      if (args[0] === "symbolic-ref") {
        return { ok: true, stdout: "upstream/develop\n" };
      }
      if (args.includes("rev-parse")) {
        return {
          ok: true,
          stdout: "2222222222222222222222222222222222222222\n",
        };
      }
      return { ok: true, stdout: "" };
    };
    const res2 = await prepareGitRemoteBase(untargetedAsk, {
      checkoutPath: "/repo",
      remoteName: "upstream",
      defaultBranch: null,
    });
    expect(res2.baseRef).toBe("upstream/develop");
    const fetch2 = expectPresent(
      untargetedCalls.find((args) => args.includes("fetch")),
    );
    expect(fetch2).toEqual([
      "-c",
      "protocol.ext.allow=never",
      "-c",
      "credential.interactive=never",
      "-c",
      "core.sshCommand=ssh -i /keys/custom -o BatchMode=yes",
      "fetch",
      "--quiet",
      "--prune",
      "--no-tags",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      "--depth=1",
      "--",
      "upstream",
    ]);
  });

  it("injects BatchMode=yes and shares remaining limitMs budget across candidate ls-remote attempts on a machine", async () => {
    let clock = 1000;
    const seenAttempts: {
      args: readonly string[];
      target: string;
      limitMs: number | undefined;
    }[] = [];

    const askGit = async (
      args: readonly string[],
      _cwd: string,
      _what: string,
      limitMs?: number,
    ): Promise<GitReply> => {
      const target = expectPresent(args[args.indexOf("--") + 1]);
      seenAttempts.push({ args, target, limitMs });
      // Each failed auth attempt consumes 7.5s out of a 15s total budget.
      clock += 7500;
      return {
        ok: false,
        why: "refused",
        said: "Permission denied (publickey).",
      };
    };

    const result = await listMachineRemoteBranches(askGit, {
      fallbackCwd: "/tmp",
      repoRemoteUrl: "git@github.com:org/private.git",
      checkout: {
        path: "/repo",
        remoteName: "origin",
        preferredRemoteUrl: "git@github.com:org/private.git",
      },
      limitMs: 15_000,
      now: () => clock,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.code).toBe("remote_branch_auth");
    }
    // Attempt 1 (`origin`) gets 15000ms and spends 7500ms; Attempt 2 (`git@github.com:org/private.git`)
    // gets the remaining 7500ms and spends 7500ms; Attempt 3 (`https://github.com/org/private.git`)
    // is skipped because remaining budget is 0ms (< 100ms), preventing 3 × 15s = 45s amplification.
    expect(seenAttempts).toHaveLength(2);
    expect(seenAttempts[0]?.target).toBe("origin");
    expect(seenAttempts[0]?.limitMs).toBe(15_000);
    expect(seenAttempts[0]?.args).toContain(
      "core.sshCommand=ssh -o BatchMode=yes",
    );
    expect(seenAttempts[1]?.target).toBe("git@github.com:org/private.git");
    expect(seenAttempts[1]?.limitMs).toBe(7500);
    expect(seenAttempts[1]?.args).toContain(
      "core.sshCommand=ssh -o BatchMode=yes",
    );
  });

  it("classifies standalone repository '...' not found messages without GitHub remote: prefix", () => {
    expect(
      classifyRemoteBranchFailure({
        ok: false,
        why: "refused",
        said: "fatal: repository 'https://git.example/org/missing.git/' not found",
      }).code,
    ).toBe("remote_branch_not_found");
  });
});

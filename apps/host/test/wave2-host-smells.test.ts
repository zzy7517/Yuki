import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { MemoryLogSource } from "../src/memory/log-source";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { localMemory, paginateLocalObservations } from "../src/memory/mastra";
import { MemoryLogPlugin } from "../src/plugins/memory-log";
import {
  redactJsonValue,
  redactSecrets,
  sanitizeSecretText,
} from "../src/redact";
import { locateTaskSessionTool } from "../src/tasks/locate-session";
import { gitFailed } from "../src/tasks/workspace-git";
import { Refusal } from "@yuki/host-core/wire";

describe("wave 2 host smell regressions", () => {
  it("redacts secrets consistently across plain text, URL credentials, PEM blocks, and JSON keys (重复77)", () => {
    const raw = [
      "Authorization: Bearer sk-proj-superSecretToken1234567890",
      "remote https://alice:ghp_secretTokenValue123456@github.com/org/repo.git",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const scrubbed = redactSecrets(raw);
    expect(scrubbed.redacted).toBe(true);
    expect(scrubbed.text).not.toContain("sk-proj-superSecretToken1234567890");
    expect(scrubbed.text).not.toContain("ghp_secretTokenValue123456");
    expect(scrubbed.text).not.toContain("MIIEpAIBAAKCAQEA");
    expect(
      sanitizeSecretText("token=superSecretTokenValue123456"),
    ).not.toContain("superSecretTokenValue123456");

    const obj = redactJsonValue({
      accessToken: "plain-token-value",
      nested: { prompt: "token=mySecretTokenValue9999999" },
    }) as { accessToken: string; nested: { prompt: string } };
    expect(obj.accessToken).toBe("[REDACTED]");
    expect(obj.nested.prompt).not.toContain("mySecretTokenValue9999999");
  });

  it("paginates local observations across page >= 2 and honors AbortSignal cancellation (缝隙30, 缝隙40)", async () => {
    const lines = Array.from(
      { length: 12 },
      (_, i) => `Observation ${i + 1}: ${"x".repeat(40)}`,
    ).join("\n");
    const page1 = paginateLocalObservations(lines, 1, 200);
    expect(page1.hasMore).toBe(true);
    expect(page1.text.length).toBeLessThanOrEqual(200);

    const page2 = paginateLocalObservations(lines, 2, 200);
    expect(page2.text).not.toBe("");
    expect(page2.text).not.toBe(page1.text);

    const outOfRange = paginateLocalObservations(lines, 99, 200);
    expect(outOfRange).toEqual({ text: "", hasMore: false });

    const dir = mkdtempSync(join(tmpdir(), "yuki-mastra-abort-"));
    const lifetime = new AbortController();
    try {
      const provider = await localMemory(
        join(dir, "leader-memory.db"),
        async () => "observed",
        lifetime.signal,
      );
      const aborted = new AbortController();
      aborted.abort(new Error("cancelled"));
      await expect(
        provider.inspect("personal", 1, aborted.signal),
      ).rejects.toThrow();
      await expect(
        provider.write(
          "personal",
          [{ id: "m1", text: "remember TypeScript", at: 1 }],
          aborted.signal,
        ),
      ).rejects.toThrow();
    } finally {
      lifetime.abort();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps raw git stderr out of wire Refusal messages and params while logging redacted diagnostics (缝隙38)", () => {
    const warn = vi.fn();
    const caught = gitFailed(
      { warn },
      "checking out branch",
      "fatal: Authentication failed for 'https://user:ghp_topSecret1234567890@github.com/org/private.git/'",
      "The branch could not be checked out.",
    );
    expect(caught).toBeInstanceOf(Refusal);
    expect(caught.message).toBe("The branch could not be checked out.");
    expect(caught.problem.params).toBeUndefined();
    expect(JSON.stringify(caught.problem)).not.toContain("ghp_topSecret");
    expect(JSON.stringify(caught.problem)).not.toContain("private.git");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).not.toContain("ghp_topSecret1234567890");
  });

  it("upgrades storageKind to local_file when a live runtime verifies a session file and encapsulates conv:<id> (重复74, 缝隙51)", async () => {
    const host = new DatabaseSync(":memory:");
    try {
      const plugin = new MemoryLogPlugin({
        dataDir: tmpdir(),
        source: new MemoryLogSource(host),
        resolvers: {
          conversationScope: () => undefined,
          taskScope: () => undefined,
        },
        warn: () => undefined,
      });
      expect(plugin.conversationSessionId("chat-42")).toBe("conv:chat-42");
    } finally {
      host.close();
    }

    const tool = locateTaskSessionTool(
      {
        board: {
          find: () =>
            ({
              id: "task-1",
              number: 1,
              projectId: "proj-1",
            }) as never,
          detail: () =>
            ({
              id: "task-1",
              number: 1,
              title: "Verify runtime locator",
              status: "in_progress",
              projectId: "proj-1",
              assigneeAgentId: "agent-1",
              createdBy: { kind: "user" },
              runs: [
                {
                  id: "run-1",
                  status: "running",
                  agentId: null,
                  sessionId: "sess-1",
                  startedAt: 100,
                },
              ],
            }) as never,
          isPlan: () => false,
        },
        projects: {
          get: () =>
            ({
              id: "proj-1",
              name: "Setsuna",
              kind: "project",
              archived: false,
            }) as never,
        },
        agentOf: () => ({ name: "GrokWorker" }),
        primary: { id: "m-local", name: "Local" },
        machineName: () => "Local",
        machineOnline: () => true,
        machineHome: () => "/home/dev",
        sessionOf: () =>
          ({
            id: "sess-1",
            agentId: "agent-1",
            runtime: "grok",
            machineId: "m-local",
            nativeId: "native-grok-1",
            nativeFilePath: null,
            nativeFileVerifiedAt: null,
          }) as never,
        probeNativeFile: async () => ({
          kind: "verified",
          path: "/home/dev/.grok/sessions/native-grok-1.jsonl",
          verifiedAt: 200,
        }),
        tempSessionCount: () => 0,
      },
      () => undefined,
    );

    const raw = await tool.handler({ task: "#1" }, {} as never);
    const text =
      typeof raw === "string"
        ? raw
        : raw.content.map((c) => ("text" in c ? c.text : "")).join("\n");
    const parsed = JSON.parse(text) as {
      nativeLocation: { storageKind: string; locationStatus: string };
    };
    expect(parsed.nativeLocation).toMatchObject({
      storageKind: "local_file",
      locationStatus: "verified_file",
    });
  });
});

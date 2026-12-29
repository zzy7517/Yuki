import { expectPresent } from "../../../test/expect-present";
import type { AvailableInstallation } from "@yuki/runtimes";
import type { ConversationResults, RuntimeList } from "@yuki/client-contracts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readSlash } from "../src/conversations/inventory";
import { sessionCommands } from "../src/sessions/commands";
import {
  puppet,
  registryOf,
  World,
  type InventoryResult,
  type Say,
  type RawEvent,
  type Runtime,
} from "./world";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const UNSUPPORTED = {
  kind: "unsupported" as const,
  code: "native_query_unavailable" as const,
  reason: "none",
};

function frame(
  type: string,
  native: unknown,
  sessionId = "root",
  agentPath: string[] = [],
): RawEvent {
  return {
    kind: "frame",
    sessionId,
    agentPath,
    seq: 0,
    receivedAt: 1_700_000_000_000,
    body: { type, native, events: [] },
  } as RawEvent;
}

const acpUpdate = (
  availableCommands: unknown,
  sessionId = "root",
  agentPath: string[] = [],
) =>
  frame(
    "available_commands_update",
    {
      sessionId,
      update: { sessionUpdate: "available_commands_update", availableCommands },
    },
    "root",
    agentPath,
  );

describe("sessionCommands", () => {
  it("extracts ACP available_commands_update and handshake availableCommands, preserving explicit []", () => {
    expect(
      sessionCommands(
        "antigravity",
        "root",
        acpUpdate([
          {
            name: "/plan",
            description: "Draft a plan",
            kind: "command",
            input: { hint: "<goal>" },
          },
          {
            name: "tdd",
            description: "Test-driven loop",
            kind: "skill",
            inputHint: "<feature>",
          },
          { name: "bad\nname" },
          { name: "   " },
        ]),
      ),
    ).toEqual([
      {
        name: "plan",
        description: "Draft a plan",
        argumentHint: "<goal>",
        source: "command",
      },
      {
        name: "tdd",
        description: "Test-driven loop",
        argumentHint: "<feature>",
        source: "skill",
      },
    ]);

    expect(sessionCommands("kimi", "root", acpUpdate([]))).toEqual([]);

    for (const step of ["session/new", "session/resume", "session/load"]) {
      expect(
        sessionCommands(
          "grok",
          "root",
          frame(step, {
            sessionId: "root",
            availableCommands: [{ name: "review", description: "Review diff" }],
          }),
        ),
      ).toEqual([{ name: "review", description: "Review diff" }]);
      expect(
        sessionCommands("grok", "root", frame(step, { sessionId: "root" })),
      ).toBeUndefined();
    }
  });

  it("treats malformed payloads, all-invalid arrays, foreign sessions, and child frames as unknown", () => {
    expect(
      sessionCommands("antigravity", "root", acpUpdate("bad")),
    ).toBeUndefined();
    expect(
      sessionCommands("antigravity", "root", acpUpdate([123, null, {}])),
    ).toBeUndefined();
    expect(
      sessionCommands(
        "antigravity",
        "root",
        acpUpdate([{ name: "plan" }], "x"),
      ),
    ).toBeUndefined();
    expect(
      sessionCommands(
        "antigravity",
        "root",
        acpUpdate([{ name: "plan" }], "root", ["child-1"]),
      ),
    ).toBeUndefined();
  });

  it("extracts Claude system/init slash_commands and ignores foreign session_id", () => {
    expect(
      sessionCommands(
        "claude",
        "root",
        frame("system/init", {
          type: "system",
          subtype: "init",
          session_id: "root",
          slash_commands: ["/compact", "review", ""],
        }),
      ),
    ).toEqual([{ name: "compact" }, { name: "review" }]);

    expect(
      sessionCommands(
        "claude",
        "root",
        frame("system/init", {
          type: "system",
          subtype: "init",
          session_id: "other",
          slash_commands: ["compact"],
        }),
      ),
    ).toBeUndefined();
  });
});

function stubRuntime(options: {
  id: string;
  available?: boolean;
  commands: InventoryResult<{
    name: string;
    description?: string;
    argumentHint?: string;
  }>;
  skills?: InventoryResult<{ name: string; description?: string }>;
}): Runtime {
  const installation: AvailableInstallation = {
    kind: "available",
    via: "executable",
    command: "/bin/stub",
    version: "1.0.0",
  };
  return {
    id: options.id,
    installation: async () =>
      options.available === false
        ? { kind: "unavailable", reason: "missing" }
        : installation,
    commands: async () => options.commands,
    skills: async () => options.skills ?? UNSUPPORTED,
    mcpServers: async () => UNSUPPORTED,
    tools: async () => UNSUPPORTED,
  } as unknown as Runtime;
}

describe("readSlash with observed session commands", () => {
  it("promotes unsupported standalone commands to ok, keeps unavailable degraded as partial, and prefers richer standalone metadata", async () => {
    const acp = stubRuntime({ id: "antigravity", commands: UNSUPPORTED });
    expect(await readSlash(acp, "/repo")).toEqual({
      status: "unsupported",
      commands: [],
    });
    expect(
      await readSlash(
        acp,
        "/repo",
        [],
        [{ name: "plan", description: "Plan work", argumentHint: "<topic>" }],
      ),
    ).toEqual({
      status: "ok",
      commands: [
        { name: "plan", description: "Plan work", argumentHint: "<topic>" },
      ],
    });
    expect(await readSlash(acp, "/repo", [], [])).toEqual({
      status: "ok",
      commands: [],
    });

    const failing = stubRuntime({
      id: "claude",
      commands: { kind: "unavailable", code: "timeout", reason: "timed out" },
    });
    expect(
      await readSlash(failing, "/repo", [], [{ name: "compact" }]),
    ).toEqual({
      status: "partial",
      commands: [{ name: "compact" }],
    });

    const rich = stubRuntime({
      id: "claude",
      commands: {
        kind: "ok",
        scope: { kind: "workspace", cwd: "/repo" },
        observedAt: "2026-12-26T00:00:00.000Z",
        view: "discovered",
        partial: false,
        items: [
          {
            name: "review",
            description: "Detailed standalone",
            argumentHint: "<pr>",
          },
        ],
      },
    });
    expect(
      await readSlash(
        rich,
        "/repo",
        [],
        [{ name: "review" }, { name: "extra", description: "Session only" }],
      ),
    ).toEqual({
      status: "ok",
      commands: [
        {
          name: "review",
          description: "Detailed standalone",
          argumentHint: "<pr>",
        },
        { name: "extra", description: "Session only" },
      ],
    });

    const missing = stubRuntime({
      id: "kimi",
      available: false,
      commands: UNSUPPORTED,
    });
    expect(
      await readSlash(missing, "/repo", [], [{ name: "compact" }]),
    ).toEqual({ status: "partial", commands: [{ name: "compact" }] });
  });
});

describe("live ACP command discovery end-to-end", () => {
  it("surfaces live available_commands_update in conversations.commands and inventory, isolates cache by project cwd, and respects explicit []", async () => {
    const p = puppet("antigravity");
    const one = await World.start({ runtimes: registryOf(p.runtime) });
    const otherDir = mkdtempSync(join(tmpdir(), "yuki-cmd-other-"));
    tempDirs.push(otherDir);
    try {
      const { agent, project, conversation } = await one.chat(
        "Ada",
        "antigravity",
      );

      expect(
        await one.call<ConversationResults["commands"]>(
          "conversations",
          "commands",
          { conversationId: conversation.id },
        ),
      ).toEqual({ status: "unsupported", commands: [] });

      let emitFrame!: (native: Say) => void;
      p.play((emit, send) => {
        emitFrame = send;
        send({
          type: "available_commands_update",
          sessionId: "native-1",
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [
              {
                name: "plan",
                description: "Create a plan",
                kind: "command",
                input: { hint: "<objective>" },
              },
              {
                name: "grill-me",
                description: "Stress-test decisions",
                kind: "skill",
              },
            ],
          },
        });
        emit({ kind: "text_delta", text: "Ready", messageId: "m1" });
        emit({ kind: "turn_ended", outcome: { kind: "completed" } });
      });

      const sent = await one.send({
        conversationId: conversation.id,
        text: "hi",
      });
      await one.settled(
        conversation.id,
        expectPresent(sent.replies[0]).id,
        "done",
      );

      const expected = {
        status: "ok",
        commands: [
          {
            name: "plan",
            description: "Create a plan",
            argumentHint: "<objective>",
          },
          { name: "grill-me", description: "Stress-test decisions" },
        ],
      };
      expect(
        await one.call<ConversationResults["commands"]>(
          "conversations",
          "commands",
          { conversationId: conversation.id },
        ),
      ).toEqual(expected);

      // A valid live session id cannot override the requested command scope.
      const { sessions, engine } = one.host.product;
      const sessionId = expectPresent(
        engine.conversations.participant(conversation.id, agent.id)?.sessionId,
      );
      const scope = {
        sessionId,
        machineId: expectPresent(project.project.machineId),
        runtime: agent.runtime,
        cwd: expectPresent(sessions.get(sessionId)).cwd,
      };
      const report = await sessions.observedCommands(scope);
      expect(report?.live).toBe(true);
      for (const other of [
        { machineId: "ssh-elsewhere" },
        { runtime: "acp.other" },
        { cwd: otherDir },
      ]) {
        expect(
          await sessions.observedCommands({ ...scope, ...other }),
        ).toBeUndefined();
      }

      expect(
        await one.call<RuntimeList>("conversations", "inventory", {
          agentId: agent.id,
          projectId: project.project.id,
          kind: "commands",
        }),
      ).toMatchObject({
        kind: "ok",
        view: "context",
        partial: false,
        items: [
          {
            name: "plan",
            description: "Create a plan",
            argumentHint: "<objective>",
            source: "command",
          },
          {
            name: "grill-me",
            description: "Stress-test decisions",
            source: "skill",
          },
        ],
      });

      // Cold chat in the same project gets cached commands before opening a session.
      const sameProjectChat = await one.conversation(project.project.id, [
        agent.id,
      ]);
      expect(
        await one.call<ConversationResults["commands"]>(
          "conversations",
          "commands",
          { conversationId: sameProjectChat.id },
        ),
      ).toEqual(expected);

      // Chat in a different project cwd stays isolated.
      const otherProject = await one.project(otherDir);
      const otherChat = await one.conversation(otherProject.project.id, [
        agent.id,
      ]);
      expect(
        await one.call<ConversationResults["commands"]>(
          "conversations",
          "commands",
          { conversationId: otherChat.id },
        ),
      ).toEqual({ status: "unsupported", commands: [] });

      // Explicit empty available_commands_update clears the live session's menu.
      emitFrame({
        type: "available_commands_update",
        sessionId: "native-1",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [],
        },
      });
      expect(
        await one.call<ConversationResults["commands"]>(
          "conversations",
          "commands",
          { conversationId: conversation.id },
        ),
      ).toEqual({ status: "ok", commands: [] });
    } finally {
      await one.stop();
    }
  });
});

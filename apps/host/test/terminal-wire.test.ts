/*
 * The terminal ops end to end, over the real wire: a real host, a real client, and — where this
 * machine can open a PTY — a real shell. What is checked is the whole path a panel walks:
 * the ops are declared (or not, where no PTY can be opened), open starts a program in the
 * bound directory, keys reach it and its output comes back as events on the terminal's own
 * target, attach replays what it kept, another binding is refused, and close ends it.
 *
 * Everything runs in temporary directories; nothing reads or writes the live data directory.
 */
import { expectPresent } from "../../../test/expect-present";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WorkspaceTerminalInfo } from "@yuki/client-contracts";
import { ptyBackend } from "../src/terminal/pty";
import { registryOf, runtimeOf, until, World } from "./world";

let world: World;
let root: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "yuki-terminal-wire-"));
  world = await World.start({
    dataDir: join(root, "data"),
    timer: false,
    // A scripted runtime: the test needs no real one, and stays hermetic.
    runtimes: registryOf(
      runtimeOf("claude", (turn) => {
        turn.say("ok");
      }),
    ),
  });
}, 60_000);

afterEach(async () => {
  await world.stop();
  rmSync(root, { recursive: true, force: true });
});

/** A group chat bound to a directory of a project, as the panel's conversation target. */
async function boundChat(work: string, agentName: string) {
  mkdirSync(work, { recursive: true });
  const { project } = await world.project(work);
  const agent = await world.agent(agentName);
  const directoryId = project.directories?.[0]?.id;
  if (directoryId === undefined) {
    throw new Error("the project has no directory");
  }
  const chat = await world.legacyTopic(
    project.id,
    "Terminal",
    [directoryId],
    [agent.id],
  );
  return { conversationId: chat.id, directoryId };
}

const hasTerminalOps = () =>
  world.client.state().ops.includes("taskWorkspace.terminalOpen");

describe("the terminal ops over the wire", () => {
  it("declares the ops exactly when this machine can open a PTY", () => {
    // Against the real predicate, not a model of it: node-pty anywhere, the python helper off
    // Windows — the ops are there exactly where every open can actually start.
    expect(hasTerminalOps()).toBe(ptyBackend());
  });

  it("open, input, events, attach replay, cross-binding refusal, close", async (ctx) => {
    if (!hasTerminalOps()) {
      ctx.skip();
      return;
    }
    const work = join(root, "work dir");
    const target = await boundChat(work, "Ada");

    const opened = await world.call<{ terminalId: string }>(
      "taskWorkspace",
      "terminalOpen",
      { ...target, cols: 90, rows: 30 },
    );
    const terminalId = opened.terminalId;

    // The terminal's own target carries its output as events.
    const seen: string[] = [];
    world.client.wire.onEvent(
      `taskWorkspace.terminals.${terminalId}`,
      (event) => {
        if (event.name === "data") {
          const data = event.data as { text: string; end: number };
          seen.push(data.text);
        }
      },
    );
    world.client.wire.subscribe(`taskWorkspace.terminals.${terminalId}`);

    await world.call("taskWorkspace", "terminalInput", {
      ...target,
      terminalId,
      data: "pwd\n",
    });
    await until(
      () => seen.join("").includes(work),
      "the shell's pwd to come back as events",
    );

    // The list names the binding's terminal; attach replays what it kept.
    const list = await world.call<{ terminals: WorkspaceTerminalInfo[] }>(
      "taskWorkspace",
      "terminalList",
      target,
    );
    expect(list.terminals.map((t) => t.terminalId)).toContain(terminalId);
    expect(expectPresent(list.terminals[0]).kind).toBe("local");
    const replay = await world.call<{
      text: string;
      end: number;
      open: boolean;
    }>("taskWorkspace", "terminalAttach", { ...target, terminalId });
    expect(replay.open).toBe(true);
    expect(replay.text).toContain(work);
    expect(replay.end).toBeGreaterThan(0);

    // Another binding — another chat on another directory — is refused the same id.
    const other = await boundChat(join(root, "other dir"), "Bo");
    await expect(
      world.call("taskWorkspace", "terminalAttach", {
        ...other,
        terminalId,
      }),
    ).rejects.toMatchObject({ problem: { code: "no_terminal" } });
    await expect(
      world.call("taskWorkspace", "terminalInput", {
        ...other,
        terminalId,
        data: "x",
      }),
    ).rejects.toMatchObject({ problem: { code: "no_terminal" } });

    // Resize is answered, and close ends the program.
    expect(
      await world.call("taskWorkspace", "terminalResize", {
        ...target,
        terminalId,
        cols: 120,
        rows: 40,
      }),
    ).toEqual({ ok: true });
    expect(
      await world.call("taskWorkspace", "terminalClose", {
        ...target,
        terminalId,
      }),
    ).toEqual({ closed: true });
    // Close is synchronous on the host: the terminal leaves the binding's list at once.
    const after = await world.call<{ terminals: WorkspaceTerminalInfo[] }>(
      "taskWorkspace",
      "terminalList",
      target,
    );
    expect(after.terminals).toEqual([]);
  }, 60_000);

  it("a workspace with no binding is refused before anything starts", async (ctx) => {
    if (!hasTerminalOps()) {
      ctx.skip();
      return;
    }
    await expect(
      world.call("taskWorkspace", "terminalOpen", {
        conversationId: "no-such-chat",
      }),
    ).rejects.toMatchObject({ problem: { code: "no_workspace" } });
  });
});

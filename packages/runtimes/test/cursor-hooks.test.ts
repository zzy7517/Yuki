import { expectPresent } from "../../../test/expect-present";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import {
  CURSOR_HOOK_MARKER,
  CURSOR_STEER_MIN_VERSION,
  cursorCallId,
  cursorHooksInstallable,
  cursorVersionSupportsSteer,
  hookContextsOf,
  startCursorHookSession,
  SteerIdleError,
  type CursorHookSession,
} from "../src/cursor-hooks";

const sessions: CursorHookSession[] = [];

afterEach(() => {
  for (const session of sessions.splice(0)) {
    session.close();
  }
});

async function openHooks(): Promise<{
  session: CursorHookSession;
  cwd: string;
}> {
  const cwd = mkdtempSync(join(tmpdir(), "cursor-hooks-"));
  const session = await startCursorHookSession(cwd);
  sessions.push(session);
  return { session, cwd };
}

function postToolUse(conversationId: string, toolUseId = "call-1") {
  return {
    hook_event_name: "postToolUse",
    conversation_id: conversationId,
    tool_use_id: toolUseId,
  };
}

async function relay(
  session: CursorHookSession,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const url = session.env.YUKI_CURSOR_HOOK_URL;
  const token = session.env.YUKI_CURSOR_HOOK_TOKEN;
  expect(url).toBeTruthy();
  expect(token).toBeTruthy();
  const response = await fetch(expectPresent(url), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

describe("cursor hooks", () => {
  it("gates steer on Cursor 2026.10.14+", () => {
    expect(cursorVersionSupportsSteer(CURSOR_STEER_MIN_VERSION)).toBe(true);
    expect(cursorVersionSupportsSteer("2026.10.16-e3cb207")).toBe(true);
    expect(cursorVersionSupportsSteer("2026.04.17-787b533")).toBe(false);
    expect(cursorVersionSupportsSteer(undefined)).toBe(false);
  });

  it("refuses an unmanaged hooks.json", () => {
    const cwd = mkdtempSync(join(tmpdir(), "cursor-hooks-own-"));
    const dir = join(cwd, ".cursor");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "hooks.json"),
      JSON.stringify({
        version: 1,
        hooks: { afterFileEdit: [{ command: "./format.sh" }] },
      }),
    );
    expect(cursorHooksInstallable(cwd)).toBe(false);
  });

  it("writes managed hooks and delivers guidance through the relay", async () => {
    const { session, cwd } = await openHooks();
    const hooks = readFileSync(join(cwd, ".cursor", "hooks.json"), "utf8");
    expect(hooks).toContain(CURSOR_HOOK_MARKER);
    expect(hooks).toContain("postToolUse");
    expect(hooks).toContain("postToolUseFailure");

    await expect(session.steer("early")).rejects.toBeInstanceOf(SteerIdleError);
    session.beginTurn("conv-main");
    expect(session.ready()).toBe(true);
    expect(session.promptNote).toContain(session.tag);

    const done = session.steer("Also update the changelog.");
    const reply = await relay(session, postToolUse("conv-main", "call-1"));
    const guidance = reply.additional_context;
    expect(typeof guidance).toBe("string");
    expect(guidance).toContain(session.tag);
    expect(guidance).toContain("Also update the changelog.");

    const again = await relay(session, postToolUse("conv-main", "call-2"));
    expect(again).toEqual({});

    session.receipt("call-other", ["unrelated"]);
    await expect(
      Promise.race([
        done.then(() => "done"),
        new Promise((resolve) => {
          setTimeout(() => {
            resolve("wait");
          }, 50);
        }),
      ]),
    ).resolves.toBe("wait");

    session.receipt("call-1", [guidance as string]);
    await expect(done).resolves.toBeUndefined();
  });

  it("retries guidance Cursor claimed but did not echo", async () => {
    const { session } = await openHooks();
    session.beginTurn("conv-main");
    const done = session.steer("Stop before the next change.");
    const reply = await relay(session, postToolUse("conv-main", "call-1"));
    const guidance = reply.additional_context as string;
    session.receipt("call-1", []);
    const retried = await relay(session, postToolUse("conv-main", "call-2"));
    expect(retried.additional_context).toBe(guidance);
    session.receipt("call-2", [guidance]);
    await expect(done).resolves.toBeUndefined();
  });

  it("ignores subagent hooks and other conversations", async () => {
    const { session } = await openHooks();
    session.beginTurn("conv-main");
    const done = session.steer("main loop only");
    expect(
      await relay(session, {
        ...postToolUse("conv-main"),
        parent_tool_call_id: "toolu_task",
      }),
    ).toEqual({});
    expect(await relay(session, postToolUse("conv-other"))).toEqual({});
    expect(
      await relay(session, {
        ...postToolUse("conv-main"),
        hook_event_name: "preToolUse",
      }),
    ).toEqual({});
    session.endTurn();
    await expect(done).rejects.toBeInstanceOf(SteerIdleError);
  });

  it("removes managed hooks on close and leaves foreign bytes alone", async () => {
    const { session, cwd } = await openHooks();
    const path = join(cwd, ".cursor", "hooks.json");
    session.close();
    sessions.length = 0;
    await expect(
      import("node:fs/promises").then((fs) => fs.access(path)),
    ).rejects.toMatchObject({ code: "ENOENT" });

    const again = await startCursorHookSession(cwd);
    sessions.push(again);
    writeFileSync(path, '{"version":1,"hooks":{}}\n');
    again.close();
    sessions.length = 0;
    expect(readFileSync(path, "utf8")).toBe('{"version":1,"hooks":{}}\n');
  });

  it("parses hook contexts and call ids", () => {
    expect(cursorCallId("call-1\nfc_1")).toBe("call-1");
    expect(
      hookContextsOf({
        hookAdditionalContexts: [{ content: "a" }, { content: "b" }],
        shellToolCall: {},
      }),
    ).toEqual(["a", "b"]);
  });

  it("executes the generated relay script end-to-end against the loopback relay", async () => {
    const { session, cwd } = await openHooks();
    const relayPath = join(cwd, ".cursor", "yuki-hook-relay.cjs");
    session.beginTurn("conv-real");
    session.activate("conv-real");
    const steerDone = session.steer("follow up via script");

    const runScript = (
      stdin: string,
      env: NodeJS.ProcessEnv,
    ): Promise<string> =>
      new Promise((resolve, reject) => {
        const child = execFile(
          process.execPath,
          [relayPath],
          { env },
          (err, stdout) => {
            if (err) {
              reject(new Error(err.message, { cause: err }));
            } else {
              resolve(stdout);
            }
          },
        );
        child.stdin?.end(stdin);
      });

    const delivered = JSON.parse(
      await runScript(
        JSON.stringify({
          hook_event_name: "postToolUse",
          conversation_id: "conv-real",
          tool_use_id: "call-real",
          parent_tool_call_id: null,
        }),
        { ...process.env, ...session.env },
      ),
    ) as { additional_context?: string };
    expect(delivered.additional_context).toContain("follow up via script");
    session.receipt("call-real", [expectPresent(delivered.additional_context)]);
    await expect(steerDone).resolves.toBeUndefined();

    // Non-loopback URL must be rejected cleanly with {}.
    const nonLoopback = await runScript(
      JSON.stringify(postToolUse("conv-real")),
      {
        ...process.env,
        ...session.env,
        YUKI_CURSOR_HOOK_URL: "http://example.com:9999/hook",
      },
    );
    expect(nonLoopback.trim()).toBe("{}");

    // Invalid JSON on stdin must fail closed with {}.
    const badJson = await runScript("{not-json", {
      ...process.env,
      ...session.env,
    });
    expect(badJson.trim()).toBe("{}");
  });
});

/*
 * Direct unit coverage for the zero-OAR Yuki test harness (`oar-free-testing.ts`).
 * Headless, temp-dir only, never touches `~/.yuki`.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  scriptedRuntime,
  type Event,
  type RawEvent,
  type ScriptedTask,
} from "./fixtures/oar-free-testing";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}

describe("zero-OAR scriptedRuntime harness", () => {
  it("streams reasoning, tool calls (ok and failed), text deltas, usage, and cursor replay", async () => {
    const rt = scriptedRuntime({
      id: "claude",
      model: "claude-test",
      brand: { name: "Claude Code", icon: null },
      turn: async (turn) => {
        turn.think("Thinking...");
        await turn.tool("Bash", '{"cmd":"ls"}', () => "a.txt\nb.txt");
        if (turn.input === "fail-tool") {
          await turn.tool("Bash", '{"cmd":"false"}', () => {
            throw new Error("boom");
          });
        }
        turn.say("Hello ");
        turn.say("world");
      },
    });

    const install = await rt.installation();
    expect(install).toEqual({ kind: "available", via: "bundled" });
    expect(rt.execution).toBe("in_process");
    expect(rt.withPlacement("isolated").placement).toBe("isolated");

    const session = await rt.session(install, { cwd: tmpdir() });
    const seen: Event[] = [];
    const coalesced: Event[] = [];
    const off1 = session.events((event) => {
      seen.push(event);
    });
    const off2 = session.events(
      (event) => {
        coalesced.push(event);
      },
      { coalesceText: true },
    );

    expect(session.model().value).toBe("claude-test");
    const first = await session.prompt("hello");
    expect(first.kind).toBe("accepted");
    await waitUntil(() => session.status().value.kind === "idle");

    expect(seen.some((e) => e.kind === "reasoning")).toBe(true);
    expect(seen.some((e) => e.kind === "tool_call_started")).toBe(true);
    expect(
      seen.some(
        (e) =>
          e.kind === "tool_call_ended" &&
          e.result === "ok" &&
          e.content?.[0]?.type === "text" &&
          e.content[0].text === "a.txt\nb.txt",
      ),
    ).toBe(true);
    expect(
      coalesced.some(
        (e) => e.kind === "text_delta" && e.text === "Hello world",
      ),
    ).toBe(true);
    expect(session.usage().value.total?.output).toBeGreaterThan(0);
    expect(session.contextUsage().value?.contextWindow).toBe(200_000);

    // Cursor replay from seq 0 delivers all retained records after seq 0 in order.
    const replayed: RawEvent[] = [];
    const offReplay = session.rawEvents(
      (rec) => {
        replayed.push(rec);
      },
      { sessionId: session.id, afterSeq: 0 },
    );
    expect(replayed.length).toBeGreaterThan(3);
    expect(replayed[0]?.seq).toBe(1);
    offReplay();

    // Failed tool call emits tool_call_ended(failed) and fails the turn.
    const second = await session.prompt("fail-tool");
    expect(second.kind).toBe("accepted");
    await waitUntil(() => session.status().value.kind === "idle");
    const ended = session.status().value;
    expect(ended).toMatchObject({
      kind: "idle",
      lastTurnOutcome: { kind: "failed", reason: "boom", failure: "unknown" },
    });

    off1();
    off2();
    await session.dispose();
    // Dispose is idempotent and subsequent prompts are rejected.
    await session.dispose();
    const afterDispose = await session.prompt("too late");
    expect(afterDispose).toMatchObject({
      kind: "rejected",
      code: "runtime_exited",
    });
  });

  it("supports steer, queue, withdraw, abort, background tasks, and unrequested exit", async () => {
    const gate = Promise.withResolvers<void>();
    const releaseFirst = () => {
      gate.resolve();
    };
    const observed: { input: string; steered: string[] }[] = [];
    const bgTasks: ScriptedTask[] = [];

    const rt = scriptedRuntime({
      id: "codex",
      turn: async (turn) => {
        if (turn.input === "first") {
          bgTasks.push(
            turn.task({
              taskType: "agent",
              description: "BG Worker",
              background: true,
            }),
          );
          turn.say("started");
          await gate.promise;
          observed.push({ input: turn.input, steered: [...turn.steered] });
          return;
        }
        if (turn.input === "hang") {
          await new Promise<void>((resolve) => {
            turn.signal.addEventListener("abort", () => {
              resolve();
            });
          });
          return;
        }
        if (turn.input === "crash") {
          turn.exit(2);
          return;
        }
        observed.push({ input: turn.input, steered: [...turn.steered] });
        turn.say(turn.input);
      },
    });

    const install = await rt.installation();
    const session = await rt.session(install, { cwd: tmpdir() });
    const events: Event[] = [];
    session.events((e) => {
      events.push(e);
    });

    await session.prompt("first");
    await waitUntil(() => events.some((e) => e.kind === "text_delta"));

    // Prompt while busy is rejected AND preserves running status of Turn 1; steer succeeds.
    expect(await session.prompt("overlap")).toMatchObject({
      kind: "rejected",
      code: "busy",
    });
    expect(session.status().value.kind).toBe("running");
    expect(await session.steer("nudge")).toMatchObject({ kind: "accepted" });

    // deliver({ when: "when_idle" }) waits for Turn 1 to finish without steering or leaking `when`.
    const whenIdlePromise = session.deliver("after-idle", {
      when: "when_idle",
    });

    // Queue two inputs and withdraw the first before drain.
    const dropId = randomUUID();
    const keepId = randomUUID();
    expect(await session.queue("drop me", { inputId: dropId })).toMatchObject({
      kind: "accepted",
    });
    expect(await session.queue("keep me", { inputId: keepId })).toMatchObject({
      kind: "accepted",
    });
    expect(await session.withdraw(dropId)).toMatchObject({ kind: "accepted" });
    expect(await session.withdraw(dropId)).toMatchObject({
      kind: "rejected",
      code: "not_queued",
    });

    releaseFirst();
    const whenIdleResult = await whenIdlePromise;
    expect(whenIdleResult.landed).toBe("prompted");
    if (whenIdleResult.landed === "prompted") {
      expect("when" in whenIdleResult.result.request.body).toBe(false);
    }
    await waitUntil(
      () => observed.length === 3 && session.status().value.kind === "idle",
    );
    expect(observed).toEqual([
      { input: "first", steered: ["nudge"] },
      { input: "keep me", steered: [] },
      { input: "after-idle", steered: [] },
    ]);

    // Background task can update and end after its originating turn completed.
    const bgTask = bgTasks[0];
    expect(bgTask).toBeDefined();
    bgTask?.update({ description: "BG Worker phase 2" });
    bgTask?.end("completed", { summary: "all done" });
    expect(
      events.some(
        (e) =>
          e.kind === "task_ended" &&
          e.status === "completed" &&
          e.summary === "all done",
      ),
    ).toBe(true);

    // Abort ends an active turn immediately.
    await session.prompt("hang");
    await waitUntil(() => session.status().value.kind === "running");
    expect(await session.abort()).toMatchObject({ kind: "accepted" });
    expect(session.status().value).toMatchObject({
      kind: "idle",
      lastTurnOutcome: { kind: "aborted" },
    });

    // Unrequested exit records exited(code) and ends the session.
    await session.prompt("crash");
    await waitUntil(() => events.some((e) => e.kind === "exited"));
    expect(events.find((e) => e.kind === "exited")).toMatchObject({
      kind: "exited",
      code: 2,
    });
  });

  it("validates images, enforces option refusals, and respects spread refusedSessionOptions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-harness-img-"));
    tempDirs.push(dir);
    const pngPath = join(dir, "ok.png");
    const txtPath = join(dir, "bad.txt");
    writeFileSync(pngPath, "png");
    writeFileSync(txtPath, "txt");

    const seenImages: number[] = [];
    const base = scriptedRuntime({
      id: "claude",
      turn: (turn) => {
        seenImages.push(turn.images.length);
        turn.say("ok");
      },
    });
    const install = await base.installation();

    // Spread removing `userQuestions` updates `sessionCapabilities` dynamically.
    const { userQuestions: _uq, ...customRefused } = base.refusedSessionOptions;
    const custom = { ...base, refusedSessionOptions: customRefused };
    expect(
      custom.sessionCapabilities(install).refusedSessionOptions?.userQuestions,
    ).toBeUndefined();
    expect(
      base.sessionCapabilities(install).refusedSessionOptions?.userQuestions,
    ).toBeDefined();

    await expect(
      base.session(install, { cwd: dir, effort: "high" }),
    ).rejects.toMatchObject({
      name: "UnsupportedOptionError",
      option: "effort",
    });
    await expect(
      base.session(install, { cwd: dir, fork: {} }),
    ).rejects.toMatchObject({
      name: "UnsupportedOptionError",
      option: "fork",
    });

    const session = await base.session(install, { cwd: dir });
    expect(
      await session.prompt("", { images: [{ path: txtPath }] }),
    ).toMatchObject({ kind: "rejected", code: "unsupported" });
    expect(
      await session.prompt("", {
        images: [{ path: join(dir, "missing.png") }],
      }),
    ).toMatchObject({ kind: "rejected", code: "error" });
    expect(
      await session.prompt("", { images: [{ path: pngPath }] }),
    ).toMatchObject({ kind: "accepted" });
    await waitUntil(() => session.status().value.kind === "idle");
    expect(seenImages).toEqual([1]);
    await session.dispose();
  });

  it.each(["shared", "isolated"] as const)(
    "rejects %s placement for an in-process runtime",
    async (placement) => {
      const rt = scriptedRuntime({ turn: () => undefined }).withPlacement(
        placement,
      );
      await expect(
        rt.session(await rt.installation(), { cwd: tmpdir() }),
      ).rejects.toMatchObject({
        name: "UnsupportedOptionError",
        option: "placement",
      });
    },
  );

  it.each(["retainedRecords", "retainedBytes"] as const)(
    "requires a positive integer for %s",
    async (option) => {
      const rt = scriptedRuntime({ turn: () => undefined });
      const install = await rt.installation();
      for (const limit of [0, -1, 0.5, Infinity]) {
        await expect(
          rt.session(install, { cwd: tmpdir(), [option]: limit }),
        ).rejects.toMatchObject({
          name: "UnsupportedOptionError",
          option,
        });
      }
    },
  );

  it("only carries withdrawn inputs from this session once", async () => {
    const rt = scriptedRuntime({ turn: () => undefined });
    const session = await rt.session(await rt.installation(), {
      cwd: tmpdir(),
    });
    const inputId = randomUUID();
    const carry = async () => session.prompt("merged", { carries: [inputId] });
    try {
      expect(await carry()).toMatchObject({
        kind: "rejected",
        code: "unsupported",
      });
      await session.prompt("first");
      await session.queue("follow-up", { inputId });
      expect(await carry()).toMatchObject({
        kind: "rejected",
        code: "unsupported",
      });
      expect(await session.withdraw(inputId)).toMatchObject({
        kind: "accepted",
      });
      await session.abort();
      expect(await carry()).toMatchObject({ kind: "accepted" });
      await session.abort();
      expect(await carry()).toMatchObject({
        kind: "rejected",
        code: "unsupported",
      });
    } finally {
      await session.dispose();
    }
  });
});

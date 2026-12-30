import { randomUUID } from "node:crypto";
import { sealSession as sealLocal, type LocalSession } from "@yuki/runtimes";
import { describe, expect, it } from "vitest";
import type {
  RuntimeEventBody,
  RequestBody,
  ResponseBody,
  ControlResult,
} from "../src/sessions/runtime-contracts";
import {
  createSessionKernel,
  type AdapterSessionInput,
  sealSession as sealMirror,
} from "../src/sessions/session-kernel";

function harness(
  seal: (adapter: AdapterSessionInput) => LocalSession,
  steer = false,
  fail?: "withdraw" | "abort",
) {
  const kernel = createSessionKernel();
  const calls: string[] = [];
  const control = async (
    body: RequestBody,
    decide: () => ResponseBody,
  ): Promise<ControlResult> => {
    const request = kernel.request("toRuntime", body);
    return { request, response: kernel.respond(request.id, decide()) };
  };
  const frame = (...events: RuntimeEventBody[]): void => {
    kernel.frame({ type: "event", native: null, events });
  };
  const finish = (): void => {
    frame({ kind: "turn_ended", outcome: { kind: "completed" } });
  };
  const session = seal({
    id: kernel.sessionId,
    capabilities: {
      queue: { durable: false },
      attribution: "none",
      images: false,
    },
    records: () => kernel.records(),
    graph: () => kernel.graph(),
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    prompt: async (input, options) =>
      control({ kind: "prompt", input, ...options }, () => {
        calls.push(input);
        return { kind: "accepted" };
      }),
    ...(steer
      ? {
          steer: async () =>
            control({ kind: "steer", input: "join" }, () => {
              calls.push("steer");
              return { kind: "accepted" };
            }),
        }
      : {}),
    queue: async (input, options) =>
      control({ kind: "queue", input, ...options }, () => {
        calls.push("queue");
        return { kind: "accepted", queued: "adapter" };
      }),
    withdraw: async (inputId) =>
      control({ kind: "withdraw", inputId }, () => {
        calls.push("withdraw");
        if (
          fail === "withdraw" &&
          calls.filter((call) => call === "withdraw").length === 1
        ) {
          throw new Error("withdraw failed");
        }
        return { kind: "accepted" };
      }),
    abort: async () =>
      control({ kind: "abort" }, () => {
        calls.push("abort");
        if (fail === "abort") {
          return { kind: "rejected", code: "runtime_refused", reason: "busy" };
        }
        finish();
        return { kind: "accepted" };
      }),
    dispose: async () => {},
  });
  return { kernel, calls, frame, finish, session, control };
}

for (const [name, seal] of [
  ["local", sealLocal],
  ["mirror", sealMirror],
] as const) {
  describe(`${name} session delivery`, () => {
    it("queues after_turn even on a steerable session and waits for idle when requested", async () => {
      const { calls, session, finish } = harness(seal, true);
      await session.prompt("start");
      await expect(session.deliver("join")).resolves.toMatchObject({
        landed: "steered",
      });
      const held = await session.deliver("wait", { when: "after_turn" });
      expect(held.landed).toBe("queued");
      await session.withdraw?.(held.inputId);
      const next = session.deliver("next", { when: "when_idle" });
      await Promise.resolve();
      expect(calls).toEqual(["start", "steer", "queue", "withdraw"]);
      finish();
      await expect(next).resolves.toMatchObject({ landed: "prompted" });
      expect(calls.at(-1)).toBe("next");
    });

    it("lets all root tools finish before merging concurrent interrupts with older held input", async () => {
      const { calls, session, frame } = harness(seal);
      await session.prompt("start");
      frame(
        { kind: "tool_call_started", callId: "a", tool: "read" },
        { kind: "tool_call_started", callId: "b", tool: "read" },
      );
      const ids = [randomUUID(), randomUUID(), randomUUID()] as const;
      await session.queue("first", { inputId: ids[0] });
      const second = session.deliver("second", {
        inputId: ids[1],
        when: "interrupt",
        maxWaitMs: 10_000,
        merge: (inputs) => ({ input: inputs.map((i) => i.input).join("+") }),
      });
      const third = session.deliver("third", {
        inputId: ids[2],
        when: "interrupt",
        maxWaitMs: 10_000,
      });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      frame({ kind: "tool_call_ended", callId: "a" });
      const before = [...calls];
      frame({ kind: "tool_call_ended", callId: "b" });
      const results = await Promise.all([second, third]);
      expect(before).toEqual(["start", "queue", "queue", "queue"]);
      expect(calls.slice(4)).toEqual([
        "withdraw",
        "withdraw",
        "withdraw",
        "abort",
        "first+second+third",
      ]);
      for (const result of results) {
        expect(result).toMatchObject({
          landed: "prompted",
          mergedInputIds: ids,
        });
      }
      const prompts = session
        .records()
        .filter((r) => r.kind === "request" && r.body.kind === "prompt");
      expect(prompts.at(-1)?.body).toMatchObject({ carries: ids });
    });

    it("honors a zero interrupt deadline and rejects invalid deadlines", async () => {
      const { calls, session, frame } = harness(seal);
      await session.prompt("start");
      frame({ kind: "tool_call_started", callId: "a", tool: "read" });
      await expect(
        session.deliver("bad", { when: "interrupt", maxWaitMs: -1 }),
      ).rejects.toThrow(RangeError);
      await session.deliver("urgent", { when: "interrupt", maxWaitMs: 0 });
      expect(calls).toEqual(["start", "queue", "withdraw", "abort", "urgent"]);
    });
  });
}

it("a busy prompt cannot displace the running turn and late activity cannot revive a release", async () => {
  const { session, frame, kernel, control } = harness(sealLocal);
  await session.prompt("start");
  const active = session.status().value;
  await control({ kind: "prompt", input: "busy" }, () => ({
    kind: "rejected",
    code: "busy",
    reason: "busy",
  }));
  expect(session.status().value).toMatchObject({
    kind: "running",
    sinceSeq: active.kind === "running" ? active.sinceSeq : -1,
  });
  kernel.respond("release", {
    kind: "released",
    reason: "dispose",
    nativeTurnMayContinue: true,
    workStartedAfterCleanupMayContinue: true,
  });
  frame({ kind: "turn_active" });
  expect(session.status().value).toMatchObject({
    kind: "idle",
    released: true,
  });
});

it.each(["withdraw", "abort", "merge"] as const)(
  "returns withdrawn inputs if %s fails, without replaying them",
  async (stage) => {
    const { session, calls } = harness(
      sealLocal,
      false,
      stage === "merge" ? undefined : stage,
    );
    await session.prompt("start");
    const earlier = randomUUID();
    const urgent = randomUUID();
    await session.queue("earlier", { inputId: earlier });
    const result = await session.deliver("urgent", {
      inputId: urgent,
      when: "interrupt",
      maxWaitMs: 0,
      merge: () => {
        throw new Error("merge failed");
      },
    });
    expect(result).toMatchObject({
      landed: "rejected",
      code: stage === "abort" ? "runtime_refused" : "error",
      undeliveredInputIds: stage === "withdraw" ? [urgent] : [earlier, urgent],
    });
    expect(calls.filter((call) => call === "abort")).toHaveLength(
      stage === "withdraw" ? 0 : 1,
    );
    expect(calls).not.toContain("urgent");
  },
);

it("projects missing child events in a mirror once and only for the owning ACP session", () => {
  const { kernel, session } = harness((adapter) =>
    sealMirror({ ...adapter, runtimeId: "vibe" }),
  );
  const tasks: string[] = [];
  const off = session.events((event) => {
    if (event.kind === "task_started") {
      tasks.push(event.taskId);
    }
  });
  const update = {
    sessionUpdate: "tool_call",
    toolCallId: "spawn-1",
    _meta: { tool_name: "agents.spawn", effect_kind: "subagent" },
  };
  const native = { sessionId: session.id, update };
  const body = { type: "tool_call", native, events: [] };
  kernel.frame({ ...body, native: { ...native, sessionId: "other" } });
  kernel.frame(body, { agentPath: ["nested"] });
  kernel.frame(body);
  kernel.frame({
    ...body,
    events: [{ kind: "task_started", taskId: "canonical", taskType: "agent" }],
  });
  off();
  expect(tasks).toEqual(["spawn-1", "canonical"]);
});

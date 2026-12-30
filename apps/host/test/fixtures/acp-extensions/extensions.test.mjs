import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";

const bin =
  process.env.YUKI_TEST_SERVER_BIN ??
  join(import.meta.dirname, "../../../../../native/server/dist/yuki-server");
const peer = join(import.meta.dirname, "agent.mjs");
const vendor = join(import.meta.dirname, "vendor.mjs");
function driver(t, agent = peer) {
  const cwd = mkdtempSync(join(tmpdir(), "acp-"));
  const child = spawn(bin, ["acp-run"], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      TMPDIR: cwd,
      CODEX_PATH: vendor,
      CLAUDE_CODE_EXECUTABLE: vendor,
      ANTHROPIC_API_KEY: "offline",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exit = once(child, "exit");
  t.after(async () => {
    child.stdin.end();
    await exit;
    rmSync(cwd, { force: true, recursive: true });
  });
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  const events = [];
  let seq = 0;
  async function read(predicate) {
    for (;;) {
      const { done, value } = await lines.next();
      assert.ok(!done, "unexpected driver exit");
      const frame = JSON.parse(value);
      if (frame.params) {
        events.push(frame.params.payload);
      }
      if (predicate(frame)) {
        return frame;
      }
      assert.notEqual(frame.params?.payload.kind, "exited", value);
    }
  }
  async function rpc(method, args = {}, reject = false) {
    const id = ++seq;
    child.stdin.write(
      `${JSON.stringify({
        id,
        jsonrpc: "2.0",
        method: `driver.${method}`,
        params: { sessionId: "host", ...args },
      })}\n`,
    );
    const frame = await read((f) => f.id === id);
    assert.equal(Boolean(frame.error), reject, JSON.stringify(frame));
    return frame.result;
  }
  const wait = async (kind) => {
    const frame = await read((f) => f.params?.payload.kind === kind);
    return frame.params.payload;
  };
  const open = (opts) =>
    rpc("open", {
      hostId: "host",
      cwd,
      command: process.execPath,
      args: [agent],
      ...opts,
    });
  const control = (op, args = {}, reject = false) =>
    rpc("control", { op, ...args }, reject);
  return { rpc, open, control, events, wait, cwd };
}

test("Claude Leader emits only assistant text across two isolated turns", {
  timeout: 10_000,
}, async (t) => {
  const { open, rpc, wait, events, cwd } = driver(t);
  writeFileSync(
    join(cwd, ".yuki-script-cli.json"),
    JSON.stringify({ COUNT: 1, TICK_MS: 1, INIT_MS: 1, REPLY: "hello" }),
  );
  await open({
    command: bin,
    args: [
      "leader-acp",
      "claude",
      process.execPath,
      "test-session",
      join(
        import.meta.dirname,
        "../../../../remote/test/fixtures/fake-claude.mjs",
      ),
      "--restricted",
    ],
  });
  for (const turnId of ["first", "second"]) {
    await rpc("prompt", { text: "hello", turnId });
    const last = await wait("turn_ended");
    assert.equal(last.status, "completed");
  }
  assert.deepEqual(
    events.filter((e) => e.kind === "text_delta").map((e) => e.text),
    ["hello", "hello"],
  );
  await rpc("dispose");
});

test("large subagent summaries retain the terminal state", {
  timeout: 10_000,
}, async (t) => {
  const { cwd, rpc, open, wait, events } = driver(t);
  const support = {
    stream: [],
    progress: false,
    outputRead: "none",
    cancel: false,
  };
  const frames = ["running", "completed"].map((state) => ({
    method: "_lody/subagents/event",
    params: {
      version: 1,
      sessionId: "native",
      runId: "child",
      type: "snapshot",
      snapshot: {
        state,
        support,
        summary: state === "completed" ? "x".repeat(5000) : "",
      },
    },
  }));
  writeFileSync(join(cwd, "frames.json"), JSON.stringify(frames));
  await open();
  await rpc("prompt", { turnId: "long", text: "replay" });
  await wait("turn_ended");
  await rpc("dispose");
  const updates = events.filter((e) => e.data?.runId === "child");
  assert.deepEqual(
    updates.map((e) => e.data.snapshot?.state),
    ["running", "completed"],
  );
  assert.equal(updates[1].kind, "subagent");
  assert.deepEqual(updates[1].data.snapshot, {
    state: "completed",
    outputIncomplete: true,
    support,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(updates[1].data)) <= 4000);
});

test("stdio routes controls independently of prompt completion", {
  timeout: 12_000,
}, async (t) => {
  const { rpc, open, control, events, wait } = driver(t);
  const started = await open({
    forkNativeId: "original",
    forkTurnId: "anchor",
    originProjectPath: "/origin",
  });
  assert.equal(started.capabilities.features.archiveMode, "title-marker");
  assert.deepEqual(started.capabilities.features.goalRoutes, {
    set: "prompt",
    pause: "control",
  });
  await wait("session_activity");
  await rpc("prompt", {
    turnId: "one",
    text: "goal",
    goal: { action: "set", objective: "work" },
  });
  const meta = await wait("session_metadata");
  assert.equal(meta.data.activity.kind, "context_compaction");
  await control("steer", { input: "wrong", turnId: "old" }, true);
  await control("goal", { turnId: "one", action: "set" }, true);
  await control("loadApp", { toolCallId: "unknown" }, true);
  for (const [op, args] of [
    ["goal", { turnId: "one", action: "pause" }],
    ["listSubagents", { activeOnly: true }],
    ["subagentOutput", { taskId: "worker", tail: 3 }],
    ["cancelSubagent", { taskId: "worker", turnId: "one" }],
    ["rateLimits", {}],
    ["planMode", { value: true }],
    ["loadApp", { toolCallId: "tool" }],
    ["readAppResource", { toolCallId: "tool", uri: "ui://view" }],
    ["callAppTool", { toolCallId: "tool", name: "x" }],
  ]) {
    const sent = await control(op, args);
    const { data } = await wait("control_result");
    assert.equal(data.requestId, sent.requestId);
    assert.equal(data.operation, op);
    assert.ok(data.ok, op);
    if (op === "loadApp") {
      assert.doesNotMatch(JSON.stringify(data), /hidden-/u);
      assert.equal(data.result.toolInput.args[0].keep, "visible");
    }
    if (op === "rateLimits") {
      assert.equal(data.result.rateLimits[0].windows.length, 2);
    }
  }
  const steer = await control("steer", { turnId: "one", input: "next" });
  assert.equal(steer.kind, "accepted");
  const injected = await wait("steer_receipt");
  assert.equal(injected.data.outcome, "injected");
  const applied = await wait("steer_receipt");
  assert.deepEqual(applied.data, {
    turnId: "one",
    steerId: steer.requestId,
    outcome: "applied",
  });
  const first = await wait("turn_ended");
  assert.equal(first.status, "completed");
  await rpc("prompt", { turnId: "two", text: "late" });
  await wait("turn_ended");
  assert.equal(events.filter((e) => e.kind === "steer_receipt").length, 2);
  await rpc("prompt", { turnId: "three", text: "repeat-input" });
  const ask = await wait("app_request");
  assert.doesNotMatch(ask.rawPayload, /hidden-form-value/u);
  assert.equal(
    JSON.parse(ask.rawPayload).requestedSchema.properties.note.elicitation
      .noteFor,
    "choice",
  );
  const answer = {
    requestId: ask.requestId,
    turnId: "three",
    action: "accept",
    content: { choice: "b", note: "extra" },
  };
  await control("answerInput", { ...answer, turnId: "two" }, true);
  await control("answerInput", answer);
  const next = await wait("app_request");
  assert.notEqual(next.requestId, ask.requestId);
  const valid = {
    ...answer,
    requestId: next.requestId,
    content: { choices: ["b", "a"] },
  };
  await control("answerInput", { ...valid, requestId: ask.requestId }, true);
  for (const content of [
    { note: "alone" },
    { choices: [] },
    { choices: ["other"] },
    { choices: "b" },
  ]) {
    await control("answerInput", { ...valid, content }, true);
  }
  await control("answerInput", valid);
  const second = await wait("turn_ended");
  assert.equal(second.status, "completed");
  await control("answerInput", answer, true);
  await control("archive", { nativeId: "native" }, true);
  for (const op of ["history", "archive", "unarchive"]) {
    await control(op, { nativeId: "released" });
    const response = await wait("control_result");
    assert.ok(response.data.ok);
  }
  const disposed = await rpc("dispose");
  assert.equal(disposed.orphanRisk, false);
});

test("replay Core validator and accumulator frames through Blood", {
  skip: !process.env.ACP_CORE,
  timeout: 10_000,
}, async (t) => {
  const core = await import(process.env.ACP_CORE);
  const { rpc, open, events, wait, cwd } = driver(t);
  const sessionId = "native";
  const snap = {
    state: "running",
    support: {
      stream: ["tool"],
      progress: false,
      outputRead: "none",
      cancel: false,
    },
  };
  const tool = { sessionUpdate: "tool_call", toolCallId: "id", title: "read" };
  const subagents = [
    { type: "snapshot", snapshot: snap },
    { type: "snapshot", snapshot: { ...snap, state: ["running"] } },
    { type: "progress", progress: { summary: null, totalTokens: 2 } },
    { type: "progress", progress: { totalTokens: -1 } },
    { type: "output", update: tool },
    {
      type: "output",
      update: { ...tool, locations: [{ path: "x", line: 1.5 }] },
    },
    { type: "output", update: { sessionUpdate: "plan", entries: [] } },
    { type: "output", update: { sessionUpdate: "usage_update" } },
  ].map((x) => Object.assign(x, { version: 1, runId: "exec", sessionId }));
  const suggestions = [
    { type: "completed", text: "" },
    { type: "completed", text: null },
    { type: "failed" },
    { type: "completed" },
    { type: "completed", text: 1 },
  ].map((result) => ({ sessionId, suggestionId: "message", result }));
  const ledger = new core.SessionUsageAccumulator("scope");
  const a = ledger.update(sessionId, "a", { model: row(100) });
  const b = ledger.update(sessionId, "a", {
    model: { ...row(150), costUSD: 0.2 },
  });
  const c = new core.SessionUsageAccumulator("next").update(sessionId, "b", {
    model: { ...row(40), costUSD: 0 },
  });
  const frames = [];
  for (const [method, values] of [
    ["subagentEvent", subagents],
    ["sessionPromptSuggestion", suggestions],
    ["sessionUsageUpdate", [a, a, b, a, c, b]],
  ]) {
    for (const params of values) {
      frames.push({ method: core.LODY_EXTENSION_METHODS[method], params });
    }
  }
  writeFileSync(join(cwd, "frames.json"), JSON.stringify(frames));
  await open();
  await rpc("prompt", { turnId: "diff", text: "replay" });
  await wait("turn_ended");
  const data = (kind) =>
    events.filter((e) => e.kind === kind).map((e) => e.data);
  assert.deepEqual(
    data("subagent"),
    subagents.filter((x) => core.isLodySubagentEvent(x)),
  );
  assert.deepEqual(
    data("prompt_suggestion"),
    suggestions.filter((x) => core.isLodyPromptSuggestion(x)),
  );
  assert.deepEqual(
    data("usage_delta").map((x) => [x.input, x.costUSD]),
    [a, b, c].map((x) => [x.delta.usage.inputTokens, x.delta.usage.costUSD]),
  );
  await rpc("dispose");
});

for (const name of ["CODEX", "CLAUDE"]) {
  const adapter = process.env[`ACP_${name}`];
  test(`unmodified ${name} adapter, offline vendor CLI`, {
    skip: !adapter,
    timeout: 15_000,
  }, async (t) => {
    const { open, rpc, events, wait } = driver(t, adapter);
    const started = await open();
    const { features } = started.capabilities;
    for (const key of [
      "subagentEvents",
      "promptSuggestions",
      "usage",
      "queryLimits",
      "steering",
      "compaction",
      "tasks.background",
      "subagents",
    ]) {
      assert.equal(features[key], true, key);
    }
    assert.equal(features["subagents.cancel"], undefined);
    assert.equal(
      features["promptActions.set"],
      name === "CODEX" ? true : undefined,
    );
    assert.equal(
      features.sessionActivity,
      name === "CLAUDE" ? true : undefined,
    );
    assert.equal(features.sessionHistory, name === "CODEX" ? true : undefined);
    assert.equal(
      started.capabilities.features.configPolicy,
      name === "CODEX" ? "active" : "apply",
    );
    await rpc("prompt", { text: "offline", turnId: "vendor" });
    const last = await wait("turn_ended");
    assert.equal(last.status, "completed");
    assert.ok(
      events.some((e) => e.kind === "text_delta" && e.text === "offline"),
    );
    const disposed = await rpc("dispose");
    assert.equal(disposed.orphanRisk, false);
  });
}
const row = (inputTokens) => ({
  inputTokens,
  outputTokens: 1,
  cacheReadInputTokens: 2,
});

test("unanswered queries expire and never block a form reply", {
  timeout: 30_000,
}, async (t) => {
  const { rpc, open, control, wait } = driver(t);
  await open();
  await wait("session_activity");
  for (let i = 0; i < 256; i += 1) {
    await control("rateLimits", { accountId: "no-response" });
  }
  await control("rateLimits", {}, true);
  await rpc("prompt", { turnId: "one", text: "input" });
  const { requestId } = await wait("app_request");
  await control("answerInput", {
    requestId,
    turnId: "one",
    action: "accept",
    content: { choice: "b", note: "extra" },
  });
  const end = await wait("turn_ended");
  assert.equal(end.status, "completed");
  await new Promise((resolve) => {
    setTimeout(resolve, 15_100);
  });
  const request = await control("rateLimits");
  const { data } = await wait("control_result");
  assert.equal(data.requestId, request.requestId);
});

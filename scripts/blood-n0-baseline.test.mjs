import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  checkSessionPieces,
  compareOptions,
  ownsProcess,
  processRole,
  parsePairedSessionsFlag,
  verifyRoute,
  makeScenario,
  measureStream,
} from "./blood-n0-baseline.mjs";

test("the benchmark repo ignores inherited Git paths and commit hooks", (t) => {
  const root = mkdtempSync(join(tmpdir(), "n0-git-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "outside");
  mkdirSync(home);
  const marker = join(home, "called");
  writeFileSync(join(home, "pre-commit"), `#!/bin/sh\ntouch "${marker}"\n`, {
    mode: 0o755,
  });
  const config = join(home, "gitconfig");
  writeFileSync(config, `[core]\n hooksPath = "${home}"\n`);
  const outsideIndex = join(home, "index");
  const prev = process.env;
  t.after(() => {
    process.env = prev;
  });
  process.env = {
    ...prev,
    GIT_CONFIG_GLOBAL: config,
    GIT_INDEX_FILE: outsideIndex,
  };
  const { repoDir } = makeScenario(root, "fixture", { withRepo: true });
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(outsideIndex), false);
  assert.ok(existsSync(join(repoDir, ".git", "index")));
});

test("stream latency observes a push before send resolves and rejects a missing first marker", async () => {
  let listener = null;
  let received = false;
  let marker = "[sample:p1/4]";
  const client = {
    observe(fn) {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
    sessionCore: () => ({ streaming: marker }),
    timeline: () => (received ? [{ id: 1, status: "done", text: marker }] : []),
    call() {
      listener();
      received = true;
      return { replies: [{ id: 1 }] };
    },
    waitFor(check) {
      assert.ok(check());
    },
  };
  const sample = await measureStream(client, "chat", "session", "sample");
  assert.equal(sample.firstSource, "streaming");
  assert.ok(sample.firstEventMs <= sample.doneMs);
  assert.equal(listener, undefined);
  received = false;
  marker = "[sample:p2/4]";
  await assert.rejects(
    measureStream(client, "chat", "session", "sample"),
    /Missing WebSocket marker/u,
  );
  assert.equal(listener, undefined);
});

test("stream markers must arrive in their own session, once and in order", () => {
  const sessions = [
    { idx: 0, chatId: "a" },
    { idx: 1, chatId: "b" },
  ];
  const participants = [
    { conversation_id: "a", session_id: "x" },
    { conversation_id: "b", session_id: "y" },
  ];
  const check = (x, y) =>
    checkSessionPieces(
      sessions,
      participants,
      [
        { session_id: "x", message: x },
        { session_id: "y", message: y },
      ],
      2,
    );
  const first = "[act-2-0:p1/2]";
  const second = "[act-2-0:p2/2]";
  const other = "[act-2-1:p1/2][act-2-1:p2/2]";
  assert.equal(check(first + second, other), 4);
  assert.throws(() => check(other, first + second), /Unexpected/u);
  assert.throws(() => check(first + first + second, other), /Unexpected/u);
  assert.throws(() => check(second + first, other), /Unexpected/u);
  assert.throws(() => check(first, other), /Incomplete/u);
});

test("a finished reply is reported separately from a streaming push", async () => {
  let notify = null;
  let reply = null;
  const client = {
    observe(fn) {
      notify = fn;
      return () => {};
    },
    sessionCore: () => {},
    timeline: () => (reply ? [reply] : []),
    call() {
      reply = { id: 1, status: "done", text: "[cold:p1/4]" };
      notify();
      return { replies: [{ id: 1 }] };
    },
    waitFor: (check) => assert.ok(check()),
  };
  const sample = await measureStream(client, "a", null, "cold");
  assert.equal(sample.firstSource, "done");
});

test("paired runs reject fallbacks, missing sessions and shared session IDs", () => {
  const sessions = [{ chatId: "a" }, { chatId: "b" }];
  const rows = sessions.map(({ chatId }) => ({
    conversation_id: chatId,
    session_id: chatId,
    bloodManaged: true,
  }));
  verifyRoute("blood", sessions, rows);
  verifyRoute("blood-acp", sessions, rows);
  assert.throws(() => verifyRoute("node", sessions, rows), /route/u);
  assert.throws(() => verifyRoute("blood", sessions, rows.slice(1)), /route/u);
  rows[1].session_id = "a";
  assert.throws(() => verifyRoute("blood", sessions, rows), /route/u);
  rows[1].session_id = "b";
  rows[0].bloodManaged = false;
  assert.throws(() => verifyRoute("blood", sessions, rows), /route/u);
});

test("comparison defaults to small paired runs and requires explicit ACP opt-in", () => {
  assert.deepEqual(compareOptions([]), {
    rounds: 2,
    sessions: 1,
    backends: ["node", "blood"],
  });
  assert.deepEqual(
    compareOptions(["--acp", "--rounds", "3", "--sessions", "20"]),
    {
      rounds: 3,
      sessions: 20,
      backends: ["node", "blood", "blood-acp"],
    },
  );
  for (const args of [
    ["--rounds", "0"],
    ["--sessions"],
    ["--sessions", "1.5"],
  ]) {
    assert.throws(() => compareOptions(args), /positive integer/u);
  }
});

test("process tree and cleanup ignore commands reading the scenario and other rounds", () => {
  const dir = "/tmp/example/node-1";
  const script = join(import.meta.dirname, "blood-n0-baseline.mjs");
  const agent = [process.execPath, script, "--agent-worker", join(dir, "repo")];
  assert.ok(ownsProcess(agent, dir));
  assert.ok(
    ownsProcess(
      ["/bin/yuki-server", "broker", "--root", join(dir, "broker")],
      dir,
    ),
  );
  assert.equal(ownsProcess([...agent.slice(0, 3), `${dir}0/repo`], dir), false);
  assert.equal(ownsProcess(["bash", "-c", `cat ${dir}/data/log`], dir), false);
  assert.equal(ownsProcess(["cat", script, join(dir, "data/log")], dir), false);
});

test("paired benchmark parses --sessions 1,20,100 tiers and rejects invalid lists", () => {
  assert.equal(parsePairedSessionsFlag([]), null);
  assert.deepEqual(
    parsePairedSessionsFlag(["--sessions", "1,20,100"]),
    [1, 20, 100],
  );
  assert.deepEqual(
    parsePairedSessionsFlag(["--sessions", "20, 1, 20"]),
    [20, 1],
  );
  for (const args of [
    ["--sessions"],
    ["--sessions", ""],
    ["--sessions", "0"],
    ["--sessions", "1,abc"],
    ["--sessions", "1,-5"],
    ["--sessions", "1.5"],
  ]) {
    assert.throws(() => parsePairedSessionsFlag(args), /sessions/iu);
  }
});

test("persistent Host helpers are distinct from session processes", () => {
  const binary = "/tmp/bin/yuki-server";
  assert.equal(processRole([binary, "workspace-serve"]), "hostService");
  assert.equal(processRole([binary, "broker"]), "bloodBroker");
  assert.equal(processRole([binary, "pty-serve"]), null);
  assert.equal(processRole(["node", "tasks-serve"]), null);
});

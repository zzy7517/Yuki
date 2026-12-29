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

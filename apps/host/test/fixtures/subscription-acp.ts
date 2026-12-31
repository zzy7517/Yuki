// Offline ACP adapter, or an ssh executable answering for a separate account.
import assert from "node:assert/strict";
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const mode = process.argv[2];
const remote = mode === "ssh";
const delayed =
  remote && process.argv.at(-1)?.includes("exec acp-extension-claude;");
if (remote) {
  if (process.argv.includes("-N")) {
    process.exit(0);
  }
  assert.deepEqual(process.argv.slice(-3, -1), ["--", "quota.invalid"]);
  if (process.argv.at(-1)?.includes("YUKI_HANDSHAKE") === true) {
    process.stdout.write(
      "YUKI_HANDSHAKE\t/home/quota\tLinux\tx86_64\tquota-box\tglibc 2.34\n",
    );
    process.exit(0);
  }
  assert.match(
    process.argv.at(-1) ?? "",
    /then exec acp-extension-(?:claude|codex);/u,
  );
  assert.ok(process.argv.includes("StrictHostKeyChecking=yes"));
  assert.equal(process.env.OPENAI_API_KEY, undefined);
}
const profileHome = process.env.CODEX_HOME;
const isolated = profileHome !== undefined;
if (isolated) {
  assert.match(profileHome, /\/agent-profiles\/codex\/[^/]+\/home$/u);
  assert.equal(process.env.OPENAI_API_KEY, undefined);
}
for await (const line of createInterface({ input: process.stdin })) {
  const msg: unknown = JSON.parse(line);
  if (typeof msg !== "object" || !msg || !("id" in msg) || !("method" in msg)) {
    throw new Error("Invalid quota request");
  }
  const { id, method } = msg;
  const send = (body: object): void => {
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n`,
    );
  };
  if (method === "initialize") {
    send({
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          _meta: { lody: { rateLimits: { version: 1, query: true } } },
        },
      },
    });
    continue;
  }
  assert.equal(method, "_lody/rate_limits/get");
  if (delayed === true) {
    appendFileSync(`${process.env.HOME}/started`, "1");
    while (!existsSync(`${process.env.HOME}/release`)) {
      await delay(10);
    }
  } else {
    appendFileSync(`${process.env.HOME}/asked-${mode}`, "1");
  }
  if (mode === "claude") {
    send({
      error: {
        code: 429,
        message: "private@invalid.test",
      },
    });
    continue;
  }
  const localUsage = isolated ? 19 : 0;
  const win = {
    usedPercent: remote ? 73 : localUsage,
    windowDurationSeconds: 18_000,
    resetsAtEpochSeconds: 1_700_000_001,
  };
  send({
    result: {
      rateLimits: [
        {
          scope: { providerId: "acp", accountId: "private@invalid.test" },
          planName: "plus",
          limitId: "account",
          windows: [{ ...win, windowDurationSeconds: null }, win],
        },
      ],
    },
  });
}

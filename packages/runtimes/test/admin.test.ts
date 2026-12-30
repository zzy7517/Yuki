import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord, parseJson } from "@yuki/json";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeAdmin } from "../src/admin";
import type { RuntimeAdminRuntime } from "../src/contracts";

const scratchDirs: string[] = [];

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTempScript(
  filename: string,
  source: string,
): {
  readonly dir: string;
  readonly command: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "yuki-admin-facade-"));
  scratchDirs.push(dir);
  const command = join(dir, filename);
  writeFileSync(command, `#!/usr/bin/env node\n${source}`, "utf8");
  chmodSync(command, 0o755);
  return { dir, command };
}

function adminRuntime(
  id: string,
  command = "stub",
  via: "executable" | "bundled" = "executable",
): RuntimeAdminRuntime {
  return {
    id,
    installation: async () =>
      via === "bundled"
        ? { kind: "available", via: "bundled" }
        : {
            kind: "available",
            via: "executable",
            command,
          },
  };
}

async function pollUntil(
  admin: RuntimeAdmin,
  runtime: RuntimeAdminRuntime,
  ticket: string,
  predicate: (result: Awaited<ReturnType<RuntimeAdmin["run"]>>) => boolean,
): Promise<Awaited<ReturnType<RuntimeAdmin["run"]>>> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await admin.run(runtime, { action: "poll", ticket });
    if (predicate(result)) {
      return result;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
  return admin.run(runtime, { action: "poll", ticket });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitPidDead(pid: number): Promise<boolean> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  return !isPidAlive(pid);
}

describe("local Yuki provider auth facades", () => {
  it("lists only interactive OpenCode methods, runs OAuth login & logout, and updates status", async () => {
    const { dir, command } = createTempScript(
      "fake-opencode.mjs",
      `
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const stateFile = join(${JSON.stringify("")} || process.argv[1] + ".state.json");
const logFile = process.argv[1] + ".log.json";
const args = process.argv.slice(2);
const readState = () => existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { configured: true };
const writeState = (next) => writeFileSync(stateFile, JSON.stringify(next));
const appendLog = (entry) => {
  const prev = existsSync(logFile) ? JSON.parse(readFileSync(logFile, "utf8")) : [];
  prev.push(entry);
  writeFileSync(logFile, JSON.stringify(prev));
};

appendLog({ args, browser: process.env.BROWSER ?? null });

if (args[0] === "auth" && args[1] === "list" && args[2] === "--json") {
  const state = readState();
  console.log(JSON.stringify([
    {
      providerId: "sample",
      name: "Sample",
      configured: state.configured,
      methods: [
        { method: "oauth" },
        { method: "api_key", ambient: true },
      ],
    },
  ]));
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status" && args[2] === "sample") {
  console.log(JSON.stringify({ configured: readState().configured }));
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "login") {
  console.log(JSON.stringify({ kind: "auth_url", url: "https://auth.example.invalid/start" }));
  writeState({ configured: true });
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "logout" && args[2] === "sample") {
  writeState({ configured: false });
  process.exit(0);
}
process.exit(1);
`,
    );
    void dir;
    const admin = new RuntimeAdmin();
    const runtime = adminRuntime("opencode", command);

    expect(await admin.run(runtime, { action: "providers" })).toEqual({
      kind: "providers",
      providers: [
        {
          id: "sample",
          name: "Sample",
          configured: true,
          canLogout: true,
          methods: ["oauth"],
        },
      ],
    });

    // Ambient api_key method is rejected without starting login.
    const ambientLogin = await admin.run(runtime, {
      action: "login",
      provider: "sample",
      method: "api_key",
      confirmed: true,
    });
    if (ambientLogin.kind !== "pending") {
      throw new Error("expected login ticket");
    }
    expect(
      await pollUntil(
        admin,
        runtime,
        ambientLogin.ticket,
        (r) => r.kind !== "pending",
      ),
    ).toEqual({ kind: "failed", reason: "unsupported" });

    // OAuth login succeeds through real subprocess.
    const loginStart = await admin.run(runtime, {
      action: "login",
      provider: "sample",
      method: "oauth",
      confirmed: true,
    });
    if (loginStart.kind !== "pending") {
      throw new Error("login not started");
    }
    expect(
      await pollUntil(
        admin,
        runtime,
        loginStart.ticket,
        (r) => r.kind !== "pending",
      ),
    ).toEqual({ kind: "done", status: "logged_in" });

    // Logout clears configured state; second logout reports not_configured.
    expect(
      await admin.run(runtime, {
        action: "logout",
        provider: "sample",
        confirmed: true,
      }),
    ).toEqual({ kind: "done", status: "logged_out" });
    expect(
      await admin.run(runtime, {
        action: "logout",
        provider: "sample",
        confirmed: true,
      }),
    ).toEqual({ kind: "failed", reason: "not_configured" });

    const invocations = parseJson(readFileSync(`${command}.log.json`, "utf8"));
    expect(Array.isArray(invocations)).toBe(true);
    if (Array.isArray(invocations)) {
      expect(
        invocations.some(
          (call) =>
            isRecord(call) &&
            Array.isArray(call.args) &&
            call.args.includes("logout"),
        ),
      ).toBe(true);
      if (process.platform !== "win32") {
        expect(
          invocations.every(
            (call) => isRecord(call) && call.browser === "true",
          ),
        ).toBe(true);
      }
    }
    admin.dispose();
  });

  it("keeps stored Qwen fields off the wire and sends API key over ACP JSON-RPC stdin only after prompt", async () => {
    const { command } = createTempScript(
      "fake-qwen.mjs",
      `
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";

const recordFile = process.argv[1] + ".connected.json";
if (!process.argv.includes("--acp")) {
  process.exit(2);
}
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    return;
  }
  if (msg.method === "qwen/providers/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        providers: [
          {
            id: "example",
            label: "Example",
            existingConfig: { apiKey: "private-stored-key" },
          },
        ],
      },
    }) + "\\n");
    return;
  }
  if (msg.method === "qwen/providers/connect") {
    writeFileSync(recordFile, JSON.stringify({ argv: process.argv.slice(2), params: msg.params }));
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { success: true, providerId: msg.params.providerId },
    }) + "\\n");
  }
});
`,
    );
    const admin = new RuntimeAdmin();
    const runtime = adminRuntime("qwen", command);

    const entries = await admin.run(runtime, { action: "providers" });
    expect(entries).toEqual({
      kind: "providers",
      providers: [
        {
          id: "example",
          name: "Example",
          methods: ["api_key"],
          configured: true,
          canLogout: false,
        },
      ],
    });
    expect(JSON.stringify(entries)).not.toContain("private-stored-key");

    const req = await admin.run(runtime, {
      action: "login",
      provider: "example",
      method: "api_key",
      confirmed: true,
    });
    if (req.kind !== "pending") {
      throw new Error("login not started");
    }
    const login = await pollUntil(
      admin,
      runtime,
      req.ticket,
      (r) => r.kind === "pending" && r.prompt?.kind === "secret",
    );
    if (login.kind !== "pending" || login.prompt?.kind !== "secret") {
      throw new Error("expected secret prompt");
    }
    await admin.run(runtime, {
      action: "answer",
      ticket: req.ticket,
      promptId: login.prompt.id,
      answer: "replacement-secret",
    });
    expect(
      await pollUntil(admin, runtime, req.ticket, (r) => r.kind !== "pending"),
    ).toEqual({ kind: "done", status: "logged_in" });

    const recorded = parseJson(
      readFileSync(`${command}.connected.json`, "utf8"),
    );
    expect(recorded).toEqual({
      argv: ["--acp"],
      params: {
        providerId: "example",
        scope: "user",
        apiKey: "replacement-secret",
      },
    });
    admin.dispose();
  });

  it("supports Pi CLI provider auth and returns empty providers for bundled Pi", async () => {
    const { command } = createTempScript(
      "fake-pi.mjs",
      `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const stateFile = process.argv[1] + ".pi-state.json";
const args = process.argv.slice(2);
const readState = () => existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { configured: false };
const writeState = (next) => writeFileSync(stateFile, JSON.stringify(next));

if (args[0] === "auth" && args[1] === "list") {
  process.exit(1); // exercise default Google AI Ultra fallback
}
if (args[0] === "auth" && args[1] === "check") {
  const provider = args[args.indexOf("--provider") + 1];
  const state = readState();
  if (state.configured) {
    console.log(JSON.stringify({ provider, status: "ready", authType: "oauth" }));
    process.exit(0);
  }
  console.log(JSON.stringify({ provider, status: "not_ready", reason: "credentials_not_configured" }));
  process.exit(1);
}
if (args[0] === "auth" && args[1] === "login") {
  writeState({ configured: true });
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "logout") {
  writeState({ configured: false });
  process.exit(0);
}
process.exit(1);
`,
    );
    const admin = new RuntimeAdmin();
    const piCli = adminRuntime("pi", command);

    expect(await admin.run(piCli, { action: "providers" })).toEqual({
      kind: "providers",
      providers: [
        {
          id: "google-antigravity",
          name: "Google AI Ultra plan",
          canLogout: true,
          methods: ["oauth"],
        },
      ],
    });

    const loginReq = await admin.run(piCli, {
      action: "login",
      provider: "google-antigravity",
      method: "oauth",
      confirmed: true,
    });
    if (loginReq.kind !== "pending") {
      throw new Error("expected pi login ticket");
    }
    expect(
      await pollUntil(
        admin,
        piCli,
        loginReq.ticket,
        (r) => r.kind !== "pending",
      ),
    ).toEqual({ kind: "done", status: "logged_in" });

    expect(
      await admin.run(piCli, {
        action: "logout",
        provider: "google-antigravity",
        confirmed: true,
      }),
    ).toEqual({ kind: "done", status: "logged_out" });

    const bundledPi = adminRuntime("pi", "stub", "bundled");
    expect(await admin.run(bundledPi, { action: "providers" })).toEqual({
      kind: "providers",
      providers: [],
    });
    admin.dispose();
  });

  it("advertises providers action only for runtimes with provider auth", async () => {
    const admin = new RuntimeAdmin();
    const opencodeAccount = await admin.run(adminRuntime("opencode"), {
      action: "account",
    });
    expect(opencodeAccount.kind).toBe("account");
    if (opencodeAccount.kind === "account") {
      expect(opencodeAccount.account.actions).toContain("providers");
    }
    const claudeAccount = await admin.run(adminRuntime("claude"), {
      action: "account",
    });
    expect(claudeAccount.kind).toBe("account");
    if (claudeAccount.kind === "account") {
      expect(claudeAccount.account.actions).not.toContain("providers");
    }
    admin.dispose();
  });

  it("handles plain-text auth URLs, non-JSON banners, and non-JSON status fallbacks without throwing", async () => {
    const { command: opencodeCmd } = createTempScript(
      "plain-opencode.mjs",
      `
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "list") {
  console.log(JSON.stringify([{
    providerId: "sample",
    name: "Sample",
    configured: true,
    methods: [{ method: "oauth" }],
  }]));
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  console.log("Not JSON status output");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "login") {
  console.log("Please open https://auth.example.invalid/device in your browser");
  setTimeout(() => process.exit(0), 250);
} else {
  process.exit(1);
}
`,
    );
    const { command: qwenCmd } = createTempScript(
      "banner-qwen.mjs",
      `
import { createInterface } from "node:readline";
console.log("Qwen CLI startup banner (not json)");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log("non-json warning line");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    return;
  }
  if (msg.method === "qwen/providers/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: [{ id: "example", label: "Example" }],
    }) + "\\n");
  }
});
`,
    );
    const admin = new RuntimeAdmin();
    const opencode = adminRuntime("opencode", opencodeCmd);
    const loginStart = await admin.run(opencode, {
      action: "login",
      provider: "sample",
      method: "oauth",
      confirmed: true,
    });
    if (loginStart.kind !== "pending") {
      throw new Error("expected pending login");
    }
    const sawUrl = await pollUntil(
      admin,
      opencode,
      loginStart.ticket,
      (r) =>
        (r.kind === "pending" &&
          r.url === "https://auth.example.invalid/device") ||
        r.kind !== "pending",
    );
    expect(sawUrl).toMatchObject({
      kind: "pending",
      url: "https://auth.example.invalid/device",
    });
    expect(
      await pollUntil(
        admin,
        opencode,
        loginStart.ticket,
        (r) => r.kind !== "pending",
      ),
    ).toEqual({ kind: "done", status: "logged_in" });

    const qwen = adminRuntime("qwen", qwenCmd);
    expect(await admin.run(qwen, { action: "providers" })).toEqual({
      kind: "providers",
      providers: [
        {
          id: "example",
          name: "Example",
          methods: ["api_key"],
          configured: false,
          canLogout: false,
        },
      ],
    });
    admin.dispose();
  });

  it("handles early-closed stdin (EPIPE) in both OpenCode api_key login and Qwen ACP without crashing", async () => {
    const { command: opencodeCmd } = createTempScript(
      "epipe-opencode.sh",
      `
`,
    );
    writeFileSync(
      opencodeCmd,
      `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "list" ]; then
  printf '[{"providerId":"sample","name":"Sample","configured":false,"methods":[{"method":"api_key"}]}]\\n'
  exit 0
fi
exec 0<&-
exit 1
`,
      "utf8",
    );
    chmodSync(opencodeCmd, 0o755);

    const { command: qwenCmd } = createTempScript(
      "epipe-qwen.sh",
      `
`,
    );
    writeFileSync(
      qwenCmd,
      `#!/bin/sh
IFS= read -r _line
exec 0<&-
printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\\n'
sleep 1
`,
      "utf8",
    );
    chmodSync(qwenCmd, 0o755);

    const admin = new RuntimeAdmin();
    const opencode = adminRuntime("opencode", opencodeCmd);
    const req = await admin.run(opencode, {
      action: "login",
      provider: "sample",
      method: "api_key",
      confirmed: true,
    });
    if (req.kind !== "pending") {
      throw new Error("expected login ticket");
    }
    const promptView = await pollUntil(
      admin,
      opencode,
      req.ticket,
      (r) => r.kind === "pending" && r.prompt?.kind === "secret",
    );
    if (promptView.kind !== "pending" || promptView.prompt?.kind !== "secret") {
      throw new Error("expected secret prompt");
    }
    await admin.run(opencode, {
      action: "answer",
      ticket: req.ticket,
      promptId: promptView.prompt.id,
      answer: "s".repeat(16 * 1024),
    });
    expect(
      await pollUntil(admin, opencode, req.ticket, (r) => r.kind !== "pending"),
    ).toEqual({ kind: "failed", reason: "login_failed" });

    const qwen = adminRuntime("qwen", qwenCmd);
    expect(await admin.run(qwen, { action: "providers" })).toEqual({
      kind: "failed",
      reason: "runtime_error",
    });
    admin.dispose();
  });

  it("does not deadlock when Qwen ACP writes >256 KiB to stderr before responding", async () => {
    const { command: qwenCmd } = createTempScript(
      "loud-stderr-qwen.mjs",
      `
import { createInterface } from "node:readline";
process.stderr.write("e".repeat(256 * 1024));
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    return;
  }
  if (msg.method === "qwen/providers/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: [{ id: "example", label: "Example" }],
    }) + "\\n");
  }
});
`,
    );
    const admin = new RuntimeAdmin();
    const qwen = adminRuntime("qwen", qwenCmd);
    expect(await admin.run(qwen, { action: "providers" })).toEqual({
      kind: "providers",
      providers: [
        {
          id: "example",
          name: "Example",
          methods: ["api_key"],
          configured: false,
          canLogout: false,
        },
      ],
    });
    admin.dispose();
  });

  it("reaps child and grandchild processes on Qwen cancel and on OpenCode normal exit", async () => {
    if (process.platform === "win32") {
      return;
    }

    // 1. Qwen cancel during hanging connect (SIGTERM-trapping child + sleep grandchild)
    const { dir: qwenDir, command: qwenCmd } = createTempScript(
      "hang-qwen.sh",
      ``,
    );
    const qwenPidsFile = join(qwenDir, "qwen-pids.txt");
    writeFileSync(
      qwenCmd,
      `#!/bin/sh
trap '' TERM
IFS= read -r _init
printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\\n'
IFS= read -r req
case "$req" in
  *"qwen/providers/list"*)
    printf '{"jsonrpc":"2.0","id":2,"result":[{"id":"example","label":"Example"}]}\\n'
    exit 0
    ;;
  *"qwen/providers/connect"*)
    sleep 60 </dev/null >/dev/null 2>&1 &
    gc=$!
    printf '%s %s\\n' "$$" "$gc" > ${JSON.stringify(qwenPidsFile)}
    wait "$gc"
    ;;
esac
`,
      "utf8",
    );
    chmodSync(qwenCmd, 0o755);

    const admin = new RuntimeAdmin();
    const qwen = adminRuntime("qwen", qwenCmd);
    const qwenReq = await admin.run(qwen, {
      action: "login",
      provider: "example",
      method: "api_key",
      confirmed: true,
    });
    if (qwenReq.kind !== "pending") {
      throw new Error("expected qwen login ticket");
    }
    const qwenPrompt = await pollUntil(
      admin,
      qwen,
      qwenReq.ticket,
      (r) => r.kind === "pending" && r.prompt?.kind === "secret",
    );
    if (qwenPrompt.kind !== "pending" || qwenPrompt.prompt?.kind !== "secret") {
      throw new Error("expected qwen secret prompt");
    }
    await admin.run(qwen, {
      action: "answer",
      ticket: qwenReq.ticket,
      promptId: qwenPrompt.prompt.id,
      answer: "secret-key",
    });

    // Wait for hanging connect subprocess + grandchild PIDs to be recorded.
    const pidDeadline = Date.now() + 3000;
    let qwenPids: number[] = [];
    while (Date.now() < pidDeadline) {
      try {
        const text = readFileSync(qwenPidsFile, "utf8").trim();
        const parts = text.split(/\s+/u).map(Number);
        if (
          parts.length === 2 &&
          parts.every((n) => Number.isInteger(n) && n > 0)
        ) {
          qwenPids = parts;
          break;
        }
      } catch {
        // Not written yet.
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
    }
    expect(qwenPids).toHaveLength(2);
    expect(
      await admin.run(qwen, { action: "cancel", ticket: qwenReq.ticket }),
    ).toEqual({ kind: "done", status: "cancelled" });
    for (const pid of qwenPids) {
      expect(await waitPidDead(pid)).toBe(true);
    }

    // 2. OpenCode normal exit still reaps background grandchild spawned in same process group.
    const { dir: ocDir, command: ocCmd } = createTempScript(
      "orphan-opencode.sh",
      ``,
    );
    const ocGcFile = join(ocDir, "oc-gc.txt");
    writeFileSync(
      ocCmd,
      `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "list" ]; then
  printf '[{"providerId":"sample","name":"Sample","configured":true,"methods":[{"method":"oauth"}]}]\\n'
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  printf '{"configured":true}\\n'
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  sleep 60 </dev/null >/dev/null 2>&1 &
  printf '%s\\n' "$!" > ${JSON.stringify(ocGcFile)}
  exit 0
fi
exit 1
`,
      "utf8",
    );
    chmodSync(ocCmd, 0o755);

    const oc = adminRuntime("opencode", ocCmd);
    const ocReq = await admin.run(oc, {
      action: "login",
      provider: "sample",
      method: "oauth",
      confirmed: true,
    });
    if (ocReq.kind !== "pending") {
      throw new Error("expected opencode ticket");
    }
    expect(
      await pollUntil(admin, oc, ocReq.ticket, (r) => r.kind !== "pending"),
    ).toEqual({ kind: "done", status: "logged_in" });
    const ocGcPid = Number(readFileSync(ocGcFile, "utf8").trim());
    expect(Number.isInteger(ocGcPid) && ocGcPid > 0).toBe(true);
    expect(await waitPidDead(ocGcPid)).toBe(true);
    admin.dispose();
  });

  it("fails closed on oversized single-line stdout without newline in both Qwen and OpenCode", async () => {
    const { command: qwenCmd } = createTempScript(
      "flood-qwen.mjs",
      `
process.stdout.write("x".repeat(2 * 1024 * 1024));
setTimeout(() => {}, 30000);
`,
    );
    const { command: ocCmd } = createTempScript(
      "flood-opencode.mjs",
      `
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "list") {
  console.log(JSON.stringify([{
    providerId: "sample",
    name: "Sample",
    configured: false,
    methods: [{ method: "oauth" }],
  }]));
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "login") {
  process.stdout.write("y".repeat(2 * 1024 * 1024));
  setTimeout(() => {}, 30000);
} else {
  process.exit(1);
}
`,
    );

    const admin = new RuntimeAdmin();
    expect(
      await admin.run(adminRuntime("qwen", qwenCmd), { action: "providers" }),
    ).toEqual({ kind: "failed", reason: "runtime_error" });

    const oc = adminRuntime("opencode", ocCmd);
    const ocReq = await admin.run(oc, {
      action: "login",
      provider: "sample",
      method: "oauth",
      confirmed: true,
    });
    if (ocReq.kind !== "pending") {
      throw new Error("expected opencode ticket");
    }
    expect(
      await pollUntil(admin, oc, ocReq.ticket, (r) => r.kind !== "pending"),
    ).toEqual({ kind: "failed", reason: "login_failed" });
    admin.dispose();
  });
});

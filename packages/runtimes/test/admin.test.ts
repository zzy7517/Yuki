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
});

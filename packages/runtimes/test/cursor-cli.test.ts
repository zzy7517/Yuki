import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cursorRuntime } from "../src/cursor-cli";

let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "yuki-cursor-test-"));
  for (const name of [
    "HOME",
    "USERPROFILE",
    "XDG_CONFIG_HOME",
    "APPDATA",
    "LOCALAPPDATA",
    "TMPDIR",
    "TMP",
    "TEMP",
  ]) {
    vi.stubEnv(name, root);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("rejects shared placement before opening a Cursor process", async () => {
  await expect(
    cursorRuntime
      .withPlacement("shared")
      .session(
        { kind: "available", via: "executable", command: "unused" },
        { cwd: root, resume: "chat-123" },
      ),
  ).rejects.toMatchObject({
    name: "UnsupportedOptionError",
    option: "placement",
  });
});

function fake(script: string): { bin: string; log: string } {
  const bin = mkdtempSync(join(tmpdir(), "cursor-bin-"));
  const log = join(bin, "log");
  writeFileSync(join(bin, "cursor-agent"), script, { mode: 0o755 });
  chmodSync(join(bin, "cursor-agent"), 0o755);
  return { bin, log };
}

const agent = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const http = require("node:http");
const log = process.env.CURSOR_FAKE_LOG;
const note = (row) => appendFileSync(log, JSON.stringify(row) + "\\n");
let stdin = "";
const args = process.argv.slice(2);
if (args.includes("-p")) {
  process.stdin.on("data", (chunk) => { stdin += chunk; });
  process.stdin.on("end", main);
} else main();
function main() {
  const block = process.env.CURSOR_FAKE_MODELS_BLOCK;
  if (args[0] === "models" && block && !existsSync(block)) {
    writeFileSync(block + ".started", "1");
    setTimeout(main, 10);
    return;
  }
  let mcp;
  try { mcp = readFileSync(join(process.env.HOME, ".cursor", "mcp.json"), "utf8"); } catch { mcp = null; }
  note({
    args, stdin, home: process.env.HOME, xdg: process.env.XDG_CONFIG_HOME, mcp,
    hookUrl: process.env.YUKI_CURSOR_HOOK_URL || null,
    hookToken: process.env.YUKI_CURSOR_HOOK_TOKEN || null,
  });
  if (args.includes("--version")) {
    process.stdout.write((process.env.CURSOR_FAKE_VERSION || "2026.11.30") + "\\n");
    return;
  }
  if (args[0] === "models") {
    if (process.env.CURSOR_FAKE_MODELS === "out") { process.stderr.write("Not logged in\\n"); process.exitCode = 1; return; }
    if (process.env.CURSOR_FAKE_MODELS === "family") {
      process.stdout.write([
        "auto - Auto (default)",
        "grok-4.7-low - Grok 4.7 Low",
        "grok-4.7-medium - Grok 4.7 Medium",
        "grok-4.7-high - Grok 4.7 High",
        "composer-2.5 - Composer",
      ].join("\\n") + "\\n");
      return;
    }
    process.stdout.write("auto - Auto (default)\\ncomposer-2.5 - Composer\\n");
    return;
  }
  if (args[0] === "create-chat") { process.stdout.write("chat-123\\n"); return; }
  const started = process.env.CURSOR_FAKE_STARTED;
  const release = process.env.CURSOR_FAKE_RELEASE;
  if (started) writeFileSync(started, "1");
  const go = async () => {
    if (process.env.CURSOR_FAKE_ECHO) {
      for (const line of [
        { type: "thinking", subtype: "delta", text: "thinking it over" },
        { type: "thinking", subtype: "completed" },
        { type: "assistant", message: { content: [{ type: "text", text: "Hel" }] }, timestamp_ms: 1 },
        { type: "assistant", message: { content: [{ type: "text", text: "lo" }] }, timestamp_ms: 2 },
        { type: "assistant", message: { content: [{ type: "text", text: "Hello" }] } },
        { type: "result", subtype: "success" },
      ]) process.stdout.write(JSON.stringify(line) + "\\n");
      return;
    }
    if (process.env.CURSOR_FAKE_STEER) {
      process.stdout.write(JSON.stringify({
        type: "system", subtype: "init", session_id: "chat-123", model: "composer-2.5",
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "tool_call", subtype: "started", call_id: "c1",
        tool_call: { shellToolCall: { args: { command: "echo hi" } } },
      }) + "\\n");
      const contexts = await invokeHook();
      process.stdout.write(JSON.stringify({
        type: "tool_call", subtype: "completed", call_id: "c1",
        tool_call: {
          hookAdditionalContexts: contexts,
          shellToolCall: { result: { success: { stdout: "hi", exitCode: 0 } } },
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "assistant", message: { content: [{ type: "text", text: "steered" }] },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "result", subtype: "success", session_id: "chat-123",
      }) + "\\n");
      return;
    }
    for (const line of [
      { type: "system", subtype: "init", session_id: "chat-123", model: "composer-2.5" },
      { type: "assistant", message: { content: [{ type: "text", text: "Hello" }] } },
      { type: "tool_call", subtype: "started", call_id: "c1", tool_call: { shellToolCall: { args: { command: "echo hi" } } } },
      { type: "tool_call", subtype: "completed", call_id: "c1", tool_call: { shellToolCall: { result: { success: { stdout: "hi", exitCode: 0 } } } } },
      { type: "result", subtype: "success", session_id: "chat-123" },
    ]) process.stdout.write(JSON.stringify(line) + "\\n");
  };
  function invokeHook() {
    return new Promise((resolve) => {
      const url = process.env.YUKI_CURSOR_HOOK_URL;
      const token = process.env.YUKI_CURSOR_HOOK_TOKEN;
      if (!url || !token) { resolve([]); return; }
      const body = JSON.stringify({
        hook_event_name: "postToolUse",
        conversation_id: "chat-123",
        tool_use_id: "c1",
        parent_tool_call_id: undefined,
      });
      const target = new URL(url);
      const req = http.request({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          try {
            const reply = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
            const text = reply.additional_context;
            resolve(typeof text === "string" ? [{ content: text }] : []);
          } catch { resolve([]); }
        });
      });
      req.on("error", () => resolve([]));
      req.write(body);
      req.end();
    });
  }
  if (!release) { void go(); return; }
  const timer = setInterval(() => {
    if (existsSync(release)) { clearInterval(timer); void go(); }
  }, 10);
}
`;

async function withPath<T>(bin: string, body: () => Promise<T>): Promise<T> {
  const previous = process.env.PATH;
  const log = process.env.CURSOR_FAKE_LOG;
  process.env.PATH = `${bin}${delimiter}${previous ?? ""}`;
  process.env.CURSOR_FAKE_LOG = join(bin, "log");
  try {
    return await body();
  } finally {
    process.env.PATH = previous;
    if (log === undefined) {
      delete process.env.CURSOR_FAKE_LOG;
    } else {
      process.env.CURSOR_FAKE_LOG = log;
    }
  }
}

function rows(log: string): {
  args: string[];
  stdin: string;
  home: string;
  xdg: string;
  mcp: string | null;
  hookUrl: string | null;
  hookToken: string | null;
}[] {
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map(
      (line) =>
        JSON.parse(line) as {
          args: string[];
          stdin: string;
          home: string;
          xdg: string;
          mcp: string | null;
          hookUrl: string | null;
          hookToken: string | null;
        },
    );
}

describe("cursorRuntime", () => {
  it("reports the CLI missing when PATH has no cursor-agent", async () => {
    const previous = process.env.PATH;
    process.env.PATH = "";
    try {
      expect(await cursorRuntime.installation()).toEqual({
        kind: "not_found",
      });
    } finally {
      process.env.PATH = previous;
    }
  });

  it("reads the version and the model list from the CLI", async () => {
    const { bin } = fake(agent);
    await withPath(bin, async () => {
      const found = await cursorRuntime.installation();
      expect(found).toMatchObject({
        kind: "available",
        via: "executable",
        version: "2026.11.30",
      });
      if (found.kind !== "available") {
        return;
      }
      expect(await cursorRuntime.listModels(found)).toEqual({
        kind: "ok",
        models: [
          { id: "auto", displayName: "Auto", default: true },
          { id: "composer-2.5", displayName: "Composer" },
        ],
      });
    });
  });

  it.each(["out", "standard"])(
    "a late %s listing cannot evict a newer set of effort variants",
    async (older) => {
      const { bin, log } = fake(agent);
      await withPath(bin, async () => {
        const found = await cursorRuntime.installation();
        if (found.kind !== "available") {
          throw new Error("expected the CLI");
        }
        const release = join(root, "release");
        vi.stubEnv("CURSOR_FAKE_MODELS", older);
        vi.stubEnv("CURSOR_FAKE_MODELS_BLOCK", release);
        const pending = cursorRuntime.listModels(found);
        try {
          await until(() => existsSync(`${release}.started`));
          vi.stubEnv("CURSOR_FAKE_MODELS_BLOCK", undefined);
          vi.stubEnv("CURSOR_FAKE_MODELS", "family");
          expect(await cursorRuntime.listModels(found)).toMatchObject({
            kind: "ok",
          });
        } finally {
          writeFileSync(release, "1");
          await pending;
        }
        vi.stubEnv("CURSOR_FAKE_MODELS", "out");
        const session = await cursorRuntime.session(found, {
          cwd: root,
          resume: "chat-123",
          model: "grok-4.7",
          effort: "high",
        });
        try {
          await session.prompt("ping");
          await until(() =>
            rows(log).some((row) => row.args.includes("--model")),
          );
          expect(
            rows(log).find((row) => row.args.includes("--model"))?.args,
          ).toContain("grok-4.7-high");
          expect(
            rows(log).filter((row) => row.args[0] === "models"),
          ).toHaveLength(2);
        } finally {
          await session.dispose();
        }
      });
    },
  );

  it("sweeps only abandoned Cursor homes with matching ownership evidence", async () => {
    const marker = ".yuki-cursor-owner";
    const names = [
      "yuki-cursor-2147483647-reports",
      "yuki-cursor-2147483647-ABCdef",
      "yuki-cursor-2147483647-ABC123",
      "yuki-cursor-2147483647-XYZ789",
      "yuki-cursor-9999999999999-aBeC56",
    ];
    for (const name of names) {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, "keep"), "untouched");
      if (!name.endsWith("ABCdef")) {
        writeFileSync(
          join(root, name, marker),
          name.endsWith("ABC123") ? "someone else" : name,
        );
      }
    }
    const session = await cursorRuntime.session(
      { kind: "available", via: "executable", command: "unused" },
      { cwd: root, resume: "chat-123" },
    );
    try {
      for (const name of names) {
        if (name.endsWith("XYZ789")) {
          expect(existsSync(join(root, name))).toBe(false);
        } else {
          expect(readFileSync(join(root, name, "keep"), "utf8")).toBe(
            "untouched",
          );
        }
      }
    } finally {
      await session.dispose();
    }
  });

  it("folds effort variants into one model and maps effort into --model", async () => {
    const { bin, log } = fake(agent);
    const cwd = mkdtempSync(join(tmpdir(), "cursor-cwd-"));
    const previous = process.env.CURSOR_FAKE_MODELS;
    process.env.CURSOR_FAKE_MODELS = "family";
    try {
      await withPath(bin, async () => {
        const found = await cursorRuntime.installation();
        if (found.kind !== "available") {
          throw new Error("expected the CLI");
        }
        expect(await cursorRuntime.listModels(found)).toEqual({
          kind: "ok",
          models: [
            { id: "auto", displayName: "Auto", default: true },
            {
              id: "grok-4.7",
              displayName: "Grok 4.7",
              effortLevels: ["low", "medium", "high"],
              defaultEffort: "medium",
            },
            { id: "composer-2.5", displayName: "Composer" },
          ],
        });
        const session = await cursorRuntime.session(found, {
          cwd,
          model: "grok-4.7",
          effort: "high",
        });
        await session.prompt("ping");
        await until(() =>
          rows(log).some((row) => row.args.includes("--model")),
        );
        const turn = rows(log).find((row) => row.args.includes("-p"));
        expect(turn?.args).toContain("--model");
        expect(turn?.args[turn.args.indexOf("--model") + 1]).toBe(
          "grok-4.7-high",
        );
        await session.dispose();
      });
    } finally {
      if (previous === undefined) {
        delete process.env.CURSOR_FAKE_MODELS;
      } else {
        process.env.CURSOR_FAKE_MODELS = previous;
      }
    }
  });

  it("says unauthenticated when the CLI is not signed in", async () => {
    const { bin } = fake(agent);
    const previous = process.env.CURSOR_FAKE_MODELS;
    process.env.CURSOR_FAKE_MODELS = "out";
    try {
      await withPath(bin, async () => {
        const found = await cursorRuntime.installation();
        if (found.kind !== "available") {
          throw new Error("expected the CLI");
        }
        const listed = await cursorRuntime.listModels(found);
        expect(listed?.kind).toBe("unauthenticated");
      });
    } finally {
      if (previous === undefined) {
        delete process.env.CURSOR_FAKE_MODELS;
      } else {
        process.env.CURSOR_FAKE_MODELS = previous;
      }
    }
  });

  it("opens a chat, sends the prompt on stdin, and keeps MCP out of the project", async () => {
    const { bin, log } = fake(agent);
    const cwd = mkdtempSync(join(tmpdir(), "cursor-cwd-"));
    const userCursor = join(root, ".cursor", "mcp.json");
    mkdirSync(join(root, ".cursor"));
    const before = JSON.stringify({
      mcpServers: { myServer: { command: "example" } },
    });
    writeFileSync(userCursor, before);
    await withPath(bin, async () => {
      const found = await cursorRuntime.installation();
      if (found.kind !== "available") {
        throw new Error("expected the CLI");
      }
      await expect(
        cursorRuntime.session(found, { cwd, effort: "high" }),
      ).rejects.toThrow(/model/u);
      const session = await cursorRuntime.session(found, {
        cwd,
        model: "composer-2.5",
        mcpServers: [{ name: "yuki", command: "node", args: ["mcp"] }],
      });
      expect(session.id).toBe("chat-123");
      const seen: string[] = [];
      session.events((event) => {
        if (event.kind === "text_delta") {
          seen.push(event.text);
        }
        if (event.kind === "turn_ended") {
          seen.push(event.outcome.kind);
        }
      });
      const taken = await session.prompt("ping-token");
      expect(taken.kind).toBe("accepted");
      await until(() => seen.includes("completed"));
      const again = await session.prompt("again");
      expect(again.kind).toBe("accepted");
      await until(
        () => seen.filter((item) => item === "completed").length === 2,
      );
      const calls = rows(log);
      const prompts = calls.filter((call) => call.args.includes("-p"));
      expect(prompts).toHaveLength(2);
      // When hooks can be installed, a guidance note is appended so mid-turn
      // additional_context is trusted; the prompt itself still leads.
      expect(prompts[0]?.stdin.startsWith("ping-token")).toBe(true);
      expect(prompts[0]?.args.join(" ")).not.toContain("ping-token");
      expect(prompts[0]?.args).toContain("--resume");
      expect(prompts[0]?.args).toContain("chat-123");
      expect(prompts[0]?.args).toContain("--model");
      expect(prompts[0]?.args).toContain("--force");
      expect(prompts[1]?.args).toContain("chat-123");
      expect(prompts[0]?.home).not.toBe(process.env.HOME);
      expect(prompts[0]?.xdg).toBe(
        process.env.XDG_CONFIG_HOME ?? join(process.env.HOME ?? "", ".config"),
      );
      expect(prompts[0]?.mcp).toContain("yuki");
      expect(existsSync(join(cwd, ".cursor", "mcp.json"))).toBe(false);
      const home = prompts[0]?.home;
      expect(prompts[0]?.mcp).toContain("myServer");
      await session.dispose();
      if (home !== undefined) {
        expect(existsSync(home)).toBe(false);
      }
      expect(seen).toContain("Hello");
    });
    expect(readFileSync(userCursor, "utf8")).toBe(before);
  });

  it("rejects a second prompt while a turn is running", async () => {
    const { bin } = fake(agent);
    const cwd = mkdtempSync(join(tmpdir(), "cursor-cwd-"));
    const release = join(bin, "release");
    const previousRelease = process.env.CURSOR_FAKE_RELEASE;
    process.env.CURSOR_FAKE_RELEASE = release;
    try {
      await withPath(bin, async () => {
        const found = await cursorRuntime.installation();
        if (found.kind !== "available") {
          throw new Error("expected the CLI");
        }
        const session = await cursorRuntime.session(found, { cwd });
        const first = await session.prompt("one");
        const second = await session.prompt("two");
        expect(first.kind).toBe("accepted");
        expect(second.kind).toBe("rejected");
        if (second.kind === "rejected") {
          expect(second.code).toBe("busy");
        }
        writeFileSync(release, "1");
        await session.dispose();
      });
    } finally {
      if (previousRelease === undefined) {
        delete process.env.CURSOR_FAKE_RELEASE;
      } else {
        process.env.CURSOR_FAKE_RELEASE = previousRelease;
      }
    }
  });

  it("sends a queued prompt as the next turn, once the one in flight is done", async () => {
    const { bin, log } = fake(agent);
    const cwd = mkdtempSync(join(tmpdir(), "cursor-cwd-"));
    const release = join(bin, "release");
    const previousRelease = process.env.CURSOR_FAKE_RELEASE;
    process.env.CURSOR_FAKE_RELEASE = release;
    try {
      await withPath(bin, async () => {
        const found = await cursorRuntime.installation();
        if (found.kind !== "available") {
          throw new Error("expected the CLI");
        }
        const session = await cursorRuntime.session(found, { cwd });
        const ended: string[] = [];
        session.events((event) => {
          if (event.kind === "turn_ended") {
            ended.push(event.outcome.kind);
          }
        });
        expect((await session.prompt("one")).kind).toBe("accepted");
        const held = randomUUID();
        expect((await session.queue("two", { inputId: held })).kind).toBe(
          "accepted",
        );
        // Nothing is sent while the first turn runs, and it is the queue that holds it.
        const prompts = () =>
          rows(log).filter((call) => call.args.includes("-p"));
        await until(() => prompts().length === 1);
        expect(prompts()).toHaveLength(1);
        writeFileSync(release, "1");
        await until(() => ended.length === 2);
        expect(prompts()).toHaveLength(2);
        expect(prompts()[1]?.stdin.startsWith("two")).toBe(true);
        // The held input went out as its own prompt, under the id it was queued with.
        expect(JSON.stringify(session.records())).toContain(held);
        await session.dispose();
      });
    } finally {
      if (previousRelease === undefined) {
        delete process.env.CURSOR_FAKE_RELEASE;
      } else {
        process.env.CURSOR_FAKE_RELEASE = previousRelease;
      }
    }
  });

  it("says a reply once, though the CLI sends the whole of it again at the end", async () => {
    const { bin } = fake(agent);
    const cwd = mkdtempSync(join(tmpdir(), "cursor-cwd-"));
    const previous = process.env.CURSOR_FAKE_ECHO;
    process.env.CURSOR_FAKE_ECHO = "1";
    try {
      await withPath(bin, async () => {
        const found = await cursorRuntime.installation();
        if (found.kind !== "available") {
          throw new Error("expected the CLI");
        }
        const session = await cursorRuntime.session(found, { cwd });
        let said = "";
        const reasoning: string[] = [];
        let ended = 0;
        session.events((event) => {
          if (event.kind === "text_delta") {
            said += event.text;
          } else if (event.kind === "reasoning") {
            if (event.content.kind === "text") {
              reasoning.push(event.content.text);
            }
          } else if (event.kind === "turn_ended") {
            ended += 1;
          }
        });
        expect((await session.prompt("ping")).kind).toBe("accepted");
        await until(() => ended === 1);
        expect(said).toBe("Hello");
        expect(reasoning.join("")).toBe("thinking it over");
        await session.dispose();
      });
    } finally {
      if (previous === undefined) {
        delete process.env.CURSOR_FAKE_ECHO;
      } else {
        process.env.CURSOR_FAKE_ECHO = previous;
      }
    }
  });

  it("takes a queued prompt back before it is sent", async () => {
    const { bin, log } = fake(agent);
    const cwd = mkdtempSync(join(tmpdir(), "cursor-cwd-"));
    const release = join(bin, "release");
    const previousRelease = process.env.CURSOR_FAKE_RELEASE;
    process.env.CURSOR_FAKE_RELEASE = release;
    try {
      await withPath(bin, async () => {
        const found = await cursorRuntime.installation();
        if (found.kind !== "available") {
          throw new Error("expected the CLI");
        }
        const session = await cursorRuntime.session(found, { cwd });
        const ended: string[] = [];
        session.events((event) => {
          if (event.kind === "turn_ended") {
            ended.push(event.outcome.kind);
          }
        });
        expect((await session.prompt("one")).kind).toBe("accepted");
        const held = randomUUID();
        await session.queue("two", { inputId: held });
        expect(typeof session.withdraw).toBe("function");
        const taken = await session.withdraw?.(held);
        expect(taken?.kind).toBe("accepted");
        writeFileSync(release, "1");
        await until(() => ended.length === 1);
        expect(
          rows(log).filter((call) => call.args.includes("-p")),
        ).toHaveLength(1);
        await session.dispose();
      });
    } finally {
      if (previousRelease === undefined) {
        delete process.env.CURSOR_FAKE_RELEASE;
      } else {
        process.env.CURSOR_FAKE_RELEASE = previousRelease;
      }
    }
  });

  it("reads a character whole that the CLI wrote across two chunks", async () => {
    // `create-chat` refuses in the words of a Chinese system, in two writes: the first byte
    // of its last character goes with the line, the rest of it a moment later.
    const { bin } = fake(`#!/usr/bin/env node
const text = Buffer.from("无法连接到 Cursor：请检查网络后重试\\n", "utf8");
if (process.argv.includes("--version")) process.stdout.write("2026.11.30\\n");
else if (process.argv[2] === "create-chat") {
  process.stderr.write(text.subarray(0, text.length - 3));
  setTimeout(() => {
    process.stderr.write(text.subarray(text.length - 3));
    process.exit(1);
  }, 50);
}
`);
    const cwd = mkdtempSync(join(tmpdir(), "cursor-cwd-"));
    await withPath(bin, async () => {
      const found = await cursorRuntime.installation();
      if (found.kind !== "available") {
        throw new Error("expected the CLI");
      }
      await expect(cursorRuntime.session(found, { cwd })).rejects.toThrow(
        "无法连接到 Cursor：请检查网络后重试",
      );
    });
  });
});

function until(done: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (done()) {
        clearInterval(timer);
        clearTimeout(stop);
        resolve();
      }
    }, 10);
    const stop = setTimeout(() => {
      clearInterval(timer);
      reject(new Error("timed out"));
    }, 2000);
  });
}
it("discovers workspace skills without starting Cursor or loading an SDK", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "cursor-workspace-"));
  const folder = join(cwd, ".cursor", "skills", "ship");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "SKILL.md"),
    "---\ndescription: Ship it\n---\nprivate body",
  );
  const read = await cursorRuntime.skills(
    { kind: "available", via: "executable", command: "missing" },
    { cwd, env: { HOME: cwd } },
  );
  expect(read).toMatchObject({
    kind: "ok",
    items: [{ name: "ship", description: "Ship it" }],
  });
  expect(JSON.stringify(read)).not.toContain("private body");
});

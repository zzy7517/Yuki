import type { WorkspaceReply } from "@yuki/reposcan/workspace-file";
/*
 * The daemon (`daemon/daemon.ts`), run from the built bundle on a scratch directory with the
 * scripted runtime: what it says of itself; one daemon to a socket; the places, repositories
 * and git of its machine answered as the host's own machine answers them, a directory's files
 * walked as the host walks its own; the lab's fake `claude` run through the daemon CLI driver,
 * as a host started on its own runs it; a task's worktree; what the login shell set handed whole
 * to a CLI, and told of by its names alone;
 * a session that outlives the connection it was opened on, attached to again where the host
 * left off; the same control asked twice; what a host is sent before it acknowledges; the
 * CLI's MCP server bridged to the host over two connections; and the ways the daemon ends.
 */
import { expectPresent } from "../../../test/expect-present";
import {
  execFileSync,
  type ChildProcess,
  spawn,
  spawnSync,
} from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  encodeFrame,
  encodeJson,
  ErrorCode,
  FrameDecoder,
  FrameType,
  type JsonRpcMessage,
  parseJson,
} from "@yuki/remote-protocol";
import {
  app,
  built,
  Client,
  eventsOf,
  installed,
  remove,
  startDaemon,
  until,
  type Daemon,
  type Note,
} from "./yard";

const journal = (root: string): string => {
  const dir = join(root, "journal", "unread");
  mkdirSync(dir, { recursive: true });
  const segment = join(dir, "0.jsonl");
  writeFileSync(segment, "pending");
  return segment;
};

function writeBackgroundTasksPlugin(dir: string): string {
  const file = join(dir, "bg-tasks-runtime.cjs");
  writeFileSync(
    file,
    `"use strict";
module.exports = async function bgTasks({ runtimes, kernel: kernelNs }) {
  const { defineRuntime } = runtimes;
  const { createSessionKernel, sealSession } = kernelNs;
  return [
    defineRuntime(
      {
        id: "bg-tasks",
        brand: { name: "Background Tasks", icon: null },
        installation: async () => ({
          kind: "available",
          via: "executable",
          command: process.execPath,
        }),
        session: async (_installation, _options, context) => {
          const kernel = createSessionKernel();
          kernel.opened(context ?? { requested: "auto", placement: "isolated" });
          return sealSession({
            id: kernel.sessionId,
            capabilities: {
              queue: { durable: false },
              attribution: "none",
              images: false,
            },
            prompt: async (input) =>
              kernel.control({ kind: "prompt", input }, () => {
                queueMicrotask(() => {
                  if (input.includes("start background work")) {
                    kernel.frame({
                      type: "bg/start",
                      native: {},
                      events: [
                        { kind: "task_started", taskId: "bg-1", taskType: "agent", description: "worker 1" },
                        { kind: "task_started", taskId: "bg-2", taskType: "agent", description: "worker 2" },
                        { kind: "turn_ended", outcome: { kind: "completed" } },
                      ],
                    });
                  } else {
                    kernel.frame({
                      type: "bg/finish",
                      native: {},
                      events: [
                        { kind: "task_ended", taskId: "bg-1", status: "completed" },
                        { kind: "task_ended", taskId: "bg-2", status: "completed" },
                        { kind: "turn_ended", outcome: { kind: "completed" } },
                      ],
                    });
                  }
                });
                return { kind: "accepted" };
              }),
            queue: async (input) =>
              kernel.control({ kind: "queue", input }, () => ({
                kind: "rejected",
                code: "unsupported",
                reason: "queue unsupported",
              })),
            abort: async () =>
              kernel.control({ kind: "abort" }, () => ({
                kind: "rejected",
                code: "no_active_turn",
                reason: "no active turn",
              })),
            rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
            records: () => kernel.records(),
            graph: () => kernel.graph(),
            dispose: async () => {
              await kernel.dispose((request) => {
                kernel.respond(request.id, { kind: "accepted" });
              });
            },
          });
        },
      },
      { execution: "process" },
    ),
  ];
};
`,
  );
  return file;
}

const daemons: Daemon[] = [];
const dirs: string[] = [];
/** Processes of the test's own that are to outlive a step: ended when the test is over. */
const strangers: ChildProcess[] = [];
afterEach(async () => {
  for (const daemon of daemons.splice(0)) {
    await daemon.stop("SIGKILL");
    remove(daemon);
  }
  for (const one of strangers.splice(0)) {
    one.kill("SIGKILL");
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function daemon(
  options: Parameters<typeof startDaemon>[0] = {},
): Promise<Daemon> {
  const one = await startDaemon(options);
  daemons.push(one);
  return one;
}

/** The daemon on a root of its own, waited for to end: for the starts that are refused. */
async function daemonAlone(
  root: string,
  idleMs = 60_000,
): Promise<{ code: number | null; said: string }> {
  const bundle = await built();
  const child: ChildProcess = spawn(
    process.execPath,
    [
      bundle.program,
      "daemon",
      "--root",
      root,
      "--no-login-shell",
      "--idle-ms",
      String(idleMs),
      "--with-runtimes",
      join(app, "test", "fixtures", "scripted-runtime.cjs"),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let said = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    said += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    said += chunk.toString("utf8");
  });
  const gone = await new Promise<{
    code: number | null;
    signal: string | null;
  }>((resolve) => {
    child.on("exit", (code, signal) => {
      resolve({ code, signal });
    });
  });
  const logged = join(root, "logs", "daemon.log");
  return {
    code: gone.code,
    said: `${said}${existsSync(logged) ? readFileSync(logged, "utf8") : ""}`,
  };
}

/** A repository with one commit, for a worktree and a clone. */
function repository(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]): string =>
    execFileSync(
      "git",
      [
        "-C",
        dir,
        "-c",
        "user.name=Tests",
        "-c",
        "user.email=tests@example.invalid",
        ...args,
      ],
      {
        encoding: "utf8",
      },
    ).trim();
  git("init", "--quiet", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# Repo\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "First");
}

/**
 * A login shell of the test's, named as a machine's would be (`bash`) and asked as the daemon
 * asks one (`-ilc <command>`): what a user's files there export is exported, and the command is
 * run. Asked in any other way it says so, and fails.
 */
function loginShell(exported: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "yuki-login-shell-"));
  dirs.push(dir);
  const path = join(dir, "bash");
  writeFileSync(
    path,
    [
      "#!/bin/sh",
      'case "$1" in',
      "  -ilc) shift ;;",
      String.raw`  *) printf "the login shell was asked as %s\n" "$1" >&2; exit 2 ;;`,
      "esac",
      ...Object.entries(exported).map(
        ([name, value]) =>
          `export ${name}='${value.replaceAll("'", String.raw`'\''`)}'`,
      ),
      'exec /bin/sh -c "$1"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return path;
}

const living = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const mode = (path: string): number => lstatSync(path).mode & 0o777;

/** The session the tests open: the scripted CLI in the daemon's scratch directory. */
const sessionStart = (
  one: Daemon,
  hostId: string,
  env: Record<string, string> = {},
) => ({
  hostId,
  runtimeId: "scripted",
  installation: installed,
  options: { cwd: one.dir, env },
});

/** These tests drive mcp.open over their own sockets. Let the daemon create
 * the bridge but keep the scripted CLI from starting a competing stdio shim. */
function manualBridgeSession(one: Daemon, hostId: string, bridgeId: string) {
  return {
    ...sessionStart(one, hostId, {
      YUKI_SCRIPT_MCP: "manual",
    }),
    mcp: [{ name: "yuki", bridgeId }],
  };
}

/**
 * Answer the CLI's MCP client as the host will (`mcp.write` both ways): one server, one tool.
 * A method in `hold` is left unanswered, as a host that is slow to answer.
 */
function answerMcp(
  client: Client,
  bridgeId: string,
  hold: ReadonlySet<string> = new Set(),
): { calls: unknown[]; stop(): void } {
  const answered = new Set<Note>();
  const calls: unknown[] = [];
  const timer = setInterval(() => {
    for (const note of client.notes) {
      if (
        note.method !== "mcp.write" ||
        note.params.bridgeId !== bridgeId ||
        answered.has(note)
      ) {
        continue;
      }
      answered.add(note);
      const line = JSON.parse(String(note.params.data)) as {
        id?: number | string;
        method?: string;
        params?: unknown;
      };
      const reply = (result: unknown): void => {
        client.socket.write(
          encodeJson(
            {
              jsonrpc: "2.0",
              method: "mcp.write",
              params: {
                bridgeId,
                data: JSON.stringify({ jsonrpc: "2.0", id: line.id, result }),
              },
            },
            1,
            client.records.length,
          ),
        );
      };
      if (line.method === undefined || hold.has(line.method)) {
        continue;
      }
      switch (line.method) {
        case "initialize":
          reply({
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "yuki-test", version: "0" },
          });
          break;
        case "tools/list":
          reply({
            tools: [
              {
                name: "finish_task",
                description: "Ends the task.",
                inputSchema: {
                  type: "object",
                  properties: { summary: { type: "string" } },
                },
              },
            ],
          });
          break;
        case "tools/call":
          calls.push(line.params);
          reply({
            content: [{ type: "text", text: "finished" }],
            isError: false,
          });
          break;
        default:
          reply({});
      }
    }
  }, 10);
  return {
    calls,
    stop: () => {
      clearInterval(timer);
    },
  };
}

/** What the CLI said it was started with (its ready frame, `fixtures/scripted-cli.mjs`). */
interface Ready {
  pid: number;
  /** The probe's markers it was started with, by name. */
  probe: string[];
  marker: string | null;
  sshClient: string | null;
  pnpmVerifyDeps: string | null;
  path0: string;
  /** What a login shell keeps a coding CLI signed in and pointed at its model by. */
  login: {
    ANTHROPIC_AUTH_TOKEN: string | null;
    ANTHROPIC_BASE_URL: string | null;
    OPENAI_API_KEY: string | null;
  };
}
const readyOf = (client: Client): Ready | undefined =>
  client.records
    .map(
      (record) =>
        (record.record.body as { native?: { path0?: string } }).native,
    )
    .find((native) => native?.path0 !== undefined) as Ready | undefined;
const cliOf = (client: Client): number | undefined => readyOf(client)?.pid;
/** What the CLI of one session said it was started with. */
const readyIn = (client: Client, sessionId: string): Ready | undefined =>
  client.records
    .filter((one) => one.sessionId === sessionId)
    .map(
      (record) =>
        (record.record.body as { native?: { path0?: string } }).native,
    )
    .find((native) => native?.path0 !== undefined) as Ready | undefined;
/** The daemon's log lines of one session that say a thing. */
const saidOf = (one: Daemon, sessionId: string, words: string): string[] =>
  one
    .log()
    .split("\n")
    .filter(
      (line) =>
        line.includes(words) && line.includes(`"sessionId":"${sessionId}"`),
    );

describe("the daemon", { timeout: 90_000 }, () => {
  it("binds schedule snapshots, notifications and receipts to one host per connection", async () => {
    const one = await daemon();
    const a = await Client.open(one.paths.socket);
    const b = await Client.open(one.paths.socket);
    const bindA = { scope: "A", localIds: [] };
    try {
      const { capabilities } = await a.ask("hello");
      expect(capabilities).toContain("schedules.bind");
      expect(capabilities).toContain("schedules.guard");
      const { endpoint } = await a.ask<{ endpoint: string }>(
        "schedules.bind",
        bindA,
      );
      expect(endpoint).toBeTruthy();
      const prepare = {
        phase: "prepare",
        operation: "delete",
        ids: ["private"],
        token: "proof",
      };
      await b.refuse("schedules.guard", prepare, ErrorCode.bad_request);
      await b.refuse(
        "schedules.sync",
        { schedules: [] },
        ErrorCode.bad_request,
      );
      await b.ask("schedules.bind", { scope: "B", localIds: [] });
      await b.refuse("schedules.bind", bindA, ErrorCode.bad_request);
      const schedule = {
        id: "private",
        cwd: one.dir,
        prompt: "check",
        runtimeId: "scripted",
        cron: "0 9 * * *",
        timezone: "UTC",
        status: "paused",
      };
      await a.ask("schedules.upsert", { schedule });
      await a.refuse(
        "schedules.guard",
        { ...prepare, ids: [] },
        ErrorCode.bad_request,
      );
      await a.refuse(
        "schedules.guard",
        { ...prepare, phase: "erase" },
        ErrorCode.bad_request,
      );
      expect(await b.ask("schedules.guard", prepare)).toMatchObject({
        status: "unknown",
      });
      expect(await a.ask("schedules.guard", prepare)).toMatchObject({
        status: "ready",
      });
      await a.refuse("schedules.runNow", { id: schedule.id }, ErrorCode.busy);
      expect(
        await b.ask("schedules.guard", { phase: "release", token: "proof" }),
      ).toMatchObject({ status: "unknown" });
      await a.refuse("schedules.upsert", { schedule }, ErrorCode.bad_request);
      expect(
        await a.ask("schedules.guard", { phase: "release", token: "proof" }),
      ).toMatchObject({ status: "released" });
      await a.refuse("schedules.sync", {}, ErrorCode.bad_request);
      // A conflict anywhere rejects the entire snapshot, including the new ID.
      await b.refuse(
        "schedules.sync",
        { schedules: [{ ...schedule, id: "other" }, schedule] },
        ErrorCode.bad_request,
      );
      expect(await b.ask("schedules.pullRuns")).toEqual({
        runs: [],
        schedules: [],
      });
      const { run } = await a.ask<{ run: { id: string } }>("schedules.runNow", {
        id: schedule.id,
      });
      await b.ask("schedules.sync", { schedules: [] });
      const ack = { ackRunIds: [run.id] };
      expect(await b.ask("schedules.pullRuns", ack)).toEqual({
        runs: [],
        schedules: [],
      });
      const updates = (client: Client) =>
        client.notes.filter((note) => note.method === "schedules.runUpdated");
      expect(updates(b)).toEqual([]);
      expect(updates(a)).toMatchObject([
        {
          params: {
            run: { id: run.id, status: "running", finishedAt: null },
            scope: "A",
          },
        },
        { params: { run, scope: "A" } },
      ]);
      expect(await a.ask("schedules.guard", prepare)).toMatchObject({
        status: "ready",
      });
      a.drop();
      const again = await Client.open(one.paths.socket);
      try {
        expect(await again.ask("schedules.bind", bindA)).toMatchObject({
          endpoint,
        });
        expect(await again.ask("schedules.pullRuns")).toMatchObject({
          runs: [run],
          schedules: [schedule],
        });
        await again.ask("schedules.delete", { id: schedule.id });
        // A pending receipt still reserves this ID for A after deletion.
        await b.ask("schedules.bind", { scope: "B", localIds: [schedule.id] });
        await b.refuse("schedules.upsert", { schedule }, ErrorCode.bad_request);
        expect(await b.ask("schedules.pullRuns", ack)).toEqual({
          runs: [],
          schedules: [],
        });
        expect(await again.ask("schedules.pullRuns")).toEqual({
          runs: [run],
          schedules: [],
        });
        expect(await again.ask("schedules.pullRuns", ack)).toEqual({
          runs: [],
          schedules: [],
        });
        expect(await b.ask("schedules.upsert", { schedule })).toEqual({
          synced: true,
        });
      } finally {
        again.end();
      }
    } finally {
      a.end();
      b.end();
    }
  });

  it("owns a runtime library on the machine across host connections", async () => {
    const home = mkdtempSync(join(tmpdir(), "remote-lib-home-"));
    dirs.push(home);
    const one = await daemon({
      env: {
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        CLAUDE_CONFIG_DIR: undefined,
        CODEX_HOME: undefined,
        OPENCODE_CONFIG: undefined,
        OPENCODE_CONFIG_DIR: undefined,
        VIBE_HOME: undefined,
        PI_CODING_AGENT_DIR: undefined,
      },
    });
    const first = await Client.open(one.paths.socket);
    const params = { target: "mcp", machineId: "build" };
    await first.ask("runtime.library", {
      ...params,
      action: "add",
      input: {
        name: "build-tools",
        transport: "stdio",
        command: "build-tools",
        agents: ["runtime:scripted"],
        env: { TOKEN: "private-value" },
      },
    });
    first.end();
    const second = await Client.open(one.paths.socket);
    const reply = await second.ask("runtime.library", params);
    expect(reply).toMatchObject({
      sections: {
        list: [{ name: "build-tools", agents: ["runtime:scripted"] }],
      },
    });
    expect(JSON.stringify(reply)).not.toContain("private-value");
    expect(
      await second.ask("runtime.library", { ...params, target: "skills" }),
    ).toMatchObject({ sections: { list: [], roots: { machineId: "build" } } });
    second.end();
  });

  it("projects native usage on the SSH machine even after the session is gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "native-usage-"));
    dirs.push(dir);
    const db = new DatabaseSync(join(dir, "state_5.sqlite"));
    db.exec("CREATE TABLE threads(id TEXT,rollout_path TEXT)");
    const path = join(dir, "local.jsonl");
    db.prepare("INSERT INTO threads VALUES(?,?)").run("root", path);
    db.close();
    writeFileSync(
      path,
      [
        { type: "session_meta", payload: { id: "root", cwd: "private" } },
        { type: "response_item", payload: { content: "private" } },
        {
          type: "token_usage_record",
          timestamp: "2026-01-01T00:00:00Z",
          payload: {
            thread_id: "root",
            response_id: "r",
            usage: { input_tokens: 40, output_tokens: 9, other: "private" },
          },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
    );
    const one = await daemon({ env: { CODEX_HOME: dir } });
    const client = await Client.open(one.paths.socket);
    await client.ask("hello");
    const batch = await client.ask("session.nativeUsage", {
      sessionId: "root",
    });
    expect(batch).toEqual([
      {
        thread: "root",
        parent: null,
        turn: null,
        key: "response:r",
        source: "response",
        model: null,
        at: Date.UTC(2026, 0, 1),
        tokens: { input: 40, output: 9 },
      },
    ]);
    expect(
      await client.ask("session.nativeUsage", { sessionId: "missing" }),
    ).toEqual([]);
    client.end();
  });
  it("says what it is, with the hash of its own file, and keeps its socket and pid file to itself", async () => {
    const bundle = await built();
    const one = await daemon();
    const client = await Client.open(one.paths.socket);
    const hello = await client.ask<{
      sha256: string;
      protocol: number;
      version: string;
      capabilities: string[];
      runtimes: string[];
      idleMs: number;
      own: { pid: number };
    }>("hello");
    expect(hello.protocol).toBe(1);
    expect(hello.sha256).toBe(bundle.sha256);
    expect(hello.version).toBe(bundle.meta.version);
    expect(hello.capabilities).toEqual(
      expect.arrayContaining([
        "session.start",
        "session.attach",
        "places.serve",
        "repos.scan",
        "project.workspace",
        "git.run",
        "worktree.inspect",
        "worktree.leftovers",
        "worktree.removeDead",
        "daemon.stop",
      ]),
    );
    expect(hello.runtimes).toContain("scripted");
    expect(hello.runtimes).not.toContain("pi");
    expect(hello.own.pid).toBe(one.child.pid);
    expect(hello.idleMs).toBe(60_000);
    // Its files: a directory only the user may enter, a socket and a pid file only the user may read.
    expect(readFileSync(one.paths.pidFile, "utf8")).toMatch(
      new RegExp(`^${one.child.pid} \\d+ ${bundle.sha256}\\n$`),
    );
    expect(mode(one.paths.socket)).toBe(0o600);
    expect(mode(join(one.paths.root, "run"))).toBe(0o700);
    expect((await client.ask<{ pid: number }>("ping")).pid).toBe(one.child.pid);
    const status = await client.ask<{
      sessions: unknown[];
      clients: { id: number; kind: string }[];
      runtimes: string[];
      loginShell: { status: string; problem: string };
    }>("daemon.status");
    expect(status.sessions).toEqual([]);
    expect(status.clients.map((each) => each.kind)).toEqual(["host"]);
    expect(status.runtimes).toContain("scripted");
    expect(status.loginShell).toMatchObject({
      status: "fallback",
      problem: "not asked",
    });
    expect(
      await client.ask("runtime.admin", {
        runtimeId: "scripted",
        request: { action: "account" },
      }),
    ).toEqual({ kind: "account", account: { actions: [] } });
    expect(
      await client.ask("runtime.admin", {
        runtimeId: "scripted",
        request: { action: "check" },
      }),
    ).toEqual({ kind: "failed", reason: "unsupported" });
    // pi is not in the build: said so, with what is.
    for (const kind of ["tools", "mcpServers"]) {
      const read = await client.ask(`runtime.${kind}`, {
        runtimeId: "vibe",
        installation: {
          kind: "available",
          via: "executable",
          command: "vibe-acp",
        },
      });
      expect(read).toMatchObject({ kind: "unsupported" });
    }
    const pi = await client.refuse("runtime.inventory", { runtimeId: "pi" });
    expect(pi.code).toBe(ErrorCode.unknown_runtime);
    expect(pi.message).toBe("pi is not in this build of the remote program");
    expect((pi.data as { runtimes: string[] } | undefined)?.runtimes).toContain(
      "scripted",
    );
    await client.refuse("no-such-method", {}, ErrorCode.bad_request);
    await client.refuse("constructor", {}, ErrorCode.bad_request);
    await client.refuse(
      "runtime.inventory",
      { runtimeId: 3 },
      ErrorCode.bad_request,
    );
    await client.refuse(
      "session.attach",
      { sessionId: "s", afterSeq: null },
      ErrorCode.bad_request,
    );
    await client.refuse(
      "session.attach",
      { sessionId: "s", afterSeq: "one" },
      ErrorCode.bad_request,
    );
    await client.refuse(
      "runtime.dictation",
      { runtimeId: "scripted", cwd: "/tmp", input: { kind: "bogus" } },
      ErrorCode.bad_request,
    );
    await client.refuse(
      "runtime.dictation",
      {
        runtimeId: "scripted",
        cwd: "/tmp",
        input: {
          kind: "transcribe",
          id: "rec",
          location: "anywhere",
          data: "AAAA",
        },
      },
      ErrorCode.bad_request,
    );
    await client.refuse(
      "session.start",
      {
        hostId: "h-bad-rust",
        runtimeId: "scripted",
        installation: { kind: "available", via: "executable", command: "cli" },
        options: { cwd: "/tmp" },
        rustAcceleration: { enabled: "yes" },
      },
      ErrorCode.bad_request,
    );
    client.end();
  });

  it("is one to a socket: a second leaves the first to it, and a pid file naming the living one is refused", async () => {
    const one = await daemon();
    const liveSegment = journal(one.paths.root);
    const second = await startDaemon({
      root: one.paths.root,
      waitForTakeover: false,
    });
    daemons.push(second);
    // The second found the first's socket answered and went, touching nothing of the first's.
    const gone = await Promise.race([
      second.exited,
      new Promise<null>((resolve) => {
        setTimeout(() => {
          resolve(null);
        }, 8000);
      }),
    ]);
    expect(gone?.code).toBe(0);
    expect(one.child.exitCode).toBeNull();
    expect(readFileSync(liveSegment, "utf8")).toBe("pending");
    expect(one.log()).toContain(
      "another daemon is listening on this socket: leaving it to it",
    );
    expect(readFileSync(one.paths.pidFile, "utf8")).toMatch(
      new RegExp(`^${one.child.pid} `),
    );
    // The socket not there (as after a crash) but the pid file naming a living process: refused,
    // so that two daemons never fight over one socket and one file; the file is left as it was.
    const other = mkdtempSync(join(tmpdir(), "yuki-remote-pid-"));
    dirs.push(other);
    mkdirSync(join(other, "run"), { recursive: true });
    const kept = readFileSync(one.paths.pidFile, "utf8");
    writeFileSync(join(other, "run", "agent-1.pid"), kept);
    const orphan = journal(other);
    const refused = await daemonAlone(other);
    expect(refused.code).toBe(3);
    expect(readFileSync(orphan, "utf8")).toBe("pending");
    expect(refused.said).toContain(
      "refusing to start: the pid file names a living process",
    );
    expect(readFileSync(join(other, "run", "agent-1.pid"), "utf8")).toBe(kept);
    // A pid file left by a daemon that died, whose number a restart of the machine gave to a
    // process that is no daemon's: it is nobody's word to leave the socket to. It is replaced,
    // and the daemon starts, where before it refused until that other process ended.
    const stranger = spawn(process.execPath, [
      "-e",
      "setTimeout(() => {}, 60_000)",
    ]);
    strangers.push(stranger);
    writeFileSync(
      join(other, "run", "agent-1.pid"),
      `${stranger.pid} 1 ${"0".repeat(64)}\n`,
    );
    const third = await startDaemon({ root: other });
    daemons.push(third);
    expect(existsSync(orphan)).toBe(false);
    expect(readFileSync(join(other, "run", "agent-1.pid"), "utf8")).toMatch(
      new RegExp(`^${third.child.pid} `),
    );
    expect(third.log()).toContain(
      "the pid file names a process that is no daemon of this program",
    );
    await third.stop("SIGTERM");
    remove(third);
    // A pid file left by a daemon that died names nobody: it is replaced too, and the daemon starts.
    const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    writeFileSync(
      join(other, "run", "agent-1.pid"),
      `${dead.pid} 1 ${"0".repeat(64)}\n`,
    );
    const fourth = await startDaemon({ root: other });
    daemons.push(fourth);
    expect(readFileSync(join(other, "run", "agent-1.pid"), "utf8")).toMatch(
      new RegExp(`^${fourth.child.pid} `),
    );
    // Even if a previous daemon crashed and left a stale socket alongside a dead pid file,
    // startDaemon waits until the new daemon has taken over the pid file and socket.
    await fourth.stop("SIGKILL");
    writeFileSync(
      join(other, "run", "agent-1.pid"),
      `${dead.pid} 1 ${"0".repeat(64)}\n`,
    );
    const fifth = await startDaemon({ root: other });
    daemons.push(fifth);
    expect(readFileSync(join(other, "run", "agent-1.pid"), "utf8")).toMatch(
      new RegExp(`^${fifth.child.pid} `),
    );
  });

  it("protects the socket and journal while the first daemon is still loading its runtimes", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-daemon-race-"));
    dirs.push(root);
    const init = join(root, "slow.cjs");
    const pending = join(root, "loading");
    writeFileSync(
      init,
      `
      const fs = require("node:fs");
      module.exports = async () => {
        const pending = require("node:path").join(__dirname, "loading");
        fs.writeFileSync(pending, "");
        while (fs.existsSync(pending)) await new Promise(done => setTimeout(done, 10));
        return [];
      };
    `,
    );
    const first = daemon({
      root,
      scripted: false,
      extraArgs: ["--with-runtimes", init],
    });
    await until(
      () => existsSync(pending),
      "the first daemon to enter runtime setup",
    );
    try {
      const second = await daemonAlone(root, 10);
      expect(second.said).toContain("another daemon is starting");
    } finally {
      rmSync(pending, { force: true });
      const one = await first;
      const client = await Client.open(one.paths.socket);
      expect(await client.ask("ping")).toMatchObject({ pid: one.child.pid });
      client.end();
    }
  });

  it("takes its pid file away again when it cannot listen on its socket", async () => {
    // The file is written before the listen (a relay reads it as it connects, and ends when the
    // process it names is gone), so a listen that is refused must not leave it: it would name a
    // process that is going. The socket's place is taken by what is no socket.
    const other = mkdtempSync(join(tmpdir(), "yuki-remote-socket-"));
    dirs.push(other);
    mkdirSync(join(other, "run", "agent-1.sock"), { recursive: true });
    const refused = await daemonAlone(other);
    expect(refused.code).toBe(1);
    expect(refused.said).toContain("EADDRINUSE");
    expect(existsSync(join(other, "run", "agent-1.pid"))).toBe(false);
  });

  it("leaves out a record too large for a frame of the connection, says so, and goes on with what follows it", async () => {
    const one = await daemon();
    const client = await Client.open(one.paths.socket);
    const started = await client.ask<{ sessionId: string; lastSeq: number }>(
      "session.start",
      sessionStart(one, "task-1", {
        YUKI_SCRIPT_TICK_MS: "10",
        YUKI_SCRIPT_COUNT: "4",
        // The second piece alone makes a record over 4 MiB (said twice in it: the frame and
        // its event): as a picture read, or a tool's whole output, does.
        YUKI_SCRIPT_BIG_BYTES: String(3 * 1024 * 1024),
      }),
    );
    const { sessionId } = started;
    expect(
      await client.ask("session.control", {
        sessionId,
        op: "prompt",
        args: { input: "say a lot" },
      }),
    ).toMatchObject({ kind: "accepted" });
    // The turn ends well and what follows the big record comes, where before the pump threw
    // at it and nothing after it on the connection was ever sent.
    await until(
      () =>
        eventsOf(client, sessionId).some(
          (event) => event.kind === "turn_ended",
        ),
      "the turn to end",
      20_000,
    );
    const events = eventsOf(client, sessionId);
    // The three other pieces; the big one's text went with it.
    expect(events.filter((event) => event.kind === "text_delta")).toHaveLength(
      3,
    );
    expect(events.find((event) => event.kind === "turn_ended")).toMatchObject({
      outcome: { kind: "completed" },
    });
    // The record's place is kept — seq has no hole in it — and the one in it says it was left out.
    const own = client.records.filter((one) => one.sessionId === sessionId);
    expect(own.map((one) => one.seq)).toEqual(own.map((_one, at) => at));
    const body = (record: Record<string, unknown>) =>
      record.body as {
        type: string;
        events: unknown[];
        native: Record<string, unknown>;
      };
    const left = own.filter(
      (one) => body(one.record).type === "yuki/record-left-out",
    );
    expect(left).toHaveLength(1);
    const omitted = expectPresent(left[0]);
    expect(body(omitted.record)).toMatchObject({
      type: "yuki/record-left-out",
      events: [],
      native: {
        leftOut: "too-large",
        kind: "frame",
        type: "scripted/text",
        bytes: expect.any(Number),
      },
    });
    expect(body(omitted.record).native.bytes).toBeGreaterThan(4 * 1024 * 1024);
    // The host is told as it happens, and the daemon keeps it in its log.
    expect(client.notes).toContainEqual(
      expect.objectContaining({
        method: "session.record_left_out",
        params: expect.objectContaining({
          sessionId,
          seq: omitted.seq,
          kind: "frame",
        }),
      }),
    );
    await until(
      () =>
        one
          .log()
          .includes("a record too large for the connection was left out"),
      "the daemon log to record the left-out frame",
    );
    // A session opened after it is served as ever.
    const next = await client.ask<{ sessionId: string }>(
      "session.start",
      sessionStart(one, "task-2", {
        YUKI_SCRIPT_TICK_MS: "10",
        YUKI_SCRIPT_COUNT: "2",
      }),
    );
    expect(
      await client.ask("session.control", {
        sessionId: next.sessionId,
        op: "prompt",
        args: { input: "say it again" },
      }),
    ).toMatchObject({ kind: "accepted" });
    await until(
      () =>
        eventsOf(client, next.sessionId).some(
          (event) => event.kind === "turn_ended",
        ),
      "the next turn to end",
      20_000,
    );
    expect(
      eventsOf(client, next.sessionId).filter(
        (event) => event.kind === "text_delta",
      ),
    ).toHaveLength(2);
    client.end();
  });

  it("answers the places of its machine as the host's own are answered", async () => {
    const one = await daemon();
    const client = await Client.open(one.paths.socket);
    const home = join(one.dir, "home");
    mkdirSync(join(home, "project", ".git"), { recursive: true });
    writeFileSync(join(home, "notes.txt"), "not a directory\n");
    const listed = await client.ask<{
      ok: true;
      value: {
        entries: {
          name: string;
          git: boolean;
          kind?: string;
          hidden: boolean;
        }[];
      };
    }>("places.serve", {
      callId: "list-1",
      op: { op: "list", path: home, files: true },
    });
    expect(listed.ok).toBe(true);
    expect(
      listed.value.entries.map((entry) => [
        entry.name,
        entry.git,
        entry.kind ?? "directory",
        entry.hidden,
      ]),
    ).toEqual([
      ["project", true, "directory", false],
      ["notes.txt", false, "file", false],
    ]);
    const resolved = await client.ask("places.serve", {
      callId: "resolve",
      op: { op: "resolve", path: join(home, "nowhere") },
    });
    expect(resolved).toMatchObject({
      ok: true,
      value: { exists: false, directory: false },
    });
    const caps = await client.ask<{
      ok: true;
      value: { mkdir: boolean; flavor: string; home: string };
    }>("places.serve", {
      callId: "caps",
      op: { op: "capabilities" },
    });
    expect(caps.value).toMatchObject({
      mkdir: true,
      flavor: "posix",
      home: process.env.HOME,
    });
    const made = await client.ask("places.serve", {
      callId: "mkdir",
      op: { op: "mkdir", parent: home, name: "made" },
    });
    expect(made).toMatchObject({
      ok: true,
      value: { path: join(home, "made") },
    });
    // A failure is the machine's answer, not a thrown error: the same code the host's own gives.
    expect(
      await client.ask("places.serve", {
        callId: "mkdir-again",
        op: { op: "mkdir", parent: home, name: "made" },
      }),
    ).toEqual({
      ok: false,
      failure: { code: "exists" },
    });
    expect(
      await client.ask("places.serve", {
        callId: "mkdir-bad",
        op: { op: "mkdir", parent: home, name: "a/b" },
      }),
    ).toMatchObject({
      ok: false,
      failure: { code: "invalid" },
    });
    // A clone from a repository of the test's: what git says of it comes as events before the answer.
    const source = join(one.dir, "source.git");
    execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", source]);
    repository(join(one.dir, "seed"));
    execFileSync("git", [
      "-C",
      join(one.dir, "seed"),
      "push",
      "--quiet",
      source,
      "main",
    ]);
    const cloned = await client.request(
      "places.serve",
      {
        callId: "clone",
        op: {
          op: "clone",
          url: `file://${source}`,
          target: join(home, "cloned"),
        },
      },
      30_000,
    );
    expect(cloned.result).toMatchObject({
      ok: true,
      value: { path: join(home, "cloned") },
    });
    expect(readFileSync(join(home, "cloned", "README.md"), "utf8")).toContain(
      "Repo",
    );
    for (const note of client.notes.filter(
      (each) =>
        each.method === "places.event" && each.params.callId === "clone",
    )) {
      expect(typeof (note.params.event as { phase: unknown }).phase).toBe(
        "string",
      );
    }
    // What cannot be cloned is the machine's answer too.
    const failedClone = await client.ask<{
      ok: boolean;
      failure: { code: string };
    }>("places.serve", {
      callId: "clone-again",
      op: {
        op: "clone",
        url: `file://${source}`,
        target: join(home, "cloned"),
      },
    });
    expect(failedClone.ok).toBe(false);
    expect(failedClone.failure.code).toMatch(/^(exists|other)$/u);
    client.end();
  });

  it("reads and conditionally saves workspace text over the SSH daemon protocol", async () => {
    const one = await daemon();
    const client = await Client.open(one.paths.socket);
    const root = join(one.dir, "checkout");
    mkdirSync(root);
    writeFileSync(join(root, "note"), "hello\r\n");
    symlinkSync(one.dir, join(root, "outside"));
    const ask = (path: string, save?: { version: string; text: string }) =>
      client.ask<{
        value: WorkspaceReply;
      }>("places.serve", {
        callId: "edit",
        op: { op: "workspace", root, scope: "chat", path, save },
      });
    const { value } = await ask("note");
    if (!("file" in value)) {
      throw new Error("Missing remote file");
    }
    const version = expectPresent(value.file.edit).version;
    expect(value.file.edit?.finalNewline).toBe(true);
    const save = { version, text: "saved\n" };
    expect((await ask("note", save)).value).toMatchObject({
      file: { lines: ["saved"] },
    });
    expect(readFileSync(join(root, "note"), "utf8")).toBe("saved\r\n");
    expect((await ask("note", save)).value).toEqual({ error: "file_changed" });
    expect((await ask("outside/other")).value).toEqual({ error: "bad_path" });
    client.end();
  });

  it("walks a directory's files for the host as the host walks its own: shallow ones first, what a project holds without being it left out, a link to a folder followed, and one past the cap saying so", async () => {
    const one = await daemon();
    const client = await Client.open(one.paths.socket);
    const dir = join(one.dir, "files");
    mkdirSync(join(dir, "src", "deep"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "x"), { recursive: true });
    for (const path of [
      "README.md",
      "src/main.ts",
      "src/deep/a.ts",
      "node_modules/x/i.js",
    ]) {
      writeFileSync(join(dir, path), "");
    }
    symlinkSync(join(dir, "src"), join(dir, "link"));
    const walk = (path: string, limit?: number) =>
      client.ask<{
        ok: boolean;
        value?: { files: string[]; truncated: boolean };
      }>("places.serve", {
        callId: "files-1",
        op: { op: "files", path, ...(limit === undefined ? {} : { limit }) },
      });
    expect((await walk(dir)).value).toEqual({
      files: [
        "README.md",
        "link/main.ts",
        "src/main.ts",
        "link/deep/a.ts",
        "src/deep/a.ts",
      ],
      truncated: false,
    });
    // One past the cap says there is more, without walking the rest.
    expect((await walk(dir, 2)).value).toEqual({
      files: ["README.md", "link/main.ts"],
      truncated: true,
    });
    // What cannot be read is as if empty; a path that is not absolute is not the host's to ask.
    expect((await walk(join(dir, "nowhere"))).value).toEqual({
      files: [],
      truncated: false,
    });
    await client.refuse(
      "places.serve",
      { callId: "files-2", op: { op: "files", path: "relative/to/nowhere" } },
      ErrorCode.bad_request,
    );
    await client.refuse(
      "places.serve",
      { callId: "files-3", op: { op: "files", path: dir, limit: 1.5 } },
      ErrorCode.bad_request,
    );
    client.end();
  });

  it("reads the repositories of a folder and of a directory by the markers, and runs git for the host", async () => {
    const one = await daemon();
    const client = await Client.open(one.paths.socket);
    const home = join(one.dir, "repos");
    repository(join(home, "a"));
    repository(join(home, "nested", "b"));
    mkdirSync(join(home, "node_modules", "c"), { recursive: true });
    const scan = await client.ask<{
      itself: boolean;
      repositories: { path: string }[];
      truncated: boolean;
    }>("repos.scan", { path: home });
    expect(scan.itself).toBe(false);
    expect(scan.repositories.map((found) => found.path).sort()).toEqual([
      join(home, "a"),
      join(home, "nested", "b"),
    ]);
    expect(scan.truncated).toBe(false);
    expect(
      await client.ask("repos.root", { path: join(home, "nested", "b") }),
    ).toEqual({ root: join(home, "nested", "b"), repository: true });
    expect(await client.ask("repos.root", { path: home })).toEqual({
      root: null,
      repository: false,
    });
    await client.refuse(
      "repos.scan",
      { path: "relative/path" },
      ErrorCode.bad_request,
    );
    await client.refuse("repos.root", { path: 7 }, ErrorCode.bad_request);
    await client.refuse(
      "project.workspace",
      { projectId: "project", directories: [home, "../other"] },
      ErrorCode.bad_request,
    );
    const git = await client.ask<{
      code: number;
      stdout: string;
      stderr: string;
      missing: boolean;
      timedOut: boolean;
    }>("git.run", {
      args: ["status", "--porcelain"],
      cwd: join(home, "a"),
    });
    expect(git).toMatchObject({
      code: 0,
      stdout: "",
      missing: false,
      timedOut: false,
    });
    expect(
      await client.ask("git.run", {
        args: ["rev-parse", "--verify", "nope"],
        cwd: join(home, "a"),
      }),
    ).toMatchObject({ code: 128 });
    const version = await client.ask<{ code: number; stdout: string }>(
      "git.run",
      { args: ["--version"], cwd: home },
    );
    expect(version.code).toBe(0);
    expect(version.stdout).toMatch(/^git version /u);
    expect(
      await client.ask("git.run", {
        args: ["log", "--oneline"],
        cwd: join(home, "a"),
      }),
    ).toMatchObject({ code: 0, stdout: expect.stringContaining("First") });
    await client.refuse(
      "git.run",
      { args: [], cwd: home },
      ErrorCode.bad_request,
    );
    await client.refuse(
      "git.run",
      { args: ["status"], cwd: "relative" },
      ErrorCode.bad_request,
    );
    await client.refuse(
      "git.run",
      { args: ["status", 7], cwd: home },
      ErrorCode.bad_request,
    );
    client.end();
  });

  it.skipIf(process.platform === "win32")(
    "creates, checkpoints and reopens a LayerFS repository on the execution machine",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "yuki-layer-test-"));
      dirs.push(dir);
      const cli = join(dir, "layerfs");
      copyFileSync(
        join(
          import.meta.dirname,
          "../../../packages/reposcan/test/fixtures/layerfs.cjs",
        ),
        cli,
      );
      chmodSync(cli, 0o700);
      const one = await daemon({ env: { YUKI_LAYERFS_BIN: cli } });
      const client = await Client.open(one.paths.socket);
      try {
        const projectPath = join(one.dir, "project");
        repository(projectPath);
        const input = { projectPath, projectId: "p1", number: 7 };
        const path = join(one.paths.root, "worktrees", "task-7");
        expect(await client.ask("worktree.create", input)).toMatchObject({
          path,
          layerfs: true,
          branch: "yuki/task-7",
        });
        expect(await client.ask("worktree.list", { projectPath })).toEqual({
          worktrees: expect.arrayContaining([projectPath, path]),
        });
        expect(
          await client.ask("worktree.layerfs", {
            action: "disable",
            packages: {},
          }),
        ).toBe("disabled");
        const second = await client.ask("worktree.create", {
          ...input,
          number: 8,
        });
        expect(second).not.toMatchObject({ layerfs: true });
        expect(
          existsSync(join(one.paths.root, "worktrees", "task-8", ".git")),
        ).toBe(true);
        const snapshot = await client.ask("worktree.captureSnapshot", { path });
        expect(snapshot).toMatchObject({ layer: true });
        writeFileSync(join(path, "review-junk"), "junk");
        expect(
          await client.ask("worktree.verifySnapshot", { path, snapshot }),
        ).toEqual({ mutated: true });
        expect(existsSync(join(path, "review-junk"))).toBe(false);
        expect(await client.ask("worktree.checkpoint", { path })).toEqual({
          saved: true,
        });
        expect(
          await client.ask("worktree.remove", { path, projectPath }),
        ).toEqual({ result: "removed" });
        expect(existsSync(path)).toBe(false);
        expect(await client.ask("worktree.create", input)).toMatchObject({
          path,
          layerfs: true,
          branch: "yuki/task-7",
        });
        expect(readFileSync(join(path, "README.md"), "utf8")).toContain("Repo");
        expect(
          await client.ask("worktree.layerfs", {
            action: "install",
            packages: {},
          }),
        ).toBe("enabled");
      } finally {
        client.end();
      }
    },
    30_000,
  );

  it("makes a task's worktree under its root, the same one when asked again, and removes it when clean", async () => {
    const one = await daemon();
    const client = await Client.open(one.paths.socket);
    const project = join(one.dir, "project");
    repository(project);
    const first = await client.ask<{
      path: string;
      branch: string;
      created: boolean;
      cwd: string;
    }>("worktree.create", {
      projectPath: project,
      projectId: "p1",
      number: 7,
    });
    const made = join(one.paths.root, "worktrees", "task-7");
    const head = execFileSync("git", ["-C", project, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    expect(first).toEqual({
      path: made,
      cwd: made,
      branch: "yuki/task-7",
      created: true,
      baseSync: {
        status: "no_upstream",
        baseRef: "main",
        localBranch: "main",
        startCommit: head,
        note: "Local branch main has no upstream tracking branch; started from local commit.",
      },
    });
    expect(readFileSync(join(first.path, "README.md"), "utf8")).toContain(
      "Repo",
    );
    expect(
      await client.ask("worktree.create", {
        projectPath: project,
        projectId: "p1",
        number: 7,
      }),
    ).toEqual({ ...first, created: false, baseSync: undefined });
    expect(await client.ask("worktree.list", { projectPath: project })).toEqual(
      { worktrees: expect.arrayContaining([project, made]) },
    );
    const semantic = await client.ask<{
      path: string;
      branch: string;
      baseGone?: true;
    }>("worktree.create", {
      projectPath: project,
      projectId: "p1",
      number: 77,
      branchName: "team/add-login",
      reservedBranches: ["team/add-login"],
      base: "team/removed-task",
      baseTaskNumber: 22,
    });
    expect(semantic).toMatchObject({
      branch: "team/add-login-2",
      baseGone: true,
    });
    expect(
      await client.ask("worktree.remove", {
        projectPath: project,
        path: semantic.path,
      }),
    ).toEqual({ result: "removed" });
    // A base that names a task's branch which is gone: the worktree starts from the checkout, as
    // it does on the host's own machine, and says so — the rule is asked of this machine's git.
    const fromCheckout = await client.ask<{
      path: string;
      created: boolean;
      baseGone?: true;
    }>("worktree.create", {
      projectPath: project,
      projectId: "p1",
      number: 8,
      base: "yuki/task-2",
    });
    expect(fromCheckout).toMatchObject({ created: true, baseGone: true });
    expect(
      readFileSync(join(fromCheckout.path, "README.md"), "utf8"),
    ).toContain("Repo");
    expect(
      await client.ask("worktree.remove", {
        projectPath: project,
        path: fromCheckout.path,
      }),
    ).toEqual({ result: "removed" });
    // Not clean: kept as it is.
    writeFileSync(join(first.path, "scratch.txt"), "x");
    expect(
      await client.ask("worktree.remove", {
        projectPath: project,
        path: first.path,
      }),
    ).toEqual({ result: "kept" });
    expect(lstatSync(first.path).isDirectory()).toBe(true);
    execFileSync("git", ["-C", first.path, "clean", "-fdq"]);
    expect(
      await client.ask("worktree.remove", {
        projectPath: project,
        path: first.path,
      }),
    ).toEqual({ result: "removed" });
    expect(
      await client.ask("worktree.remove", {
        projectPath: project,
        path: first.path,
      }),
    ).toEqual({ result: "absent" });
    // The branch of the first stays (it holds the work): another project's task of the same
    // number is made on the next of its names, with the project's mark in it, and the first's
    // is left alone. Asked again, it is the same one; asked again with its branch named, once
    // its worktree is gone, it is made on that branch again.
    const other = await client.ask<{
      path: string;
      branch: string;
      created: boolean;
    }>("worktree.create", {
      projectPath: project,
      projectId: "p2",
      number: 7,
      primary: false,
    });
    expect(other).toMatchObject({ branch: "yuki/task-7-p2", created: true });
    expect(other.path).toBe(join(one.paths.root, "worktrees", "task-7-p2"));
    expect(
      await client.ask("worktree.create", {
        projectPath: project,
        projectId: "p2",
        number: 7,
        primary: false,
        known: other.branch,
      }),
    ).toMatchObject({ path: other.path, branch: other.branch, created: false });
    expect(
      await client.ask("worktree.remove", {
        projectPath: project,
        path: other.path,
      }),
    ).toEqual({ result: "removed" });
    expect(
      await client.ask("worktree.create", {
        projectPath: project,
        projectId: "p2",
        number: 7,
        primary: false,
        known: other.branch,
      }),
    ).toMatchObject({ path: other.path, branch: other.branch, created: true });
    // What a worktree starts at and the repository has not: said so, naming it, with git's words apart.
    const refused = await client.refuse("worktree.create", {
      projectPath: project,
      projectId: "p3",
      number: 8,
      base: "no-such-branch",
    });
    expect(refused.code).toBe(ErrorCode.runtime_error);
    expect(refused.message).toBe(
      "The worktree could not be made: what it starts at, no-such-branch, is not in the repository. Git's own words are in the SSH host's Details.",
    );
    expect(String((refused.data as { said?: string })?.said)).toMatch(
      /invalid reference: no-such-branch/u,
    );
    expect(one.log()).toContain("worktree.create refused");
    expect(one.log()).toContain("invalid reference: no-such-branch");
    const nowhere = await client.refuse("worktree.create", {
      projectPath: join(one.dir, "nowhere"),
      projectId: "p",
      number: 1,
    });
    expect(nowhere.code).toBe(ErrorCode.runtime_error);
    // Said as the host says it of its own machine: the same sentence of a worktree on any machine.
    expect(nowhere.message).toBe(
      "The project's directory is not there, so the task's worktree could not be made.",
    );
    await client.refuse(
      "worktree.create",
      { projectPath: "relative", projectId: "p", number: 1 },
      ErrorCode.bad_request,
    );
    client.end();
  });

  it("makes a task's worktree of the project's own repository, whatever repository the machine's environment names", async () => {
    // A machine's login shell may export a repository (`GIT_DIR`), as a wrapper of the user's
    // sets one: the git of a worktree is not given it, and answers of the project alone.
    const dir = mkdtempSync(join(tmpdir(), "yuki-remote-gitdir-"));
    dirs.push(dir);
    const project = join(dir, "project");
    const other = join(dir, "other");
    repository(project);
    repository(other);
    const one = await daemon({
      env: {
        GIT_DIR: join(other, ".git"),
        GIT_WORK_TREE: other,
        GIT_INDEX_FILE: join(other, ".git", "index"),
      },
    });
    const client = await Client.open(one.paths.socket);
    const made = await client.ask<{
      path: string;
      branch: string;
      created: boolean;
    }>("worktree.create", {
      projectPath: project,
      projectId: "p1",
      number: 7,
    });
    const projectHead = execFileSync(
      "git",
      ["-C", project, "rev-parse", "HEAD"],
      {
        encoding: "utf8",
      },
    ).trim();
    expect(made).toEqual({
      path: join(one.paths.root, "worktrees", "task-7"),
      cwd: join(one.paths.root, "worktrees", "task-7"),
      branch: "yuki/task-7",
      created: true,
      baseSync: {
        status: "no_upstream",
        baseRef: "main",
        localBranch: "main",
        startCommit: projectHead,
        note: "Local branch main has no upstream tracking branch; started from local commit.",
      },
    });
    expect(readFileSync(join(made.path, "README.md"), "utf8")).toContain(
      "Repo",
    );
    // The other repository has none of it: no worktree there, no such branch.
    const of = (at: string, ...args: string[]): string =>
      execFileSync("git", ["-C", at, ...args], { encoding: "utf8" }).trim();
    expect(of(other, "worktree", "list", "--porcelain")).not.toContain(
      made.path,
    );
    expect(of(other, "branch", "--list", "yuki/task-7")).toBe("");
    expect(
      await client.ask("worktree.remove", {
        projectPath: project,
        path: made.path,
      }),
    ).toEqual({ result: "removed" });
    expect(await client.ask("worktree.list", { projectPath: project })).toEqual(
      { worktrees: [project] },
    );
    client.end();
  });

  it("reports shared LayerFS blocks from the remote task root even without a running daemon store", async () => {
    const one = await daemon({ env: { YUKI_LAYERFS_BIN: undefined } });
    const store = join(
      one.paths.root,
      "worktrees",
      ".layerfs",
      "runtime",
      "home",
      "store",
      "tasks",
    );
    mkdirSync(store, { recursive: true });
    const file = join(store, "store.sqlite");
    writeFileSync(file, "fixture");
    const client = await Client.open(one.paths.socket);
    const guide = await client.ask("worktree.layerGuide", { packages: {} });
    expect(guide).toMatchObject({
      checks: { storage: { sharedBytes: lstatSync(file).blocks * 512 } },
    });
    client.end();
  });

  it("serves LayerFS slot probes, limit updates, and safe unmount over remote worktree RPCs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-remote-layer-"));
    const bin = join(dir, "layerfs");
    copyFileSync(
      join(
        import.meta.dirname,
        "../../../packages/reposcan/test/fixtures/layerfs.cjs",
      ),
      bin,
    );
    chmodSync(bin, 0o700);
    try {
      const one = await daemon({ env: { YUKI_LAYERFS_BIN: bin } });
      const client = await Client.open(one.paths.socket);
      try {
        const updated = await client.ask("worktree.layerLimit", {
          maxWorkspaces: 48,
        });
        expect(updated).toEqual({
          ok: true,
          maxWorkspaces: 48,
          slots: { mountedCount: 0, maxWorkspaces: 48, daemonRunning: false },
        });
        const guide = await client.ask("worktree.layerGuide", { packages: {} });
        expect(guide).toMatchObject({
          checks: {
            slots: { mountedCount: 0, maxWorkspaces: 48, daemonRunning: false },
          },
        });
        const project = join(one.dir, "project");
        repository(project);
        const made = await client.ask("worktree.create", {
          projectPath: project,
          projectId: "p1",
          number: 9,
        });
        const madePath = String(made.path);
        const inv = await client.ask("worktree.leftovers", {
          claimed: [madePath],
        });
        expect(inv).toMatchObject({
          layerSlots: {
            mountedCount: 1,
            maxWorkspaces: 48,
            daemonRunning: true,
          },
          layerMounted: { [madePath]: true },
        });
        expect(
          await client.ask("worktree.layerLimit", { maxWorkspaces: 64 }),
        ).toMatchObject({ ok: false, reason: "inUse" });
        expect(
          await client.ask("worktree.unmountLayer", { path: madePath }),
        ).toEqual({ outcome: "unmounted" });
        const after = await client.ask("worktree.leftovers", { claimed: [] });
        expect(after).toMatchObject({ layerSlots: { mountedCount: 0 } });
      } finally {
        client.end();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads what a task's worktree holds, takes it away as asked, and finds the ones no task claims", async () => {
    const one = await daemon();
    const client = await Client.open(one.paths.socket);
    const project = join(one.dir, "project");
    repository(project);
    // `.env` is ignored in the project, and the checkout has none.
    writeFileSync(join(project, ".git", "info", "exclude"), ".env\n");
    const gitOf = (cwd: string, ...args: string[]): string =>
      execFileSync(
        "git",
        [
          "-C",
          cwd,
          "-c",
          "user.name=Tests",
          "-c",
          "user.email=tests@example.invalid",
          ...args,
        ],
        { encoding: "utf8" },
      ).trim();
    const { path } = await client.ask<{ path: string }>("worktree.create", {
      projectPath: project,
      projectId: "p1",
      number: 7,
    });
    const inspect = (params: Record<string, unknown>) =>
      client.ask<Record<string, unknown>>("worktree.inspect", {
        projectPath: project,
        path,
        ...params,
      });
    expect(await inspect({})).toMatchObject({
      state: "present",
      branch: "yuki/task-7",
      changed: { staged: 0, unstaged: 0, untracked: 0 },
      ahead: 0,
      atRisk: { count: 0, complete: true },
    });
    // One commit of its own, work not committed under it, and an ignored file the checkout has
    // no copy of.
    writeFileSync(join(path, "work.txt"), "work\n");
    gitOf(path, "add", "work.txt");
    gitOf(path, "commit", "--quiet", "-m", "Work");
    writeFileSync(join(path, "wip.txt"), "wip\n");
    writeFileSync(join(path, ".env"), "TOKEN=only-there\n");
    expect(await inspect({})).toMatchObject({
      changed: { staged: 0, unstaged: 0, untracked: 1 },
      ahead: 1,
      atRisk: { count: 1, samplePaths: [".env"], complete: true },
    });
    // A path that is not absolute is refused, and a directory that is not there is missing.
    await client.refuse(
      "worktree.inspect",
      { projectPath: project, path: "relative" },
      ErrorCode.bad_request,
    );
    expect(
      await client.ask("worktree.inspect", {
        path: join(one.dir, "no-such-worktree"),
      }),
    ).toMatchObject({ state: "missing" });

    // The leftovers under the root: this one is a task's while its path is claimed, and one
    // nobody's when it is not; a directory not named as a worktree is none.
    mkdirSync(join(join(one.paths.root, "worktrees"), "p2", "task-9"), {
      recursive: true,
    });
    mkdirSync(join(join(one.paths.root, "worktrees"), "p2", "notes"), {
      recursive: true,
    });
    expect(
      await client.ask("worktree.leftovers", { claimed: [path, 7] }),
    ).toEqual({
      leftovers: [
        {
          path: join(join(one.paths.root, "worktrees"), "p2", "task-9"),
          projectId: "p2",
          number: 9,
        },
      ],
    });

    // Kept for the work not committed, until the caller says to discard it.
    const take = (params: Record<string, unknown>) =>
      client.ask("worktree.remove", { projectPath: project, path, ...params });
    expect(await take({})).toEqual({ result: "kept" });
    expect(await take({ discardChanges: true })).toEqual({ result: "removed" });
    expect(existsSync(path)).toBe(false);
    // The branch, with its commit, is still there: the worktree is made again on it, and asked
    // for with it, it is kept — its commit is not in the checkout.
    await client.ask("worktree.create", {
      projectPath: project,
      projectId: "p1",
      number: 7,
      known: "yuki/task-7",
    });
    expect(await take({ branch: "yuki/task-7", deleteBranch: true })).toEqual({
      result: "removed",
      branch: "kept",
    });
    expect(gitOf(project, "log", "--oneline", "-1", "yuki/task-7")).toMatch(
      /Work$/u,
    );
    // Nothing git can read goes as plain files; a leftover whose repository is gone does.
    await client.ask("worktree.create", {
      projectPath: project,
      projectId: "p1",
      number: 7,
      known: "yuki/task-7",
    });
    await client.refuse("worktree.removeDead", { path }, ErrorCode.bad_request);
    expect(existsSync(path)).toBe(true);
    // With no branch name Git removes only the worktree, even if deletion was requested.
    expect(await take({ deleteBranch: true })).toEqual({
      result: "removed",
      branch: "none",
    });
    const dead = join(join(one.paths.root, "worktrees"), "p3", "task-4");
    mkdirSync(dead, { recursive: true });
    writeFileSync(join(dead, "only-copy.txt"), "kept until the user says\n");
    expect(await client.ask("worktree.inspect", { path: dead })).toMatchObject({
      state: "unreadable",
    });
    expect(await client.ask("worktree.removeDead", { path: dead })).toEqual({
      removed: true,
    });
    expect(existsSync(dead)).toBe(false);
    client.end();
  });

  it("refuses remote worktree.remove when keepIgnoredFiles is true and an ignored file appears after inspect", async () => {
    const one = await daemon();
    const client = await Client.open(one.paths.socket);
    const project = join(one.dir, "project");
    repository(project);
    writeFileSync(join(project, ".git", "info", "exclude"), ".env*\n");

    const { path } = await client.ask<{ path: string }>("worktree.create", {
      projectPath: project,
      projectId: "p1",
      number: 11,
    });
    expect(
      await client.ask("worktree.inspect", {
        projectPath: project,
        path,
      }),
    ).toMatchObject({
      state: "present",
      changed: { staged: 0, unstaged: 0, untracked: 0 },
      atRisk: { count: 0, complete: true },
    });

    // Create a gitignored .env.local after safety inspection and right before worktree.remove.
    const envLocal = join(path, ".env.local");
    writeFileSync(envLocal, "REMOTE_SECRET=keep\n");

    expect(
      await client.ask("worktree.remove", {
        projectPath: project,
        path,
        keepIgnoredFiles: true,
      }),
    ).toEqual({ result: "kept", why: "ignored-files" });
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(envLocal, "utf8")).toBe("REMOTE_SECRET=keep\n");

    // Incomplete ignored-file scan (> 4 MiB file) also refuses removal when keepIgnoredFiles is true.
    rmSync(envLocal);
    const huge = Buffer.alloc(4 * 1024 * 1024 + 1, 0x42);
    writeFileSync(join(project, ".env.huge"), huge);
    writeFileSync(join(path, ".env.huge"), huge);
    expect(
      await client.ask("worktree.remove", {
        projectPath: project,
        path,
        keepIgnoredFiles: true,
      }),
    ).toEqual({ result: "kept", why: "ignored-files" });
    expect(existsSync(path)).toBe(true);

    // Omitting keepIgnoredFiles preserves default removal behavior.
    expect(
      await client.ask("worktree.remove", {
        projectPath: project,
        path,
      }),
    ).toEqual({ result: "removed" });
    expect(existsSync(path)).toBe(false);
    client.end();
  });

  it("owns a session through the connection's death: the turn goes on, and the host attaches to what it missed", async () => {
    const one = await daemon({ idleMs: 60_000 });
    const first = await Client.open(one.paths.socket);
    const launch = sessionStart(one, "task-1", {
      YUKI_SCRIPT_TICK_MS: "40",
      YUKI_SCRIPT_COUNT: "40",
    });
    const started = await first.ask<{
      sessionId: string;
      lastSeq: number;
      members: Record<string, boolean>;
    }>("session.start", {
      ...launch,
      options: { ...launch.options, additionalDirectories: [one.dir] },
      rustSignature: "remote:1:test",
    });
    expect(started.lastSeq).toBeGreaterThanOrEqual(2);
    expect(first.lastSeq(started.sessionId)).toBe(started.lastSeq);
    expect(started.members.steer).toBe(true);
    expect(
      await first.ask("session.control", {
        sessionId: started.sessionId,
        op: "prompt",
        args: { input: "say it slowly" },
      }),
    ).toMatchObject({
      kind: "accepted",
    });
    await until(
      () =>
        eventsOf(first, started.sessionId).filter(
          (event) => event.kind === "text_delta",
        ).length >= 5,
      "the first pieces",
    );
    // The connection is lost as an SSH connection is: nothing is said on the way out.
    const missed = first.lastSeq(started.sessionId);
    first.drop();
    await first.closed;
    // The session is alive and running with nobody connected, and one host id has the one session.
    const watcher = await Client.open(one.paths.socket);
    const status = await watcher.ask<{
      sessions: { sessionId: string; hostId: string; live: boolean }[];
      clients: unknown[];
    }>("daemon.status");
    expect(status.sessions).toEqual([
      expect.objectContaining({
        sessionId: started.sessionId,
        hostId: "task-1",
        live: true,
      }),
    ]);
    expect(status.clients).toHaveLength(1);
    const twice = await watcher.refuse(
      "session.start",
      sessionStart(one, "task-1"),
    );
    expect(twice.code).toBe(ErrorCode.already_exists);
    expect(twice.data).toEqual({
      sessionId: started.sessionId,
      restricted: false,
      runtimeId: "scripted",
      cwd: one.dir,
    });
    // Attaching from the last record the host applied: what came since is replayed, then the rest.
    const attached = await watcher.ask<{
      fromSeq: number;
      toSeq: number;
      replayed: number;
      dead: boolean;
    }>("session.attach", {
      sessionId: started.sessionId,
      afterSeq: missed,
    });
    expect(attached).toMatchObject({
      additionalDirectories: [one.dir],
      rustSignature: "remote:1:test",
    });
    expect(attached.fromSeq).toBe(missed);
    expect(attached.toSeq).toBeGreaterThanOrEqual(attached.fromSeq);
    expect(attached.dead).toBe(false);
    await until(
      () =>
        eventsOf(watcher, started.sessionId).some(
          (event) => event.kind === "turn_ended",
        ),
      "the turn to end on the new connection",
    );
    const seqs = watcher.records.map((record) => record.seq);
    expect(seqs[0]).toBe(missed + 1);
    expect(seqs).toEqual(seqs.map((_seq, at) => missed + 1 + at));
    // What the host cannot attach to.
    const unknown = await watcher.refuse("session.attach", {
      sessionId: "no-such-session",
      afterSeq: -1,
    });
    expect(unknown.code).toBe(ErrorCode.unknown_session);
    expect(unknown.data).toEqual({
      sessionId: "no-such-session",
      afterSeq: -1,
      earliestSeq: null,
    });
    await watcher.refuse(
      "session.attach",
      { sessionId: started.sessionId, afterSeq: 1e9 },
      ErrorCode.bad_request,
    );
    await watcher.refuse(
      "session.attach",
      { sessionId: started.sessionId, afterSeq: -2 },
      ErrorCode.bad_request,
    );
    await watcher.refuse(
      "session.control",
      {
        sessionId: started.sessionId,
        op: "prompt",
        args: { input: { text: "malformed" } },
      },
      ErrorCode.bad_request,
    );
    await watcher.refuse(
      "session.control",
      { sessionId: started.sessionId, op: "prompt" },
      ErrorCode.bad_request,
    );
    await watcher.refuse(
      "session.control",
      {
        sessionId: started.sessionId,
        op: "not-an-op",
      },
      ErrorCode.bad_request,
    );
    // The same control asked twice is one, answered as before; the same id with other arguments is refused.
    const prompt = {
      sessionId: started.sessionId,
      op: "prompt",
      args: { input: "again" },
      clientOperationId: "op-1",
    };
    const accepted = await watcher.ask<{
      kind: string;
      requestId: string;
      seq: number;
    }>("session.control", prompt);
    expect(accepted.kind).toBe("accepted");
    expect(await watcher.ask("session.control", prompt)).toEqual(accepted);
    await watcher.refuse(
      "session.control",
      { ...prompt, args: { input: "other" } },
      ErrorCode.bad_request,
    );
    // A prompt while the turn runs is the runtime's refusal, read off the records as on the host.
    expect(
      await watcher.ask("session.control", {
        sessionId: started.sessionId,
        op: "prompt",
        args: { input: "too fast" },
      }),
    ).toMatchObject({
      kind: "rejected",
      code: "busy",
    });
    expect(
      await watcher.ask("session.control", {
        sessionId: started.sessionId,
        op: "steer",
        args: { input: "and this" },
      }),
    ).toMatchObject({ kind: "accepted" });
    await until(
      () =>
        eventsOf(watcher, started.sessionId).some(
          (event) =>
            event.kind === "text_delta" &&
            String(event.text).includes("steered"),
        ),
      "the steer to be said",
    );
    expect(
      await watcher.ask("session.control", {
        sessionId: started.sessionId,
        op: "abort",
      }),
    ).toMatchObject({ kind: "accepted" });
    await until(
      () =>
        eventsOf(watcher, started.sessionId).filter(
          (event) => event.kind === "turn_ended",
        ).length >= 2,
      "the aborted turn to end",
    );
    expect(
      eventsOf(watcher, started.sessionId)
        .filter((event) => event.kind === "turn_ended")
        .at(-1),
    ).toMatchObject({ outcome: { kind: "aborted" } });
    const members = await watcher.ask<{
      dead: boolean;
      model: { value: string };
      firstSeq: number;
      lastSeq: number;
    }>("session.members", {
      sessionId: started.sessionId,
    });
    expect(members).toMatchObject({
      dead: false,
      model: { value: "scripted-1" },
    });
    expect(members.firstSeq).toBeLessThanOrEqual(0);
    expect(members.lastSeq).toBe(watcher.lastSeq(started.sessionId));
    // Not stopped while a session is live; the session is the host's to end.
    const busy = await watcher.refuse("daemon.stop");
    expect(busy.code).toBe(ErrorCode.busy);
    expect(busy.data).toEqual({ sessions: [started.sessionId] });
    const disposed = await watcher.ask<{
      kind: string;
      requestId: string;
      response: { kind: string };
    }>("session.control", {
      sessionId: started.sessionId,
      op: "dispose",
    });
    expect(disposed.kind).toBe("accepted");
    expect(disposed.response.kind).toBe("exited");
    const lastSeq = watcher.lastSeq(started.sessionId);
    await until(
      () =>
        watcher.notes.some(
          (note) =>
            note.method === "session.closed" &&
            note.params.sessionId === started.sessionId,
        ),
      "the closed notice",
    );
    expect(
      watcher.notes.find((note) => note.method === "session.closed"),
    ).toMatchObject({ params: { lastSeq } });
    const late = await watcher.refuse("session.control", {
      sessionId: started.sessionId,
      op: "prompt",
      args: { input: "late" },
    });
    expect(late.code).toBe(ErrorCode.runtime_error);
    expect(late.message).toContain("is closed");
    expect(
      (await watcher.ask<{ sessions: unknown[] }>("daemon.status")).sessions,
    ).toMatchObject([{ live: false }]);
    // Stopped by request now that nothing is live.
    expect(await watcher.ask("daemon.stop")).toEqual({
      stopping: true,
      sessions: 0,
    });
    expect((await one.exited).code).toBe(0);
    expect(one.log()).toContain('"why":"request"');
  });

  it("says a gap when the ring let go of what the host asks for, and the session is not touched", async () => {
    const one = await daemon({ retainBytes: 3000 });
    const client = await Client.open(one.paths.socket);
    const started = await client.ask<{ sessionId: string }>("session.start", {
      ...sessionStart(one, "task-2", {
        YUKI_SCRIPT_TICK_MS: "10",
        YUKI_SCRIPT_COUNT: "60",
      }),
    });
    await client.ask("session.control", {
      sessionId: started.sessionId,
      op: "prompt",
      args: { input: "a long one" },
    });
    await until(
      () =>
        eventsOf(client, started.sessionId).some(
          (event) => event.kind === "turn_ended",
        ),
      "the turn",
    );
    const gap = await client.refuse("session.attach", {
      sessionId: started.sessionId,
      afterSeq: 0,
    });
    expect(gap.code).toBe(ErrorCode.gap);
    expect(gap.data).toMatchObject({
      sessionId: started.sessionId,
      afterSeq: 0,
    });
    const { earliestSeq, lastSeq } = gap.data as {
      earliestSeq: number;
      lastSeq: number;
    };
    expect(earliestSeq).toBeGreaterThan(1);
    expect(lastSeq).toBeGreaterThan(earliestSeq);
    // From what is kept: answered, and the records after it come again.
    const within = await client.ask<{
      replayed: number;
      fromSeq: number;
      toSeq: number;
    }>("session.attach", {
      sessionId: started.sessionId,
      afterSeq: lastSeq - 2,
    });
    expect(within).toMatchObject({
      fromSeq: lastSeq - 2,
      toSeq: lastSeq,
      replayed: 2,
    });
    const members = await client.ask<{
      dead: boolean;
      firstSeq: number;
      lastSeq: number;
    }>("session.members", { sessionId: started.sessionId });
    expect(members).toMatchObject({
      dead: false,
      firstSeq: earliestSeq,
      lastSeq,
    });
    client.end();
  });

  it("refuses an in-flight attach if replay falls behind the ring, then allows a fresh attach", async () => {
    const one = await daemon({ ackWindow: 2, retainBytes: 6000 });
    const owner = await Client.open(one.paths.socket);
    const watcher = await Client.open(one.paths.socket);
    const ack = (client: Client) =>
      client.socket.write(
        encodeFrame(FrameType.KeepAlive, 1, client.records.length, ""),
      );
    owner.socket.on("data", () => {
      ack(owner);
    });
    try {
      const { sessionId } = await owner.ask<{ sessionId: string }>(
        "session.start",
        sessionStart(one, "slow-reader", {
          YUKI_SCRIPT_TICK_MS: "10",
          YUKI_SCRIPT_COUNT: "60",
        }),
      );
      const pending = watcher.request("session.attach", {
        sessionId,
        afterSeq: -1,
      });
      await until(() => watcher.records.length === 2, "the full replay window");
      await owner.ask("session.control", {
        sessionId,
        op: "prompt",
        args: { input: "a long turn" },
      });
      await until(
        () => eventsOf(owner, sessionId).some((e) => e.kind === "turn_ended"),
        "the turn",
      );
      ack(watcher);
      const reply = await pending;
      expect(watcher.notes.some((n) => n.method === "session.gap")).toBe(true);
      expect(reply.error?.code).toBe(ErrorCode.gap);
      const lastSeq = owner.lastSeq(sessionId);
      expect(
        await watcher.ask("session.attach", {
          sessionId,
          afterSeq: lastSeq - 1,
        }),
      ).toMatchObject({ replayed: 1, toSeq: lastSeq });
      expect(watcher.lastSeq(sessionId)).toBe(lastSeq);
    } finally {
      watcher.end();
      owner.end();
    }
  }, 30_000);

  it("sends a host no more records than it has acknowledged, and goes on as the acks come", async () => {
    const one = await daemon({ ackWindow: 2 });
    const client = await Client.open(one.paths.socket);
    const decoder = new FrameDecoder();
    const replies: JsonRpcMessage[] = [];
    let records = 0;
    // What the daemon was last told was received: every frame of the test's carries the count,
    // requests as much as keepalives, so the count is read at the writing of any of them. The
    // daemon's rule is over that number (sent - acked < window before each record), not over what
    // came back since the last keepalive: a request written between two records tells of the first.
    let acked = 0;
    let mostUnacked = 0;
    let autoAck = false;
    const ack = (): void => {
      acked = records;
      client.socket.write(encodeFrame(FrameType.KeepAlive, 1, records, ""));
    };
    client.socket.on("data", (chunk: Buffer) => {
      for (const frame of [...decoder.feed(chunk), ...decoder.flush()]) {
        if (
          frame.type !== FrameType.Regular &&
          frame.type !== FrameType.Handshake
        ) {
          continue;
        }
        const message = parseJson(frame.payload);
        if (!("method" in message)) {
          replies.push(message);
        } else if (message.method === "session.record") {
          records += 1;
          mostUnacked = Math.max(mostUnacked, records - acked);
        }
      }
      if (autoAck && records - acked >= 2) {
        ack();
      }
    });
    client.socket.write(
      encodeJson(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "session.start",
          params: sessionStart(one, "window-1", {
            YUKI_SCRIPT_TICK_MS: "10",
            YUKI_SCRIPT_COUNT: "40",
          }),
        },
        1,
        0,
      ),
    );
    // Nothing acknowledged: the window's worth, and the reply (which waits for the records) not yet.
    await new Promise((resolve) => {
      setTimeout(resolve, 600);
    });
    expect(records).toBe(2);
    expect(replies).toEqual([]);
    autoAck = true;
    ack();
    await until(() => replies.length === 1, "the start's reply", 10_000);
    const sessionId = (replies[0] as { result: { sessionId: string } }).result
      .sessionId;
    client.socket.write(
      encodeJson(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "session.control",
          params: { sessionId, op: "prompt", args: { input: "many pieces" } },
        },
        2,
        records,
      ),
    );
    acked = records;
    await until(() => replies.length === 2, "the prompt's reply", 10_000);
    await until(
      () =>
        eventsOf(client, sessionId).some(
          (event) => event.kind === "turn_ended",
        ),
      "the turn",
      10_000,
    );
    expect(mostUnacked).toBeLessThanOrEqual(2);
    expect(records).toBeGreaterThan(20);
    expect(replies[1]).toMatchObject({ result: { kind: "accepted" } });
    client.end();
  });

  it("carries the CLI's MCP server to the host over the bridge, answers a call left hanging when the host goes, and speaks again when it is back", async () => {
    const one = await daemon({ mcpHoldMs: 0 });
    const host = await Client.open(one.paths.socket);
    const started = await host.ask<{ sessionId: string }>(
      "session.start",
      {
        ...sessionStart(one, "task-mcp", {
          YUKI_SCRIPT_TOOL: "call",
          YUKI_SCRIPT_TICK_MS: "100",
          YUKI_SCRIPT_COUNT: "10",
        }),
        mcp: [{ name: "yuki", bridgeId: "bridge-1" }],
      },
      30_000,
    );
    const sessionId = started.sessionId;
    // The host answers everything but a tool call, which it leaves hanging.
    const slow = answerMcp(host, "bridge-1", new Set(["tools/call"]));
    await host.ask("session.control", {
      sessionId,
      op: "prompt",
      args: { input: "use the tool" },
    });
    await until(
      () =>
        host.notes.some(
          (note) =>
            note.method === "mcp.write" &&
            String(note.params.data).includes('"tools/call"'),
        ),
      "the tool call to reach the host",
      20_000,
    );
    const bridged = await host.ask<{
      bridges: {
        bridgeId: string;
        name: string;
        connected: boolean;
        shim: boolean;
        pending: number;
      }[];
    }>("daemon.status");
    expect(bridged.bridges).toEqual([
      expect.objectContaining({
        bridgeId: "bridge-1",
        name: "yuki",
        connected: true,
        shim: true,
        pending: 1,
      }),
    ]);
    // The host is lost with the call unanswered: the shim stays (the CLI's turn may outlive the connection), and the call gets its error.
    host.drop();
    await host.closed;
    const back = await Client.open(one.paths.socket);
    await until(
      async () => {
        const status = await back.ask<{
          bridges: { connected: boolean; shim: boolean; pending: number }[];
        }>("daemon.status");
        return (
          status.bridges[0]?.connected === false &&
          status.bridges[0]?.shim === true &&
          status.bridges[0]?.pending === 0
        );
      },
      "the bridge to be the shim's alone",
      10_000,
    );
    const quick = answerMcp(back, "bridge-1");
    await back.ask("session.attach", { sessionId, afterSeq: -1 });
    await until(
      () =>
        eventsOf(back, sessionId).some(
          (event) => event.kind === "tool_call_ended",
        ),
      "the call to be answered with its error",
      20_000,
    );
    const ended = eventsOf(back, sessionId).filter(
      (event) => event.kind === "tool_call_ended",
    );
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ result: "failed" });
    expect(JSON.stringify(ended[0])).toContain(
      "the Yuki host disconnected before answering",
    );
    expect(
      eventsOf(back, sessionId).find(
        (event) => event.kind === "tool_call_started",
      ),
    ).toMatchObject({ tool: "mcp__yuki__finish_task" });
    // With the host back, the bridge speaks over the new connection.
    const taken = await back.ask<{
      bridges: { connected: boolean; shim: boolean }[];
    }>("daemon.status");
    expect(taken.bridges[0]).toMatchObject({ connected: true, shim: true });
    await until(
      () =>
        eventsOf(back, sessionId).some((event) => event.kind === "turn_ended"),
      "the first turn to end",
      10_000,
    );
    await back.ask("session.control", {
      sessionId,
      op: "prompt",
      args: { input: "use it again" },
    });
    await until(
      () =>
        eventsOf(back, sessionId).filter(
          (event) => event.kind === "tool_call_ended",
        ).length >= 2,
      "the second call to go through",
      20_000,
    );
    expect(
      eventsOf(back, sessionId)
        .filter((event) => event.kind === "tool_call_ended")
        .at(-1),
    ).toMatchObject({ result: "ok" });
    expect(quick.calls).toEqual([
      {
        name: "finish_task",
        arguments: expect.objectContaining({ summary: "use it again" }),
      },
    ]);
    // The session's end takes the server with it: the host is told the bridge closed.
    await back.ask("session.control", { sessionId, op: "dispose" });
    await until(
      () =>
        back.notes.some(
          (note) =>
            note.method === "mcp.close" && note.params.bridgeId === "bridge-1",
        ),
      "the bridge's close",
      20_000,
    );
    expect(
      (await back.ask<{ bridges: unknown[] }>("daemon.status")).bridges,
    ).toEqual([]);
    slow.stop();
    quick.stop();
    back.end();
  });

  it("knows a session's bridges before its CLI is up: the CLI's MCP server asks for its bridge while the session is still being opened, and is not turned away", async () => {
    const one = await daemon();
    const host = await Client.open(one.paths.socket);
    const shim = await Client.open(one.paths.socket);
    // The open takes a moment (the scripted CLI is waited for to say it is ready): the server
    // asks right after it began, as one does whose CLI starts its servers first.
    const starting = host.ask<{ sessionId: string }>(
      "session.start",
      manualBridgeSession(one, "task-early-bridge", "bridge-early"),
      30_000,
    );
    shim.socket.write(
      encodeJson(
        {
          jsonrpc: "2.0",
          method: "mcp.open",
          params: { bridgeId: "bridge-early" },
        },
        1,
        0,
      ),
    );
    const { sessionId } = await starting;
    // Joined to its bridge: what the server writes reaches the host, and nothing turns it away.
    const line = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    shim.socket.write(
      encodeJson(
        {
          jsonrpc: "2.0",
          method: "mcp.write",
          params: { bridgeId: "bridge-early", data: line },
        },
        2,
        0,
      ),
    );
    await until(
      () =>
        host.notes.some(
          (note) =>
            note.method === "mcp.write" &&
            note.params.bridgeId === "bridge-early" &&
            note.params.data === line,
        ),
      "the server's line to reach the host",
      10_000,
    );
    expect(shim.notes.filter((note) => note.method === "mcp.write")).toEqual(
      [],
    );
    await until(
      () =>
        /\[mcp\] shim connected \{"bridgeId":"bridge-early"/u.test(one.log()),
      "the daemon log to record shim connection",
    );
    expect(one.log()).not.toContain("shim asked for an unknown bridge");
    const status = await host.ask<{
      bridges: { bridgeId: string; connected: boolean; shim: boolean }[];
    }>("daemon.status");
    expect(status.bridges).toEqual([
      expect.objectContaining({
        bridgeId: "bridge-early",
        connected: true,
        shim: true,
      }),
    ]);
    await host.ask("session.control", { sessionId, op: "dispose" });
    shim.end();
    host.end();
  });

  it("keeps a session's bridge across the CLI's MCP servers: the one it starts after a server ended asks for the same bridge and is served on it, and only the session's end closes it", async () => {
    const one = await daemon();
    const host = await Client.open(one.paths.socket);
    const { sessionId } = await host.ask<{ sessionId: string }>(
      "session.start",
      manualBridgeSession(one, "task-bridge-again", "bridge-again"),
      30_000,
    );
    // Check the actual configuration received by the child before opening the probe.
    // Otherwise a delayed automatic initialize could take over any of the three connections.
    await expect
      .poll(() => host.records.map(({ record }) => record.body), {
        timeout: 10_000,
      })
      .toContainEqual(
        expect.objectContaining({
          type: "scripted/mcp-config",
          native: { n: "mcp-config", servers: [] },
        }),
      );
    /** How many of the CLI's MCP servers have been joined to the bridge. */
    const joined = (): number =>
      one.log().split('[mcp] shim connected {"bridgeId":"bridge-again"')
        .length - 1;
    /** A server the CLI starts: it asks for its bridge, as `mcp --bridge` does. */
    const starts = async (): Promise<Client> => {
      const shim = await Client.open(one.paths.socket);
      shim.socket.write(
        encodeJson(
          {
            jsonrpc: "2.0",
            method: "mcp.open",
            params: { bridgeId: "bridge-again" },
          },
          1,
          0,
        ),
      );
      return shim;
    };
    const writes = (shim: Client, id: number, line: unknown): void => {
      shim.socket.write(
        encodeJson(
          {
            jsonrpc: "2.0",
            method: "mcp.write",
            params: { bridgeId: "bridge-again", data: JSON.stringify(line) },
          },
          id,
          0,
        ),
      );
    };
    const answered = answerMcp(host, "bridge-again");
    host.socket.once("close", answered.stop);
    const bridges = async (): Promise<
      { bridgeId: string; connected: boolean; shim: boolean }[]
    > =>
      (
        await host.ask<{
          bridges: { bridgeId: string; connected: boolean; shim: boolean }[];
        }>("daemon.status")
      ).bridges;
    const toldItWent = async (count: number): Promise<void> => {
      await until(
        () =>
          host.notes.filter((note) => note.method === "mcp.close").length ===
          count,
        `the host to be told ${count} of the CLI's servers went`,
      );
    };
    // What a CLI starts first: a probe, which it ends as a CLI ends one (stdin's end).
    const probe = await starts();
    await until(() => joined() === 1, "the probe to be joined to its bridge");
    probe.socket.write(
      encodeJson(
        {
          jsonrpc: "2.0",
          method: "mcp.close",
          params: {
            bridgeId: "bridge-again",
            reason: "stdin ended: the CLI closed the MCP server",
          },
        },
        2,
        0,
      ),
    );
    await toldItWent(1);
    // The bridge is the session's still: nothing was left of the probe's, and it is served.
    expect(await bridges()).toEqual([
      expect.objectContaining({
        bridgeId: "bridge-again",
        connected: true,
        shim: false,
      }),
    ]);
    // The server the turn speaks to: the same bridge, and a call goes through it to the host.
    const turn = await starts();
    await until(
      () => joined() === 2,
      "the turn's server to be joined to the bridge",
    );
    writes(turn, 2, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "finish_task", arguments: { summary: "done" } },
    });
    await until(
      () => answered.calls.length === 1,
      "the turn's call to reach the host",
    );
    await until(
      () => turn.notes.some((note) => note.method === "mcp.write"),
      "the host's answer to come back to it",
    );
    // A server whose process goes without a word takes no bridge with it either.
    turn.drop();
    await toldItWent(2);
    expect(await bridges()).toEqual([
      expect.objectContaining({
        bridgeId: "bridge-again",
        connected: true,
        shim: false,
      }),
    ]);
    // And the one after it is served just the same.
    const again = await starts();
    await until(
      () => joined() === 3,
      "the third server to be joined to the bridge",
    );
    writes(again, 2, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "finish_task", arguments: { summary: "again" } },
    });
    await until(
      () => answered.calls.length === 2,
      "the third server's call to reach the host",
    );
    expect(one.log()).not.toContain("shim asked for an unknown bridge");
    await host.ask("session.control", { sessionId, op: "dispose" });
    expect(await bridges()).toEqual([]);
    probe.end();
    again.end();
    host.end();
  });

  it("protects background work after the parent reply and rechecks before replacing the daemon", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-bg-tasks-"));
    dirs.push(dir);
    const plugin = writeBackgroundTasksPlugin(dir);
    const one = await daemon({
      scripted: false,
      extraArgs: ["--with-runtimes", plugin],
    });
    const host = await Client.open(one.paths.socket);
    const { installation } = await host.ask("runtime.inventory", {
      runtimeId: "bg-tasks",
    });
    const { sessionId } = await host.ask<{ sessionId: string }>(
      "session.start",
      {
        hostId: "with-children",
        runtimeId: "bg-tasks",
        installation,
        options: { cwd: dir },
      },
    );
    const turn = async (input: string, count: number) => {
      await host.ask("session.control", {
        sessionId,
        op: "prompt",
        args: { input },
      });
      await until(
        () =>
          eventsOf(host, sessionId).filter((e) => e.kind === "turn_ended")
            .length === count,
        "parent turn to end",
      );
    };
    await turn("start background work", 1);
    expect(
      eventsOf(host, sessionId).filter((e) => e.kind === "task_started"),
    ).toHaveLength(2);
    expect(await host.ask("daemon.status")).toMatchObject({
      sessions: [{ sessionId, running: true }],
    });
    expect((await host.refuse("daemon.stop", { ifIdle: true })).code).toBe(
      ErrorCode.busy,
    );
    await turn("finish background work", 2);
    expect(await host.ask("daemon.status")).toMatchObject({
      sessions: [{ sessionId, running: false }],
    });
    expect(await host.ask("daemon.stop", { ifIdle: true })).toMatchObject({
      stopping: true,
    });
    host.drop();
  });

  it.each(["scripted", "claude"])(
    "refuses invalid CLI startup and carries finish_task over the %s MCP bridge",
    async (runtimeId) => {
      const dir = mkdtempSync(join(tmpdir(), "yuki-fake-claude-"));
      dirs.push(dir);
      const bin = join(dir, "claude");
      writeFileSync(bin, "#!/bin/sh\necho '2.1.332 (Claude Code)'\n", {
        mode: 0o755,
      });
      writeFileSync(
        join(dir, ".yuki-script-cli.json"),
        `{"TICK_MS":50,"COUNT":3}`,
      );
      const one = await daemon({
        env: { PATH: `${dir}:${process.env.PATH ?? ""}` },
      });
      const host = await Client.open(one.paths.socket);
      // A version-only executable must fail before the daemon publishes a session.
      const inventory = await host.ask<{
        id: string;
        installation: Record<string, unknown>;
      }>("runtime.inventory", { runtimeId: "claude" });
      expect(inventory.id).toBe("claude");
      expect(inventory.installation).toMatchObject({
        kind: "available",
        via: "executable",
        command: bin,
      });
      await expect(
        host.ask("session.start", {
          hostId: "invalid-claude",
          runtimeId: "claude",
          installation: inventory.installation,
          options: { cwd: dir },
        }),
      ).rejects.toThrow(/JSON|initialization/u);

      const claude = runtimeId === "claude";
      writeFileSync(
        bin,
        `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dirname, "fixtures", "fake-claude.mjs")}" "$@"\n`,
        { mode: 0o755 },
      );
      // Claude initializes its tools before session.start can return.
      const answered = answerMcp(host, "bridge-1");
      const started = await host.ask<{ sessionId: string }>(
        "session.start",
        {
          hostId: "task-cli-mcp",
          runtimeId,
          installation: claude
            ? inventory.installation
            : {
                kind: "available",
                via: "executable",
                command: process.execPath,
              },
          options: { cwd: dir },
          mcp: [{ name: "yuki", bridgeId: "bridge-1" }],
        },
        60_000,
      );
      const sessionId = started.sessionId;
      const events = () => eventsOf(host, sessionId);
      // A task's brief, which tells of finish_task: the pieces of the knobs' count, the tool called
      // by name with a summary, what the host answered said after it, and the turn completed.
      await host.ask("session.control", {
        sessionId,
        op: "prompt",
        args: { input: "call finish_task when the work is done" },
      });
      await until(
        () => events().some((event) => event.kind === "turn_ended"),
        "the first turn to end",
        60_000,
      );
      expect(
        events()
          .filter((event) => event.kind === "text_delta")
          .map((event) => event.text),
      ).toEqual([
        "call finish_task when piece 1/3 ",
        "call finish_task when piece 2/3 ",
        "call finish_task when piece 3/3 ",
        ...(claude ? ["The tool said: finished"] : []),
      ]);
      expect(
        events().filter((event) => event.kind.startsWith("tool_call")),
      ).toEqual([
        expect.objectContaining({
          kind: "tool_call_started",
          tool: "mcp__yuki__finish_task",
          input: JSON.stringify({
            summary: claude
              ? "Done, from the scripted claude: call finish_task when the work is done"
              : "call finish_task when the work is done",
          }),
        }),
        expect.objectContaining({
          kind: "tool_call_ended",
          content: [{ type: "text", text: "finished" }],
          result: "ok",
        }),
      ]);
      expect(answered.calls).toEqual([
        {
          name: "finish_task",
          arguments: {
            summary: `Done, from the scripted ${claude ? "claude" : "CLI"}: call finish_task when the work is done`,
          },
        },
      ]);
      expect(
        events().find((event) => event.kind === "turn_ended"),
      ).toMatchObject({
        outcome: { kind: "completed" },
      });
      // A turn of a conversation, with no brief and the knobs saying no call: pieces, and none.
      await host.ask("session.control", {
        sessionId,
        op: "prompt",
        args: { input: "Say something from over there." },
      });
      await until(
        () =>
          events().filter((event) => event.kind === "turn_ended").length >= 2,
        "the second turn to end",
        60_000,
      );
      expect(
        events()
          .filter((event) => event.kind === "text_delta")
          .map((event) => event.text)
          .slice(claude ? 4 : 3),
      ).toEqual([
        "Say something from piece 1/3 ",
        "Say something from piece 2/3 ",
        "Say something from piece 3/3 ",
      ]);
      expect(
        events().filter((event) => event.kind.startsWith("tool_call")),
      ).toHaveLength(2);
      // The session's end takes the server with it: the host is told the bridge closed.
      await host.ask("session.control", { sessionId, op: "dispose" });
      await until(
        () =>
          host.notes.some(
            (note) =>
              note.method === "mcp.close" &&
              note.params.bridgeId === "bridge-1",
          ),
        "the bridge's close",
        20_000,
      );
      answered.stop();
      host.end();
    },
  );

  it("exits when nothing is left for it, but not while a session is live with nobody connected", async () => {
    const one = await daemon({ idleMs: 700 });
    const client = await Client.open(one.paths.socket);
    const started = await client.ask<{ sessionId: string }>("session.start", {
      ...sessionStart(one, "task-3", {
        YUKI_SCRIPT_TICK_MS: "60",
        YUKI_SCRIPT_COUNT: "60",
      }),
    });
    await client.ask("session.control", {
      sessionId: started.sessionId,
      op: "prompt",
      args: { input: "a long turn" },
    });
    client.drop();
    await client.closed;
    // Past the idle time, with the session live and no host: still here.
    await new Promise((resolve) => {
      setTimeout(resolve, 1500);
    });
    expect(one.child.exitCode).toBeNull();
    const back = await Client.open(one.paths.socket);
    await back.ask("session.attach", {
      sessionId: started.sessionId,
      afterSeq: -1,
    });
    await until(
      () =>
        eventsOf(back, started.sessionId).some(
          (event) => event.kind === "turn_ended",
        ),
      "the turn to end",
    );
    // The turn over and the host gone, the session is still a session: not idle.
    back.drop();
    await back.closed;
    await new Promise((resolve) => {
      setTimeout(resolve, 1500);
    });
    expect(one.child.exitCode).toBeNull();
    // Ended, and nobody connected: idle from then, and out.
    const last = await Client.open(one.paths.socket);
    await last.ask("session.control", {
      sessionId: started.sessionId,
      op: "dispose",
    });
    last.drop();
    await last.closed;
    const gone = await Promise.race([
      one.exited,
      new Promise<null>((resolve) => {
        setTimeout(() => {
          resolve(null);
        }, 8000);
      }),
    ]);
    expect(gone?.code).toBe(0);
    expect(one.log()).toContain('"why":"idle"');
    expect(existsSync(one.paths.socket)).toBe(false);
    expect(existsSync(one.paths.pidFile)).toBe(false);
    expect(lstatSync(join(one.paths.root, "run")).isDirectory()).toBe(true);
  });

  it("lets a session go that is only open with no host connected for long, and keeps one with a turn under way until the turn ends", async () => {
    const one = await daemon({ idleMs: 700, unattendedMs: 1500 });
    const client = await Client.open(one.paths.socket);
    // A turn that outlasts the time, in one; the other only opened.
    const running = await client.ask<{ sessionId: string }>(
      "session.start",
      sessionStart(one, "task-7", {
        YUKI_SCRIPT_TICK_MS: "40",
        YUKI_SCRIPT_COUNT: "250",
      }),
    );
    await client.ask("session.control", {
      sessionId: running.sessionId,
      op: "prompt",
      args: { input: "a turn that outlasts the time" },
    });
    const idle = await client.ask<{ sessionId: string }>(
      "session.start",
      sessionStart(one, "task-8"),
    );
    await until(
      () =>
        readyIn(client, idle.sessionId) !== undefined &&
        readyIn(client, running.sessionId) !== undefined,
      "both CLIs",
    );
    const idleCli = expectPresent(readyIn(client, idle.sessionId)).pid;
    const runningCli = expectPresent(readyIn(client, running.sessionId)).pid;
    // Said of itself, as a host that comes to put another build in its place asks.
    const status = await client.ask<{
      unattendedMs: number;
      sessions: { sessionId: string; live: boolean; running: boolean }[];
    }>("daemon.status");
    expect(status.unattendedMs).toBe(1500);
    expect(
      Object.fromEntries(
        status.sessions.map((each) => [
          each.sessionId,
          [each.live, each.running],
        ]),
      ),
    ).toEqual({
      [idle.sessionId]: [true, false],
      [running.sessionId]: [true, true],
    });
    // The host goes and does not come back: as after a disconnect, or with the host stopped.
    client.drop();
    await client.closed;
    await until(
      () => saidOf(one, idle.sessionId, "let go").length > 0,
      "the session only open to be let go",
      10_000,
    );
    // The OS can reap the CLI before the daemon processes exit and logs the close.
    await until(
      () =>
        !living(idleCli) && saidOf(one, idle.sessionId, "closed").length > 0,
      "its CLI to be gone and its session logged closed",
      10_000,
    );
    expect(saidOf(one, idle.sessionId, "closed")).toEqual([
      expect.stringContaining(
        "let go: nothing under way with no host connected",
      ),
    ]);
    // The one with a turn under way is not touched: its CLI is there, and the turn goes on.
    expect(saidOf(one, running.sessionId, "let go")).toEqual([]);
    expect(living(runningCli)).toBe(true);
    expect(one.child.exitCode).toBeNull();
    // The turn ends, and still nobody comes: let go then, the time counted from the turn's end.
    await until(
      () => saidOf(one, running.sessionId, "let go").length > 0,
      "the session whose turn ended to be let go",
      40_000,
    );
    await until(() => !living(runningCli), "its CLI to be gone", 10_000);
    // No session is alive and no host connected, and the daemon does not leave: the turn it
    // finished was read by nobody, and is kept for the host that comes back.
    await new Promise((resolve) => {
      setTimeout(resolve, 1500);
    });
    expect(one.child.exitCode).toBeNull();
    // The host comes back and reads it from where it stood: the whole turn is there, and the
    // session is over, as the daemon let it go.
    const readTo = client.lastSeq(running.sessionId);
    const back = await Client.open(one.paths.socket);
    const attached = await back.ask<{
      dead: boolean;
      reason: string | null;
      toSeq: number;
    }>("session.attach", {
      sessionId: running.sessionId,
      afterSeq: readTo,
    });
    expect(attached).toMatchObject({
      dead: true,
      reason: "let go: nothing under way with no host connected",
    });
    await until(
      () =>
        eventsOf(back, running.sessionId).some(
          (event) => event.kind === "turn_ended",
        ),
      "the turn's end, read at last",
    );
    // All of it read, and nobody connected: idle from the host's going, and out.
    back.drop();
    await back.closed;
    const gone = await Promise.race([
      one.exited,
      new Promise<null>((resolve) => {
        setTimeout(() => {
          resolve(null);
        }, 8000);
      }),
    ]);
    expect(gone?.code).toBe(0);
    expect(one.log()).toContain('"why":"idle"');
    expect(existsSync(one.paths.pidFile)).toBe(false);
  });

  it("counts the time of a session left open again from when a host that came back goes", async () => {
    const one = await daemon({ idleMs: 60_000, unattendedMs: 1500 });
    const first = await Client.open(one.paths.socket);
    const { sessionId } = await first.ask<{ sessionId: string }>(
      "session.start",
      sessionStart(one, "task-9"),
    );
    await until(
      () => readyIn(first, sessionId) !== undefined,
      "the CLI's ready",
    );
    const cli = expectPresent(readyIn(first, sessionId)).pid;
    first.drop();
    await first.closed;
    // Nearly all of the time with nobody connected; then a host comes, as one does whose
    // connection was made again, and goes at once.
    await new Promise((resolve) => {
      setTimeout(resolve, 1300);
    });
    const back = await Client.open(one.paths.socket);
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
    back.drop();
    await back.closed;
    // Had the count gone on from the first host's going, the session would be let go by now.
    await new Promise((resolve) => {
      setTimeout(resolve, 1400);
    });
    expect(saidOf(one, sessionId, "let go")).toEqual([]);
    expect(living(cli)).toBe(true);
    // It is let go a whole time after the last host went.
    await until(
      () => saidOf(one, sessionId, "let go").length > 0,
      "the session to be let go",
      10_000,
    );
    const quiet = Number(
      saidOf(one, sessionId, "let go")[0]?.match(/"quietForMs":(\d+)/u)?.[1],
    );
    expect(quiet).toBeGreaterThanOrEqual(1500);
    expect(one.child.exitCode).toBeNull();
  });

  it("stops every session and takes only its own files away on SIGTERM", async () => {
    const one = await daemon();
    const client = await Client.open(one.paths.socket);
    const started = await client.ask<{ sessionId: string }>(
      "session.start",
      sessionStart(one, "task-4"),
    );
    await until(() => cliOf(client) !== undefined, "the CLI's ready");
    const cli = expectPresent(cliOf(client));
    expect(living(cli)).toBe(true);
    await client.ask("session.control", {
      sessionId: started.sessionId,
      op: "prompt",
      args: { input: "long" },
    });
    // Somebody else's file beside the daemon's: left alone.
    const other = join(one.paths.root, "run", "agent-2.pid");
    writeFileSync(other, "123 456 not-ours\n");
    await one.stop("SIGTERM");
    expect((await one.exited).code).toBe(0);
    expect(one.log()).toContain('"why":"signal SIGTERM"');
    expect(existsSync(one.paths.socket)).toBe(false);
    expect(existsSync(one.paths.pidFile)).toBe(false);
    expect(readFileSync(other, "utf8")).toBe("123 456 not-ours\n");
    // The CLI, in a session of its own and not of the daemon's process group: gone with its session.
    await until(() => !living(cli), "the CLI to be gone");
  });

  it("captures the login shell's environment once, and gives it to what it starts without the probe's own", async () => {
    // Isolate the user home and shell rc directories so the real login shell does not read
    // the test runner's live dotfiles (e.g. a ~/.zshrc that exports SSH_CLIENT under
    // YUKI_SHELL_PROBE or triggers zsh-newuser-install when no rc file exists).
    const home = mkdtempSync(join(tmpdir(), "yuki-login-home-"));
    dirs.push(home);
    mkdirSync(join(home, ".config", "fish"), { recursive: true });
    for (const rc of [
      ".zshenv",
      ".zprofile",
      ".zshrc",
      ".bash_profile",
      ".bashrc",
      ".profile",
      ".cshrc",
      ".login",
      join(".config", "fish", "config.fish"),
    ]) {
      writeFileSync(join(home, rc), "");
    }
    const one = await daemon({
      loginShell: true,
      env: {
        HOME: home,
        ZDOTDIR: home,
        XDG_CONFIG_HOME: join(home, ".config"),
      },
    });
    const client = await Client.open(one.paths.socket);
    const hello = await client.ask<{
      loginShell: {
        status: string;
        shell: string;
        ms: number;
        pathSegments: number;
      };
    }>("hello");
    expect(["captured", "fallback"]).toContain(hello.loginShell.status);
    expect(hello.loginShell.shell).not.toBe("");
    await client.ask("session.start", sessionStart(one, "task-5"));
    await until(() => cliOf(client) !== undefined, "the CLI's ready");
    const native = expectPresent(readyOf(client));
    // The probe's markers are not the CLI's (the capture's own variables, not the login
    // shell's); what the daemon was started with is; and its PATH is the login shell's.
    expect(native.probe).toEqual([]);
    expect(native.marker).toBe("the daemon's environment");
    expect(native.sshClient).toBeNull();
    expect(native.path0).not.toBe("");
    client.end();
  });

  it("hands a CLI all that the login shell set, names of no list among them, and says of it only the names", async () => {
    // A login shell as a machine's own: what the user's files export is the CLI's there, and no
    // list of names knows which of them sign it in or point it at its model.
    const values = {
      ANTHROPIC_AUTH_TOKEN: "the login shell's token",
      ANTHROPIC_BASE_URL: "https://models.example.invalid/v1",
      OPENAI_API_KEY: "the login shell's key",
      A_NAME_NO_LIST_HAS: "the login shell's own",
    };
    const one = await daemon({
      loginShell: true,
      env: { SHELL: loginShell(values) },
    });
    const client = await Client.open(one.paths.socket);
    const { loginShell: saidOfIt } = await client.ask<{
      loginShell: { status: string; overlayNames: string[] };
    }>("daemon.status");
    expect(saidOfIt).toMatchObject({
      status: "captured",
      overlayNames: expect.arrayContaining(Object.keys(values)),
    });
    await client.ask("session.start", sessionStart(one, "task-5"));
    await until(() => cliOf(client) !== undefined, "the CLI's ready");
    const native = expectPresent(readyOf(client));
    expect(native.login).toEqual({
      ANTHROPIC_AUTH_TOKEN: values.ANTHROPIC_AUTH_TOKEN,
      ANTHROPIC_BASE_URL: values.ANTHROPIC_BASE_URL,
      OPENAI_API_KEY: values.OPENAI_API_KEY,
    });
    expect(native.probe).toEqual([]);
    // The daemon was started as the host starts it, with nothing of the SSH session (the test's
    // own terminal may be one), and the login shell was asked from there.
    expect(native.sshClient).toBeNull();
    // Said by name, in the log and to the host: never a value.
    const said = `${one.log()}${JSON.stringify(saidOfIt)}`;
    for (const name of Object.keys(values)) {
      expect(said).toContain(name);
    }
    for (const value of Object.values(values)) {
      expect(said).not.toContain(value);
    }
    client.end();
  });

  it("injects pnpm_config_verify_deps_before_run=warn for LayerFS sessions without overriding user config", async () => {
    // Strip any pnpm_config_verify_deps_before_run inherited from `pnpm exec vitest`.
    const one = await daemon({
      env: {
        pnpm_config_verify_deps_before_run: undefined,
        PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: undefined,
      },
    });
    const client = await Client.open(one.paths.socket);
    const layerDir = join(one.dir, "layer-worktree");
    mkdirSync(join(layerDir, ".git"), { recursive: true });
    writeFileSync(join(layerDir, ".git", "yuki-layerfs"), "w1234");
    const plainDir = join(one.dir, "plain-worktree");
    mkdirSync(plainDir, { recursive: true });

    // LayerFS workspace without user override -> guarded with warn.
    const guarded = await client.ask<{ sessionId: string }>("session.start", {
      ...sessionStart(one, "task-layer-default"),
      options: { cwd: layerDir },
    });
    await until(
      () => readyIn(client, guarded.sessionId) !== undefined,
      "guarded ready",
    );
    expect(readyIn(client, guarded.sessionId)?.pnpmVerifyDeps).toBe("warn");

    // LayerFS workspace with explicit user override -> preserved untouched.
    const overridden = await client.ask<{ sessionId: string }>(
      "session.start",
      {
        ...sessionStart(one, "task-layer-override"),
        options: {
          cwd: layerDir,
          env: { pnpm_config_verify_deps_before_run: "error" },
        },
      },
    );
    await until(
      () => readyIn(client, overridden.sessionId) !== undefined,
      "overridden ready",
    );
    expect(readyIn(client, overridden.sessionId)?.pnpmVerifyDeps).toBe("error");

    // Non-LayerFS directory -> no guard injected.
    const plain = await client.ask<{ sessionId: string }>("session.start", {
      ...sessionStart(one, "task-plain"),
      options: { cwd: plainDir },
    });
    await until(
      () => readyIn(client, plain.sessionId) !== undefined,
      "plain ready",
    );
    expect(readyIn(client, plain.sessionId)?.pnpmVerifyDeps).toBeNull();
    client.end();
  });

  it.each([false, true])(
    "replays offline notifications before requests exactly once (explicit claim %s)",
    async (explicitClaim) => {
      const one = await daemon({ mcpHoldMs: 30_000 });
      const host = await Client.open(one.paths.socket);
      const shim = await Client.open(one.paths.socket);
      const back = await Client.open(one.paths.socket);
      const bridgeId = "replay";
      const { sessionId } = await host.ask<{ sessionId: string }>(
        "session.start",
        manualBridgeSession(one, "replay-task", bridgeId),
      );
      let seq = 0;
      function send(
        client: Client,
        method: string,
        params: Record<string, unknown>,
      ): void {
        client.socket.write(
          encodeJson(
            { jsonrpc: "2.0", method, params },
            ++seq,
            client.records.length,
          ),
        );
      }
      const writes = (client: Client) =>
        client.notes
          .filter((note) => note.method === "mcp.write")
          .map((note) => note.params.data);
      const request = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      });
      const offline = JSON.stringify({
        jsonrpc: "2.0",
        id: "two",
        method: "ping",
      });
      const note = JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      });
      try {
        send(shim, "mcp.open", { bridgeId });
        send(shim, "mcp.write", { bridgeId, data: request });
        await until(() => writes(host).includes(request), "initial request");
        host.drop();
        await until(
          () => shim.notes.some((n) => n.method === "mcp.hostLost"),
          "host disconnect",
        );
        send(shim, "mcp.write", { bridgeId, data: offline });
        send(shim, "mcp.write", { bridgeId, data: note });
        // Read on the same socket to ensure the daemon has queued both lines.
        expect(await shim.ask("daemon.status")).toMatchObject({
          bridges: [{ bridgeId, held: 2, pending: 0 }],
        });
        await back.ask("session.attach", {
          sessionId,
          afterSeq: -1,
          ...(explicitClaim ? { claimBridges: true } : {}),
        });
        if (explicitClaim) {
          expect(await back.ask("daemon.status")).toMatchObject({
            bridges: [{ bridgeId, held: 2, pending: 0 }],
          });
          expect(writes(back)).toEqual([]);
          send(back, "mcp.claim", { sessionId });
        }
        expect(await back.ask("daemon.status")).toMatchObject({
          bridges: [{ bridgeId, held: 0, pending: 2 }],
        });
        send(back, "mcp.claim", { sessionId });
        await back.ask("ping");
        expect(writes(back)).toEqual([note, request, offline]);
      } finally {
        await back.ask("session.control", { sessionId, op: "dispose" });
        shim.end();
        host.end();
        back.end();
      }
    },
  );

  it("transfers MCP bridge ownership cleanly on host mcp.write so closing the previous host never clobbers the new owner (V-48)", async () => {
    const one = await daemon();
    const host1 = await Client.open(one.paths.socket);
    const host2 = await Client.open(one.paths.socket);
    const shim = await Client.open(one.paths.socket);
    try {
      const started = await host1.ask<{ sessionId: string }>(
        "session.start",
        manualBridgeSession(one, "task-bridge-handoff", "bridge-handoff"),
      );
      expect(started.sessionId).toBeTruthy();

      shim.socket.write(
        encodeJson(
          {
            jsonrpc: "2.0",
            method: "mcp.open",
            params: { bridgeId: "bridge-handoff" },
          },
          1,
          0,
        ),
      );
      const req1 = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      });
      shim.socket.write(
        encodeJson(
          {
            jsonrpc: "2.0",
            method: "mcp.write",
            params: { bridgeId: "bridge-handoff", data: req1 },
          },
          2,
          0,
        ),
      );
      await until(
        () =>
          host1.notes.some(
            (n) =>
              n.method === "mcp.write" &&
              n.params.bridgeId === "bridge-handoff",
          ),
        "host1 receives first shim request",
        10_000,
      );

      // host2 takes over by writing an MCP reply directly via mcp.write.
      const reply1 = JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} });
      host2.socket.write(
        encodeJson(
          {
            jsonrpc: "2.0",
            method: "mcp.write",
            params: { bridgeId: "bridge-handoff", data: reply1 },
          },
          1,
          0,
        ),
      );
      await until(
        () =>
          shim.notes.some(
            (n) =>
              n.method === "mcp.write" &&
              n.params.bridgeId === "bridge-handoff" &&
              n.params.data === reply1,
          ),
        "shim receives host2 reply",
        10_000,
      );

      // Closing the previous host (host1) must NOT clear host2's ownership or emit mcp.hostLost.
      host1.end();
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });

      const req2 = JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      });
      shim.socket.write(
        encodeJson(
          {
            jsonrpc: "2.0",
            method: "mcp.write",
            params: { bridgeId: "bridge-handoff", data: req2 },
          },
          3,
          0,
        ),
      );
      await until(
        () =>
          host2.notes.some(
            (n) =>
              n.method === "mcp.write" &&
              n.params.bridgeId === "bridge-handoff" &&
              n.params.data === req2,
          ),
        "host2 receives second shim request after host1 closed",
        10_000,
      );
      expect(shim.notes.some((n) => n.method === "mcp.hostLost")).toBe(false);
      await host2.ask("session.control", {
        sessionId: started.sessionId,
        op: "dispose",
      });
      expect(
        (await host2.ask<{ bridges: unknown[] }>("daemon.status")).bridges,
      ).toEqual([]);
    } finally {
      shim.end();
      host1.end();
      host2.end();
    }
  }, 30_000);

  it("drains ready deferred RPC replies in pump() even when ackWindow is full across multiple attached sessions (V-49)", async () => {
    const one = await daemon({ ackWindow: 1 });
    const owner = await Client.open(one.paths.socket);
    const reader = await Client.open(one.paths.socket);
    const ackOwner = () =>
      owner.socket.write(
        encodeFrame(FrameType.KeepAlive, 1, owner.records.length, ""),
      );
    owner.socket.on("data", ackOwner);
    try {
      const first = await owner.ask<{ sessionId: string }>(
        "session.start",
        sessionStart(one, "pump-deferred-a"),
      );
      const second = await owner.ask<{ sessionId: string }>(
        "session.start",
        sessionStart(one, "pump-deferred-b"),
      );
      await until(
        () =>
          owner.lastSeq(first.sessionId) >= 1 &&
          owner.lastSeq(second.sessionId) >= 1,
        "records on both sessions",
      );

      // Attach session B first at its tip (0 records replayed) so reader.attached has 2 entries.
      const lastSeqB = owner.lastSeq(second.sessionId);
      await reader.ask("session.attach", {
        sessionId: second.sessionId,
        afterSeq: lastSeqB,
      });

      // Now attach session A needing 1 record (filling ackWindow=1). When pump() iterates
      // [sessionB, sessionA] or [sessionA, sessionB], hitting ackWindow full on the other session
      // must break (not return) so session A's ready deferred attach reply still drains.
      const lastSeqA = owner.lastSeq(first.sessionId);
      // Put sessionA before sessionB in attached by detaching/re-ordering via a fresh reader2
      // that attaches A at tip, B at tip, then re-attaches A from lastSeqA - 1.
      const reader2 = await Client.open(one.paths.socket);
      try {
        await reader2.ask("session.attach", {
          sessionId: first.sessionId,
          afterSeq: lastSeqA,
        });
        await reader2.ask("session.attach", {
          sessionId: second.sessionId,
          afterSeq: lastSeqB,
        });
        // Re-attaching session A (first entry in reader2.attached) sends 1 record (filling ackWindow=1);
        // the loop then visits session B (second entry), sees ackWindow full, and must break to drain A's reply!
        const reply = await reader2.ask<{ replayed: number; toSeq: number }>(
          "session.attach",
          { sessionId: first.sessionId, afterSeq: lastSeqA - 1 },
          3000,
        );
        expect(reply).toMatchObject({ replayed: 1, toSeq: lastSeqA });
      } finally {
        reader2.end();
      }
    } finally {
      reader.end();
      owner.end();
    }
  }, 30_000);

  it("reports restricted, runtimeId, and cwd in already_exists for a live Leader session", async () => {
    const one = await daemon({ idleMs: 60_000 });
    const first = await Client.open(one.paths.socket);
    const second = await Client.open(one.paths.socket);
    try {
      const started = await first.ask<{ sessionId: string }>(
        "session.start",
        sessionStart(one, "leader-1", { YUKI_LEADER: "1" }),
      );
      const dup = await second.refuse(
        "session.start",
        sessionStart(one, "leader-1", { YUKI_LEADER: "1" }),
      );
      expect(dup.code).toBe(ErrorCode.already_exists);
      expect(dup.data).toEqual({
        sessionId: started.sessionId,
        restricted: true,
        runtimeId: "scripted",
        cwd: one.dir,
      });
    } finally {
      second.end();
      first.end();
    }
  }, 30_000);
});

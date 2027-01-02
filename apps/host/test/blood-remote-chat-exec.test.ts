/**
 * P0 Real-Machine Regression Suite: Remote Devbox/SSH Chat, Task, and Schedule Execution.
 *
 * Proves end-to-end over real `@yuki/client-transport` Wire + compiled `yuki-server host`
 * + mock SSH harness + real compiled `yuki-server remote-daemon` + `mock-acp-agent.mjs`:
 * 1. Remote Devbox/SSH chat (`conversations.send`) pushes working reply -> streams live deltas
 *    -> commits assistant reply & usage -> supports follow-up Turn 2 (`session.commitAck`),
 *    `conversations.stop`, `conversations.answerAsk` (tool approval), and PM 208 reconnect
 *    across local Host restart without EVER throwing `chat owner unavailable on this host`.
 * 2. Remote task (`tasks.create` + `tasks.rerun`) executes on the remote SSH daemon and settles.
 * 3. Remote schedule (`schedules.create` + `schedules.runNow` + `pause`/`resume`/`delete`)
 *    passes ADR-0013 live verification and executes on the remote SSH daemon.
 * 4. Offline / disconnected SSH host fails closed cleanly (`machine_offline`) across chat,
 *    task, and schedule with ZERO fallback to the local primary machine!
 *
 * Uses isolated temporary directories only. NEVER touches `~/.yuki` or `~/.ssh`.
 */
import { Wire, initialWireState, type WireState } from "@yuki/client-transport";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { openDatabase } from "./host-database";
import {
  launchStandaloneBloodHost,
  type StandaloneBloodHostHandle,
} from "../src/blood-host-launcher";

const repoRoot = new URL("../../..", import.meta.url).pathname.replace(
  /\/$/u,
  "",
);
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  `${repoRoot}/native/server/dist/yuki-server`;
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const localSqlite350 = "/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0";
const tempBaseDir = process.env.TMPDIR ?? "/tmp";
const mockAcpPath = new URL("fixtures/mock-acp-agent.mjs", import.meta.url)
  .pathname;

function resolveTestSqliteLib(): string | undefined {
  const fromEnv = process.env.YUKI_SQLITE_LIB?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv;
  }
  return existsSync(localSqlite350) ? localSqlite350 : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  return isRecord(parsed) ? parsed : {};
}

function strOf(obj: unknown, key: string): string {
  if (!isRecord(obj)) {
    return "";
  }
  const val = obj[key];
  return typeof val === "string" ? val : "";
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function decodeWsPayload(data: unknown): string | undefined {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(
      data.filter((part): part is Buffer => Buffer.isBuffer(part)),
    ).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  return undefined;
}

interface LiveWireClient {
  readonly wire: Wire;
  readonly greeted: Promise<void>;
  state(): WireState;
  close(): void;
}

function connectRealWire(url: string): LiveWireClient {
  let state = initialWireState();
  const store = {
    getState: (): WireState => state,
    setState: (
      update: Partial<WireState> | ((current: WireState) => Partial<WireState>),
    ): void => {
      state = {
        ...state,
        ...(typeof update === "function" ? update(state) : update),
      };
    },
  };
  const helloDef = Promise.withResolvers<void>();
  const wire = new Wire({
    store,
    initialRetryMs: 60_000,
    maxRetryMs: 60_000,
    observer: {
      hello: () => {
        helloDef.resolve();
      },
      incompatible: () => {
        helloDef.reject(new Error("wire protocol incompatible"));
      },
      attemptFailed: () => {
        helloDef.reject(new Error("wire connection failed before hello"));
      },
    },
    open: (events) => {
      const ws = new WebSocket(url);
      ws.once("open", () => {
        events.open();
      });
      ws.on("message", (raw: unknown) => {
        const text = decodeWsPayload(raw);
        if (text !== undefined) {
          events.message(text);
        }
      });
      ws.once("close", () => {
        events.close();
      });
      ws.on("error", () => {
        ws.close();
      });
      return {
        send: (text: string): void => {
          ws.send(text);
        },
        close: (): void => {
          ws.close();
        },
      };
    },
  });
  wire.connect();
  return {
    wire,
    greeted: helloDef.promise,
    state: () => state,
    close: () => {
      wire.close();
    },
  };
}

async function wireCall(
  client: LiveWireClient,
  target: string,
  action: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res: unknown = await client.wire.call(target, action, args);
  if (!isRecord(res)) {
    throw new Error(`Expected object from ${target}.${action}`);
  }
  return res;
}

async function waitUntil(
  pred: () => boolean,
  label: string | (() => string),
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) {
      return;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  const msg = typeof label === "function" ? label() : label;
  throw new Error(`Timed out waiting for ${msg}`);
}

/**
 * Installs an isolated mock `ssh` executable that executes remote commands inside
 * `remoteHome` with `YUKI_TEST_REMOTE_EXEC=1`, logging every invocation and supporting
 * `ok` / `auth` fault modes via `controlDir/mode`.
 */
function writeMockSsh(
  binDir: string,
  controlDir: string,
  remoteHome: string,
): void {
  // Real SSH owns a separate process group. macOS has no setsid executable,
  // so let the fixture start its daemon outside the mock ssh process group.
  if (process.platform === "darwin") {
    writeFileSync(
      join(binDir, "setsid"),
      "#!/usr/bin/python3\nimport os, sys\nos.setsid()\nos.execvp(sys.argv[1], sys.argv[1:])\n",
      { mode: 0o700 },
    );
  }
  const script = `#!/bin/sh
set -eu
MODE="ok"
if [ -r "${controlDir}/mode" ]; then
  MODE=$(cat "${controlDir}/mode")
fi
HOST=""
CMD=""
SEEN_DD="0"
for arg in "$@"; do
  if [ "$SEEN_DD" = "1" ]; then
    if [ -z "$HOST" ]; then
      HOST="$arg"
    elif [ -z "$CMD" ]; then
      CMD="$arg"
    else
      CMD="$CMD $arg"
    fi
    continue
  fi
  if [ "$arg" = "--" ]; then
    SEEN_DD="1"
    continue
  fi
done
printf '%s\\t%s\\n' "$HOST" "$CMD" >> "${controlDir}/ssh.log"
if [ "$MODE" = "auth" ]; then
  printf 'Permission denied (publickey).\\n' >&2
  exit 255
fi
export HOME="${remoteHome}"
export SHELL="/bin/sh"
export YUKI_TEST_REMOTE_EXEC="1"
exec /bin/sh -c "$CMD"
`;
  writeFileSync(join(binDir, "ssh"), script, { mode: 0o700 });
}

/**
 * Tiny wrapper around `mock-acp-agent.mjs` that appends `{ remoteExec, cwd, pid }` to
 * `markerLog` on every spawn so we prove ACP ran INSIDE the remote SSH daemon (and NEVER locally!).
 */
function writeRemoteProofAcpWrapper(
  wrapperPath: string,
  markerLog: string,
): void {
  const code = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(markerLog)}, JSON.stringify({
  remoteExec: process.env.YUKI_TEST_REMOTE_EXEC === "1",
  cwd: process.cwd(),
  pid: process.pid,
}) + "\\n");
await import(${JSON.stringify(`file://${mockAcpPath}`)});
`;
  writeFileSync(wrapperPath, code, { mode: 0o700 });
}

const hasBloodBin =
  process.platform !== "win32" &&
  (requireBloodBin || existsSync(bloodServerBin));

describe.skipIf(!hasBloodBin)(
  "P0 Remote Devbox/SSH Chat, Task, Schedule Execution & Offline Fail-Closed",
  () => {
    const tempDirs: string[] = [];
    const hosts: StandaloneBloodHostHandle[] = [];
    const clients: LiveWireClient[] = [];
    const remotePids = new Set<number>();

    function makeTempDir(prefix: string): string {
      const dir = realpathSync(mkdtempSync(join(tempBaseDir, prefix)));
      tempDirs.push(dir);
      return dir;
    }

    afterEach(async () => {
      for (const c of clients.splice(0)) {
        c.close();
      }
      for (const h of hosts.splice(0)) {
        await h.stop().catch(() => {});
      }
      for (const pid of remotePids) {
        if (isPidAlive(pid)) {
          try {
            process.kill(pid, "SIGTERM");
          } catch {
            // already exited
          }
        }
      }
      remotePids.clear();
      for (const dir of tempDirs.splice(0)) {
        rmSync(dir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 50,
        });
      }
    });

    it(
      "runs remote Devbox/SSH chat (stream, Turn 2, stop, approval, PM 208 restart reconnect), remote task, remote schedule, and fails closed offline with zero local fallback",
      async () => runScenario("codex"),
      60_000,
    );
    it(
      "steers a busy remote Claude session twice across the record window",
      async () => runScenario("claude"),
      60_000,
    );
    it(
      "accounts for Antigravity prompt usage independently from context occupancy",
      async () => runScenario("antigravity"),
      60_000,
    );
    it(
      "starts and steers a chat with a custom ACP configured only on the remote daemon",
      async () => runScenario("acp.devbox"),
      60_000,
    );
    it("reads remote local and worktree task workspaces (status, tree, file, diff, diffBatch, search, save) over SSH without workspaceFailed", async () => {
      const homeDir = makeTempDir("yuki-ws-home-");
      const dataDir = makeTempDir("yuki-ws-data-");
      const sshCfgDir = makeTempDir("yuki-ws-sshcfg-");
      const binDir = makeTempDir("yuki-ws-bin-");
      const controlDir = makeTempDir("yuki-ws-ctrl-");
      const remoteHome = makeTempDir("yuki-ws-remhome-");
      const remoteRoot = join(remoteHome, ".yuki-remote");
      const remoteRepo = join(remoteHome, "devbox-git-repo");
      mkdirSync(remoteRoot, { recursive: true });
      mkdirSync(remoteRepo, { recursive: true });
      const git = (args: string[]): void => {
        execFileSync("git", args, {
          cwd: remoteRepo,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Yuki Test",
            GIT_AUTHOR_EMAIL: "test@yuki.local",
            GIT_COMMITTER_NAME: "Yuki Test",
            GIT_COMMITTER_EMAIL: "test@yuki.local",
          },
          stdio: "pipe",
        });
      };
      git(["init", "-b", "main"]);
      writeFileSync(
        join(remoteRepo, "README.md"),
        "hello remote workspace\nline two\n",
        "utf8",
      );
      git(["add", "README.md"]);
      git(["commit", "-m", "initial commit"]);
      // Dirty working tree + untracked file so status/diff/diffBatch/tree/search/save all exercise real changes.
      writeFileSync(
        join(remoteRepo, "README.md"),
        "hello remote workspace\nline modified on devbox\n",
        "utf8",
      );
      writeFileSync(
        join(remoteRepo, "extra.txt"),
        "extra remote note\n",
        "utf8",
      );

      const identityFile = join(remoteRoot, "machine-id");
      writeFileSync(identityFile, "fp-devbox-ws-001\n", "utf8");
      writeFileSync(join(controlDir, "mode"), "ok", "utf8");
      writeMockSsh(binDir, controlDir, remoteHome);

      const markerLog = join(controlDir, "ws-acp-spawns.jsonl");
      const wrapperPath = join(binDir, "ws-acp-wrapper.mjs");
      writeRemoteProofAcpWrapper(wrapperPath, markerLog);

      const sqliteLib = resolveTestSqliteLib();
      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: homeDir,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        YUKI_SSH_CONFIG_DIR: sshCfgDir,
        YUKI_SSH_REMOTE_ROOT: remoteRoot,
        YUKI_SSH_BLOOD_BIN: bloodServerBin,
        YUKI_SSH_IDENTITY_FILE: identityFile,
        ...(sqliteLib !== undefined ? { YUKI_SQLITE_LIB: sqliteLib } : {}),
      };

      const host = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib,
        env: baseEnv,
        acpCmd: process.execPath,
        acpArgs: [wrapperPath, "--unique-session"],
      });
      hosts.push(host);
      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;

      const added = await wireCall(client, "sshHosts", "add", {
        host: "devbox-ws.internal",
        username: "dev",
        label: "DevboxWorkspace",
      });
      const hostObj = isRecord(added.host) ? added.host : {};
      const sshHostId = strOf(hostObj, "id");
      const remoteMachineId = strOf(hostObj, "machineId");
      await wireCall(client, "sshHosts", "connect", { hostId: sshHostId });

      const db = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        await waitUntil(
          () =>
            db
              .prepare("SELECT status FROM ssh_connection WHERE host_id = ?")
              .get(sshHostId)?.status === "connected",
          "workspace ssh host connected",
        );
        const metaRow = db
          .prepare(
            "SELECT remote_meta_json AS value FROM ssh_host_runtime WHERE host_id = ?",
          )
          .get(sshHostId);
        const meta =
          isRecord(metaRow) && typeof metaRow.value === "string"
            ? parseJsonRecord(metaRow.value)
            : {};
        if (typeof meta.daemonPid === "number" && meta.daemonPid > 0) {
          remotePids.add(meta.daemonPid);
        }

        const projRes = await wireCall(client, "projects", "add", {
          name: "DevboxWsProject",
          machineId: remoteMachineId,
          path: remoteRepo,
        });
        const projObj = isRecord(projRes.project) ? projRes.project : {};
        const remoteProjectId = strOf(projObj, "id");
        const remoteDirId =
          Array.isArray(projObj.directories) && isRecord(projObj.directories[0])
            ? strOf(projObj.directories[0], "id")
            : "";
        expect(remoteProjectId).not.toBe("");
        expect(remoteDirId).not.toBe("");

        const nowMs = Date.now();
        const remoteAgentId = "agent-devbox-ws";
        db.prepare(
          `INSERT INTO agent (id, name, instructions, persona, runtime, model, machine_id, created_at, updated_at)
             VALUES (?, 'DevboxWsAgent', '', '', 'codex', 'gpt-5', ?, ?, ?)`,
        ).run(remoteAgentId, remoteMachineId, nowMs, nowMs);

        // 1. Remote project chat (`conversationId` -> local checkout on remote SSH host):
        //    status, tree, file, diff, diffBatch, search (mode: "references"), save.
        const chatRes = await wireCall(
          client,
          "conversations",
          "openProjectChat",
          {
            projectId: remoteProjectId,
            agentId: remoteAgentId,
          },
        );
        const remoteConvId = strOf(chatRes.conversation, "id");
        expect(remoteConvId).not.toBe("");

        const statusRes = await wireCall(client, "taskWorkspace", "status", {
          conversationId: remoteConvId,
          directoryId: remoteDirId,
        });
        expect(statusRes.isGit).toBe(true);
        expect(Array.isArray(statusRes.changes)).toBe(true);
        const changeList = Array.isArray(statusRes.changes)
          ? statusRes.changes
          : [];
        const changePaths = changeList.map((c) => strOf(c, "path"));
        expect(changePaths).toContain("README.md");
        expect(changePaths).toContain("extra.txt");

        const treeRes = await wireCall(client, "taskWorkspace", "tree", {
          conversationId: remoteConvId,
          directoryId: remoteDirId,
        });
        expect(Array.isArray(treeRes.files)).toBe(true);
        expect(treeRes.files).toContain("README.md");
        expect(treeRes.files).toContain("extra.txt");

        const fileRes = await wireCall(client, "taskWorkspace", "file", {
          conversationId: remoteConvId,
          directoryId: remoteDirId,
          path: "README.md",
        });
        expect(fileRes.kind).toBe("text");
        expect(
          Array.isArray(fileRes.lines) &&
            fileRes.lines.includes("line modified on devbox"),
        ).toBe(true);
        const editVersion =
          isRecord(fileRes.edit) && typeof fileRes.edit.version === "string"
            ? fileRes.edit.version
            : "";
        expect(editVersion).not.toBe("");

        const diffRes = await wireCall(client, "taskWorkspace", "diff", {
          conversationId: remoteConvId,
          directoryId: remoteDirId,
          path: "README.md",
        });
        expect(JSON.stringify(diffRes)).toContain("line modified on devbox");

        const diffBatchRes = await wireCall(
          client,
          "taskWorkspace",
          "diffBatch",
          {
            conversationId: remoteConvId,
            directoryId: remoteDirId,
            items: [{ path: "README.md" }, { path: "extra.txt" }],
          },
        );
        expect(isRecord(diffBatchRes.results)).toBe(true);
        expect(JSON.stringify(diffBatchRes.results)).toContain(
          "line modified on devbox",
        );

        const searchRes = await wireCall(client, "taskWorkspace", "search", {
          conversationId: remoteConvId,
          directoryId: remoteDirId,
          query: "devbox",
          mode: "references",
        });
        expect(Array.isArray(searchRes.matches)).toBe(true);
        const searchMatches = Array.isArray(searchRes.matches)
          ? searchRes.matches
          : [];
        expect(
          searchMatches.some((m) => strOf(m, "path") === "README.md"),
        ).toBe(true);

        const saveRes = await wireCall(client, "taskWorkspace", "save", {
          conversationId: remoteConvId,
          directoryId: remoteDirId,
          path: "README.md",
          version: editVersion,
          text: "hello remote workspace\nsaved via taskWorkspace.save\n",
        });
        expect(saveRes.kind).toBe("text");
        expect(readFileSync(join(remoteRepo, "README.md"), "utf8")).toContain(
          "saved via taskWorkspace.save",
        );

        // 2. Worktree-mode remote task: running it materializes remote git worktree via `worktree.create`
        //    and `taskWorkspace.status` / `taskWorkspace.tree` read the materialized worktree cleanly!
        const wtCreate = await wireCall(client, "tasks", "create", {
          projectId: remoteProjectId,
          status: "backlog",
          tasks: [
            {
              projectId: remoteProjectId,
              directoryId: remoteDirId,
              title: "Remote Worktree WS Task",
              description: "remote-worktree-payload",
              assignee: remoteAgentId,
              workspaceMode: "worktree",
            },
          ],
        });
        const wtTaskId =
          Array.isArray(wtCreate.tasks) && isRecord(wtCreate.tasks[0])
            ? strOf(wtCreate.tasks[0], "id")
            : "";
        expect(wtTaskId).not.toBe("");

        await wireCall(client, "tasks", "rerun", { taskId: wtTaskId });
        await waitUntil(() => {
          const r = db
            .prepare(
              "SELECT status, error FROM task_run WHERE task_id=? ORDER BY created_at DESC LIMIT 1",
            )
            .get(wtTaskId);
          if (r?.status === "failed") {
            throw new Error(`Remote worktree task failed: ${String(r.error)}`);
          }
          return r?.status === "completed";
        }, "remote worktree task completes");

        const wtRow = db
          .prepare(
            "SELECT path, branch, base_commit FROM task_workspace WHERE task_id=? AND position=0",
          )
          .get(wtTaskId);
        const wtPath =
          isRecord(wtRow) && typeof wtRow.path === "string" ? wtRow.path : "";
        const wtBranch =
          isRecord(wtRow) && typeof wtRow.branch === "string"
            ? wtRow.branch
            : "";
        const wtBaseCommit =
          isRecord(wtRow) && typeof wtRow.base_commit === "string"
            ? wtRow.base_commit
            : "";
        expect(wtPath).not.toBe("");
        expect(wtPath).not.toBe(remoteRepo);
        expect(existsSync(wtPath)).toBe(true);
        expect(wtBranch.startsWith("yuki/")).toBe(true);
        expect(wtBaseCommit).toMatch(/^[0-9a-f]{40}$/u);

        const wtStatus = await wireCall(client, "taskWorkspace", "status", {
          taskId: wtTaskId,
          directoryId: remoteDirId,
        });
        expect(wtStatus.isGit).toBe(true);
        expect(wtStatus.path).toBe(wtPath);
        expect(wtStatus.branch).toBe(wtBranch);
        expect(Array.isArray(wtStatus.changes)).toBe(true);

        const wtTree = await wireCall(client, "taskWorkspace", "tree", {
          taskId: wtTaskId,
          directoryId: remoteDirId,
        });
        expect(Array.isArray(wtTree.files)).toBe(true);
        expect(wtTree.files).toContain("README.md");
      } finally {
        db.close();
      }
    }, 60_000);
    it("syncs verified local Lody adapter bundle over SSH and runs remote codex chat via remote bundled Node without --acp-cmd override", async () => {
      const homeDir = makeTempDir("yuki-adp-home-");
      const dataDir = makeTempDir("yuki-adp-data-");
      const sshCfgDir = makeTempDir("yuki-adp-sshcfg-");
      const binDir = makeTempDir("yuki-adp-bin-");
      const controlDir = makeTempDir("yuki-adp-ctrl-");
      const remoteHome = makeTempDir("yuki-adp-remhome-");
      const remoteRoot = join(remoteHome, ".yuki-remote");
      const remoteRepo = join(remoteHome, "devbox-repo");
      mkdirSync(remoteRoot, { recursive: true });
      mkdirSync(remoteRepo, { recursive: true });
      writeFileSync(
        join(remoteRepo, "README.md"),
        "# Remote Adapter\n",
        "utf8",
      );
      const identityFile = join(remoteRoot, "machine-id");
      writeFileSync(identityFile, "fp-devbox-adp-001\n", "utf8");
      writeFileSync(join(controlDir, "mode"), "ok", "utf8");
      writeMockSsh(binDir, controlDir, remoteHome);

      // Stage remote managed Node under `<remoteRoot>/runtimes/node-v24.22.3-<plat>-<arch>/bin/node`
      // (mirrors existing devboxes where `~/.yuki-remote/runtimes/node-...` is installed).
      const platArch = `${process.platform}-${process.arch}`;
      const remoteNodeDir = join(
        remoteRoot,
        "runtimes",
        `node-v24.22.3-${platArch}`,
        "bin",
      );
      mkdirSync(remoteNodeDir, { recursive: true });
      writeFileSync(
        join(remoteNodeDir, "node"),
        `#!/bin/sh\nexport YUKI_TEST_BUNDLED_NODE=1\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
        { mode: 0o700 },
      );

      // Stage fake `codex` CLI on remote PATH (NO `acp-extension-codex` anywhere!).
      const fakeCodexPath = join(binDir, "codex");
      // npm exposes the command through a relative link. Keep that name in CODEX_PATH.
      writeFileSync(join(binDir, "codex.js"), "#!/bin/sh\nexit 0\n", {
        mode: 0o700,
      });
      symlinkSync("codex.js", fakeCodexPath);

      // Stage locally verified LodyAI Codex adapter bundle on the Host (`<dataDir>/adapters/codex/`).
      const markerLog = join(controlDir, "bundled-adapter-spawns.jsonl");
      const localAdpDir = join(dataDir, "adapters", "codex");
      mkdirSync(join(localAdpDir, "dist"), { recursive: true });
      const adapterEntrySource = `const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(markerLog)}, JSON.stringify({
  remoteExec: process.env.YUKI_TEST_REMOTE_EXEC === "1",
  bundledNode: process.env.YUKI_TEST_BUNDLED_NODE === "1",
  codexPath: process.env.CODEX_PATH ?? "",
  cwd: process.cwd(),
}) + "\\n");
import(${JSON.stringify(`file://${mockAcpPath}`)});
`;
      writeFileSync(
        join(localAdpDir, "dist", "index.js"),
        adapterEntrySource,
        "utf8",
      );
      const artifactSha = createHash("sha256")
        .update(adapterEntrySource, "utf8")
        .digest("hex");
      const lockSha = createHash("sha256")
        .update("test-codex-lockfile", "utf8")
        .digest("hex");
      writeFileSync(
        join(localAdpDir, "manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          runtime: "codex",
          packageName: "@lodyai/acp-extension-codex",
          version: "1.12.0",
          upstreamCommit: "7ff0aa3f9a15c08204bab4625c16ae0c591300a8",
          lockfileSha256: lockSha,
          entrypoint: "dist/index.js",
          artifactSha256: artifactSha,
          license: "Apache-2.0",
          attribution:
            "LodyAI/acp-extension-codex (Apache-2.0) + LodyAI/acp-extension-core 0.4.0 (MIT)",
          minNodeMajor: 20,
        }),
        "utf8",
      );

      const sqliteLib = resolveTestSqliteLib();
      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: homeDir,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        YUKI_SSH_CONFIG_DIR: sshCfgDir,
        YUKI_SSH_REMOTE_ROOT: remoteRoot,
        YUKI_SSH_BLOOD_BIN: bloodServerBin,
        YUKI_SSH_IDENTITY_FILE: identityFile,
        ...(sqliteLib !== undefined ? { YUKI_SQLITE_LIB: sqliteLib } : {}),
      };

      // IMPORTANT: launch WITHOUT `acpCmd` override to exercise the real production path!
      const host = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib,
        env: baseEnv,
      });
      hosts.push(host);
      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;

      const added = await wireCall(client, "sshHosts", "add", {
        host: "devbox-adp.internal",
        username: "dev",
        label: "DevboxAdapter",
      });
      const hostObj = isRecord(added.host) ? added.host : {};
      const sshHostId = strOf(hostObj, "id");
      const remoteMachineId = strOf(hostObj, "machineId");
      await wireCall(client, "sshHosts", "connect", { hostId: sshHostId });

      const db = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        await waitUntil(
          () =>
            db
              .prepare("SELECT status FROM ssh_connection WHERE host_id = ?")
              .get(sshHostId)?.status === "connected",
          "adapter ssh host connected",
        );
        const metaRow = db
          .prepare(
            "SELECT remote_meta_json AS value FROM ssh_host_runtime WHERE host_id = ?",
          )
          .get(sshHostId);
        const meta =
          isRecord(metaRow) && typeof metaRow.value === "string"
            ? parseJsonRecord(metaRow.value)
            : {};
        if (typeof meta.daemonPid === "number" && meta.daemonPid > 0) {
          remotePids.add(meta.daemonPid);
        }

        const projRes = await wireCall(client, "projects", "add", {
          name: "DevboxAdapterProject",
          machineId: remoteMachineId,
          path: remoteRepo,
        });
        const projObj = isRecord(projRes.project) ? projRes.project : {};
        const remoteProjectId = strOf(projObj, "id");
        const nowMs = Date.now();
        const remoteAgentId = "agent-devbox-adp";
        db.prepare(
          `INSERT INTO agent (id, name, instructions, persona, runtime, model, machine_id, created_at, updated_at)
             VALUES (?, 'DevboxCodex', '', '', 'codex', 'gpt-5', ?, ?, ?)`,
        ).run(remoteAgentId, remoteMachineId, nowMs, nowMs);

        const chatRes = await wireCall(
          client,
          "conversations",
          "openProjectChat",
          { projectId: remoteProjectId, agentId: remoteAgentId },
        );
        const convId = strOf(chatRes.conversation, "id");

        const sendRes = await wireCall(client, "conversations", "send", {
          conversationId: convId,
          text: "hello-bundled-remote-codex",
        });
        const replyId =
          Array.isArray(sendRes.replies) && isRecord(sendRes.replies[0])
            ? strOf(sendRes.replies[0], "id")
            : "";
        const replyStmt = db.prepare(
          "SELECT status, text FROM message WHERE id=?",
        );
        await waitUntil(() => {
          const r = replyStmt.get(replyId);
          if (r?.status === "failed") {
            throw new Error(`Remote bundled codex failed: ${String(r.text)}`);
          }
          return r?.status === "done";
        }, "remote bundled codex reply committed");
        expect(String(replyStmt.get(replyId)?.text ?? "")).toContain(
          "hello-bundled-remote-codex",
        );

        // Verify Host synced verified bundle to `<remoteRoot>/adapters/codex/1.12.0/`.
        expect(
          existsSync(
            join(remoteRoot, "adapters", "codex", "1.12.0", "manifest.json"),
          ),
        ).toBe(true);
        expect(
          existsSync(
            join(remoteRoot, "adapters", "codex", "1.12.0", "dist", "index.js"),
          ),
        ).toBe(true);

        // Verify remote daemon executed the synced bundle via `<remoteRoot>/runtimes/node-.../bin/node` with CODEX_PATH!
        const spawns = readFileSync(markerLog, "utf8")
          .trim()
          .split("\n")
          .map((line) => parseJsonRecord(line));
        expect(spawns.length).toBeGreaterThanOrEqual(1);
        const firstSpawn = spawns[0];
        expect(firstSpawn?.remoteExec).toBe(true);
        expect(firstSpawn?.bundledNode).toBe(true);
        expect(firstSpawn?.codexPath).toBe(fakeCodexPath);
        expect(firstSpawn?.cwd).toBe(remoteRepo);

        // Fail-closed: remove local AND remote bundles -> fresh conversation fails with actionable error (NOT ENOENT!).
        rmSync(join(dataDir, "adapters"), { recursive: true, force: true });
        rmSync(join(remoteRoot, "adapters"), {
          recursive: true,
          force: true,
        });
        const chat2 = await wireCall(
          client,
          "conversations",
          "openProjectChat",
          {
            projectId: remoteProjectId,
            agentId: remoteAgentId,
            fresh: true,
          },
        );
        const conv2Id = strOf(chat2.conversation, "id");
        const send2 = await wireCall(client, "conversations", "send", {
          conversationId: conv2Id,
          text: "must-fail-missing-bundle",
        });
        const reply2Id =
          Array.isArray(send2.replies) && isRecord(send2.replies[0])
            ? strOf(send2.replies[0], "id")
            : "";
        await waitUntil(
          () => replyStmt.get(reply2Id)?.status === "failed",
          "missing remote adapter bundle fails closed",
        );
        const errText = String(replyStmt.get(reply2Id)?.text ?? "");
        expect(errText).toMatch(/missing.*adapter/iu);
        expect(errText).not.toContain("No such file or directory");
      } finally {
        db.close();
      }
    }, 60_000);

    async function runScenario(
      runtime: "claude" | "codex" | "acp.devbox" | "antigravity",
    ): Promise<void> {
      const homeDir = makeTempDir("yuki-p0-home-");
      const dataDir = makeTempDir("yuki-p0-data-");
      const sshCfgDir = makeTempDir("yuki-p0-sshcfg-");
      const binDir = makeTempDir("yuki-p0-bin-");
      const controlDir = makeTempDir("yuki-p0-ctrl-");
      const remoteHome = makeTempDir("yuki-p0-remhome-");
      const remoteRoot = join(remoteHome, ".yuki-remote");
      const remoteRepo = join(remoteHome, "devbox-repo");
      if (runtime === "codex") {
        // Devboxes can keep ~/.yuki-remote on a separate data volume.
        symlinkSync(makeTempDir("yuki-p0-storage-"), remoteRoot, "dir");
      } else {
        mkdirSync(remoteRoot);
      }
      mkdirSync(remoteRepo, { recursive: true });
      writeFileSync(join(remoteRepo, "README.md"), "# Remote Devbox\n", "utf8");
      const identityFile = join(remoteRoot, "machine-id");
      writeFileSync(identityFile, "fp-devbox-p0-001\n", "utf8");
      writeFileSync(join(controlDir, "mode"), "ok", "utf8");
      writeMockSsh(binDir, controlDir, remoteHome);

      const markerLog = join(controlDir, "acp-spawns.jsonl");
      const ctxFile = join(controlDir, "acp-ctx.json");
      const wrapperPath = join(binDir, "acp-wrapper.mjs");
      writeRemoteProofAcpWrapper(wrapperPath, markerLog);
      // Offline deterministic `codex` shim for remote daemon `schedules.runNow` (`M-034`/`M-074`) so tests never hit the network.
      writeFileSync(
        join(binDir, "codex"),
        `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(markerLog)}, JSON.stringify({
  remoteExec: process.env.YUKI_TEST_REMOTE_EXEC === "1",
  cwd: process.cwd(),
  pid: process.pid,
}) + "\\n");
const prompt = process.argv[2] === "exec" ? (process.argv[3] ?? "") : (process.argv[2] ?? "");
process.stdout.write("echo:" + prompt + "\\n");
`,
        { mode: 0o700 },
      );

      const sqliteLib = resolveTestSqliteLib();
      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: homeDir,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        YUKI_SSH_CONFIG_DIR: sshCfgDir,
        YUKI_SSH_REMOTE_ROOT: remoteRoot,
        YUKI_SSH_BLOOD_BIN: bloodServerBin,
        YUKI_SSH_IDENTITY_FILE: identityFile,
        ...(sqliteLib !== undefined ? { YUKI_SQLITE_LIB: sqliteLib } : {}),
      };

      const metered = runtime === "claude" || runtime === "codex";
      const agy = runtime === "antigravity";
      const acpArgs = [
        wrapperPath,
        "--unique-session",
        ...(agy
          ? [
              "--prompt-usage",
              JSON.stringify({
                usage: {
                  inputTokens: 20_806,
                  outputTokens: 2059,
                  cachedReadTokens: 1_342_076,
                  cachedWriteTokens: 0,
                  thoughtTokens: 1355,
                  totalTokens: 1_364_941,
                },
              }),
            ]
          : [
              "--steering",
              { claude: "apply", codex: "active", "acp.devbox": "standard" }[
                runtime
              ],
            ]),
        ...(metered ? ["--usage-model", `${runtime}-metered`] : []),
        ...(runtime === "claude" ? ["--exit-after-burst"] : []),
        "--split-working",
        "--load-session",
        "--context-file",
        ctxFile,
      ];
      const launchHost = async (): Promise<StandaloneBloodHostHandle> => {
        const h = await launchStandaloneBloodHost({
          dataDir,
          port: 0,
          bloodServerBin,
          sqliteLib,
          env: baseEnv,
          ...(runtime !== "acp.devbox"
            ? { acpCmd: process.execPath, acpArgs }
            : {}),
        });
        hosts.push(h);
        return h;
      };

      const host1 = await launchHost();
      const client1 = connectRealWire(host1.wsUrl);
      clients.push(client1);
      await client1.greeted;

      // 1. Register & connect remote Devbox SSH host (deploys & starts real `yuki-server remote-daemon`).
      const added = await wireCall(client1, "sshHosts", "add", {
        host: "devbox.internal",
        username: "dev",
        label: "DevboxP0",
      });
      const hostObj = isRecord(added.host) ? added.host : {};
      const sshHostId = strOf(hostObj, "id");
      const remoteMachineId = strOf(hostObj, "machineId");
      expect(sshHostId).not.toBe("");
      expect(remoteMachineId).not.toBe("");

      const connected = await wireCall(client1, "sshHosts", "connect", {
        hostId: sshHostId,
      });
      const connHost = isRecord(connected.host) ? connected.host : {};
      const connState = isRecord(connHost.connection)
        ? connHost.connection
        : {};
      expect(["connecting", "connected"]).toContain(connState.status);

      const db = openDatabase(join(dataDir, "yuki.sqlite"));
      let remoteDaemonPid = 0;
      let convId = "";
      let remoteProjectId = "";
      let remoteDirId = "";
      let remoteAgentId = "";
      let remoteTaskId = "";
      let remoteSchedId = "";
      try {
        await waitUntil(
          () =>
            db
              .prepare("SELECT status FROM ssh_connection WHERE host_id = ?")
              .get(sshHostId)?.status === "connected",
          "ssh host connected",
        );
        const metaRow = db
          .prepare(
            "SELECT remote_meta_json AS value FROM ssh_host_runtime WHERE host_id = ?",
          )
          .get(sshHostId);
        const meta =
          isRecord(metaRow) && typeof metaRow.value === "string"
            ? parseJsonRecord(metaRow.value)
            : {};
        remoteDaemonPid =
          typeof meta.daemonPid === "number" ? meta.daemonPid : 0;
        expect(remoteDaemonPid).toBeGreaterThan(0);
        remotePids.add(remoteDaemonPid);
        expect(isPidAlive(remoteDaemonPid)).toBe(true);

        // 2. Add remote project, remote agent, and open remote project chat.
        const projRes = await wireCall(client1, "projects", "add", {
          name: "DevboxProject",
          machineId: remoteMachineId,
          path: remoteRepo,
        });
        const projObj = isRecord(projRes.project) ? projRes.project : {};
        remoteProjectId = strOf(projObj, "id");
        remoteDirId =
          Array.isArray(projObj.directories) && isRecord(projObj.directories[0])
            ? strOf(projObj.directories[0], "id")
            : "";
        expect(remoteProjectId).not.toBe("");
        expect(remoteDirId).not.toBe("");

        if (runtime === "acp.devbox") {
          const configured = await wireCall(
            client1,
            "agents",
            "configureRuntime",
            {
              machineId: remoteMachineId,
              runtime,
              customAcpCommand: process.execPath,
              customAcpArgs: acpArgs,
            },
          );
          expect(strOf(configured.runtime, "id")).toBe(runtime);
          expect(
            db
              .prepare(
                "SELECT 1 FROM managed_cli_config WHERE machine_id=? AND runtime=?",
              )
              .get(remoteMachineId, runtime),
          ).toBeUndefined();
        }

        remoteAgentId = "agent-devbox-p0";
        const nowMs = Date.now();
        db.prepare(
          `INSERT INTO agent (id, name, instructions, persona, runtime, model, machine_id, created_at, updated_at)
           VALUES (?, 'DevboxAgent', '', '', ?, 'gpt-5', ?, ?, ?)`,
        ).run(remoteAgentId, runtime, remoteMachineId, nowMs, nowMs);

        const chatRes = await wireCall(
          client1,
          "conversations",
          "openProjectChat",
          {
            projectId: remoteProjectId,
            agentId: remoteAgentId,
          },
        );
        convId = strOf(chatRes.conversation, "id");
        expect(convId).not.toBe("");

        // Subscribe on real Wire and verify live remote chat streaming + persistence + usage!
        const unsubConv = client1.wire.subscribe(`conversations.${convId}`);
        await waitUntil(
          () =>
            (client1.state().targets[`conversations.${convId}`]?.version ??
              0) >= 1,
          "initial remote conversation snapshot",
        );

        const unsubUsage = client1.wire.subscribe("usage");
        await waitUntil(
          () => (client1.state().targets.usage?.version ?? 0) > 0,
          "usage snapshot",
        );
        const usageVersion = client1.state().targets.usage?.version ?? 0;
        const send1 = await wireCall(client1, "conversations", "send", {
          conversationId: convId,
          text: "delayed-turn:1500:19:27:hello-from-devbox",
        });
        const reply1Id =
          Array.isArray(send1.replies) && isRecord(send1.replies[0])
            ? strOf(send1.replies[0], "id")
            : "";
        expect(reply1Id).not.toBe("");

        // A substring search can match the user's prompt. Require the assistant
        // row to stream its own prefix while the mock still holds the final chunk.
        await waitUntil(() => {
          const timeline =
            client1.state().targets[`conversations.${convId}`]?.sections
              .timeline;
          return (
            isRecord(timeline) &&
            Array.isArray(timeline.messages) &&
            timeline.messages.some(
              (row: unknown) =>
                isRecord(row) &&
                row.id === reply1Id &&
                row.status === "working" &&
                row.text === "working:",
            )
          );
        }, "partial assistant text before the remote turn finishes");
        const firstReply = db.prepare(
          "SELECT status, text FROM message WHERE id=?",
        );
        await waitUntil(() => {
          const reply = firstReply.get(reply1Id);
          if (reply?.status === "failed") {
            throw new Error(String(reply.text));
          }
          return reply?.status === "done";
        }, "remote chat reply committed in SQLite");
        expect(firstReply.get(reply1Id)?.text).toBe(
          "working:hello-from-devbox",
        );
        // A zero-valued fallback row used to pass a row-count check.
        const expected = agy
          ? {
              input: 20_806,
              output: 2059,
              cacheRead: 1_342_076,
              cacheWrite: 0,
              reasoning: 1355,
              total: 1_364_941,
            }
          : {
              input: 19,
              output: 27,
              cacheRead: metered ? 41 : 0,
              cacheWrite: metered ? 7 : 0,
              total: metered ? 94 : 46,
            };
        const rows = db
          .prepare(
            "SELECT input, output, cache_read AS cacheRead, cache_write AS cacheWrite, reasoning, total, model, provider_cost AS providerCost FROM usage WHERE turn_id=?",
          )
          .all(reply1Id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject(expected);
        if (metered) {
          expect(rows[0]).toMatchObject({
            model: `${runtime}-metered`,
            providerCost: 0.125,
            reasoning: 5,
          });
        }
        await waitUntil(
          () => (client1.state().targets.usage?.version ?? 0) > usageVersion,
          "live usage after turn commit",
        );
        expect(client1.state().targets.usage?.sections.models).toContainEqual(
          expect.objectContaining(expected),
        );
        unsubUsage();

        // Verify ACP spawned INSIDE remote SSH daemon in `remoteRepo`, NEVER locally!
        const spawns = readFileSync(markerLog, "utf8")
          .trim()
          .split("\n")
          .map((line) => parseJsonRecord(line));
        expect(spawns.length).toBeGreaterThanOrEqual(1);
        for (const s of spawns) {
          expect(s.remoteExec).toBe(true);
          if (runtime === "codex") {
            expect(s.cwd).toBe(remoteRepo);
          }
        }

        if (agy) {
          unsubConv();
          return;
        }
        // Four default record windows. The mock will only finish on the second
        // actual steer, so a queued follow-up can never satisfy the assertion.
        const burst = await wireCall(client1, "conversations", "send", {
          conversationId: convId,
          text: "steer-burst:512",
        });
        const burstId = Array.isArray(burst.replies)
          ? strOf(burst.replies[0], "id")
          : "";
        expect(burstId).not.toBe("");
        const progress = db.prepare(
          "SELECT length(thinking) AS n FROM message WHERE id=?",
        );
        await waitUntil(
          () => Number(progress.get(burstId)?.n) > 0,
          "thinking stream started",
        );
        const uncertain: string[] = [];
        for (const text of ["failed-receipt", "missing-receipt"]) {
          const follow = await wireCall(client1, "conversations", "send", {
            conversationId: convId,
            text,
          });
          uncertain.push(strOf(follow.message, "id"));
        }
        for (const text of ["first", "second"]) {
          const follow = await wireCall(client1, "conversations", "send", {
            conversationId: convId,
            text,
          });
          const id = strOf(follow.message, "id");
          expect(follow.replies).toEqual([]);
          expect(follow.joined).toEqual([]);
          expect(follow.nobody).toBe(false);
          const joined = db.prepare("SELECT data FROM message WHERE id=?");
          await waitUntil(() => {
            const data = parseJsonRecord(String(joined.get(id)?.data));
            return strOf(data.joinedReplies, remoteAgentId) === burstId;
          }, "steer applied to the original turn");
          expect(
            db
              .prepare("SELECT status FROM message WHERE reply_to_id=?")
              .get(id),
          ).toBeUndefined();
        }
        await waitUntil(
          () => firstReply.get(burstId)?.status === "done",
          "steered turn finished",
        );
        expect(firstReply.get(burstId)?.text).toBe("first|second");
        expect(progress.get(burstId)?.n).toBe(512);
        for (const id of uncertain) {
          expect(
            db
              .prepare(
                "SELECT status, json_extract(data, '$.code') AS code FROM message WHERE reply_to_id=?",
              )
              .all(id),
          ).toEqual([{ status: "failed", code: "delivery_unknown" }]);
        }
        expect(
          db
            .prepare("SELECT 1 FROM steer_intent WHERE reply_id=?")
            .get(burstId),
        ).toBeUndefined();

        if (runtime === "claude") {
          // A new adapter can load the same native session but owns a new broker ring.
          const pid = Number(
            spawns.find((spawn) => spawn.cwd === remoteRepo)?.pid,
          );
          expect(pid).toBeGreaterThan(0);
          await waitUntil(
            () => !isPidAlive(pid),
            "first Claude process exited",
          );
          const resumed = await wireCall(client1, "conversations", "send", {
            conversationId: convId,
            text: "delayed-turn:10:11:13:resumed-claude",
          });
          const id = Array.isArray(resumed.replies)
            ? strOf(resumed.replies[0], "id")
            : "";
          await waitUntil(
            () => firstReply.get(id)?.status === "done",
            () => JSON.stringify(firstReply.get(id)),
          );
          expect(
            db.prepare("SELECT total FROM usage WHERE turn_id=?").all(id),
          ).toEqual([{ total: 72 }]);
        }

        if (runtime !== "codex") {
          expect(spawns.some((spawn) => spawn.cwd === remoteRepo)).toBe(true);
          unsubConv();
          return;
        }

        // Verify dispatch ledger persisted `committed` in `execution_dispatch` with ZERO argv/env!
        const ledgerRows = db
          .prepare(
            "SELECT dispatch_key, phase, runtime_id, model, role, ack_json FROM execution_dispatch",
          )
          .all();
        expect(ledgerRows.length).toBeGreaterThanOrEqual(1);
        const ledgerRow = isRecord(ledgerRows[0]) ? ledgerRows[0] : {};
        expect(ledgerRow.phase).toBe("committed");
        const rawLedger1 = JSON.stringify(ledgerRow);
        expect(rawLedger1).not.toContain("acp-wrapper");
        expect(rawLedger1).not.toContain("envPairs");

        // 3. Turn 2 on SAME remote chat proves `session.commitAck` cleared `pending_final_end`!
        const send2 = await wireCall(client1, "conversations", "send", {
          conversationId: convId,
          text: "second-turn-on-devbox",
        });
        const reply2Id =
          Array.isArray(send2.replies) && isRecord(send2.replies[0])
            ? strOf(send2.replies[0], "id")
            : "";
        await waitUntil(() => {
          const row = db
            .prepare("SELECT status, text FROM message WHERE id=?")
            .get(reply2Id);
          return (
            row?.status === "done" &&
            typeof row.text === "string" &&
            row.text.startsWith("echo:") &&
            row.text.includes("second-turn-on-devbox")
          );
        }, "remote chat Turn 2 committed");

        // 4. Stop/Cancel active remote chat turn!
        const slowSend = await wireCall(client1, "conversations", "send", {
          conversationId: convId,
          text: "delayed-turn:5000:5:5:must-cancel-remote",
        });
        const slowReplyId =
          Array.isArray(slowSend.replies) && isRecord(slowSend.replies[0])
            ? strOf(slowSend.replies[0], "id")
            : "";
        await waitUntil(
          () =>
            existsSync(ctxFile) &&
            readFileSync(ctxFile, "utf8").includes("must-cancel-remote"),
          "remote ACP received slow turn",
        );
        await wireCall(client1, "conversations", "stop", {
          conversationId: convId,
          messageId: slowReplyId,
        });
        await waitUntil(
          () =>
            db.prepare("SELECT status FROM message WHERE id=?").get(slowReplyId)
              ?.status === "stopped",
          "remote slow turn settles to stopped after graceful cancel",
        );

        // 5. Tool approval (`conversations.answerAsk`) over remote SSH!
        const apprSend = await wireCall(client1, "conversations", "send", {
          conversationId: convId,
          text: "create-file:remote-approved.txt",
        });
        const apprReplyId =
          Array.isArray(apprSend.replies) && isRecord(apprSend.replies[0])
            ? strOf(apprSend.replies[0], "id")
            : "";
        await waitUntil(
          () =>
            db.prepare("SELECT status FROM message WHERE id=?").get(apprReplyId)
              ?.status === "waiting_for_input",
          "remote approval request persisted",
        );
        const askRow = db
          .prepare("SELECT data FROM message WHERE id=?")
          .get(apprReplyId);
        const askData =
          isRecord(askRow) && typeof askRow.data === "string"
            ? parseJsonRecord(askRow.data)
            : {};
        const askObj = isRecord(askData.ask) ? askData.ask : {};
        const askReqId = strOf(askObj, "requestId");
        expect(askReqId).not.toBe("");

        const ansRes = await wireCall(client1, "conversations", "answerAsk", {
          conversationId: convId,
          messageId: apprReplyId,
          requestId: askReqId,
          answer: {
            kind: "answered",
            answers: { decision: { selected: ["allow_once"] } },
          },
        });
        expect(ansRes.answered).toBe(true);
        await waitUntil(
          () =>
            db
              .prepare("SELECT status, text FROM message WHERE id=?")
              .get(apprReplyId)?.status === "done",
          "remote approved turn completes",
        );
        expect(
          db.prepare("SELECT text FROM message WHERE id=?").get(apprReplyId)
            ?.text,
        ).toBe("created:remote-approved.txt");
        expect(existsSync(join(remoteRepo, "remote-approved.txt"))).toBe(true);

        // 6. Remote Task end-to-end execution over SSH!
        const taskCreate = await wireCall(client1, "tasks", "create", {
          projectId: remoteProjectId,
          status: "backlog",
          tasks: [
            {
              projectId: remoteProjectId,
              directoryId: remoteDirId,
              title: "Remote Task",
              description: "remote-task-payload",
              assignee: remoteAgentId,
            },
          ],
        });
        remoteTaskId =
          Array.isArray(taskCreate.tasks) && isRecord(taskCreate.tasks[0])
            ? strOf(taskCreate.tasks[0], "id")
            : "";
        expect(remoteTaskId).not.toBe("");
        await wireCall(client1, "tasks", "rerun", { taskId: remoteTaskId });
        await waitUntil(
          () =>
            db
              .prepare(
                "SELECT status FROM task_run WHERE task_id=? ORDER BY created_at DESC LIMIT 1",
              )
              .get(remoteTaskId)?.status === "completed",
          "remote task run completes",
        );

        // 7. Remote Schedule end-to-end execution over SSH (ADR-0013 verified live)!
        const schedCreate = await wireCall(client1, "schedules", "create", {
          name: "Remote Nightly",
          prompt: "remote-sched-payload",
          projectId: remoteProjectId,
          directoryId: remoteDirId,
          cron: "0 1 1 1 *",
          agentId: remoteAgentId,
        });
        remoteSchedId = strOf(schedCreate.schedule, "id");
        expect(remoteSchedId).not.toBe("");
        await wireCall(client1, "schedules", "runNow", { id: remoteSchedId });
        await waitUntil(() => {
          const st = db
            .prepare(
              "SELECT status, output FROM schedule_run WHERE schedule_id=? ORDER BY started_at DESC LIMIT 1",
            )
            .get(remoteSchedId)?.status;
          return st === "succeeded" || st === "completed";
        }, "remote schedule run completes");
        expect(
          db
            .prepare(
              "SELECT output FROM schedule_run WHERE schedule_id=? ORDER BY started_at DESC LIMIT 1",
            )
            .get(remoteSchedId)?.output,
        ).toBe("echo:remote-sched-payload");

        // 8. PM 208 Reconnect across local Host restart:
        //    Start a delayed remote turn -> stop host1 -> verify remote daemon stays alive and
        //    reply stays `working` -> boot host2 -> host2 reattaches via `session.queryDispatch` +
        //    `session.attach` and commits the single original delivery!
        const restartSend = await wireCall(client1, "conversations", "send", {
          conversationId: convId,
          text: "delayed-turn:1500:11:13:survives-local-restart",
        });
        const restartReplyId =
          Array.isArray(restartSend.replies) && isRecord(restartSend.replies[0])
            ? strOf(restartSend.replies[0], "id")
            : "";
        await waitUntil(
          () =>
            existsSync(ctxFile) &&
            readFileSync(ctxFile, "utf8").includes("survives-local-restart"),
          () =>
            `remote ACP received pre-restart turn (reply=${JSON.stringify(db.prepare("SELECT status, text, data FROM message WHERE id=?").get(restartReplyId))}, ctx=${existsSync(ctxFile) ? readFileSync(ctxFile, "utf8") : "missing"})`,
        );
        unsubConv();
        client1.close();
        await host1.stop();

        // PM 208: remote daemon MUST still be alive and remote reply MUST NOT be failed by local shutdown!
        expect(isPidAlive(remoteDaemonPid)).toBe(true);
        expect(
          db
            .prepare("SELECT status FROM message WHERE id=?")
            .get(restartReplyId)?.status,
        ).toBe("working");

        const host2 = await launchHost();
        const client2 = connectRealWire(host2.wsUrl);
        clients.push(client2);
        await client2.greeted;

        await waitUntil(
          () =>
            db
              .prepare("SELECT status FROM message WHERE id=?")
              .get(restartReplyId)?.status === "done",
          () =>
            `reattached remote reply commits after host restart (reply=${JSON.stringify(db.prepare("SELECT status, text FROM message WHERE id=?").get(restartReplyId))})`,
          12_000,
        );
        expect(
          db.prepare("SELECT text FROM message WHERE id=?").get(restartReplyId)
            ?.text,
        ).toBe("working:survives-local-restart");

        expect(
          db
            .prepare(
              "SELECT input, output, cache_read, cache_write, total FROM usage WHERE turn_id=?",
            )
            .all(restartReplyId),
        ).toEqual([
          { input: 11, output: 13, cache_read: 41, cache_write: 7, total: 72 },
        ]);
        const charged = db
          .prepare(
            "SELECT charged_usage FROM session WHERE id=(SELECT session_id FROM usage WHERE turn_id=? LIMIT 1)",
          )
          .get(restartReplyId);
        expect(
          parseJsonRecord(String(charged?.charged_usage)).root,
        ).toMatchObject({
          input: 126,
          output: 40,
          cacheRead: 82,
          cacheWrite: 14,
          reasoning: 10,
        });

        // 9. Offline Fail-Closed across Chat, Task, and Schedule (ZERO local fallback!):
        const spawnsBeforeOffline = readFileSync(markerLog, "utf8")
          .trim()
          .split("\n").length;
        await wireCall(client2, "sshHosts", "disconnect", {
          hostId: sshHostId,
        });

        await expect(
          client2.wire.call("conversations", "send", {
            conversationId: convId,
            text: "must-fail-offline",
          }),
        ).rejects.toThrow(/machine_offline|offline/iu);

        await expect(
          client2.wire.call("schedules", "runNow", { id: remoteSchedId }),
        ).rejects.toThrow(/machine_offline|offline|unreachable/iu);

        await wireCall(client2, "tasks", "rerun", { taskId: remoteTaskId });
        await waitUntil(
          () =>
            db
              .prepare(
                "SELECT status, error FROM task_run WHERE task_id=? ORDER BY created_at DESC LIMIT 1",
              )
              .get(remoteTaskId)?.status === "failed",
          "offline remote task fails closed",
        );
        const failedTaskRun = db
          .prepare(
            "SELECT error FROM task_run WHERE task_id=? ORDER BY created_at DESC LIMIT 1",
          )
          .get(remoteTaskId);
        const taskErr =
          isRecord(failedTaskRun) && typeof failedTaskRun.error === "string"
            ? failedTaskRun.error
            : "";
        expect(taskErr).toContain("machine_offline");
        expect(taskErr).not.toContain("task owner unavailable on this host");

        // ZERO new ACP spawns occurred while offline (ZERO local fallback!).
        const spawnsAfterOffline = readFileSync(markerLog, "utf8")
          .trim()
          .split("\n").length;
        expect(spawnsAfterOffline).toBe(spawnsBeforeOffline);
      } finally {
        db.close();
      }
    }
  },
);

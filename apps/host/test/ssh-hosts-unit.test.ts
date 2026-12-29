import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PathRules } from "@yuki/places";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import { proxyOf, routeKey } from "../src/ssh/config-hosts";
import { gitSubcommandOf, SshHosts } from "../src/ssh/hosts";
import type { RemoteProgram } from "../src/ssh/remote";
import type { SshRun } from "../src/ssh/run";
import { RemoteRuntimes } from "../src/ssh/runtimes";
import { afterFence, FENCE } from "../src/ssh/shell-output";
import {
  listShellPlace,
  placeRefusal,
  probeShellRepository,
  reportedOs,
  reportedPath,
  resolveShellPlace,
  resolveShellRealpath,
} from "../src/ssh/shell-places";
import { Store } from "@yuki/host-core/store";
import { machineAt, type MachineDeps } from "../src/machine-work";
import { Places } from "../src/places";
import { Projects } from "../src/projects";

const MIGRATIONS = loadMigrations(
  join(import.meta.dirname, "..", "src", "migrations"),
);

const shellReply = (body: string) => async () => ({
  code: 0,
  stdout: `banner\n${FENCE}\n${body}`,
  stderr: "",
});

describe("SSH shell place replies", () => {
  const rules = new PathRules("posix", "/home/dev");

  // Runs `/bin/sh` with POSIX temp paths against `PathRules("posix")`.
  it.skipIf(process.platform === "win32")(
    "checks a Git marker before treating a parent as the root without Git",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "yuki-ssh-markers-"));
      const probe = async (script: string): Promise<SshRun> => ({
        stdout: execFileSync("/bin/sh", ["-c", script], {
          encoding: "utf8",
          timeout: 2000,
          env: { HOME: dir, PATH: dir },
        }),
        code: 0,
        stderr: "",
      });
      try {
        symlinkSync(
          execFileSync("sh", ["-c", "command -v dirname"], {
            encoding: "utf8",
          }).trim(),
          join(dir, "dirname"),
        );
        const nested = join(dir, "nested");
        mkdirSync(nested);
        mkdirSync(join(dir, ".git"));
        await expect(
          probeShellRepository(rules, nested, probe),
        ).resolves.toEqual({
          root: nested,
          repository: false,
        });
        for (const name of ["refs", "objects"]) {
          mkdirSync(join(dir, ".git", name));
        }
        writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
        await expect(
          probeShellRepository(rules, nested, probe),
        ).resolves.toEqual({
          root: dir,
          repository: true,
        });
        writeFileSync(join(nested, ".git"), "gitdir: ../.git\n");
        await expect(
          probeShellRepository(rules, nested, probe),
        ).resolves.toEqual({
          root: nested,
          repository: true,
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { code: 1, stdout: `${FENCE}\nn\n` },
    { code: 0, stdout: "login banner only" },
    { code: 0, stdout: `${FENCE}\nunknown\n` },
  ])(
    "rejects a failed or malformed shell operation ($code, $stdout)",
    async (reply) => {
      const command = async () => ({ ...reply, stderr: "private diagnostic" });
      const failure = { problem: { code: "other" } };
      await expect(
        resolveShellPlace(rules, "~", command),
      ).rejects.toMatchObject(failure);
      await expect(
        listShellPlace(rules, "~", true, command),
      ).rejects.toMatchObject(failure);
      await expect(
        probeShellRepository(rules, "~", command),
      ).rejects.toMatchObject(failure);
    },
  );

  it.each([
    [3, "not_found"],
    [4, "not_directory"],
    [5, "denied"],
  ] as const)("preserves path refusal %i", async (code, expected) => {
    const command = async () => ({ code, stdout: "", stderr: "" });
    await expect(
      listShellPlace(rules, "~", false, command),
    ).rejects.toMatchObject({ problem: { code: expected } });
  });

  it("distinguishes explicit absence, an empty directory, and a folder outside Git", async () => {
    await expect(
      resolveShellPlace(rules, "~/missing", shellReply("n\n")),
    ).resolves.toMatchObject({ exists: false });
    await expect(
      listShellPlace(rules, "~", true, shellReply("")),
    ).resolves.toMatchObject({ entries: [], truncated: false });
    await expect(
      probeShellRepository(rules, "~", shellReply("root=/home/dev\nrepo=no\n")),
    ).resolves.toMatchObject({ repository: false });
  });

  it("returns only requested entry kinds using the shared place listing rules", async () => {
    const command = shellReply("f readme\nd two\ndg project\nmore\n");
    const listing = await listShellPlace(rules, "~", false, command);
    expect(listing.entries.map(({ name, git }) => [name, git])).toEqual([
      ["project", true],
      ["two", false],
    ]);
    expect(listing.truncated).toBe(true);
  });

  // Runs `/bin/sh` with POSIX symlinks and newline filenames against `PathRules("posix")`.
  it.skipIf(process.platform === "win32")(
    "resolveShellPlace returns physical realPath for symlinked directories and omits it for files, missing paths, and newline paths",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "yuki-ssh-resolve-"));
      const outside = mkdtempSync(join(tmpdir(), "yuki-ssh-outside-"));
      const realDir = realpathSync(dir);
      const realOutside = realpathSync(outside);
      const localRules = new PathRules("posix", dir);
      const runSh = async (script: string): Promise<SshRun> => ({
        stdout: `login banner\n${execFileSync("/bin/sh", ["-c", script], {
          encoding: "utf8",
          timeout: 2000,
          env: { HOME: dir, PATH: process.env.PATH },
        })}`,
        code: 0,
        stderr: "",
      });
      try {
        const project = join(dir, "project");
        mkdirSync(project);
        symlinkSync(outside, join(project, "escape"));
        writeFileSync(join(project, "file.txt"), "hello\n");
        symlinkSync(join(project, "file.txt"), join(project, "file-link"));
        symlinkSync(join(dir, "nowhere"), join(project, "broken"));
        mkdirSync(join(dir, "line\nbreak"));
        mkdirSync(join(dir, "trail\n"));
        symlinkSync(join(dir, "trail\n"), join(dir, "link-to-trail"));

        expect(
          await resolveShellPlace(localRules, "~/project/escape", runSh),
        ).toEqual({
          path: join(dir, "project", "escape"),
          display: "~/project/escape",
          exists: true,
          directory: true,
          realPath: realOutside,
        });

        expect(await resolveShellPlace(localRules, "~/project", runSh)).toEqual(
          {
            path: project,
            display: "~/project",
            exists: true,
            directory: true,
            realPath: join(realDir, "project"),
          },
        );

        for (const nonDir of [
          "~/project/file.txt",
          "~/project/file-link",
          "~/project/broken",
        ]) {
          const res = await resolveShellPlace(localRules, nonDir, runSh);
          expect(res.exists, nonDir).toBe(true);
          expect(res.directory, nonDir).toBe(false);
          expect(res.realPath, nonDir).toBeUndefined();
        }

        const missing = await resolveShellPlace(localRules, "~/missing", runSh);
        expect(missing).toEqual({
          path: join(dir, "missing"),
          display: "~/missing",
          exists: false,
          directory: false,
        });

        // Directories with embedded or trailing newlines still resolve as directories
        // while leaving `realPath` unset (fail closed for physical containment).
        const embeddedNl = await resolveShellPlace(
          localRules,
          "~/line\nbreak",
          runSh,
        );
        expect(embeddedNl).toEqual({
          path: join(dir, "line\nbreak"),
          display: "~/line\nbreak",
          exists: true,
          directory: true,
        });
        const trailingNl = await resolveShellPlace(
          localRules,
          "~/link-to-trail",
          runSh,
        );
        expect(trailingNl).toEqual({
          path: join(dir, "link-to-trail"),
          display: "~/link-to-trail",
          exists: true,
          directory: true,
        });

        // Malformed non-path second line is rejected.
        await expect(
          resolveShellPlace(localRules, "~", shellReply("d\nnot-a-path\n")),
        ).rejects.toMatchObject({ problem: { code: "other" } });
      } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  // Runs `/bin/sh` with POSIX symlinks and newline filenames against `PathRules("posix")`.
  it.skipIf(process.platform === "win32")(
    "resolveShellRealpath resolves symlinks past banners and fails closed on files, errors, or newline paths",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "yuki-ssh-realpath-"));
      const outside = mkdtempSync(join(tmpdir(), "yuki-ssh-rp-outside-"));
      const realOutside = realpathSync(outside);
      const runSh = async (script: string): Promise<SshRun> => {
        try {
          const stdout = execFileSync("/bin/sh", ["-c", script], {
            encoding: "utf8",
            timeout: 2000,
            env: { HOME: dir, PATH: process.env.PATH },
          });
          return {
            stdout: `welcome banner\n${stdout}logout\n`,
            code: 0,
            stderr: "",
          };
        } catch (error) {
          const status =
            typeof error === "object" &&
            error !== null &&
            "status" in error &&
            typeof error.status === "number"
              ? error.status
              : 1;
          return { stdout: "", code: status, stderr: "" };
        }
      };
      try {
        const link = join(dir, "escape");
        symlinkSync(outside, link);
        const file = join(dir, "file.txt");
        writeFileSync(file, "x");
        const embedded = join(dir, "line\nbreak");
        mkdirSync(embedded);
        const trailing = join(dir, "trail\n");
        mkdirSync(trailing);

        expect(await resolveShellRealpath(link, runSh)).toBe(realOutside);
        expect(await resolveShellRealpath(file, runSh)).toBeNull();
        expect(
          await resolveShellRealpath(join(dir, "missing"), runSh),
        ).toBeNull();
        expect(await resolveShellRealpath(embedded, runSh)).toBeNull();
        expect(await resolveShellRealpath(trailing, runSh)).toBeNull();
        expect(
          await resolveShellRealpath(link, async () => {
            throw new Error("ssh offline");
          }),
        ).toBeNull();
      } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );
});

describe("SshHosts decomposed modules, git subcommand detection, and session SQL", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTestHost() {
    const dir = mkdtempSync(join(tmpdir(), "yuki-ssh-unit-"));
    dirs.push(dir);
    const db = openDatabase(join(dir, "host.sqlite"));
    applyMigrations(db, MIGRATIONS);
    const store = new Store(db);
    const wire = createWire({ warn: () => undefined });
    const hosts = new SshHosts(store, {
      wire,
      dataDir: dir,
      configDir: join(dir, "empty-ssh"),
      warn: () => undefined,
    });
    return { dir, db, store, hosts };
  }

  it("identifies the real git subcommand past -c, -C, --git-dir, and other global flags", () => {
    expect(gitSubcommandOf(["fetch", "origin"])).toBe("fetch");
    expect(
      gitSubcommandOf([
        "-c",
        "protocol.ext.allow=never",
        "-c",
        "core.sshCommand=ssh -o BatchMode=yes",
        "fetch",
        "--quiet",
        "--no-write-fetch-head",
        "--",
        "origin",
      ]),
    ).toBe("fetch");
    expect(
      gitSubcommandOf([
        "-C",
        "/work/repo",
        "--git-dir",
        "/work/repo/.git",
        "--work-tree",
        "/work/repo",
        "--no-pager",
        "fetch",
        "origin",
      ]),
    ).toBe("fetch");
    expect(
      gitSubcommandOf([
        "--git-dir=/work/repo/.git",
        "-cprotocol.ext.allow=never",
        "ls-remote",
        "--symref",
        "origin",
      ]),
    ).toBe("ls-remote");
    expect(gitSubcommandOf(["-c", "fetch"])).toBeUndefined();
    expect(gitSubcommandOf(["--", "fetch"])).toBe("fetch");
  });

  it("applies the 60s/70s fetch timeout in SshHosts.git() even when global -c flags precede fetch", async () => {
    const { db, hosts } = makeTestHost();
    try {
      const { record } = hosts.add({ host: "box.example", username: "dev" });
      const calls: {
        method: string;
        params: Record<string, unknown>;
        rpcLimit: number | undefined;
      }[] = [];
      const fakeProgram = {
        request: async (
          method: string,
          params: Record<string, unknown>,
          rpcLimit?: number,
        ) => {
          calls.push({ method, params, rpcLimit });
          return {
            code: 0,
            stdout: "",
            stderr: "",
            missing: false,
            timedOut: false,
          };
        },
      } as unknown as RemoteProgram;

      vi.spyOn(hosts, "requireProgram").mockReturnValue(fakeProgram);

      await hosts.git(
        record.machineId,
        [
          "-c",
          "protocol.ext.allow=never",
          "-c",
          "core.sshCommand=ssh -o BatchMode=yes",
          "fetch",
          "--quiet",
          "origin",
        ],
        "/remote/repo",
      );
      await hosts.git(
        record.machineId,
        ["-c", "protocol.ext.allow=never", "status", "--porcelain"],
        "/remote/repo",
      );

      expect(calls).toHaveLength(2);
      expect(calls[0]).toMatchObject({
        method: "git.run",
        params: { limitMs: 60_000, cwd: "/remote/repo" },
        rpcLimit: 70_000,
      });
      expect(calls[1]?.params.limitMs).toBeUndefined();
      expect(calls[1]?.rpcLimit).toBeUndefined();
    } finally {
      hosts.dispose();
      db.close();
    }
  });

  it("excludes soft-deleted and task temporary workspace conversations from SshHosts.sessions() ordinary chat links", async () => {
    const { db, store, hosts } = makeTestHost();
    try {
      const { record } = hosts.add({ host: "box.example", username: "dev" });
      const now = 1_700_000_000_000;

      store.run(
        "INSERT INTO agent (id, name, runtime, machine_id, instructions, created_at, updated_at) VALUES (?, ?, ?, ?, '', ?, ?)",
        "agent-1",
        "Coder",
        "claude",
        record.machineId,
        now,
        now,
      );
      store.run(
        "INSERT INTO project (id, machine_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        "proj-1",
        record.machineId,
        "Demo",
        now,
        now,
      );
      store.run(
        "INSERT INTO task (number, id, title, description, status, project_id, created_at, updated_at) VALUES (1, ?, 'Task 1', '', 'in_progress', 'proj-1', ?, ?)",
        "task-1",
        now,
        now,
      );

      // 1. Soft-deleted main project chat (would win ORDER BY main DESC if deleted_at were ignored)
      store.run(
        "INSERT INTO conversation (id, scope, project_id, kind, name, main, own_context, archived, created_at, updated_at, deleted_at) VALUES (?, 'project', 'proj-1', 'group', 'Deleted Main', 1, 0, 0, ?, ?, ?)",
        "conv-deleted",
        now,
        now,
        now + 10,
      );
      // 2. Task temporary workspace chat (`scope = 'free'`, `workspace_task_id = 'task-1'`, earlier created_at than conv-alive)
      store.run(
        "INSERT INTO conversation (id, scope, workspace_task_id, project_id, kind, name, main, own_context, archived, created_at, updated_at) VALUES (?, 'free', 'task-1', 'proj-1', 'group', 'Temp Workspace Chat', 0, 0, 0, ?, ?)",
        "conv-temp-task",
        now + 1,
        now + 1,
      );
      // 3. Alive ordinary project chat
      store.run(
        "INSERT INTO conversation (id, scope, project_id, kind, name, main, own_context, archived, created_at, updated_at) VALUES (?, 'project', 'proj-1', 'group', 'Alive Chat', 0, 0, 0, ?, ?)",
        "conv-alive",
        now + 2,
        now + 2,
      );

      // Shared context session (`conversation_id IS NULL`) participating in all three conversations
      store.run(
        "INSERT INTO session (id, agent_id, conversation_id, project_id, purpose, runtime, cwd, created_at, updated_at) VALUES (?, 'agent-1', NULL, 'proj-1', 'chat', 'claude', '/remote/demo', ?, ?)",
        "sess-shared",
        now,
        now,
      );
      for (const convId of ["conv-deleted", "conv-temp-task", "conv-alive"]) {
        store.run(
          "INSERT INTO participant (conversation_id, agent_id, session_id, invited_at) VALUES (?, 'agent-1', 'sess-shared', ?)",
          convId,
          now,
        );
      }

      // Session directly bound to a task temporary workspace chat (`s.conversation_id = 'conv-temp-task'`)
      store.run(
        "INSERT INTO session (id, agent_id, conversation_id, project_id, purpose, runtime, cwd, created_at, updated_at) VALUES (?, 'agent-1', 'conv-temp-task', 'proj-1', 'chat', 'claude', '/remote/demo', ?, ?)",
        "sess-temp-direct",
        now,
        now,
      );

      // Session directly bound to a soft-deleted chat with no alive fallback
      store.run(
        "INSERT INTO session (id, agent_id, conversation_id, project_id, purpose, runtime, cwd, created_at, updated_at) VALUES (?, 'agent-1', 'conv-deleted', 'proj-1', 'chat', 'claude', '/remote/demo', ?, ?)",
        "sess-deleted-only",
        now,
        now,
      );

      vi.spyOn(hosts, "requireRuntimes").mockReturnValue({
        sessionsOf: async () => [
          {
            sessionId: "remote-1",
            hostId: "sess-shared",
            runtimeId: "claude",
            cwd: "/remote/demo",
            live: true,
            startedAt: now,
            ageMs: 100,
          },
          {
            sessionId: "remote-2",
            hostId: "sess-temp-direct",
            runtimeId: "claude",
            cwd: "/remote/demo",
            live: true,
            startedAt: now,
            ageMs: 100,
          },
          {
            sessionId: "remote-3",
            hostId: "sess-deleted-only",
            runtimeId: "claude",
            cwd: "/remote/demo",
            live: true,
            startedAt: now,
            ageMs: 100,
          },
        ],
      } as unknown as RemoteRuntimes);

      const listed = await hosts.sessions(record.id);
      expect(listed).toEqual([
        {
          sessionId: "remote-1",
          hostId: "sess-shared",
          agentId: "agent-1",
          taskId: null,
          conversationId: "conv-alive",
          runtimeId: "claude",
          cwd: "/remote/demo",
          live: true,
          startedAt: now,
        },
        {
          sessionId: "remote-2",
          hostId: "sess-temp-direct",
          agentId: "agent-1",
          taskId: "task-1",
          conversationId: null,
          runtimeId: "claude",
          cwd: "/remote/demo",
          live: true,
          startedAt: now,
        },
        {
          sessionId: "remote-3",
          hostId: "sess-deleted-only",
          agentId: "agent-1",
          taskId: null,
          conversationId: null,
          runtimeId: "claude",
          cwd: "/remote/demo",
          live: true,
          startedAt: now,
        },
      ]);
    } finally {
      hosts.dispose();
      db.close();
    }
  });

  it("preserves config-hosts routeKey expansion and shell-places fence/path parsing", () => {
    expect(proxyOf("nc %h %p", "bastion")).toBeNull();
    expect(
      routeKey({
        alias: "devbox",
        host: "Box.Example",
        port: 2222,
        username: "Alice",
        proxy: proxyOf("nc %h %p %r %n %%", ""),
      }),
    ).toBe(
      "box.example\u00002222\u0000Alice\u0000proxy-command:nc Box.Example 2222 Alice devbox %",
    );
    expect(
      routeKey({
        alias: "devbox",
        host: "box.example",
        port: 22,
        username: "alice",
        proxy: proxyOf("nc %C", ""),
      }),
    ).toBe("");

    expect(
      afterFence(`Welcome banner!\n${FENCE}\nhome=/home/dev\nos=Linux\n`),
    ).toEqual(["home=/home/dev", "os=Linux"]);
    expect(reportedPath("/home/dev")).toBe("/home/dev");
    expect(reportedPath("relative/path")).toBeNull();
    expect(reportedPath("/bad\npath")).toBeNull();
    expect(reportedOs("Darwin")).toBe("darwin");
    expect(reportedOs("weird os!")).toBe("");
    expect(
      placeRefusal({ code: "not_found", detail: "missing" }),
    ).toMatchObject({
      problem: { code: "not_found", params: { detail: "missing" } },
    });
  });

  it("deduplicates RemoteRuntimes inventory/info probes, preserves last brand on failed fresh probe, and rejects post-dispose writes", async () => {
    const clock = 1000;
    const runtimes = new RemoteRuntimes("machine-1", {
      warn: () => undefined,
      now: () => clock,
    });
    let inventoryCalls = 0;
    let shouldFailNext = false;
    let holdGate: Promise<void> | undefined;

    const fakeProgram = {
      hello: { runtimes: ["claude"] },
      on: () => () => undefined,
      onEnd: () => () => undefined,
      notify: () => undefined,
      request: async (method: string) => {
        if (method === "runtime.inventory") {
          inventoryCalls += 1;
          if (holdGate !== undefined) {
            await holdGate;
          }
          if (shouldFailNext) {
            throw new Error("probe timed out");
          }
          return {
            id: "claude",
            brand: { name: "Claude Code", icon: null },
            execution: "process",
            placement: "auto",
            installation: {
              kind: "available",
              via: "executable",
              command: "claude",
              version: "1.0.0",
            },
            refusedSessionOptions: {},
            resumedSessionOptions: {},
            has: {
              listModels: false,
              authStatus: false,
              install: false,
              login: false,
            },
          };
        }
        throw new Error(`unexpected method ${method}`);
      },
    } as unknown as RemoteProgram;

    runtimes.joinedBy(fakeProgram);

    // Concurrent ask() calls share a single runtime.inventory RPC.
    const [inv1, inv2] = await Promise.all([
      runtimes.ask("claude"),
      runtimes.ask("claude"),
    ]);
    expect(inventoryCalls).toBe(1);
    expect(inv1.brand.name).toBe("Claude Code");
    expect(inv2.brand.name).toBe("Claude Code");

    // Initial info() reuses the cached inventory without firing another RPC.
    const firstRow = await runtimes.info("claude");
    expect(firstRow.label).toBe("Claude Code");
    expect(inventoryCalls).toBe(1);

    // A fresh info(id, true) probe that fails preserves the last known brand label instead of reverting to raw id.
    shouldFailNext = true;
    const failedRefresh = await runtimes.info("claude", true);
    expect(inventoryCalls).toBe(2);
    expect(failedRefresh).toMatchObject({
      id: "claude",
      label: "Claude Code",
      status: "error",
    });
    expect(runtimes.label("claude")).toBe("Claude Code");

    // An in-flight probe started before dispose() cannot repopulate inventories or rows after dispose().
    shouldFailNext = false;
    let release!: () => void;
    holdGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inFlight = runtimes.info("claude", true);
    runtimes.dispose();
    release();
    await inFlight;
    expect(runtimes.inventory("claude")).toBeUndefined();
  });

  it("exposes narrow H -> T availability (machineId, standing, generation, failureKind) and resets generation on host target swap", () => {
    const { db, hosts } = makeTestHost();
    try {
      expect(hosts.availability("missing-machine")).toEqual({
        machineId: "missing-machine",
        standing: "down",
        generation: 0,
        failureKind: null,
      });

      const { record } = hosts.add({
        host: "box-a.example",
        username: "dev",
        label: "Box A",
      });
      expect(hosts.availability(record.machineId)).toEqual({
        machineId: record.machineId,
        standing: "down",
        generation: 0,
        failureKind: null,
      });

      // Renaming label alone preserves the machine identity and link; swapping host target forgets old link cleanly.
      const renamed = hosts.update(record.id, { label: "Box A Renamed" });
      expect(renamed.machineId).toBe(record.machineId);
      expect(renamed.updatedAt).toBeGreaterThanOrEqual(record.updatedAt);

      const swapped = hosts.update(record.id, { host: "box-b.example" });
      expect(swapped.host).toBe("box-b.example");
      expect(hosts.standing(swapped.machineId)).toBe("down");
      expect(hosts.availability(swapped.machineId)).toEqual({
        machineId: swapped.machineId,
        standing: "down",
        generation: 0,
        failureKind: null,
      });
    } finally {
      hosts.dispose();
      db.close();
    }
  });

  // Runs `/bin/sh` with POSIX symlinks and `PathRules("posix")`.
  it.skipIf(process.platform === "win32")(
    "Machine.realpath resolves symlinks locally and over SSH (daemon realPath + legacy shell fallback)",
    async () => {
      const { dir, db, store, hosts } = makeTestHost();
      const realDir = realpathSync(dir);
      const wire = createWire({ warn: () => undefined });
      const projects = new Projects(store);
      const primary: MachineDeps["primary"] = {
        id: "primary",
        kind: "primary",
        name: "local",
        status: "online",
        fingerprint: null,
        home: realDir,
        os: "linux",
        createdAt: 0,
        lastSeenAt: 0,
      };
      const places = new Places({
        store,
        wire,
        projects,
        machineId: primary.id,
        home: realDir,
        os: "linux",
        ssh: hosts,
      });
      const deps: MachineDeps = {
        primary,
        places,
        projects,
        git: "git",
        worktreesDir: join(realDir, "worktrees"),
        agentsHome: join(realDir, "agents"),
        ssh: hosts,
        warn: () => undefined,
      };
      try {
        const target = join(realDir, "target");
        const project = join(realDir, "project");
        mkdirSync(target, { recursive: true });
        mkdirSync(project, { recursive: true });
        const linkDir = join(project, "escape");
        symlinkSync(target, linkDir);
        const regularFile = join(project, "file.txt");
        writeFileSync(regularFile, "x");
        const brokenLink = join(project, "broken");
        symlinkSync(join(realDir, "missing-target"), brokenLink);

        // 1. Local machine realpath
        const localMachine = machineAt(primary.id, deps);
        expect(await localMachine.realpath("~/project/escape")).toBe(target);
        expect(await localMachine.realpath(regularFile)).toBeNull();
        expect(await localMachine.realpath(brokenLink)).toBeNull();
        expect(await localMachine.realpath(join(realDir, "nope"))).toBeNull();
        expect(await localMachine.realpath("relative/path")).toBeNull();
        expect(await localMachine.realpath(`${linkDir}\0`)).toBeNull();

        // 2. SSH machine: daemon/shell fast path with realPath (zero ssh.run fallback calls)
        const { record } = hosts.add({ host: "box.example", username: "dev" });
        vi.spyOn(hosts, "rules").mockResolvedValue(
          new PathRules("posix", realDir),
        );
        const placeSpy = vi.spyOn(places, "place").mockResolvedValue({
          path: linkDir,
          display: "~/project/escape",
          exists: true,
          directory: true,
          realPath: target,
        });
        const runSpy = vi
          .spyOn(hosts, "run")
          .mockImplementation(async (_rec, script) => {
            const stdout = execFileSync("/bin/sh", ["-c", script], {
              encoding: "utf8",
              timeout: 2000,
              env: { HOME: realDir, PATH: process.env.PATH },
            });
            return { code: 0, stdout: `banner\n${stdout}`, stderr: "" };
          });

        const sshMachine = machineAt(record.machineId, deps);
        expect(await sshMachine.realpath("~/project/escape")).toBe(target);
        expect(runSpy).not.toHaveBeenCalled();

        // 3. SSH machine returns null when place.resolve says file/missing (no ssh.run call)
        placeSpy.mockResolvedValueOnce({
          path: regularFile,
          display: "~/project/file.txt",
          exists: true,
          directory: false,
        });
        expect(await sshMachine.realpath("~/project/file.txt")).toBeNull();
        expect(runSpy).not.toHaveBeenCalled();

        // 4. Older SSH daemon omitting realPath: falls back to fenced `cd -P && pwd -P`
        placeSpy.mockResolvedValueOnce({
          path: linkDir,
          display: "~/project/escape",
          exists: true,
          directory: true,
        });
        expect(await sshMachine.realpath("~/project/escape")).toBe(target);
        expect(runSpy).toHaveBeenCalledTimes(1);

        // 5. Fallback fails closed when ssh.run prints no valid fence or fails
        placeSpy.mockResolvedValueOnce({
          path: linkDir,
          display: "~/project/escape",
          exists: true,
          directory: true,
        });
        runSpy.mockResolvedValueOnce({
          code: 0,
          stdout: "untrusted banner only\n",
          stderr: "",
        });
        expect(await sshMachine.realpath("~/project/escape")).toBeNull();
      } finally {
        hosts.dispose();
        db.close();
      }
    },
  );
});

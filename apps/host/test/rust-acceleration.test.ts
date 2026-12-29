import { expectPresent } from "../../../test/expect-present";
import { UnsupportedOptionError } from "@yuki/remote-protocol/runtime-errors";
import { scriptedRuntime } from "./fixtures/oar-free-testing";
import type {
  AgentResults,
  BoardTaskDetail,
  ConversationSummary,
  ProjectResults,
  RustAccelerationResults,
  TaskDetailSections,
  TaskResults,
} from "@yuki/client-contracts";
import { section } from "./client";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  registryOf,
  until,
  World,
  type Runtime,
  type SessionOptions,
} from "./world";
import { usual, yard } from "./sshyard";

async function sendTurn(
  world: World,
  conversationId: string,
  text: string,
): Promise<void> {
  await world.follow(`conversations.${conversationId}`);
  const sent = await world.send({ conversationId, text });
  let replyId = sent.replies[0]?.id;
  if (replyId === undefined || replyId === "") {
    await until(
      () =>
        world
          .timeline(conversationId)
          .some((row) => row.replyToId === sent.message.id),
      "a task reply to open",
      15_000,
    );
    replyId = world
      .timeline(conversationId)
      .find((row) => row.replyToId === sent.message.id)?.id;
  }
  if (replyId === undefined || replyId === "") {
    throw new Error("expected a reply");
  }
  await world.settled(conversationId, replyId, "done");
}

const dirs: string[] = [];

function scratch(prefix = "host-rust-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeArchive(
  workDir: string,
  version: string,
  triple = "x86_64-unknown-linux-gnu",
): { asset: string; archive: Buffer; sha256: string; sums: string } {
  const stage = join(
    workDir,
    `pkg-${version}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(stage, { recursive: true });
  writeFileSync(
    join(stage, "cargo"),
    `#!/bin/sh\necho "cargo 1.102.0 (test) (huacnlee/cargo ${version}, https://huacnlee.github.io/cargo/)"\n`,
    { mode: 0o755 },
  );
  const asset = `cargo-${version}-${triple}.tar.gz`;
  const tarPath = join(workDir, asset);
  execFileSync("tar", ["-czf", tarPath, "-C", stage, "cargo"]);
  const archive = readFileSync(tarPath);
  const sha256 = createHash("sha256").update(archive).digest("hex");
  return { asset, archive, sha256, sums: `${sha256}  ${asset}\n` };
}

function makeFetcher(
  latestVersion: () => string,
  packages: Map<string, { asset: string; archive: Buffer; sums: string }>,
): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url.endsWith("/releases/latest")) {
      const ver = latestVersion();
      return {
        ok: true,
        status: 200,
        url: `https://github.com/huacnlee/cargo/releases/tag/v${ver}`,
        text: async () => ver,
        arrayBuffer: async () => new ArrayBuffer(0),
      } as unknown as Response;
    }
    for (const [ver, pkg] of packages.entries()) {
      if (url.endsWith(`/releases/download/v${ver}/${pkg.asset}`)) {
        return new Response(new Uint8Array(pkg.archive), { status: 200 });
      }
      if (url.endsWith(`/releases/download/v${ver}/SHA256SUMS`)) {
        return new Response(pkg.sums, { status: 200 });
      }
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

function captureRuntime(
  id: string,
  seen: SessionOptions[],
  opts: {
    declareRefuseEnv?: boolean;
    throwRefuseEnv?: boolean;
  } = {},
): Runtime {
  const base = scriptedRuntime({
    id,
    brand: { name: id, icon: null },
    turn: (turn) => {
      turn.say("ok");
    },
  });
  return {
    ...base,
    ...(opts.declareRefuseEnv === true
      ? {
          refusedSessionOptions: {
            env: "in-process runtime does not support env",
          },
        }
      : {}),
    session: async (
      installation: Parameters<Runtime["session"]>[0],
      options: Parameters<Runtime["session"]>[1],
    ) => {
      seen.push(options);
      if (opts.throwRefuseEnv === true && options.env !== undefined) {
        throw new UnsupportedOptionError(
          "env",
          `${id} refused session env at open`,
        );
      }
      return base.session(installation, options);
    },
  } as unknown as Runtime;
}

describe("host rust acceleration management, project overrides, session injection & fallbacks", () => {
  it("defaults OFF, manages install/update/checksum-failure/rollback/uninstall, and isolates project modes & resumes", {
    timeout: 30_000,
  }, async () => {
    const root = scratch();
    const repoA = join(root, "rust-a");
    const repoB = join(root, "rust-b");
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });

    const v2 = makeArchive(root, "0.103.0-2");
    const v3 = makeArchive(root, "0.103.0-3");
    const vBad = makeArchive(root, "0.103.0-4");
    vBad.sums = `${"0".repeat(64)}  ${vBad.asset}\n`;
    const packages = new Map([
      ["0.103.0-2", v2],
      ["0.103.0-3", v3],
      ["0.103.0-4", vBad],
    ]);
    let latest = "0.103.0-2";

    const claudeSeen: SessionOptions[] = [];
    const codexSeen: SessionOptions[] = [];
    const cursorSeen: SessionOptions[] = [];
    const piSeen: SessionOptions[] = [];

    const world = await World.start({
      runtimes: registryOf(
        captureRuntime("claude", claudeSeen),
        captureRuntime("codex", codexSeen),
        captureRuntime("cursor", cursorSeen, { declareRefuseEnv: true }),
        captureRuntime("pi", piSeen, { throwRefuseEnv: true }),
      ),
      rustAcceleration: {
        platform: "linux",
        arch: "x64",
        libc: "glibc",
        env: { PATH: "/home/test/.cargo/bin:/usr/bin:/bin" },
        home: root,
        fetchImpl: makeFetcher(() => latest, packages),
        probeLoginShell: false,
      },
    });
    const savedProcessPath = process.env.PATH;
    const savedProcessCargo = process.env.CARGO;

    try {
      // 1. Default status is OFF and not installed; enabling before install is refused
      const st0 = await world.call<RustAccelerationResults["status"]>(
        "rustAcceleration",
        "status",
        {},
      );
      expect(st0.host.enabled).toBe(false);
      expect(st0.host.effectiveStatus).toBe("not_installed");

      await expect(
        world.call("rustAcceleration", "setEnabled", { enabled: true }),
      ).rejects.toThrow(/Install huacnlee\/cargo/iu);

      // 2. Create agents first, then two projects with a Leader
      const { agent: claudeAgent } = await world.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "Claude", runtime: "claude" },
      );
      const { agent: codexAgent } = await world.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "Codex", runtime: "codex" },
      );

      const { project: projA } = await world.call<ProjectResults["create"]>(
        "projects",
        "create",
        { path: repoA, name: "Rust A" },
      );
      const { project: projB } = await world.call<ProjectResults["create"]>(
        "projects",
        "create",
        { path: repoB, name: "Rust B" },
      );
      expect(projA.rustAcceleration).toBe("inherit");

      // 3. Project explicitly enabled BEFORE host install -> session opens cleanly with missing status (no crash, no env)
      await world.call("projects", "update", {
        projectId: projA.id,
        rustAcceleration: "enabled",
      });
      const convA = await world.call<{ conversation: ConversationSummary }>(
        "conversations",
        "create",
        {
          projectId: projA.id,
          name: "A chat",
          agentIds: [claudeAgent.id],
        },
      );
      await sendTurn(world, convA.conversation.id, "first turn without binary");
      expect(claudeSeen.at(-1)?.env).toBeUndefined();
      const sessAId = await world.session(
        convA.conversation.id,
        claudeAgent.id,
      );
      expect(
        world.host.product.sessions.rustActivationOf(sessAId)?.status,
      ).toBe("missing");

      // 4. Install v0.103.0-2 & enable on host
      const inst = await world.call<RustAccelerationResults["install"]>(
        "rustAcceleration",
        "install",
        {},
      );
      expect(inst.host.probe?.activeVersion).toBe("0.103.0-2");
      expect(inst.host.enabled).toBe(false);

      const en = await world.call<RustAccelerationResults["setEnabled"]>(
        "rustAcceleration",
        "setEnabled",
        { enabled: true },
      );
      expect(en.host.enabled).toBe(true);
      expect(en.host.effectiveStatus).toBe("active");

      // Set projA back to inherit (follows host=enabled) and projB to disabled
      await world.call("projects", "update", {
        projectId: projA.id,
        rustAcceleration: "inherit",
      });
      await world.call("projects", "update", {
        projectId: projB.id,
        rustAcceleration: "disabled",
      });

      // Next turn in convA MUST detect changed rust signature, reopen/resume with injected env!
      const opensBefore = claudeSeen.length;
      await sendTurn(world, convA.conversation.id, "second turn accelerated");
      expect(claudeSeen.length).toBeGreaterThan(opensBefore);
      const acceleratedOpen = expectPresent(claudeSeen.at(-1));
      expect(acceleratedOpen.resume).toBeTruthy();
      expect(acceleratedOpen.env?.CARGO).toContain("versions/0.103.0-2/cargo");
      expect(
        acceleratedOpen.env?.PATH?.startsWith(
          `${join(world.host.rustAcceleration.localToolRoot, "versions", "0.103.0-2")}:`,
        ),
      ).toBe(true);
      expect(acceleratedOpen.env?.CARGO_FORK_AUTO_UPDATE).toBe("0");
      expect(acceleratedOpen.env?.CARGO_DEV_CRANELIFT).toBe("0");
      expect(
        world.host.product.sessions.rustActivationOf(sessAId)?.status,
      ).toBe("active");

      // projB is disabled -> receives NO env override!
      const convB = await world.call<{ conversation: ConversationSummary }>(
        "conversations",
        "create",
        {
          projectId: projB.id,
          name: "B chat",
          agentIds: [claudeAgent.id],
        },
      );
      await sendTurn(world, convB.conversation.id, "project B disabled");
      expect(claudeSeen.at(-1)?.env).toBeUndefined();

      // Codex session gets env + PATH-reorder prompt note
      const convCodex = await world.call<{ conversation: ConversationSummary }>(
        "conversations",
        "create",
        {
          projectId: projA.id,
          name: "Codex chat",
          agentIds: [codexAgent.id],
        },
      );
      await sendTurn(world, convCodex.conversation.id, "codex turn");
      expect(codexSeen.at(-1)?.env?.CARGO).toContain(
        "versions/0.103.0-2/cargo",
      );
      expect(codexSeen.at(-1)?.appendSystemPrompt).toContain("$CARGO");

      // 5. Checksum failure on update keeps v0.103.0-2 intact
      latest = "0.103.0-4";
      await expect(
        world.call("rustAcceleration", "update", {}),
      ).rejects.toThrow(/SHA-256 mismatch/iu);
      const afterFail = await world.call<RustAccelerationResults["status"]>(
        "rustAcceleration",
        "status",
        {},
      );
      expect(afterFail.host.probe?.activeVersion).toBe("0.103.0-2");

      // 6. Valid update to v0.103.0-3 -> next turn on convA reopens with v0.103.0-3!
      latest = "0.103.0-3";
      const upd = await world.call<RustAccelerationResults["update"]>(
        "rustAcceleration",
        "update",
        {},
      );
      expect(upd.changed).toBe(true);
      expect(upd.host.probe?.activeVersion).toBe("0.103.0-3");
      expect(upd.host.probe?.previousVersion).toBe("0.103.0-2");

      await sendTurn(world, convA.conversation.id, "turn after update");
      expect(claudeSeen.at(-1)?.env?.CARGO).toContain(
        "versions/0.103.0-3/cargo",
      );

      // 7. Rollback to v0.103.0-2 -> next turn reopens with v0.103.0-2!
      const rb = await world.call<RustAccelerationResults["rollback"]>(
        "rustAcceleration",
        "rollback",
        {},
      );
      expect(rb.host.probe?.activeVersion).toBe("0.103.0-2");
      await sendTurn(world, convA.conversation.id, "turn after rollback");
      expect(claudeSeen.at(-1)?.env?.CARGO).toContain(
        "versions/0.103.0-2/cargo",
      );

      // 8. Runtimes that refuse env (declared OR thrown) fall back cleanly without failing turn
      const { agent: cursorAgent } = await world.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "Cursor", runtime: "cursor" },
      );
      const { agent: piAgent } = await world.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "Pi", runtime: "pi" },
      );
      const convCursor = await world.call<{
        conversation: ConversationSummary;
      }>("conversations", "create", {
        projectId: projA.id,
        name: "Cursor chat",
        agentIds: [cursorAgent.id],
      });
      await sendTurn(world, convCursor.conversation.id, "cursor turn");
      expect(cursorSeen.at(-1)?.env).toBeUndefined();
      const sessCursorId = await world.session(
        convCursor.conversation.id,
        cursorAgent.id,
      );
      expect(
        world.host.product.sessions.rustActivationOf(sessCursorId)?.status,
      ).toBe("runtime_unsupported");

      const convPi = await world.call<{ conversation: ConversationSummary }>(
        "conversations",
        "create",
        { projectId: projA.id, name: "Pi chat", agentIds: [piAgent.id] },
      );
      await sendTurn(world, convPi.conversation.id, "pi turn");
      // First attempt sent env, runtime threw UnsupportedOptionError("env"), second attempt retried without env
      expect(piSeen.length).toBeGreaterThanOrEqual(2);
      expect(piSeen.at(-2)?.env?.CARGO).toContain("versions/0.103.0-2/cargo");
      expect(piSeen.at(-1)?.env).toBeUndefined();
      const sessPiId = await world.session(convPi.conversation.id, piAgent.id);
      expect(
        world.host.product.sessions.rustActivationOf(sessPiId)?.status,
      ).toBe("runtime_unsupported");

      // 9. Uninstall turns off host setting and restores stock toolchain on next turn
      const un = await world.call<RustAccelerationResults["uninstall"]>(
        "rustAcceleration",
        "uninstall",
        {},
      );
      expect(un.host.enabled).toBe(false);
      expect(un.host.probe?.installed).toBe(false);
      expect(existsSync(world.host.rustAcceleration.localToolRoot)).toBe(false);

      await sendTurn(world, convA.conversation.id, "turn after uninstall");
      expect(claudeSeen.at(-1)?.env).toBeUndefined();

      // 10. Host process.env was NEVER mutated!
      expect(process.env.PATH).toBe(savedProcessPath);
      expect(process.env.CARGO).toBe(savedProcessCargo);
    } finally {
      await world.stop();
    }
  });

  it("isolates SSH host Rust acceleration state, binaries, and offline reporting from the local host", {
    timeout: 120_000,
  }, async () => {
    const lab = await yard({}, usual);
    try {
      const { host: sshHost } = await lab.lab();

      // While offline, SSH host honestly reports offline and refuses enabling
      const offlineStatus = await lab.world.call<
        RustAccelerationResults["status"]
      >("rustAcceleration", "status", { machineId: sshHost.machineId });
      expect(offlineStatus.host.online).toBe(false);
      expect(offlineStatus.host.effectiveStatus).toBe("offline");
      expect(offlineStatus.host.probe).toBeNull();
      await expect(
        lab.world.call("rustAcceleration", "setEnabled", {
          machineId: sshHost.machineId,
          enabled: true,
        }),
      ).rejects.toThrow(/not linked|offline/iu);

      // Connect SSH host -> wait for remote daemon to join -> reports its own isolated toolRoot
      await lab.connect(sshHost.id);
      await until(
        () =>
          lab.connection(sshHost.id)?.status === "connected" &&
          lab.connection(sshHost.id)?.program?.status === "running",
        "remote daemon running",
        30_000,
      );
      const connectedStatus = await lab.world.call<
        RustAccelerationResults["status"]
      >("rustAcceleration", "status", { machineId: sshHost.machineId });
      expect(connectedStatus.host.online).toBe(true);
      expect(connectedStatus.host.enabled).toBe(false);
      expect(connectedStatus.host.effectiveStatus).toBe("not_installed");
      expect(connectedStatus.host.probe?.toolRoot).toContain(".yuki-remote");

      // Place a verified mock huacnlee/cargo binary ONLY inside the SSH host's remote home
      const remoteToolRoot = expectPresent(connectedStatus.host.probe).toolRoot;
      const verDir = join(remoteToolRoot, "versions", "0.103.0-3");
      mkdirSync(verDir, { recursive: true });
      writeFileSync(
        join(verDir, "cargo"),
        `#!/bin/sh\necho "cargo 1.102.0 (ssh) (huacnlee/cargo 0.103.0-3, https://huacnlee.github.io/cargo/)"\n`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(remoteToolRoot, "state.json"),
        JSON.stringify({
          activeVersion: "0.103.0-3",
          previousVersion: null,
          installedVersions: [
            {
              version: "0.103.0-3",
              sha256: "b".repeat(64),
              installedAt: Date.now(),
              cargoVersion:
                "cargo 1.102.0 (ssh) (huacnlee/cargo 0.103.0-3, https://huacnlee.github.io/cargo/)",
            },
          ],
        }),
      );

      // Enable on SSH host; local primary host must stay completely unaffected & disabled
      const sshEnabled = await lab.world.call<
        RustAccelerationResults["setEnabled"]
      >("rustAcceleration", "setEnabled", {
        machineId: sshHost.machineId,
        enabled: true,
      });
      expect(sshEnabled.host.enabled).toBe(true);
      expect(sshEnabled.host.effectiveStatus).toBe("active");
      expect(sshEnabled.host.probe?.activeVersion).toBe("0.103.0-3");

      const localStatus = await lab.world.call<
        RustAccelerationResults["status"]
      >("rustAcceleration", "status", {});
      expect(localStatus.host.enabled).toBe(false);
      expect(localStatus.host.probe?.installed).toBe(false);

      // Uninstall on SSH host resets SSH enabled flag to false and removes remote binaries
      const sshUninstalled = await lab.world.call<
        RustAccelerationResults["uninstall"]
      >("rustAcceleration", "uninstall", { machineId: sshHost.machineId });
      expect(sshUninstalled.host.enabled).toBe(false);
      expect(sshUninstalled.host.probe?.installed).toBe(false);
      expect(existsSync(remoteToolRoot)).toBe(false);
    } finally {
      await lab.close();
    }
  });

  it("injects huacnlee/cargo on new and resumed worktree task runs and reverts on disable", {
    timeout: 30_000,
  }, async () => {
    const root = scratch("host-rust-task-");
    const repo = join(root, "rust-repo");
    mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        [
          "-C",
          repo,
          "-c",
          "user.name=Tests",
          "-c",
          "user.email=tests@example.invalid",
          ...args,
        ],
        { encoding: "utf8" },
      );
    git("init", "--quiet", "-b", "main");
    writeFileSync(
      join(repo, "Cargo.toml"),
      '[package]\nname = "demo"\nversion = "0.1.0"\n',
    );
    git("add", ".");
    git("commit", "--quiet", "-m", "Init");

    const v2 = makeArchive(root, "0.103.0-2");
    const v3 = makeArchive(root, "0.103.0-3");
    const packages = new Map([
      ["0.103.0-2", v2],
      ["0.103.0-3", v3],
    ]);
    let latest = "0.103.0-2";
    const codexSeen: SessionOptions[] = [];

    const world = await World.start({
      runtimes: registryOf(captureRuntime("codex", codexSeen)),
      rustAcceleration: {
        platform: "linux",
        arch: "x64",
        libc: "glibc",
        env: { PATH: "/home/test/.cargo/bin:/usr/bin:/bin" },
        home: root,
        fetchImpl: makeFetcher(() => latest, packages),
        probeLoginShell: false,
      },
    });

    try {
      await world.call("rustAcceleration", "install", {});
      await world.call("rustAcceleration", "setEnabled", { enabled: true });

      const { agent: worker } = await world.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "Rust Worker", runtime: "codex" },
      );
      const { project } = await world.call<ProjectResults["create"]>(
        "projects",
        "create",
        { path: repo, name: "Rust Repo" },
      );

      const sourceConv = await world.call<{
        conversation: ConversationSummary;
      }>("conversations", "create", {
        projectId: project.id,
        name: "Source",
        agentIds: [worker.id],
      });

      // 1. New worktree task starts with huacnlee/cargo v0.103.0-2
      const created = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          conversationId: sourceConv.conversation.id,
          tasks: [
            {
              title: "Build crate",
              assignee: worker.id,
            },
          ],
        },
      );
      const task = expectPresent(created.tasks[0]);
      await world.follow(`tasks.${task.id}`);
      await until(
        () => {
          const detail = section<TaskDetailSections["task"]>(
            world.client,
            `tasks.${task.id}`,
            "task",
          );
          return (
            codexSeen.length >= 1 &&
            detail?.executionConversationId != null &&
            (detail.runs?.some(
              (r) => r.status === "completed" || r.status === "failed",
            ) ??
              false)
          );
        },
        "initial task run to finish",
        15_000,
      );
      const detail = section<TaskDetailSections["task"]>(
        world.client,
        `tasks.${task.id}`,
        "task",
      ) as BoardTaskDetail;
      const firstOpen = expectPresent(codexSeen[0]);
      expect(firstOpen.cwd).not.toBe(repo);
      expect(firstOpen.env?.CARGO).toContain("versions/0.103.0-2/cargo");
      expect(firstOpen.env?.CARGO_FORK_AUTO_UPDATE).toBe("0");
      expect(firstOpen.env?.CARGO_DEV_CRANELIFT).toBe("0");
      expect(firstOpen.appendSystemPrompt).toContain("$CARGO");

      // 2. Update to v0.103.0-3 -> resuming the task conversation reopens/resumes with v0.103.0-3
      latest = "0.103.0-3";
      await world.call("rustAcceleration", "update", {});
      const execConvId = expectPresent(detail.executionConversationId);
      await sendTurn(world, execConvId, "follow up after update");
      const resumedUpdated = expectPresent(codexSeen.at(-1));
      expect(resumedUpdated.resume).toBeTruthy();
      expect(resumedUpdated.env?.CARGO).toContain("versions/0.103.0-3/cargo");

      // 3. Disable on host -> resuming the task conversation restores stock toolchain (no env override)
      await world.call("rustAcceleration", "setEnabled", { enabled: false });
      await sendTurn(world, execConvId, "follow up after disable");
      const resumedStock = expectPresent(codexSeen.at(-1));
      expect(resumedStock.resume).toBeTruthy();
      expect(resumedStock.env).toBeUndefined();
    } finally {
      await world.stop();
    }
  });
});

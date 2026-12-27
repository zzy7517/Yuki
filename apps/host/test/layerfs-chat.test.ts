import type {
  AgentResults,
  LayerChatResult,
  LayerGuide,
  LayerStatus,
} from "@yuki/client-contracts";
import { afterEach, expect, it, vi } from "vitest";
import { buildLayerInstallPrompt } from "../src/layerfs-chat";
import { yard, usual } from "./sshyard";
import { World, registryOf, runtimeOf, until, WAITING } from "./world";

const mocked = vi.hoisted(() => ({
  status: "noPackage" as LayerStatus,
  installStatus: "enabled" as LayerStatus,
  installDetail: undefined as string | undefined,
  checks: undefined as LayerGuide["checks"] | undefined,
  installCalls: 0,
}));

vi.mock("@yuki/reposcan", async (original) => ({
  ...(await original<typeof import("@yuki/reposcan")>()),
  layerGuide: async (root: string) => ({
    status: mocked.status,
    checks: mocked.checks ?? {
      system: "macOS",
      installed: mocked.status === "available" || mocked.status === "enabled",
    },
    installDir: root + "/.layerfs/tools/local",
    buildDir: root + "/.layerfs/build",
  }),
  manageLayer: async () => mocked.status,
  manageLayerDetailed: async (_root: string, action: string) => {
    if (action === "install") {
      mocked.installCalls++;
      if (mocked.installStatus === "enabled") mocked.status = "enabled";
      return {
        status: mocked.installStatus,
        ...(mocked.installDetail ? { detail: mocked.installDetail } : {}),
      };
    }
    return { status: mocked.status };
  },
}));

let world: World;
let closeLab: (() => Promise<void>) | undefined;

afterEach(async () => {
  mocked.status = "noPackage";
  mocked.installStatus = "enabled";
  mocked.installDetail = undefined;
  mocked.checks = undefined;
  mocked.installCalls = 0;
  if (closeLab) {
    await closeLab();
    closeLab = undefined;
  } else {
    await world?.stop();
  }
});

const request = (
  machineId: string,
  extra?: { agentId?: string; title?: string; locale?: "en" | "zh" },
) =>
  world.call<LayerChatResult>("layerfs", "installChat", {
    machineId,
    ...extra,
  });

const primaryId = () =>
  world.host.store.value<string>(
    "SELECT id FROM machine WHERE kind='primary'",
  ) ?? "";

const taskCount = () =>
  world.host.store.value<number>("SELECT COUNT(*) FROM task");

const systemNotices = (conversationId: string) =>
  world.host.store
    .all<{ text: string; data: string }>(
      "SELECT text, data FROM message WHERE conversation_id = ? AND kind = 'system'",
      conversationId,
    )
    .map((row) => ({
      text: row.text,
      data: JSON.parse(row.data) as Record<string, unknown>,
    }));

it("builds platform-specific prompts with fixed managed directories and no directory Q&A", () => {
  const macZh = buildLayerInstallPrompt({
    locale: "zh",
    machineName: "MacBook",
    platform: "darwin",
    arch: "arm64",
    installDir: "/u/.yuki/worktrees/.layerfs/tools/local",
    buildDir: "/u/.yuki/worktrees/.layerfs/build",
    checks: { system: "macOS", installed: false },
  });
  expect(macZh).toContain("/u/.yuki/worktrees/.layerfs/tools/local");
  expect(macZh).toContain("/u/.yuki/worktrees/.layerfs/build");
  expect(macZh).toContain("不要向我询问构建目录或安装目录");
  expect(macZh).not.toContain("/dev/fuse");
  expect(macZh).not.toContain("Linux bundle");

  const linuxEn = buildLayerInstallPrompt({
    locale: "en",
    machineName: "devbox",
    platform: "linux",
    arch: "x64",
    installDir: "/srv/.yuki/worktrees/.layerfs/tools/local",
    buildDir: "/srv/.yuki/worktrees/.layerfs/build",
    checks: {
      system: "Ubuntu 24.04",
      manager: "apt",
      helper: "missing",
      device: true,
      installed: false,
    },
  });
  expect(linuxEn).toContain("sudo apt install fuse3");
  expect(linuxEn).toContain("bundle/linux-x86_64/");
  expect(linuxEn).toContain("do NOT ask me where to build or install");
  for (const prompt of [macZh, linuxEn]) {
    expect(prompt).toContain("LayerFS v2.0.1");
    expect(prompt).toContain(
      "https://github.com/Ephemeral-AI-Lab/layerfs/blob/v2.0.1/docs/install/README.md",
    );
  }

  const fuseOnly = buildLayerInstallPrompt({
    locale: "zh",
    machineName: "devbox",
    platform: "linux",
    arch: "x64",
    installDir: "/srv/.yuki/worktrees/.layerfs/tools/local",
    buildDir: "/srv/.yuki/worktrees/.layerfs/build",
    checks: {
      system: "Ubuntu 24.04",
      manager: "apt",
      helper: "missing",
      device: true,
      installed: true,
    },
  });
  expect(fuseOnly).toContain("无需重新编译");
  expect(fuseOnly).toContain("sudo apt install fuse3");
});

it("opens a temporary chat without any project, deduplicates clicks, and auto-verifies on reply completion", async () => {
  const seenPrompts: string[] = [];
  const runtime = runtimeOf("claude", async (turn) => {
    seenPrompts.push(turn.input);
    // Simulate the agent installing LayerFS into Yuki's managed directory.
    mocked.status = "available";
    turn.say("Installed LayerFS into Yuki managed directory.");
  });
  world = await World.start({ runtimes: registryOf(runtime) });
  const here = primaryId();

  // No agent yet -> asks UI to pick/create an agent, without requiring any project.
  expect(await request(here, { locale: "zh" })).toEqual({ kind: "agent" });

  await world.agent("Ada");
  // Concurrent clicks open a single temporary chat and create zero tasks.
  const [first, second] = await Promise.all([
    request(here, { locale: "zh" }),
    request(here, { locale: "zh" }),
  ]);
  const created = [first, second].find((r) => r.kind === "chat" && r.created);
  const reused = [first, second].find((r) => r.kind === "chat" && !r.created);
  expect(created).toBeDefined();
  if (created?.kind !== "chat") return;
  expect(reused).toEqual({
    kind: "chat",
    conversationId: created.conversationId,
    created: false,
  });
  expect(taskCount()).toBe(0);

  await until(
    () =>
      systemNotices(created.conversationId).some(
        (m) => m.data.event === "layerfs_enabled",
      ),
    "auto-verify to enable LayerFS and post notice",
  );
  expect(mocked.installCalls).toBe(1);
  expect(seenPrompts[0]).toContain(".layerfs/tools/local");
  expect(seenPrompts[0]).toContain("不要向我询问构建目录或安装目录");

  // Once enabled, opening again reports status changed.
  expect(await request(here)).toEqual({ kind: "changed" });
});

it("posts concrete mount verification failure details into the install chat", async () => {
  mocked.installStatus = "verifyFailed";
  mocked.installDetail = "mount.fuse3: permission denied on /dev/fuse";
  const runtime = runtimeOf("claude", async (turn) => {
    mocked.status = "available";
    turn.say("Installed binary.");
  });
  world = await World.start({ runtimes: registryOf(runtime) });
  await world.agent("Ada");

  const opened = await request(primaryId(), { locale: "en" });
  expect(opened.kind).toBe("chat");
  if (opened.kind !== "chat") return;

  let failureNotice:
    | { text: string; data: Record<string, unknown> }
    | undefined;
  await until(() => {
    failureNotice = systemNotices(opened.conversationId).find(
      (m) => m.data.event === "layerfs_verify_failed",
    );
    return failureNotice !== undefined;
  }, "verify failure notice to appear in chat");

  expect(failureNotice?.data.detail).toBe(
    "mount.fuse3: permission denied on /dev/fuse",
  );
  // While still unverified and unarchived, clicking again reopens the same chat.
  mocked.status = "noPackage";
  expect(await request(primaryId())).toEqual({
    kind: "chat",
    conversationId: opened.conversationId,
    created: false,
  });
  // After archiving, a fresh temporary chat can be created.
  await world.call("conversations", "update", {
    conversationId: opened.conversationId,
    archived: true,
  });
  const fresh = await request(primaryId());
  expect(fresh.kind).toBe("chat");
  if (fresh.kind === "chat") {
    expect(fresh.created).toBe(true);
    expect(fresh.conversationId).not.toBe(opened.conversationId);
  }
});

it("supports online SSH machines with an SSH agent and rejects agents on the wrong machine", async () => {
  const lab = await yard({ runs: true }, usual);
  closeLab = lab.close;
  world = lab.world;
  const { host } = await lab.lab();
  await lab.connect(host.id);
  await lab.standing(host.id, "connected");
  const remote = host.machineId;
  const localAgent = await world.agent("LocalAda");
  const { agent: remoteAgent } = await world.call<AgentResults["create"]>(
    "agents",
    "create",
    { name: "RemoteAda", runtime: "scripted", machineId: remote },
  );

  // Rejects local agent when targeting SSH machine.
  await expect(request(remote, { agentId: localAgent.id })).rejects.toThrow();

  // Works for SSH machine when remote reports noPackage (or returns changed if already present).
  const guide = await world.call<LayerGuide>("layerfs", "guide", {
    machineId: remote,
  });
  const result = await request(remote, {
    agentId: remoteAgent.id,
    locale: "zh",
  });
  if (guide.status === "noPackage" || guide.status === "needsFuse") {
    expect(result.kind).toBe("chat");
    if (result.kind === "chat") {
      expect(result.created).toBe(true);
      expect(taskCount()).toBe(0);
    }
  } else {
    expect(result).toEqual({ kind: "changed" });
  }
}, 30000);

it("waits quietly without posting notices when the agent replies before installation finishes", async () => {
  const runtime = runtimeOf("claude", WAITING);
  world = await World.start({ runtimes: registryOf(runtime) });
  await world.agent("Ada");
  const opened = await request(primaryId());
  expect(opened.kind).toBe("chat");
  expect(mocked.installCalls).toBe(0);
});

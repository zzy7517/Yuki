/*
 * SSH runs surviving connection drops, host stops/restarts, and remote program build handoffs.
 * Split out of `ssh-agents.test.ts` so Vitest schedules these long scenarios in parallel.
 */
import { sqlText } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentResults,
  ConversationResults,
  HistoryResult,
  SshHostResults,
  TaskResults,
} from "@yuki/client-contracts";
import { describe, expect, it } from "vitest";
import {
  expectMissedReport,
  fakeClaude,
  farAgent,
  longTurns,
  nativeOf,
  pieces,
  runIs,
  runOf,
  sessionsOf,
  standing,
} from "./ssh-agents-helpers";
import { anotherBuild, usual, yard } from "./sshyard";
import { until, type World } from "./world";

describe("SSH agents across restarts", { timeout: 180_000 }, () => {
  it("reads a run on through the connection's death, and through the host's own restart, to its end", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject } = lab;
    let next: World | undefined;
    try {
      // A turn of the scripted CLI that outlasts a reconnection and a restart.
      longTurns(join(lab.home, "repo"), 100);
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [
          { title: "Long", description: "Take your time.", assignee: far.id },
        ],
      });
      const task = expectPresent(made.tasks[0]);
      await until(
        () => runOf(world, task.id)?.session_id != null,
        "the run's session",
      );
      const sessionId = expectPresent(
        expectPresent(runOf(world, task.id)).session_id,
      );
      await world.follow(`sessions.${sessionId}`);
      await until(
        () => pieces(world, sessionId).length >= 3,
        "the first pieces",
        20_000,
      );

      // The connection dies: the session is the machine's, and the transcript goes on without a gap.
      lab.ssh.drop();
      await lab.standing(host.id, "reconnecting");
      await lab.standing(host.id, "connected");
      await until(
        () => pieces(world, sessionId).length >= 12,
        "pieces after the reconnection",
        20_000,
      );
      expect(runOf(world, task.id)?.status).toBe("running");

      // The host stops under the run, and starts again on the same directory: the connection the
      // user asked for is brought up again, the run is taken up from where the transcript stood,
      // and it ends as the run it was.
      const before = pieces(world, sessionId);
      const chat = expectPresent(
        expectPresent(world.host.product.tasks.board.detail(task.id))
          .executionConversationId,
      );
      await world.follow(`conversations.${chat}`);
      const reply = expectPresent(
        world
          .timeline(chat)
          .find(
            (row) =>
              typeof row.data.taskRunId === "string" &&
              row.data.taskRunId.length > 0,
          ),
      );
      expect(reply.status).toBe("working");
      await world.halt();
      next = await lab.again();
      await standing(next, host.id, "connected");
      await next.follow(`sessions.${sessionId}`);
      const run = await runIs(next, task.id, "completed");
      expect(run).toMatchObject({
        error: null,
        reported: 1,
        session_id: sessionId,
      });
      // The page's view of a session is paced: it has the whole turn a moment after the run ended.
      await until(
        () => pieces(expectPresent(next), sessionId).length === 100,
        "the whole turn on the page",
        10_000,
      );
      const read = pieces(next, sessionId);
      expect(read).toEqual(Array.from({ length: 100 }, (_value, at) => at + 1));
      expect(read.slice(0, before.length)).toEqual(before);
      await next.follow(`conversations.${chat}`);
      const replies = next
        .timeline(chat)
        .filter((row) => row.data.taskRunId === reply.data.taskRunId);
      expect(replies).toHaveLength(1);
      expect(replies[0]).toMatchObject({
        id: reply.id,
        status: "done",
        data: { runFrom: reply.data.runFrom },
      });
      // The folded page and the full log must both retain all public text.
      expect(expectPresent(replies[0]).data.processDeferred).toBe(true);
      const details = await next.call<HistoryResult>(
        "conversations",
        "history",
        {
          conversationId: chat,
          aroundMessageId: reply.id,
          limit: 1,
          includeProcess: true,
        },
      );
      const full = expectPresent(
        details.messages.find((one) => one.id === reply.id),
      );
      for (const row of [expectPresent(replies[0]), full]) {
        const transcript = JSON.stringify([row.data.process, row.text]);
        expect(
          [...transcript.matchAll(/piece (\d+)\/100/gu)].map((match) =>
            Number(match[1]),
          ),
        ).toEqual(read);
      }

      await until(
        () =>
          expectPresent(next).host.store.readValue(
            sqlText,
            "SELECT status FROM task WHERE id = ?",
            task.id,
          ) === "in_review",
        "the task to be in review",
      );
      expect(
        (await sessionsOf(next, host.id)).map((one) => one.hostId),
      ).toEqual([sessionId]);
    } finally {
      await next?.stop();
      await lab.stopDaemon();
      rmSync(lab.dir, { recursive: true, force: true });
    }
  });

  /** Whether a process is still there. */
  const living = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("with the host stopped, lets a session that is only open go in time, keeps the run's session to its turn's end and what it said until the host is back, and the run ends as the run it was", async () => {
    const lab = await yard(
      { runs: true, idleMs: 1000, unattendedMs: 1500 },
      usual,
    );
    const { world, addProject } = lab;
    let next: World | undefined;
    try {
      // A turn of the scripted CLI that outlasts the host's stop.
      longTurns(join(lab.home, "repo"), 100);
      const { host } = await lab.lab();
      const ssh = world.host.ssh;
      const said: {
        sessionId: string;
        record: { body?: { native?: Record<string, unknown> } };
      }[] = [];
      ssh.watch(host.machineId, (method, params) => {
        if (method === "session.record") {
          said.push(params as (typeof said)[number]);
        }
      });
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      // Another session on that machine, only open: a conversation's, never asked for a turn.
      const idle = await ssh.requireProgram(host.machineId).startSession(
        {
          hostId: "idle-1",
          runtimeId: "scripted",
          installation: {
            kind: "available",
            via: "executable",
            command: process.execPath,
            version: "0.0.0-test",
          },
          options: { cwd: lab.home },
        },
        30_000,
      );
      await until(
        () =>
          said.some(
            (one) =>
              one.sessionId === idle.sessionId &&
              one.record.body?.native?.pid !== undefined,
          ),
        "the CLI of the session only open",
      );
      const ready = said.find(
        (one) =>
          one.sessionId === idle.sessionId &&
          one.record.body?.native?.pid !== undefined,
      );
      const idleCli = ready?.record.body?.native?.pid;
      if (
        typeof idleCli !== "number" ||
        !Number.isInteger(idleCli) ||
        idleCli <= 0
      ) {
        throw new Error("Expected an idle CLI process id");
      }
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [
          { title: "Long", description: "Take your time.", assignee: far.id },
        ],
      });
      const task = expectPresent(made.tasks[0]);
      await until(
        () => runOf(world, task.id)?.session_id != null,
        "the run's session",
      );
      const sessionId = expectPresent(
        expectPresent(runOf(world, task.id)).session_id,
      );
      const native = nativeOf(world, sessionId);
      await world.follow(`sessions.${sessionId}`);
      await until(
        () => pieces(world, sessionId).length >= 3,
        "the first pieces",
        20_000,
      );
      const root = join(lab.home, ".yuki-remote");
      const letGoOf = (id: string): string[] =>
        readFileSync(join(root, "logs", "daemon.log"), "utf8")
          .split("\n")
          .filter(
            (line) =>
              line.includes("let go: open") &&
              line.includes(`"sessionId":"${id}"`),
          );

      // The host stops under the run, as Ctrl-C or a closed terminal stops it: nothing of the
      // host is connected from here on.
      await world.halt();
      // In time the session only open is let go, its CLI with it, where before it waited for
      // good. The run's is not touched: its turn goes on.
      await until(
        () => !living(idleCli),
        "the session only open to be let go",
        15_000,
      );
      expect(letGoOf(idle.sessionId)).toHaveLength(1);
      expect(letGoOf(native)).toEqual([]);
      expect(existsSync(join(root, "run", "agent-1.pid"))).toBe(true);
      // The turn ends, and still nobody comes: let go then. What it said in the turn was read by
      // nobody: the program keeps it, past its idle time, for the host that comes back.
      await until(
        () => letGoOf(native).length > 0,
        "the run's session to be let go after its turn",
        60_000,
      );
      await new Promise((resolve) => {
        setTimeout(resolve, 1500);
      });
      expect(existsSync(join(root, "run", "agent-1.pid"))).toBe(true);
      // The host starts again on the same directory: the connection comes up by itself, what the
      // turn said is read into the transcript, and the run ends as the run it was.
      next = await lab.again();
      await standing(next, host.id, "connected");
      await next.follow(`sessions.${sessionId}`);
      await expectMissedReport(next, task.id, sessionId);
      // The whole turn is in the transcript from its first piece, read from what the machine kept.
      await until(
        () => pieces(expectPresent(next), sessionId).length >= 100,
        "the whole turn on the page",
        10_000,
      );
      expect(pieces(next, sessionId).slice(0, 100)).toEqual(
        Array.from({ length: 100 }, (_value, at) => at + 1),
      );
    } finally {
      await next?.stop();
      await lab.stopDaemon();
      rmSync(lab.dir, { recursive: true, force: true });
    }
  });

  it("reads into the transcript the turn that ended on the machine while the host was stopped past the MCP hold window, and the run goes on from it", async () => {
    const lab = await yard({ runs: true, mcpHoldMs: 500 }, usual);
    const { world, addProject } = lab;
    let next: World | undefined;
    try {
      // A turn shorter than the host's stop.
      longTurns(join(lab.home, "repo"), 8);
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [{ title: "Short", description: "Be quick.", assignee: far.id }],
      });
      const task = expectPresent(made.tasks[0]);
      await until(
        () => runOf(world, task.id)?.session_id != null,
        "the run's session",
      );
      const sessionId = expectPresent(
        expectPresent(runOf(world, task.id)).session_id,
      );
      await world.follow(`sessions.${sessionId}`);
      await until(
        () => pieces(world, sessionId).length >= 1,
        "the first piece",
        20_000,
      );
      // The host stops under the turn. It ends there with the session left open: nobody is away
      // for long, and a session with nothing under way stays.
      await world.halt();
      await new Promise((resolve) => {
        setTimeout(resolve, 3000);
      });
      // The host starts again: the turn that went on there is read into the transcript, where
      // before it was passed over, and is the run's; its report could not reach the host that was
      // not there. The host must not start another turn to ask for it.
      next = await lab.again();
      await standing(next, host.id, "connected");
      await next.follow(`sessions.${sessionId}`);
      await expectMissedReport(next, task.id, sessionId);
      await until(
        () => pieces(expectPresent(next), sessionId).length >= 8,
        "the recovered turn on the page",
        10_000,
      );
      expect(pieces(next, sessionId)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    } finally {
      await next?.stop();
      await lab.stopDaemon();
      rmSync(lab.dir, { recursive: true, force: true });
    }
  });

  it("holds an offline finish_task MCP call across a brief host restart and completes the task once reconnected", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject } = lab;
    let next: World | undefined;
    try {
      // Short turn that finishes and invokes `finish_task` while the host is restarting.
      longTurns(join(lab.home, "repo"), 8);
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [
          {
            title: "HoldFinish",
            description: "Be quick and finish.",
            assignee: far.id,
          },
        ],
      });
      const task = expectPresent(made.tasks[0]);
      await until(
        () => runOf(world, task.id)?.session_id != null,
        "the run's session",
      );
      const sessionId = expectPresent(
        expectPresent(runOf(world, task.id)).session_id,
      );
      await world.follow(`sessions.${sessionId}`);
      await until(
        () => pieces(world, sessionId).length >= 1,
        "the first piece",
        20_000,
      );
      // Host restarts for ~3s (well within the default 25s MCP hold window).
      await world.halt();
      await new Promise((resolve) => {
        setTimeout(resolve, 3000);
      });
      next = await lab.again();
      await standing(next, host.id, "connected");
      await next.follow(`sessions.${sessionId}`);
      const run = await runIs(next, task.id, "completed");
      expect(run).toMatchObject({
        error: null,
        reported: 1,
        session_id: sessionId,
      });
      await until(
        () =>
          expectPresent(next).host.store.readValue(
            sqlText,
            "SELECT status FROM task WHERE id = ?",
            task.id,
          ) === "in_review",
        "the task to reach in_review via held finish_task",
      );
      await until(
        () => pieces(expectPresent(next), sessionId).length >= 8,
        "the full recovered turn on the page",
        10_000,
      );
      expect(pieces(next, sessionId)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    } finally {
      await next?.stop();
      await lab.stopDaemon();
      rmSync(lab.dir, { recursive: true, force: true });
    }
  });

  it("keeps a program of another build for what a session said that no host has read, until it is read, and takes its place at the next connection", async () => {
    const builds = await anotherBuild();
    const lab = await yard(
      {
        runs: true,
        bundle: builds.bundle,
        idleMs: 60_000,
        unattendedMs: 1500,
      },
      usual,
    );
    const { world, addProject } = lab;
    let next: World | undefined;
    try {
      longTurns(join(lab.home, "repo"), 20);
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [
          { title: "Kept", description: "Take your time.", assignee: far.id },
        ],
      });
      const task = expectPresent(made.tasks[0]);
      await until(
        () => runOf(world, task.id)?.session_id != null,
        "the run's session",
      );
      const sessionId = expectPresent(
        expectPresent(runOf(world, task.id)).session_id,
      );
      await world.follow(`sessions.${sessionId}`);
      await until(
        () => pieces(world, sessionId).length >= 2,
        "the first pieces",
        20_000,
      );
      // The host stops under the turn. The turn ends there, and with no host connected for the
      // time given the session is let go; what it said after the host stopped is kept there,
      // read by nobody.
      await world.halt();
      const daemonLog = (): string =>
        readFileSync(
          join(lab.home, ".yuki-remote", "logs", "daemon.log"),
          "utf8",
        );
      await until(
        () => daemonLog().includes("let go: open"),
        "the session to be let go on the machine",
        30_000,
      );
      // The host starts again with another build to put there. The one running is kept for what
      // no host has read, and reads it now, and the run ends as the run it was.
      next = await lab.again();
      await standing(next, host.id, "connected");
      const connection = () =>
        expectPresent(
          expectPresent(
            expectPresent(next)
              .sshHosts()
              .find((one) => one.id === host.id),
          ).connection,
        );
      expect(connection()).toMatchObject({
        remote: { version: builds.first.sha256 },
        program: { status: "update-pending", failure: null },
      });
      expect(
        (
          await next.call<SshHostResults["details"]>("sshHosts", "details", {
            hostId: host.id,
          })
        ).log,
      ).toContain(
        "the remote program there is another build with what a session said that no host has read yet: it is kept until it is read, and this build takes its place at the next connection",
      );
      await next.follow(`sessions.${sessionId}`);
      await expectMissedReport(next, task.id, sessionId);
      expect(pieces(next, sessionId).slice(0, 20)).toEqual(
        Array.from({ length: 20 }, (_value, at) => at + 1),
      );
      // Read now, and nothing under way: no new turn was started, so the
      // next connection puts the new build in its place at once, letting that session go.
      await next.call("sshHosts", "disconnect", { hostId: host.id });
      await next.call("sshHosts", "connect", { hostId: host.id });
      await standing(next, host.id, "connected");
      expect(connection()).toMatchObject({
        remote: { version: builds.another.sha256 },
        program: { status: "running", failure: null },
      });
    } finally {
      await next?.stop();
      await lab.stopDaemon();
      rmSync(lab.dir, { recursive: true, force: true });
      builds.close();
    }
  });

  it("reattaches a live restricted SSH Leader session after host restart instead of failing with already_exists", async () => {
    const lab = await yard({}, usual);
    const { world } = lab;
    let next: World | undefined;
    try {
      fakeClaude(lab);
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { agent } = await world.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "RemoteLeader", runtime: "claude", machineId: host.machineId },
      );
      const log = join(lab.dir, "leader-reconnect.log");
      writeFileSync(
        join(agent.home, ".yuki-script-cli.json"),
        JSON.stringify({
          TICK_MS: 10,
          COUNT: 2,
          INIT_MS: 50,
          TOOL: "call",
          LOG: log,
        }),
      );
      const { globalLeader } = await world.call<
        ConversationResults["ensureGlobalLeader"]
      >("conversations", "ensureGlobalLeader", { agentId: agent.id });
      await world.follow(`conversations.${globalLeader.conversationId}`);

      const firstSent = await world.send({
        conversationId: globalLeader.conversationId,
        text: "first leader turn",
      });
      const firstReply = await world.settled(
        globalLeader.conversationId,
        expectPresent(firstSent.replies[0]).id,
        "done",
      );
      expect(firstReply.text).toContain("The tool said:");
      const sessionId = await world.session(
        globalLeader.conversationId,
        agent.id,
      );
      const nativeId = nativeOf(world, sessionId);
      const startsBefore = readFileSync(log, "utf8")
        .split("\n")
        .filter(
          (line) => line.includes(" start ") && line.includes("--restricted"),
        );
      expect(startsBefore).toHaveLength(1);
      expect(startsBefore[0]).toContain("--strict-mcp-config");
      expect(startsBefore[0]).not.toContain("--dangerously-skip-permissions");

      // Restart host while the idle restricted Leader process remains alive on the remote daemon.
      await world.halt();
      next = await lab.again();
      await standing(next, host.id, "connected");
      expect(await sessionsOf(next, host.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            sessionId: nativeId,
            hostId: sessionId,
            runtimeId: "claude",
            live: true,
          }),
        ]),
      );

      // Sending a follow-up turn hits already_exists on session.start; host must verify
      // restricted === true and reattach the live Leader process with its yuki bridge.
      await next.follow(`conversations.${globalLeader.conversationId}`);
      const secondSent = await next.send({
        conversationId: globalLeader.conversationId,
        text: "second leader turn after reconnect",
      });
      const secondReply = await next.settled(
        globalLeader.conversationId,
        expectPresent(secondSent.replies[0]).id,
        "done",
      );
      expect(secondReply.text).toContain("The tool said:");
      expect(nativeOf(next, sessionId)).toBe(nativeId);
      const startsAfterRestart = readFileSync(log, "utf8")
        .split("\n")
        .filter(
          (line) => line.includes(" start ") && line.includes("--restricted"),
        );
      expect(startsAfterRestart).toHaveLength(1);

      // Same-host disconnect/reconnect after local handle release (warm RemoteRuntimes mirror):
      // session.start again hits already_exists and safely resumes the same restricted process.
      next.host.product.sessions.detachRemote();
      await next.call("sshHosts", "disconnect", { hostId: host.id });
      await standing(next, host.id, "disconnected");
      await next.call("sshHosts", "connect", { hostId: host.id });
      await standing(next, host.id, "connected");
      const thirdSent = await next.send({
        conversationId: globalLeader.conversationId,
        text: "third leader turn after in-process reconnect",
      });
      const thirdReply = await next.settled(
        globalLeader.conversationId,
        expectPresent(thirdSent.replies[0]).id,
        "done",
      );
      expect(thirdReply.text).toContain("The tool said:");
      expect(nativeOf(next, sessionId)).toBe(nativeId);
      const startsAfterReconnect = readFileSync(log, "utf8")
        .split("\n")
        .filter(
          (line) => line.includes(" start ") && line.includes("--restricted"),
        );
      expect(startsAfterReconnect).toHaveLength(1);
    } finally {
      await next?.stop();
      await lab.stopDaemon();
      rmSync(lab.dir, { recursive: true, force: true });
    }
  });
});

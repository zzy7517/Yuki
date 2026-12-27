/*
 * SSH session stream resilience: oversized records, sibling session isolation, and streams begun
 * again after session termination on the machine. Split out of `ssh-agents.test.ts` for parallel
 * Vitest execution.
 */
import { sqlText, sqlNumber } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentResults, TaskResults } from "@yuki/client-contracts";
import { describe, expect, it } from "vitest";
import {
  ENDED_THERE,
  fakeClaude,
  farAgent,
  goneFrom,
  longTurns,
  nativeOf,
  pieces,
  runIs,
  runOf,
  saidOf,
  sessionsOf,
  textOf,
} from "./ssh-agents-helpers";
import { usual, yard } from "./sshyard";
import { until } from "./world";

describe("SSH agent stream recovery", { timeout: 180_000 }, () => {
  it("is told of a record too large to come over the connection: it is left out there, the run goes on to its end, and the page has the rest", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject } = lab;
    try {
      // The CLI's second piece alone makes a record over 4 MiB.
      longTurns(join(lab.home, "repo"), 4, { BIG_BYTES: 3 * 1024 * 1024 });
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [{ title: "Big", description: "Say a lot.", assignee: far.id }],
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
      // Where before, nothing after that record ever came: the run went on "working" with no
      // end and no word, and the machine's stream stayed stuck.
      const run = await runIs(world, task.id, "completed");
      expect(run).toMatchObject({ error: null, reported: 1 });
      await until(
        () => pieces(world, sessionId).length >= 3,
        "the turn's other pieces on the page",
        20_000,
      );
      expect(pieces(world, sessionId)).toEqual([1, 3, 4]);
      expect(textOf(world, sessionId)).not.toContain("xxxxxxxxxx");
      await until(
        () =>
          world.host.store.readValue(
            sqlText,
            "SELECT status FROM task WHERE id = ?",
            task.id,
          ) === "in_review",
        "the task to be in review",
      );
      // Said in the Details of the host; and the record in its place was taken as any record is.
      const log = (await lab.details(host.id)).log;
      expect(log).toContain("was too large to come over the connection");
      expect(log).not.toContain("a handler of session.record threw");
      await lab.disconnect(host.id);
    } finally {
      await lab.close();
    }
  });

  it("ends nothing of a run by another session of the machine ending, and the run reads to its end", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject, close } = lab;
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      // A conversation on the machine, with the short turns; its session stays there, idle.
      const chat = await world.workerChat(project.id, far.id);
      const { replies } = await world.send({
        conversationId: chat.id,
        text: "Say hello from over there.",
      });
      await world.settled(chat.id, expectPresent(replies[0]).id, "done");
      const chatNative = nativeOf(world, await world.session(chat.id, far.id));
      // A task whose turn is long, and going, in a session of its own.
      longTurns(join(lab.home, "repo"), 160);
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            { title: "Long", description: "Take your time.", assignee: far.id },
          ],
        },
      );
      const task = expectPresent(tasks[0]);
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
      // The conversation's session is ended, as one is from the host's Details: the machine says
      // that one is over, and the run's session is another one.
      await world.call("sshHosts", "stopSession", {
        hostId: host.id,
        sessionId: chatNative,
      });
      await goneFrom(world, host.id, chatNative);
      await new Promise((resolve) => {
        setTimeout(resolve, 1500);
      });
      expect(runOf(world, task.id)?.status).toBe("running");
      // Its turn says on to its end: the run is the run it was, with nothing of a failure in it.
      const run = await runIs(world, task.id, "completed");
      expect(run).toMatchObject({ error: null, session_id: sessionId });
      await until(
        () => pieces(world, sessionId).length === 160,
        "the whole turn",
        10_000,
      );
      expect(pieces(world, sessionId)).toEqual(
        Array.from({ length: 160 }, (_value, at) => at + 1),
      );
      expect(textOf(world, sessionId)).not.toMatch(ENDED_THERE);
    } finally {
      await close();
    }
  });

  it("reads a stream begun again on the machine from its first record: a conversation's session ended there goes on in its next turn, with the program replaced meanwhile and the connection going under the turn", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject, close } = lab;
    try {
      // The fake `claude` through oar's own Claude adapter: a conversation opened where it left
      // off is opened under the same session id on the machine, and numbered from 0 again.
      fakeClaude(lab);
      const trace = join(lab.dir, "leader-args");
      longTurns(join(lab.home, "repo"), 40, { LOG: trace });
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = (
        await world.call<AgentResults["create"]>("agents", "create", {
          name: "Far",
          runtime: "claude",
          machineId: host.machineId,
        })
      ).agent;
      /** The pieces a session's transcript says from its `from`-th row on. */
      const piecesAfter = (sessionId: string, from: number): number[] =>
        [
          ...world
            .transcript(sessionId)
            .slice(from)
            .map((row) => saidOf(row.message))
            .join("\n")
            .matchAll(/piece (\d+)\/\d+/gu),
        ].map((one) => Number(one[1]));

      // A conversation's first turn, read to its end.
      const conversation = await world.conversation(project.id, [far.id]);
      const first = await world.send({
        conversationId: conversation.id,
        text: "Say hello from over there.",
      });
      await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "done",
      );
      const session = await world.session(conversation.id, far.id);
      await until(
        () => piecesAfter(session, 0).length === 40,
        "the whole first turn in the transcript",
        20_000,
      );
      const native = nativeOf(world, session);
      expect(await sessionsOf(world, host.id)).toEqual([
        expect.objectContaining({
          sessionId: native,
          hostId: session,
          live: true,
        }),
      ]);
      const before = world.transcript(session).length;

      // The session ends on the machine, as the idle timer ends an idle one after ten minutes,
      // and the program there is replaced (a new build, a machine started again). The next turn
      // opens the conversation where it left off, under the same id there: a new stream, read
      // from its first record.
      await world.call("sshHosts", "stopSession", {
        hostId: host.id,
        sessionId: native,
      });
      await goneFrom(world, host.id, native);
      await lab.disconnect(host.id);
      await lab.standing(host.id, "disconnected");
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const second = await world.send({
        conversationId: conversation.id,
        text: "Say hello once more from over there.",
      });
      // The connection goes under the turn: the host attaches again where the new stream stands
      // (not past its end, as the old stream's place would be) and reads the turn whole.
      await until(
        () => piecesAfter(session, before).length >= 3,
        "the second turn's first pieces",
        30_000,
      );
      lab.ssh.drop();
      await lab.standing(host.id, "reconnecting");
      await lab.standing(host.id, "connected");
      await world.settled(
        conversation.id,
        expectPresent(second.replies[0]).id,
        "done",
      );
      await until(
        () => piecesAfter(session, before).length === 40,
        "the whole second turn in the transcript",
        20_000,
      );
      expect(piecesAfter(session, before)).toEqual(
        Array.from({ length: 40 }, (_value, at) => at + 1),
      );
      // Both turns are in the transcript, each as it was asked and as it was answered.
      expect(
        world.transcript(session).filter((row) => row.message.role === "user"),
      ).toEqual([
        expect.objectContaining({
          message: expect.objectContaining({
            content: expect.stringContaining("Say hello from over there."),
          }),
        }),
        expect.objectContaining({
          message: expect.objectContaining({
            content: expect.stringContaining(
              "Say hello once more from over there.",
            ),
          }),
        }),
      ]);
      expect(textOf(world, session)).not.toMatch(ENDED_THERE);
      // What the host keeps of the session is the new stream alone, from its first record, and
      // the client's book of it says where that stream stands.
      const mirror = expectPresent(
        world.host.ssh.runtimes(host.machineId).mirrorOf(native),
      );
      const records = mirror.kernel.records();
      expect(records.map((one) => one.seq)).toEqual(
        Array.from({ length: records.length }, (_value, at) => at),
      );
      expect(JSON.stringify(records)).toContain("once more");
      expect(
        expectPresent(world.host.ssh.program(host.machineId)).sessions.get(
          native,
        ),
      ).toMatchObject({
        hostId: session,
        dead: false,
        lastSeq: mirror.lastSeq,
      });

      // Nothing of it was a failure: not in the host's log, not in the host's Details.
      expect(world.logs.join("\n")).not.toMatch(
        /records did not come|past the end/u,
      );
      const details = await lab.details(host.id);
      expect(details.host.connection).toMatchObject({
        status: "connected",
        program: { status: "running" },
      });
      expect(details.log).not.toMatch(
        /past the end|records did not come|\(error\)|connection failed/u,
      );
      const launches = readFileSync(trace, "utf8")
        .split("\n")
        .filter((line) => line.includes("start {") && line.includes('"-p"'));
      expect(launches.length).toBeGreaterThanOrEqual(2);
      // A chat of a project is never a Leader's: its turns run with the ordinary run of the
      // tools, not the read-only restrictions of the door.
      for (const line of launches) {
        expect(line).toContain("--dangerously-skip-permissions");
        expect(line).not.toContain("--restricted");
        expect(line).not.toContain("--strict-mcp-config");
      }
    } finally {
      await close();
    }
  });

  it("reads a task's stream begun again the same way: its session ended on the machine, the run a comment wakes goes on in it, with the host's tools over its bridge again, and reports", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject, close } = lab;
    try {
      // The fake `claude` through oar's own Claude adapter, in a task's session opened with the
      // host's tools over MCP.
      fakeClaude(lab);
      longTurns(join(lab.home, "repo"), 40, { RESUME_NOTIFICATION: true });
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = (
        await world.call<AgentResults["create"]>("agents", "create", {
          name: "Again",
          runtime: "claude",
          machineId: host.machineId,
        })
      ).agent;
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [
          {
            title: "Again",
            description: "Say hi, then call finish_task with a summary.",
            assignee: far.id,
          },
        ],
      });
      const task = expectPresent(made.tasks[0]);
      const run = await runIs(world, task.id, "completed");
      expect(run).toMatchObject({ error: null, reported: 1 });
      await until(
        () =>
          world.host.store.readValue(
            sqlText,
            "SELECT status FROM task WHERE id = ?",
            task.id,
          ) === "in_review",
        "the task to be in review",
      );
      const runSession = expectPresent(run.session_id);
      await world.follow(`sessions.${runSession}`);
      await until(
        () => textOf(world, runSession).includes("The tool said:"),
        "the first run's whole turn on the page",
        10_000,
      );
      const rows = world.transcript(runSession).length;
      const runNative = nativeOf(world, runSession);

      // The session ends on the machine, as the idle timer ends an idle one after ten minutes.
      // The comment wakes a run in the same session: opened where it left off, under the same
      // id there, with the host's tools again.
      await world.call("sshHosts", "stopSession", {
        hostId: host.id,
        sessionId: runNative,
      });
      await goneFrom(world, host.id, runNative);
      await world.sendTask(task.id, {
        text: "Say hi once more, then call finish_task again with a summary.",
      });
      await until(
        () =>
          world.host.store.readValue(
            sqlNumber,
            "SELECT COUNT(*) FROM task_run WHERE task_id = ? AND status IN ('completed', 'failed')",
            task.id,
          ) === 2,
        "the continuation run to complete",
        90_000,
      );
      expect(runOf(world, task.id)).toMatchObject({
        status: "completed",
        reported: 1,
      });
      await until(
        () =>
          world.host.store.readValue(
            sqlText,
            "SELECT status FROM task WHERE id = ?",
            task.id,
          ) === "in_review",
        "the task to be in review again",
      );
      await until(
        () => textOf(world, runSession).split("The tool said:").length === 3,
        "the continuation's words in the task's transcript",
        10_000,
      );
      expect(world.transcript(runSession).length).toBeGreaterThan(rows + 1);
      expect(textOf(world, runSession)).not.toMatch(ENDED_THERE);
      // The stream the host keeps of the session is the new one, from its first record.
      const records = expectPresent(
        world.host.ssh.runtimes(host.machineId).mirrorOf(runNative),
      ).kernel.records();
      expect(records.map((one) => one.seq)).toEqual(
        Array.from({ length: records.length }, (_value, at) => at),
      );
      expect(JSON.stringify(records)).toContain("once more");
      expect(JSON.stringify(records)).toContain("input_queued");
      // Nothing of it was a failure: not in the host's log, not in the host's Details, and no
      // MCP server of the CLI's was turned away from its bridge on the machine.
      expect(world.logs.join("\n")).not.toMatch(
        /records did not come|past the end/u,
      );
      const details = await lab.details(host.id);
      expect(details.host.connection).toMatchObject({
        status: "connected",
        program: { status: "running" },
      });
      expect(details.log).not.toMatch(
        /past the end|records did not come|\(error\)|connection failed/u,
      );
      expect(
        readFileSync(
          join(lab.home, ".yuki-remote", "logs", "daemon.log"),
          "utf8",
        ),
      ).not.toContain("shim asked for an unknown bridge");
    } finally {
      await close();
    }
  });
});

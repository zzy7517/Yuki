/*
 * Temporary sessions in a task's real working directory (`taskWorkspace.sessionCreate`,
 * `taskWorkspace.sessionList`) over the real wire:
 *
 * - Both temporary sessions and PTY terminals resolve their working directory from the task's
 *   binding (real worktree, distinct from the main repository) and never accept client paths.
 * - Multiple independent temporary sessions support multi-turn chat, runtime/agent switching on
 *   the same machine, and strict isolation from the main execution chat, task state machine,
 *   sidebar list, and host task/Leader MCP tools.
 * - Two tasks never share or leak temporary sessions or terminals.
 * - Cleaned-up directories, unreadable permissions, and offline SSH machines are refused
 *   explicitly without falling back to the project root or the wrong machine.
 */
import { expectPresent } from "../../../test/expect-present";
import type {
  BoardTaskDetail,
  ConversationInfo,
  TaskWorkspaceResults,
  ConversationSummary,
  MemberView,
  MessageView,
  TaskResults,
  TimelineSection,
  WorkspaceSessionInfo,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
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
import { join } from "node:path";
import { assert, describe, expect, it } from "vitest";
import { connect } from "./client";
import { ptyBackend } from "../src/terminal/pty";
import { registryOf, runtimeOf, section, until, World } from "./world";
import { usual, yard } from "./sshyard";

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
      stdio: "ignore",
    });
  git(["init", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "# Main Repo\n");
  git(["add", "."]);
  git(["commit", "-m", "init"]);
}

interface ObservedTurn {
  cwd: string | undefined;
  input: string;
  mcpCount: number;
}

describe("task temporary sessions", () => {
  it("only commits the first accepted message, even across retries, discard and restart", async () => {
    const options = {
      timer: false,
      taskRuns: false,
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          turn.say("ok");
        }),
      ),
    };
    let world = await World.start(options);
    try {
      const { project } = await world.project();
      const worker = await world.agent("Worker");
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            { title: "Local", description: "Local test", assignee: worker.id },
          ],
        },
      );
      const taskId = tasks[0]?.id;
      assert.isDefined(taskId);
      const ops = world.client.state().ops;
      expect(ops).toContain("taskWorkspace.sessionCreate");
      expect(ops).toContain("taskWorkspace.sessionList");
      expect(ops).toContain("taskWorkspace.sessionHistory");
      expect(ops).toContain("taskWorkspace.sessionDiscard");
      const draft = async () =>
        (
          await world.call<TaskWorkspaceResults["sessionCreate"]>(
            "taskWorkspace",
            "sessionCreate",
            { taskId },
          )
        ).session.conversationId;
      const list = async () =>
        (
          await world.call<TaskWorkspaceResults["sessionList"]>(
            "taskWorkspace",
            "sessionList",
            { taskId },
          )
        ).sessions.map((one) => one.conversationId);
      const history = async () =>
        (
          await world.call<TaskWorkspaceResults["sessionHistory"]>(
            "taskWorkspace",
            "sessionHistory",
            {},
          )
        ).sessions;
      const stored = () =>
        world.host.store.all(
          "SELECT id FROM conversation WHERE workspace_task_id = ?",
          taskId,
        );
      const abandoned = await draft();
      const conversationId = await draft();
      expect(stored()).toEqual([]);
      expect(await list()).toEqual([]);
      expect(await history()).toEqual([]);
      const discard = (id: string) =>
        world.call("taskWorkspace", "sessionDiscard", {
          taskId,
          conversationId: id,
        });
      expect(await discard(abandoned)).toEqual({ discarded: true });
      await expect(
        world.send({ conversationId: abandoned, text: "late" }),
      ).rejects.toMatchObject({ problem: { code: "unknown_conversation" } });
      const send = (text: string, attachments: string[] = []) =>
        world.call("conversations", "send", {
          conversationId,
          text,
          attachments,
          clientId: "same-input",
        });
      await expect(send("   ")).rejects.toMatchObject({
        problem: { code: "empty" },
      });
      await expect(send("failed", ["missing"])).rejects.toMatchObject({
        problem: { code: "unknown_attachment" },
      });
      expect(stored()).toEqual([]);
      expect(await list()).toEqual([]);
      await world.call("conversations", "attach", {
        conversationId,
        uploadId: "sample-file",
        name: "a.txt",
        index: 0,
        data: "YQ==",
        last: true,
      });
      expect(stored()).toEqual([]);
      const other = connect(`${world.host.url.replace("http://", "ws://")}/ws`);
      try {
        await other.greeted;
        await Promise.all([
          send("accepted", ["sample-file"]),
          other.wire.call("conversations", "send", {
            conversationId,
            text: "accepted",
            attachments: ["sample-file"],
            clientId: "same-input",
          }),
        ]);
      } finally {
        other.close();
      }
      expect(await discard(conversationId)).toEqual({ discarded: false });
      expect(await list()).toEqual([conversationId]);
      expect(stored()).toEqual([{ id: conversationId }]);
      const userRows = () =>
        world.host.store.all(
          "SELECT text FROM message WHERE conversation_id = ? AND author = 'user'",
          conversationId,
        );
      expect(userRows()).toEqual([{ text: "accepted" }]);
      expect(await history()).toMatchObject([
        { conversationId, taskId, name: "accepted" },
      ]);
      await world.call("tasks", "archive", { taskId });
      const archived = await history();
      expect(archived).toHaveLength(1);
      expect(archived).toEqual(
        (
          await world.call<TaskWorkspaceResults["sessionList"]>(
            "taskWorkspace",
            "sessionList",
            { taskId },
          )
        ).sessions,
      );
      const lost = await draft();
      await world.halt();
      world = await World.start({ ...options, dataDir: world.dataDir });
      expect(await list()).toEqual([conversationId]);
      expect(stored()).toEqual([{ id: conversationId }]);
      expect(await history()).toMatchObject([
        { conversationId, taskId, name: "accepted" },
      ]);
      expect(
        world.host.product.tasks.board.find(taskId)?.archivedAt,
      ).toBeTruthy();
      const resume = (resumeId: string) =>
        world.call<TaskWorkspaceResults["sessionCreate"]>(
          "taskWorkspace",
          "sessionCreate",
          { taskId, resumeId },
        );
      expect((await resume(conversationId)).session.draft).toBeUndefined();
      expect((await resume(lost)).session).toMatchObject({
        conversationId: lost,
        draft: true,
      });
      await expect(resume("../invalid")).rejects.toMatchObject({
        problem: { code: "bad_args" },
      });
      expect(await list()).toEqual([conversationId]);
      await send("accepted", ["sample-file"]);
      expect(userRows()).toEqual([{ text: "accepted" }]);
      await world.follow(`conversations.${conversationId}`);
      expect(
        section<TimelineSection>(
          world.client,
          `conversations.${conversationId}`,
          "timeline",
        )?.messages[0]?.text,
      ).toBe("accepted");
      // Older hosts persisted empty sessions on create. Keep the row, omit it from global history.
      const conversations = world.host.product.engine.conversations;
      conversations.insertWorkspaceDraft({
        ...conversations.require(conversationId),
        id: "legacy-empty",
        lastSeq: 0,
        readSeq: 0,
      });
      expect(await list()).toContain("legacy-empty");
      expect((await history()).map((one) => one.conversationId)).toEqual([
        conversationId,
      ]);
    } finally {
      await world.stop();
    }
  });

  it("runs temporary sessions and terminals in the exact same task worktree, distinct from the main repo, isolated from the main task", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-temp-sessions-"));
    const repo = join(root, "main-repo");
    initGitRepo(repo);

    const turns: ObservedTurn[] = [];
    const runtime = runtimeOf("claude", (turn) => {
      const cwd = turn.options.cwd;
      const markerPath = cwd ? join(cwd, "TASK_ONLY_MARKER.txt") : "";
      const marker =
        markerPath && existsSync(markerPath)
          ? readFileSync(markerPath, "utf8").trim()
          : "NO_MARKER";
      turns.push({
        cwd,
        input: turn.input,
        mcpCount: turn.options.mcpServers?.length ?? 0,
      });
      turn.say(`CWD=${cwd} MARKER=${marker} ECHO=${turn.input}`);
    });

    const world = await World.start({
      dataDir: join(root, "data"),
      timer: false,
      runtimes: registryOf(runtime),
    });
    try {
      const { project } = await world.project(repo);
      const worker = await world.agent("Worker");
      const helper = await world.agent("Helper");
      // Make Worker ALSO the global Leader to prove temp sessions never apply Leader restrictions.
      await world.call("conversations", "ensureGlobalLeader", {
        agentId: worker.id,
      });

      // Create two tasks on the same repository, each getting its own real worktree.
      const created = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "Task One",
              description: "Work in tree 1",
              assignee: worker.id,
            },
            {
              title: "Task Two",
              description: "Work in tree 2",
              assignee: worker.id,
            },
          ],
        },
      );
      const task1 = expectPresent(created.tasks[0]);
      const task2 = expectPresent(created.tasks[1]);

      // Wait until both tasks have created their real worktrees (and finished their initial turns).
      world.client.wire.subscribe(`tasks.${task1.id}`);
      world.client.wire.subscribe(`tasks.${task2.id}`);
      await until(() => {
        const d1 = section<BoardTaskDetail>(
          world.client,
          `tasks.${task1.id}`,
          "task",
        );
        const d2 = section<BoardTaskDetail>(
          world.client,
          `tasks.${task2.id}`,
          "task",
        );
        return Boolean(d1?.workspace?.path && d2?.workspace?.path);
      }, "both tasks to prepare their worktrees");

      const detail1 = expectPresent(
        section<BoardTaskDetail>(world.client, `tasks.${task1.id}`, "task"),
      );
      const detail2 = expectPresent(
        section<BoardTaskDetail>(world.client, `tasks.${task2.id}`, "task"),
      );
      const wt1 = expectPresent(expectPresent(detail1.workspace).path);
      const wt2 = expectPresent(expectPresent(detail2.workspace).path);
      expect(wt1).not.toBe(repo);
      expect(wt2).not.toBe(repo);
      expect(wt1).not.toBe(wt2);

      // Write a unique file into each task's worktree (absent from main repo).
      writeFileSync(join(wt1, "TASK_ONLY_MARKER.txt"), "ONLY_IN_TASK_1\n");
      writeFileSync(join(wt2, "TASK_ONLY_MARKER.txt"), "ONLY_IN_TASK_2\n");
      expect(existsSync(join(repo, "TASK_ONLY_MARKER.txt"))).toBe(false);

      // Wait for Task 1's main execution chat initial turn to settle so we can check non-interference.
      const mainChatId1 = expectPresent(detail1.executionConversationId);
      world.client.wire.subscribe(`conversations.${mainChatId1}`);
      await until(() => {
        const tl = section<TimelineSection>(
          world.client,
          `conversations.${mainChatId1}`,
          "timeline",
        );
        return Boolean(
          tl?.messages.some((m) => m.author === "agent" && m.status === "done"),
        );
      }, "task 1 main turn to finish");
      const mainStatusBefore = expectPresent(
        section<BoardTaskDetail>(world.client, `tasks.${task1.id}`, "task"),
      ).status;
      const mainMessagesBefore = expectPresent(
        section<TimelineSection>(
          world.client,
          `conversations.${mainChatId1}`,
          "timeline",
        ),
      ).messages.length;
      const sidebarBefore = expectPresent(
        section<ConversationSummary[]>(world.client, "conversations", "list"),
      ).map((c) => c.id);

      // 1. Create two independent temporary sessions on Task 1.
      const s1Res = await world.call<{ session: WorkspaceSessionInfo }>(
        "taskWorkspace",
        "sessionCreate",
        { taskId: task1.id },
      );
      const s2Res = await world.call<{ session: WorkspaceSessionInfo }>(
        "taskWorkspace",
        "sessionCreate",
        { taskId: task1.id },
      );
      const s1 = s1Res.session;
      const s2 = s2Res.session;
      expect(s1.conversationId).not.toBe(s2.conversationId);
      expect(s1.conversationId).not.toBe(mainChatId1);
      expect(s1.taskId).toBe(task1.id);

      // Temporary sessions must NEVER appear in the sidebar conversation list.
      const sidebarAfter = expectPresent(
        section<ConversationSummary[]>(world.client, "conversations", "list"),
      ).map((c) => c.id);
      expect(sidebarAfter).toEqual(sidebarBefore);
      expect(sidebarAfter).not.toContain(s1.conversationId);
      expect(sidebarAfter).not.toContain(s2.conversationId);

      // 2. Multi-turn chat in Temp Session 1: verify real worktree cwd, unique file, and zero MCP task tools.
      world.client.wire.subscribe(`conversations.${s1.conversationId}`);
      world.client.wire.subscribe(`conversations.${s2.conversationId}`);
      await until(
        () =>
          Boolean(
            section<ConversationInfo>(
              world.client,
              `conversations.${s1.conversationId}`,
              "info",
            ),
          ),
        "temp session 1 draft info to arrive",
      );
      const s1DraftInfo = expectPresent(
        section<ConversationInfo>(
          world.client,
          `conversations.${s1.conversationId}`,
          "info",
        ),
      );
      expect(s1DraftInfo.abilities?.reset).toBe("chat");
      expect(s1DraftInfo.abilities?.switchAgent).toBe(true);
      expect(s1DraftInfo.workspaceTask).toMatchObject({
        taskId: task1.id,
        number: task1.number,
        title: task1.title,
        archived: false,
      });
      const turnsBefore = turns.length;

      await world.call("conversations", "send", {
        conversationId: s1.conversationId,
        text: "turn-1-check",
      });
      await until(() => {
        const tl = section<TimelineSection>(
          world.client,
          `conversations.${s1.conversationId}`,
          "timeline",
        );
        return Boolean(
          tl?.messages.some(
            (m) =>
              m.author === "agent" &&
              m.status === "done" &&
              m.text.includes("turn-1-check"),
          ),
        );
      }, "temp session 1 turn 1 to finish");

      await world.call("conversations", "send", {
        conversationId: s1.conversationId,
        text: "turn-2-followup",
      });
      await until(() => {
        const tl = section<TimelineSection>(
          world.client,
          `conversations.${s1.conversationId}`,
          "timeline",
        );
        return Boolean(
          tl?.messages.some(
            (m) =>
              m.author === "agent" &&
              m.status === "done" &&
              m.text.includes("turn-2-followup"),
          ),
        );
      }, "temp session 1 turn 2 to finish");

      const s1Turns = turns.slice(turnsBefore);
      expect(s1Turns).toHaveLength(2);
      expect(expectPresent(s1Turns[0]).cwd).toBe(wt1);
      expect(expectPresent(s1Turns[1]).cwd).toBe(wt1);
      // Zero host MCP tools mounted on temporary session turns.
      expect(expectPresent(s1Turns[0]).mcpCount).toBe(0);
      expect(expectPresent(s1Turns[1]).mcpCount).toBe(0);
      const s1SessionId = expectPresent(
        expectPresent(
          section<MemberView[]>(
            world.client,
            `conversations.${s1.conversationId}`,
            "members",
          ),
        )[0],
      ).sessionId;
      const mainSessionId = expectPresent(
        expectPresent(
          section<MemberView[]>(
            world.client,
            `conversations.${mainChatId1}`,
            "members",
          ),
        )[0],
      ).sessionId;
      expect(s1SessionId).toBeTruthy();
      expect(s1SessionId).not.toBe(mainSessionId);

      const s1Replies = expectPresent(
        section<TimelineSection>(
          world.client,
          `conversations.${s1.conversationId}`,
          "timeline",
        ),
      ).messages.filter((m): m is MessageView => m.author === "agent");
      expect(expectPresent(s1Replies[0]).text).toContain("ONLY_IN_TASK_1");
      expect(expectPresent(s1Replies[1]).text).toContain("turn-2-followup");
      // Persisted task-workspace free chats support unified resetContext and switchAgent, and appear in conversations.list with workspaceTask metadata.
      const s1SavedInfo = expectPresent(
        section<ConversationInfo>(
          world.client,
          `conversations.${s1.conversationId}`,
          "info",
        ),
      );
      expect(s1SavedInfo.abilities?.reset).toBe("chat");
      expect(s1SavedInfo.abilities?.switchAgent).toBe(true);
      expect(s1SavedInfo.workspaceTask).toMatchObject({
        taskId: task1.id,
        number: task1.number,
        title: task1.title,
        archived: false,
      });
      const listed = expectPresent(
        section<ConversationSummary[]>(world.client, "conversations", "list"),
      );
      expect(
        listed.find((c) => c.id === s1.conversationId)?.workspaceTask,
      ).toMatchObject({
        taskId: task1.id,
        number: task1.number,
        title: task1.title,
        archived: false,
      });
      expect(
        await world.call("conversations", "resetContext", {
          conversationId: s1.conversationId,
        }),
      ).toEqual({ cleared: 1, conversations: [s1.conversationId] });

      // 3. Switch agent/runtime on Temp Session 2 in draft state AND after sending a message.
      await world.call("conversations", "setSteward", {
        conversationId: s2.conversationId,
        agentId: helper.id,
      });
      await until(
        () =>
          section<ConversationInfo>(
            world.client,
            `conversations.${s2.conversationId}`,
            "info",
          )?.stewardId === helper.id,
        "temp session 2 draft info to reflect switched agent",
      );
      expect(
        section<ConversationInfo>(
          world.client,
          `conversations.${s2.conversationId}`,
          "info",
        )?.leaderId,
      ).toBe(helper.id);
      expect(
        section<MemberView[]>(
          world.client,
          `conversations.${s2.conversationId}`,
          "members",
        )?.[0]?.agentId,
      ).toBe(helper.id);
      await world.call("conversations", "send", {
        conversationId: s2.conversationId,
        text: "s2-independent",
      });
      await until(() => {
        const tl = section<TimelineSection>(
          world.client,
          `conversations.${s2.conversationId}`,
          "timeline",
        );
        return Boolean(
          tl?.messages.some(
            (m) =>
              m.author === "agent" &&
              m.agentId === helper.id &&
              m.status === "done" &&
              m.text.includes("s2-independent"),
          ),
        );
      }, "temp session 2 turn to finish");
      const s2Turn = expectPresent(turns.at(-1));
      expect(s2Turn.cwd).toBe(wt1);
      const s2SessionId = expectPresent(
        expectPresent(
          section<MemberView[]>(
            world.client,
            `conversations.${s2.conversationId}`,
            "members",
          ),
        )[0],
      ).sessionId;
      expect(s2SessionId).toBeTruthy();
      expect(s2SessionId).not.toBe(s1SessionId);
      expect(s2SessionId).not.toBe(mainSessionId);
      expect(s2Turn.mcpCount).toBe(0);

      // Switch agent AGAIN after sending messages (persisted temp session) and verify next reply runs as the new agent.
      await world.call("conversations", "setSteward", {
        conversationId: s2.conversationId,
        agentId: worker.id,
      });
      await until(
        () =>
          section<ConversationInfo>(
            world.client,
            `conversations.${s2.conversationId}`,
            "info",
          )?.stewardId === worker.id,
        "temp session 2 persisted info to reflect switched agent",
      );
      expect(
        section<MemberView[]>(
          world.client,
          `conversations.${s2.conversationId}`,
          "members",
        )?.[0]?.agentId,
      ).toBe(worker.id);
      await world.call("conversations", "send", {
        conversationId: s2.conversationId,
        text: "s2-after-switch",
      });
      await until(() => {
        const tl = section<TimelineSection>(
          world.client,
          `conversations.${s2.conversationId}`,
          "timeline",
        );
        return Boolean(
          tl?.messages.some(
            (m) =>
              m.author === "agent" &&
              m.agentId === worker.id &&
              m.status === "done" &&
              m.text.includes("s2-after-switch"),
          ),
        );
      }, "temp session 2 post-switch turn to finish");
      const s2PostSwitchTurn = expectPresent(turns.at(-1));
      expect(s2PostSwitchTurn.cwd).toBe(wt1);
      expect(s2PostSwitchTurn.mcpCount).toBe(0);
      expect(
        expectPresent(
          expectPresent(
            section<MemberView[]>(
              world.client,
              `conversations.${s2.conversationId}`,
              "members",
            ),
          )[0],
        ).sessionId,
      ).not.toBe(s2SessionId);

      // Verify Task 1's main execution chat, executor, and task status were NEVER modified!
      const mainDetailAfter = expectPresent(
        section<BoardTaskDetail>(world.client, `tasks.${task1.id}`, "task"),
      );
      expect(mainDetailAfter.status).toBe(mainStatusBefore);
      expect(mainDetailAfter.assigneeAgentId).toBe(worker.id);
      const mainMessagesAfter = expectPresent(
        section<TimelineSection>(
          world.client,
          `conversations.${mainChatId1}`,
          "timeline",
        ),
      ).messages.length;
      expect(mainMessagesAfter).toBe(mainMessagesBefore);

      // 4. Verify a real PTY terminal on Task 1 runs in the EXACT SAME worktree directory and sees TASK_ONLY_MARKER.txt!
      if (ptyBackend()) {
        const term = await world.call<{ terminalId: string }>(
          "taskWorkspace",
          "terminalOpen",
          { taskId: task1.id, cols: 90, rows: 30 },
        );
        const out: string[] = [];
        world.client.wire.onEvent(
          `taskWorkspace.terminals.${term.terminalId}`,
          (event) => {
            if (event.name === "data") {
              out.push((event.data as { text: string }).text);
            }
          },
        );
        world.client.wire.subscribe(
          `taskWorkspace.terminals.${term.terminalId}`,
        );
        await world.call("taskWorkspace", "terminalInput", {
          taskId: task1.id,
          terminalId: term.terminalId,
          data: "pwd && cat TASK_ONLY_MARKER.txt\n",
        });
        await until(
          () =>
            out.join("").includes(wt1) &&
            out.join("").includes("ONLY_IN_TASK_1"),
          "terminal pwd and unique marker file in task 1 worktree",
        );
        // Task 2 cannot reach Task 1's terminal.
        await expect(
          world.call("taskWorkspace", "terminalAttach", {
            taskId: task2.id,
            terminalId: term.terminalId,
          }),
        ).rejects.toMatchObject({ problem: { code: "no_terminal" } });
        await world.call("taskWorkspace", "terminalClose", {
          taskId: task1.id,
          terminalId: term.terminalId,
        });
      }

      // 5. Task 2 isolation: Task 2 lists only its own temp session and runs in wt2 (ONLY_IN_TASK_2).
      const t2Session = (
        await world.call<{ session: WorkspaceSessionInfo }>(
          "taskWorkspace",
          "sessionCreate",
          { taskId: task2.id },
        )
      ).session;
      const list1 = await world.call<{ sessions: WorkspaceSessionInfo[] }>(
        "taskWorkspace",
        "sessionList",
        { taskId: task1.id },
      );
      const list2 = await world.call<{ sessions: WorkspaceSessionInfo[] }>(
        "taskWorkspace",
        "sessionList",
        { taskId: task2.id },
      );
      expect(list1.sessions.map((s) => s.conversationId)).toEqual([
        s1.conversationId,
        s2.conversationId,
      ]);
      expect(list2.sessions).toEqual([]);

      world.client.wire.subscribe(`conversations.${t2Session.conversationId}`);
      await world.call("conversations", "send", {
        conversationId: t2Session.conversationId,
        text: "task2-check",
      });
      await until(() => {
        const tl = section<TimelineSection>(
          world.client,
          `conversations.${t2Session.conversationId}`,
          "timeline",
        );
        return Boolean(
          tl?.messages.some(
            (m) =>
              m.author === "agent" &&
              m.status === "done" &&
              m.text.includes("ONLY_IN_TASK_2"),
          ),
        );
      }, "task 2 temp session to read task 2 marker");
      expect(expectPresent(turns.at(-1)).cwd).toBe(wt2);

      // 6. Permission denied (unreadable worktree) refuses creation & send without falling back to project root.
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        chmodSync(wt2, 0o000);
        try {
          await expect(
            world.call("taskWorkspace", "sessionCreate", { taskId: task2.id }),
          ).rejects.toMatchObject({ problem: { code: "no_workspace" } });
          await expect(
            world.call("conversations", "send", {
              conversationId: t2Session.conversationId,
              text: "blocked-by-perm",
            }),
          ).rejects.toMatchObject({ problem: { code: "no_workspace" } });
        } finally {
          chmodSync(wt2, 0o755);
        }
      }

      // 7. Cleaned-up / removed worktree refuses creation & send without falling back to project root.
      rmSync(wt1, { recursive: true, force: true });
      await expect(
        world.call("taskWorkspace", "sessionCreate", { taskId: task1.id }),
      ).rejects.toMatchObject({ problem: { code: "no_workspace" } });
      await expect(
        world.call("conversations", "send", {
          conversationId: s1.conversationId,
          text: "after-cleanup",
        }),
      ).rejects.toMatchObject({ problem: { code: "no_workspace" } });
    } finally {
      await world.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("validates SSH machine binding and refuses offline SSH workspaces without falling back locally", async () => {
    const lab = await yard({}, usual);
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");

      const remoteDir = join(lab.home, "remote-plain");
      mkdirSync(remoteDir, { recursive: true });
      const added = await lab.world.call<{ project: { id: string } }>(
        "projects",
        "add",
        { path: remoteDir, machineId: host.machineId },
      );
      const localAgent = await lab.world.agent("LocalAgent");
      const remoteAgent = (
        await lab.world.call<{ agent: { id: string } }>("agents", "create", {
          name: "RemoteWorker",
          runtime: "claude",
          machineId: host.machineId,
        })
      ).agent;

      const created = await lab.world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: added.project.id,
          tasks: [
            {
              title: "SSH Task",
              description: "Run on SSH host",
              assignee: remoteAgent.id,
            },
          ],
        },
      );
      const sshTask = expectPresent(created.tasks[0]);

      // Refuses a local-machine agent on an SSH task workspace.
      await expect(
        lab.world.call("taskWorkspace", "sessionCreate", {
          taskId: sshTask.id,
          agentId: localAgent.id,
        }),
      ).rejects.toMatchObject({ problem: { code: "agent_other_machine" } });

      // Succeeds with an SSH-machine agent while online.
      const session = (
        await lab.world.call<{ session: WorkspaceSessionInfo }>(
          "taskWorkspace",
          "sessionCreate",
          { taskId: sshTask.id, agentId: remoteAgent.id },
        )
      ).session;
      expect(session.machineId).toBe(host.machineId);
      expect(session.agentId).toBe(remoteAgent.id);

      // Refuses switching to a local-machine agent in draft state.
      await expect(
        lab.world.call("conversations", "setSteward", {
          conversationId: session.conversationId,
          agentId: localAgent.id,
        }),
      ).rejects.toMatchObject({ problem: { code: "agent_other_machine" } });

      // Persists on send and still refuses switching to a local-machine agent afterwards.
      const remoteAgent2 = (
        await lab.world.call<{ agent: { id: string } }>("agents", "create", {
          name: "RemoteHelper",
          runtime: "claude",
          machineId: host.machineId,
        })
      ).agent;
      await lab.world.call("conversations", "send", {
        conversationId: session.conversationId,
        text: "ssh-first-turn",
      });
      await expect(
        lab.world.call("conversations", "setSteward", {
          conversationId: session.conversationId,
          agentId: localAgent.id,
        }),
      ).rejects.toMatchObject({ problem: { code: "agent_other_machine" } });
      await lab.world.call("conversations", "setSteward", {
        conversationId: session.conversationId,
        agentId: remoteAgent2.id,
      });
      expect(
        lab.world.host.product.engine.conversations.require(
          session.conversationId,
        ).stewardId,
      ).toBe(remoteAgent2.id);

      // Disconnect the SSH host: both creating a new temp session and sending to the existing one
      // must fail with not_connected / machine_offline and never fall back to local.
      await lab.disconnect(host.id);
      await expect(
        lab.world.call("taskWorkspace", "sessionCreate", {
          taskId: sshTask.id,
          agentId: remoteAgent.id,
        }),
      ).rejects.toMatchObject({ problem: { code: "not_connected" } });
      await expect(
        lab.world.call("conversations", "send", {
          conversationId: session.conversationId,
          text: "offline-check",
        }),
      ).rejects.toMatchObject({ problem: { code: "not_connected" } });
    } finally {
      await lab.close();
    }
  }, 60_000);
});

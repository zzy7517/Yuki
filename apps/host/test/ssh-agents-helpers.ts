/*
 * Shared helpers for the SSH agent/task test suites (`ssh-agents*.test.ts`).
 */
import { sqlText, sqlNullableText } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentResults,
  AgentView,
  SshHostResults,
} from "@yuki/client-contracts";
import { expect } from "vitest";
import type { Plan } from "./sshyard";
import { until, type World } from "./world";

export interface Run {
  status: string;
  error: string | null;
  session_id: string | null;
  reported: number;
}

/** The newest run of a task, as the host keeps it. */
export const runOf = (world: World, taskId: string): Run | undefined =>
  world.host.store.get(
    "SELECT status, error, session_id, reported FROM task_run WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
    taskId,
  ) as Run | undefined;

/** Wait until the newest run of a task has a status, and give it. */
export const runIs = async (
  world: World,
  taskId: string,
  status: string,
): Promise<Run> => {
  await until(
    () => runOf(world, taskId)?.status === status,
    `the run of the task to be ${status} (it reads ${runOf(world, taskId)?.status}: ${runOf(world, taskId)?.error ?? ""})`,
    60_000,
  );
  return expectPresent(runOf(world, taskId));
};

// The scripted CLI ends with a tool call and no final text. When the host
// is offline the report cannot arrive. ADR-0002 forbids a second automatic turn.
export async function expectMissedReport(
  world: World,
  taskId: string,
  sessionId: string,
) {
  expect(await runIs(world, taskId, "failed")).toMatchObject({
    error: "The run ended without a reply or a task report.",
    reported: 0,
    session_id: sessionId,
  });
  expect(
    world.host.store.readValue(
      sqlText,
      "SELECT status FROM task WHERE id = ?",
      taskId,
    ),
  ).toBe("in_progress");
}

/** An agent on the machine, as a page makes one. */
export const farAgent = async (
  world: World,
  machineId: string,
  name = "Far",
): Promise<AgentView> =>
  (
    await world.call<AgentResults["create"]>("agents", "create", {
      name,
      runtime: "scripted",
      machineId,
    })
  ).agent;

/** What a message's text blocks say. */
export const saidOf = (message: unknown): string => {
  const content = (message as { content?: unknown } | undefined)?.content;
  return Array.isArray(content)
    ? content
        .map((block: { type: string; text?: string }) =>
          block.type === "text" ? (block.text ?? "") : "",
        )
        .join("")
    : "";
};

/** What a followed session says: its rows, and the message being written (in its core). */
export const textOf = (world: World, sessionId: string): string =>
  [
    ...world.transcript(sessionId).map((row) => saidOf(row.message)),
    saidOf(world.core(sessionId)?.streaming),
  ].join("\n");

/** The pieces the scripted CLI said so far, in the order they were read. */
export const pieces = (world: World, sessionId: string): number[] =>
  [...textOf(world, sessionId).matchAll(/piece (\d+)\/\d+/gu)].map((one) =>
    Number(one[1]),
  );

export const sessionsOf = (world: World, hostId: string) =>
  world
    .call<SshHostResults["sessions"]>("sshHosts", "sessions", { hostId })
    .then((one) => one.sessions);

/** What the machine calls a session of the host's, by the host's id of it. */
export const nativeOf = (world: World, sessionId: string): string =>
  expectPresent(
    world.host.store.readValue(
      sqlNullableText,
      "SELECT native_id FROM session WHERE id = ?",
      sessionId,
    ),
  );

/** Wait until the machine no longer has the session live. */
export const goneFrom = async (
  world: World,
  hostId: string,
  native: string,
): Promise<void> => {
  for (const end = Date.now() + 15_000; ; ) {
    const one = (await sessionsOf(world, hostId)).find(
      (it) => it.sessionId === native,
    );
    if (one === undefined || !one.live) {
      return;
    }
    if (Date.now() > end) {
      throw new Error(`the session ${native} is live on the machine still`);
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
  }
};

/** What a turn ended by the machine's word of a session's end says, and must not, here. */
export const ENDED_THERE =
  /stopped before this reply finished|ended on the machine/u;

/** Wait until a host's connection is in a status, on a host that is up. */
export const standing = (
  world: World,
  hostId: string,
  status: string,
): Promise<void> =>
  until(
    () =>
      world.sshHosts().find((one) => one.id === hostId)?.connection?.status ===
      status,
    `the connection to be ${status}`,
  );

/**
 * Make the scripted CLI's turns long, from a file in the repository the worktree checks out (so
 * `more`, the CLI's other knobs, reach a run in a worktree as well).
 */
export const longTurns = (
  repo: string,
  count: number,
  more: Record<string, unknown> = {},
): void => {
  writeFileSync(
    join(repo, ".yuki-script-cli.json"),
    JSON.stringify({ TICK_MS: 150, COUNT: count, ...more }),
  );
  for (const args of [
    ["add", "."],
    ["commit", "--quiet", "-m", "Knobs"],
  ]) {
    execFileSync("git", [
      "-C",
      repo,
      "-c",
      "user.name=Tests",
      "-c",
      "user.email=tests@example.invalid",
      ...args,
    ]);
  }
};

/** The lab's fake `claude` on the "host's" PATH: through oar's own Claude adapter, which keeps a session's id when the conversation is resumed. */
export const fakeClaude = (lab: {
  dir: string;
  ssh: { plan(next: Plan): void };
}): void => {
  const bin = join(lab.dir, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\nexec "${process.execPath}" "${join(
      import.meta.dirname,
      "..",
      "..",
      "remote",
      "test",
      "fixtures",
      "fake-claude.mjs",
    )}" "$@"\n`,
    { mode: 0o755 },
  );
  lab.ssh.plan({ path: `${bin}:${process.env.PATH}` });
};

/**
 * Swarm coordinator skill, MCP tool instructions, worker intro/revive prompts,
 * wake batches, silent-end nudges, and stall posts for Task Swarm Mode (`ADR-0014`).
 */
import type {
  SwarmMemberState,
  SwarmWorkspaceStrategy,
} from "@yuki/client-contracts";
import { briefText, postLine, SWARM_LIMITS } from "./core";
import type {
  SwarmMemberRecord,
  SwarmPostRecord,
  SwarmStateRecord,
} from "./types";
import { clipLine } from "./utf16";

/**
 * Standing coordinator & worker skill injected once into a Task Swarm Coordinator session (`ADR-0014`).
 */
export const SWARM_COORDINATOR_SKILL = [
  "This task is running in Swarm mode. You are the Swarm Coordinator on a shared message board using Setsuna's `swarm_*` MCP tools.",
  "",
  "## Coordinator Rules",
  "- Do NOT do technical work yourself (investigations, coding, builds, tests, fixes all go to workers). You read the board, judge, decide, coordinate, land worker branches into the task workspace, and report the outcome.",
  "- Split the task into non-colliding pieces and include ~1 verifier per 2–4 authors. Each worker owns distinct files or verification scope.",
  "- On your first coordination turn: call `swarm_add` for your initial workers (with a clear `title` and self-contained `brief` per worker or numbered group via `n`/`tasks`), call `swarm_plan` with `goal`, `tasks`, and `threads`, give a short status update, and end your turn.",
  "- Ending a normal coordination turn keeps this task `in_progress` while workers run — it does NOT move the task to `in_review`. You will be woken automatically when workers post `@coordinator` updates.",
  "- Leave `runtime` and `model` unset so workers use your own setup unless explicitly asked for another runtime or model.",
  '- Use `workspace: "share"` (git worktree off this task workspace HEAD) or `workspace: "branch"` (independent clone off this task workspace HEAD) for authors editing or building in parallel; keep `workspace: "inherit"` (default, sharing this task workspace) for readers, investigators, and verifiers.',
  "- Use `swarm_channel` when running >~8 workers or independent workstreams; posting with `channel` keeps chatter scoped, while `@#channel` wakes subscribers.",
  "- When you receive `@coordinator [stall]`, inspect the board (`swarm_status` / `swarm_read`), ping whoever should act next, or close the swarm. Never reply to `@monitor`.",
  '- When the task is finished and verified, land any worker branches into this task workspace first, then close the swarm AND move the task to `in_review` by calling `swarm_post` with `"[done] <summary>"` (NO leading `@mention` in the swarm-closing post) or by calling `finish_task`.',
  "- Only call `swarm_kill` when a worker has nothing left to do (waiting costs nothing). Killed names are never reused.",
  "",
  "## Board & Worker Rules",
  "- Every worker runs in its own folder with its own tools; the board is only for talking.",
  "- `swarm_post` writes to the board: `@name` wakes only whoever acts next, `@group` wakes a numbered group, `@#channel` wakes channel subscribers, `@all` wakes every member (only for swarm-wide rules/decisions), `@you` asks the user, `#seq` cites an earlier post without waking anyone.",
  '- Workers post `"@<adder> [done] <what you did, where it is, what is left>"` when done, then end their turn.',
  "- Ending your turn parks you; a post naming you wakes you with it. Never loop on `swarm_read` or `swarm_wait`.",
  "- Keep posts short: no greetings, acks, or empty status chatter — post results, questions, and decisions.",
  "- Workers may split their own work by calling `swarm_add` for helpers; the adder integrates their work and may `swarm_kill` or `swarm_model` its own descendants.",
].join("\n");

/**
 * Concise MCP instructions mounted alongside `swarm_*` tools on Swarm Task Coordinators and Swarm workers.
 */
export const SWARM_TOOLS_INSTRUCTIONS = [
  "Swarm tools (`swarm_add`, `swarm_post`, `swarm_read`, `swarm_wait`, `swarm_status`, `swarm_title`, `swarm_plan`, `swarm_channel`, `swarm_kill`, `swarm_model`) coordinate multiple independent agent conversations over a shared message board.",
  'These tools are mounted because this task runs in Swarm mode (as Coordinator) or this conversation is a Swarm worker. Coordinate work through the board rather than creating task-board subtasks; as Coordinator, close the swarm with `swarm_post` `"[done] <summary>"` (no leading `@mention`) or `finish_task` when the task is ready for review.',
].join("\n");

/** Concise worker identity header injected in `TurnContext` for swarm workers. */
export function workerIdentityHeader(
  memberName: string,
  swarmTitle: string,
): string {
  const title = clipLine(swarmTitle, SWARM_LIMITS.wakeTitleMax);
  return [
    `You are @${memberName} in swarm "${title}".`,
    "Only you can reply here. Coordinate with your peers through the swarm board tools (`swarm_post`, `swarm_read`, `swarm_wait`, `swarm_status`), not task-board tools.",
    "This chat has its own independent context.",
  ].join("\n\n");
}

export interface MemberBriefFormatInput {
  readonly brief: string;
  readonly memberName: string;
  readonly groupSize: number;
  readonly task?: string | undefined;
  readonly workdir?: string | undefined;
  readonly workspace?: SwarmWorkspaceStrategy | undefined;
  readonly promptBranch?: string | undefined;
  readonly adder: string;
}

/** Compose a member's personalized brief with optional group slice and working-copy paragraph. */
export function formatMemberBrief(input: MemberBriefFormatInput): string {
  let own = input.brief;
  if (input.groupSize > 0) {
    own =
      input.task !== undefined && input.task !== ""
        ? `${input.brief}\n\nYour own part (you are ${input.memberName} of ${String(input.groupSize)}): ${input.task}`
        : `${input.brief}\n\n(You are ${input.memberName}, one of ${String(input.groupSize)} doing this.)`;
  }
  if (input.workdir !== undefined && input.workdir !== "") {
    const kind = input.workspace === "branch" ? "clone" : "git worktree";
    const branch = input.promptBranch ?? `swarm/${input.memberName}`;
    own = `${own}\n\nYou work in your own ${kind} of the repository, ${input.workdir} (branch ${branch}). Commit your change there; @${input.adder} lands it.`;
  }
  return own;
}

/** Format the initial intro prompt delivered to a newly added worker (Alma §8.2). */
export function workerPrompt(
  state: SwarmStateRecord,
  member: SwarmMemberRecord,
  briefSeq: number,
  brief: string,
  adder: string,
): string {
  const otherList: string[] = [];
  for (const candidate of state.members.values()) {
    if (candidate.killed !== true && candidate.name !== member.name) {
      otherList.push(`@${candidate.name}`);
    }
  }
  const others = otherList.length > 0 ? otherList.join(" ") : `@${adder}`;

  return [
    `You are @${member.name}, a member of the swarm "${state.title}". @${adder} added you; the swarm's board is shared by: ${others}.`,
    "",
    `Your brief (#${String(briefSeq)}, from @${adder}) — it is everything you get, so read it closely:`,
    "",
    brief,
    "",
    "How the swarm works:",
    "- Do the work in this folder yourself, with your own tools. The board is only for talking.",
    '- `swarm_post` with `"@<name> <text>"` writes to the board; @name wakes that member, @all every member (only for rules and decisions everyone needs). Refer to earlier posts as #<seq>.',
    `- When your piece is finished, post the result: \`swarm_post\` with \`"@${adder} [done] <what you did, where it is, what is left>"\`, then end your turn.`,
    "- Ending your turn parks you; a post that names you wakes you with it. Never loop on `swarm_read` waiting for replies.",
    "- No greetings, acks or status chatter: post results, questions and decisions, short.",
    "- When your work splits, add helpers of your own with `swarm_add` (give each a self-contained brief).",
  ].join("\n");
}

/** Format the revival prompt for a stopped worker picking up pending mentions (Alma §8.3). */
export function revivePrompt(
  state: SwarmStateRecord,
  member: SwarmMemberRecord,
  briefPostText: string | undefined,
  shownPosts: readonly SwarmPostRecord[],
  totalPending: number,
  firstPendingSeq: number,
): string {
  const extractedBrief =
    briefPostText !== undefined ? briefText(briefPostText) : "";
  const briefBody = extractedBrief !== "" ? extractedBrief : "(see the board)";
  const adder = member.parent ?? "coordinator";
  const base = workerPrompt(state, member, member.brief ?? 0, briefBody, adder);
  const lines = shownPosts
    .map((post) => postLine(post, SWARM_LIMITS.wakePostLineMax))
    .join("\n\n");
  const hint =
    totalPending > shownPosts.length
      ? `\n(${String(totalPending - shownPosts.length)} earlier posts for you: call \`swarm_read\` with \`since: ${String(firstPendingSeq - 1)}\`)`
      : "";

  return [
    base,
    "",
    "Your agent in this chat had exited, so this one picks up your piece. Catch up first with `swarm_read` (`since: 0`). What woke you:",
    "",
    `${lines}${hint}`,
  ].join("\n");
}

/** Format the board wake batch delivered when a waiting member has pending mentions (Alma §6.2). */
export function wakeText(
  member: SwarmMemberRecord,
  shownPosts: readonly SwarmPostRecord[],
  swarmTitle: string,
  totalPending: number,
  firstPendingSeq: number,
): string {
  const clippedTitle = clipLine(swarmTitle, SWARM_LIMITS.wakeTitleMax);
  const lines = shownPosts
    .map((post) => postLine(post, SWARM_LIMITS.wakePostLineMax))
    .join("\n\n");
  const base = [
    `[swarm "${clippedTitle}"] New on the board for @${member.name}:`,
    "",
    lines,
    "",
    'Answer with `swarm_post` (`"@<name> …"`); `swarm_read` shows the whole board.',
  ].join("\n");

  if (totalPending > shownPosts.length) {
    return `${base}\n(${String(totalPending - shownPosts.length)} earlier posts for you: call \`swarm_read\` with \`since: ${String(firstPendingSeq - 1)}\`)`;
  }
  return base;
}

/** Format the direct silent turn-end nudge sent to a worker that went idle without posting (Alma §8.4). */
export function nudgeText(member: SwarmMemberRecord, parent: string): string {
  return `[swarm] @${member.name}, your turn ended with nothing on the board, so nobody knows what you found. Post your result or your question now: call \`swarm_post\` with \`"@${parent} [done] <result>"\` when your piece is finished, or \`"@${parent} <question>"\`.`;
}

/** Format the monitor stall post written to the board for `@coordinator` (Alma §8.5). */
export function stallText(
  state: SwarmStateRecord,
  states: ReadonlyMap<string, SwarmMemberState>,
  posts: readonly SwarmPostRecord[],
): string {
  const waiting: string[] = [];
  const openWorkers: string[] = [];

  for (const member of state.members.values()) {
    if (member.killed === true) {
      continue;
    }
    const memberState = states.get(member.name);
    if (member.role !== "coordinator") {
      if (memberState === "waiting") {
        waiting.push(member.name);
      } else if (memberState === "blocked") {
        waiting.push(`${member.name} (waiting on the user)`);
      }
    }
    if (member.role === "worker" && member.done !== true) {
      openWorkers.push(member.name);
    }
  }

  const lastPosts = posts.slice(-3).map((post) => `#${String(post.seq)}`);
  const segments: string[] = [
    "@coordinator [stall] Nobody has worked for 3 minutes.",
  ];
  if (waiting.length > 0) {
    segments.push(`Waiting: ${waiting.join(", ")}.`);
  }
  if (openWorkers.length > 0) {
    segments.push(`Not done yet: ${openWorkers.join(", ")}.`);
  }
  if (lastPosts.length > 0) {
    segments.push(`Last posts: ${lastPosts.join(" ")}.`);
  }
  segments.push(
    'Ping who should go on, or post "[done] <summary>" if the job is finished.',
  );
  return segments.join(" ");
}

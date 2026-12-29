/**
 * Pure Swarm domain logic: constants, validation, mention/ref/[done] parsing,
 * permission tree, state machine, OpenAsks, StallTick, and formatting.
 */
import type {
  SwarmCountsView,
  SwarmEdgeView,
  SwarmMemberState,
  SwarmPlanThread,
  SwarmPlanView,
  SwarmPostView,
  SwarmWorkspaceStrategy,
} from "@yuki/client-contracts";
import {
  SwarmError,
  type SwarmMemberProbe,
  type SwarmMemberRecord,
  type SwarmMonitorState,
  type SwarmPlanInput,
  type SwarmPostRecord,
  type SwarmStateRecord,
} from "./types";
import { JS_WHITESPACE_CLASS, slice16, trimJS, truncate16 } from "./utf16";

export const DEFAULT_SWARM_TITLE = "Swarm";
export const MAIN_CHANNEL = "main";

export const SWARM_WORKSPACE_STRATEGIES: readonly SwarmWorkspaceStrategy[] = [
  "inherit",
  "share",
  "branch",
];

export const SWARM_LIMITS = {
  membersMax: 40,
  memberNameMax: 24,
  groupNMax: 12,
  channelsMax: 64,
  waitersPerMemberMax: 4,
  planThreadsMax: 12,
  planTasksMax: 64,
  planKeyMax: 64,
  planThreadIdMax: 64,
  planThreadTasksMax: 64,
  postTextMax: 16_000,
  postsMax: 20_000,
  snapshotPostsMax: 600,
  listSwarmsMax: 50,
  readDefaultWindow: 40,
  waitDefaultSec: 240,
  waitMinSec: 5,
  waitMaxSec: 280,
  titleMax: 80,
  planTitleMax: 120,
  planTextMax: 400,
  doneSummaryMax: 2000,
  activityMax: 200,
  wakeTitleMax: 60,
  wakePostLineMax: 3000,
  readPostLineMax: 4000,
  deliveryBatchMax: 8,
} as const;

export const SWARM_TIMINGS = {
  kickDebounceMs: 300,
  sweepIntervalMs: 5000,
  settleMs: 4000,
  deliveringGuardMs: 3000,
  startGraceMs: 90_000,
  ownTurnMs: 30_000,
  reviveCooldownMs: 120_000,
  stallSilenceMs: 180_000,
  stallRepeatMs: 600_000,
  stallMax: 3,
} as const;

export const RESERVED_MEMBER_NAMES: ReadonlySet<string> = new Set([
  "coordinator",
  "you",
  "monitor",
  "all",
  "everyone",
  "swarm",
  "user",
  "me",
]);

const NAME_RE = /^[a-z][a-z0-9_-]{0,23}$/u;
const NUMBERED_SUFFIX_RE = /-\d+$/u;
const MODEL_RE = /^[A-Za-z0-9_./:@[\]-]+$/u;
const MENTION_RE = /(^|[^A-Za-z0-9_@#./-])@(#?)([A-Za-z][A-Za-z0-9_-]*)/gu;
const TRAILING_PUNCT_RE = /[-_]+$/u;
const REF_RE = /(^|[^A-Za-z0-9_&#])#(\d{1,6})\b/gu;
const DONE_POST_RE = new RegExp(
  `^[${JS_WHITESPACE_CLASS}]*(?:@#?[A-Za-z][A-Za-z0-9_-]*[${JS_WHITESPACE_CLASS},:]*)*\\[done\\]`,
  "iu",
);
const SWARM_DONE_RE = new RegExp(`^[${JS_WHITESPACE_CLASS}]*\\[done\\]`, "iu");
const DONE_PREFIX_RE = new RegExp(
  `^[${JS_WHITESPACE_CLASS}]*\\[done\\][${JS_WHITESPACE_CLASS}]*`,
  "iu",
);
const BRIEF_MENTION_PREFIX_RE = new RegExp(
  `^@[^${JS_WHITESPACE_CLASS}]+[${JS_WHITESPACE_CLASS}]*`,
  "u",
);

export interface ParsedMentions {
  readonly names: string[];
  readonly channels: string[];
  readonly all: boolean;
}

export interface ResolvedRecipients {
  readonly to: string[];
  readonly all: boolean;
}

export interface StallTickInput {
  readonly done: boolean;
  readonly states: ReadonlyMap<string, SwarmMemberState>;
  readonly pending: ReadonlyMap<string, number>;
  readonly monitor: SwarmMonitorState;
  readonly now: number;
  readonly silenceMs: number;
  readonly repeatMs: number;
  readonly maxAlerts: number;
}

export interface StallTickResult {
  readonly monitor: SwarmMonitorState;
  readonly alert: boolean;
}

/** Validate and normalize a worker/group base name according to Alma §3.1. */
export function validateMemberName(raw: string): string {
  const name = trimJS(raw).toLowerCase();
  if (!NAME_RE.test(name)) {
    throw new SwarmError(
      400,
      "bad_name",
      "a name is lowercase letters, digits, - and _, starting with a letter (at most 24)",
    );
  }
  if (RESERVED_MEMBER_NAMES.has(name)) {
    throw new SwarmError(400, "bad_name", `"${name}" is reserved`);
  }
  if (NUMBERED_SUFFIX_RE.test(name)) {
    throw new SwarmError(
      400,
      "bad_name",
      "a name ending in -<number> belongs to a numbered group; use --n",
    );
  }
  return name;
}

/** Validate and normalize a channel name (strips optional leading `#`). */
export function validateChannelName(raw: string): string {
  const stripped = trimJS(raw).replace(/^#/u, "");
  const name = trimJS(stripped).toLowerCase();
  if (!NAME_RE.test(name)) {
    throw new SwarmError(
      400,
      "bad_channel",
      "a channel name is lowercase letters, digits, - and _, starting with a letter (at most 24)",
    );
  }
  return name;
}

/** Validate a model identifier before passing to a runtime. */
export function validateModelName(raw: string): string {
  const model = trimJS(raw);
  if (model === "" || !MODEL_RE.test(model)) {
    throw new SwarmError(400, "bad_model", "invalid model name");
  }
  return model;
}

/** Strip an optional `<runtime>:` prefix from a scoped model identifier, returning null if blank. */
export function stripRuntimeModelPrefix(
  runtime: string,
  model: string | null | undefined,
): string | null {
  if (model === null || model === undefined || model === "") {
    return null;
  }
  const trimmed = model.trim();
  if (trimmed === "") {
    return null;
  }
  const prefix = `${runtime}:`;
  return trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
}

/** Parse `@name`, `@#channel`, and `@all`/`@everyone` mentions from post text. */
export function parseMentions(
  text: string,
  state?: SwarmStateRecord,
): ParsedMentions {
  const names: string[] = [];
  const channels: string[] = [];
  const seenNames = new Set<string>();
  const seenChannels = new Set<string>();
  let all = false;

  MENTION_RE.lastIndex = 0;
  let match = MENTION_RE.exec(text);
  while (match !== null) {
    const hash = match[2];
    const rawWord = match[3];
    match = MENTION_RE.exec(text);
    if (rawWord === undefined) {
      continue;
    }
    const raw = rawWord.toLowerCase();
    const trimmed = raw.replace(TRAILING_PUNCT_RE, "");
    const exact =
      raw !== trimmed &&
      state !== undefined &&
      (hash === "#"
        ? state.channels.some((channel) => channel.name === raw)
        : state.members.has(raw) ||
          [...state.members.values()].some((member) => member.group === raw));
    const word = exact ? raw : trimmed;
    if (word === "") {
      continue;
    }
    if (hash === "#") {
      if (!seenChannels.has(word)) {
        seenChannels.add(word);
        channels.push(word);
      }
    } else if (word === "all" || word === "everyone") {
      all = true;
    } else if (!seenNames.has(word)) {
      seenNames.add(word);
      names.push(word);
    }
  }

  return { names, channels, all };
}

/** Parse `#N` post references in appearance order (deduped; never wakes anyone). */
export function parseRefs(text: string): number[] {
  const refs: number[] = [];
  const seen = new Set<number>();

  REF_RE.lastIndex = 0;
  let match = REF_RE.exec(text);
  while (match !== null) {
    const digits = match[2];
    if (digits !== undefined) {
      const seq = Math.trunc(Number(digits));
      if (seq > 0 && !seen.has(seq)) {
        seen.add(seq);
        refs.push(seq);
      }
    }
    match = REF_RE.exec(text);
  }

  return refs;
}

/** True when a post starts with optional `@mentions` followed by `[done]`. */
export function isDonePost(text: string): boolean {
  return DONE_POST_RE.test(text);
}

/** True when a post starts directly with `[done]` (no leading `@mentions`). */
export function isSwarmDone(text: string): boolean {
  return SWARM_DONE_RE.test(text);
}

/** Strip leading `[done]` marker and clip summary to 2,000 UTF-16 code units. */
export function doneSummary(text: string): string {
  const body = trimJS(text.replace(DONE_PREFIX_RE, ""));
  return slice16(body, SWARM_LIMITS.doneSummaryMax);
}

/** Strip the leading `@<target>` prefix from a public brief post. */
export function briefText(text: string): string {
  return trimJS(text.replace(BRIEF_MENTION_PREFIX_RE, ""));
}

/** Check whether `by` is allowed to manage `target` (`coordinator`/`you`/ancestor). */
export function mayManage(
  state: SwarmStateRecord,
  by: string,
  target: SwarmMemberRecord,
): boolean {
  if (by === "coordinator" || by === "you") {
    return true;
  }
  const seen = new Set<string>();
  let current: SwarmMemberRecord | undefined = target;
  while (
    current !== undefined &&
    current.parent !== undefined &&
    current.parent !== ""
  ) {
    if (seen.has(current.name)) {
      break;
    }
    seen.add(current.name);
    if (current.parent === by) {
      return true;
    }
    current = state.members.get(current.parent);
  }
  return false;
}

/** Filter a member's channel subscriptions to non-archived channels. */
export function liveChannels(
  state: SwarmStateRecord,
  memberChannels: readonly string[],
): string[] {
  const archived = new Set<string>();
  for (const ch of state.channels) {
    if (ch.archived === true) {
      archived.add(ch.name);
    }
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const ch of memberChannels) {
    if ((ch === MAIN_CHANNEL || !archived.has(ch)) && !seen.has(ch)) {
      seen.add(ch);
      result.push(ch);
    }
  }
  return result;
}

/** Resolve all live recipients for a board post (excluding `from`). */
export function resolveRecipients(
  state: SwarmStateRecord,
  from: string,
  text: string,
): ResolvedRecipients {
  const mentions = parseMentions(text, state);
  const live: SwarmMemberRecord[] = [];
  for (const member of state.members.values()) {
    if (member.killed !== true) {
      live.push(member);
    }
  }

  const to: string[] = [];
  const seen = new Set<string>();
  const add = (name: string): void => {
    if (name !== from && !seen.has(name)) {
      seen.add(name);
      to.push(name);
    }
  };

  for (const name of mentions.names) {
    if (name === "you") {
      add("you");
      continue;
    }
    const direct = state.members.get(name);
    if (direct !== undefined && direct.killed !== true) {
      add(direct.name);
    }
    for (const member of live) {
      if (member.group === name) {
        add(member.name);
      }
    }
  }

  for (const channel of mentions.channels) {
    for (const member of live) {
      if (member.channels.includes(channel)) {
        add(member.name);
      }
    }
  }

  if (mentions.all) {
    for (const member of live) {
      add(member.name);
    }
  }

  return { to, all: mentions.all };
}

/** Posts newer than `member.lastReadSeq` written by another agent and addressing `member`. */
export function pendingFor(
  member: SwarmMemberRecord,
  posts: readonly SwarmPostRecord[],
): SwarmPostRecord[] {
  const out: SwarmPostRecord[] = [];
  for (const post of posts) {
    if (
      post.seq > member.lastReadSeq &&
      post.agent !== member.name &&
      post.to.includes(member.name)
    ) {
      out.push(post);
    }
  }
  return out;
}

/** Whether `post` is visible in `read()` to `member` (explicit mentions penetrate channels). */
export function isVisibleTo(
  member: SwarmMemberRecord,
  post: SwarmPostRecord,
): boolean {
  if (
    post.channel === undefined ||
    post.channel === "" ||
    post.channel === MAIN_CHANNEL
  ) {
    return true;
  }
  return (
    member.channels.includes(post.channel) || post.to.includes(member.name)
  );
}

/** Whether `post` wakes a `wait()` call for `member`. */
export function matchesWait(
  member: SwarmMemberRecord,
  post: SwarmPostRecord,
  since: number,
  mentionsOnly: boolean,
): boolean {
  if (post.seq <= since || post.agent === member.name) {
    return false;
  }
  if (post.to.includes(member.name)) {
    return true;
  }
  if (mentionsOnly) {
    return false;
  }
  return (
    post.channel === undefined ||
    post.channel === "" ||
    post.channel === MAIN_CHANNEL ||
    member.channels.includes(post.channel)
  );
}

/** Determine raw member runtime state (before Snapshot's usage_limit/disconnected remap). */
export function stateOf(
  member: SwarmMemberRecord,
  probe: SwarmMemberProbe | null,
  startedRecently: boolean,
): SwarmMemberState {
  if (member.killed === true) {
    return "killed";
  }
  if (probe === null) {
    return "waiting";
  }
  if (!probe.exists || probe.archived || !probe.agentExists) {
    return startedRecently ? "starting" : "stopped";
  }
  switch (probe.status) {
    case "working":
      return "working";
    case "blocked":
      return "blocked";
    case "idle":
    case "done":
      return "waiting";
    case "missing":
      return startedRecently ? "starting" : "waiting";
    default: {
      const unreachable: never = probe.status;
      return unreachable;
    }
  }
}

/** Remap `blocked(usage_limit | disconnected)` to `stopped` for Snapshot/List views. */
export function remapSnapshotState(
  rawState: SwarmMemberState,
  probe: SwarmMemberProbe | null,
): SwarmMemberState {
  if (
    rawState === "blocked" &&
    probe !== null &&
    (probe.blockedKind === "usage_limit" ||
      probe.blockedKind === "disconnected")
  ) {
    return "stopped";
  }
  return rawState;
}

/** True when a probed member is actively running or blocked waiting on user input (excludes quota/disconnected stopped states). */
export function isActiveMemberProbe(probe: SwarmMemberProbe | null): boolean {
  if (probe === null) {
    return false;
  }
  if (probe.laneBusy || probe.status === "working") {
    return true;
  }
  if (probe.status === "blocked") {
    return (
      probe.blockedKind !== "usage_limit" &&
      probe.blockedKind !== "disconnected"
    );
  }
  return false;
}

/** Compute ascending sequence numbers of open `@you` asks (Alma §5.3). */
export function openAsks(
  state: SwarmStateRecord,
  posts: readonly SwarmPostRecord[],
  rawStates: ReadonlyMap<string, SwarmMemberState>,
): number[] {
  if (state.done !== undefined) {
    return [];
  }
  const coordAnswered = state.members.get("coordinator")?.answered ?? 0;
  const writtenTo = new Set<string>();
  const seqs: number[] = [];

  for (let i = posts.length - 1; i >= 0; i -= 1) {
    const post = posts[i];
    if (post === undefined) {
      continue;
    }
    if (post.agent === "you") {
      break;
    }
    const author = state.members.get(post.agent);
    const rawState = rawStates.get(post.agent);
    const answeredSeq = author?.answered ?? 0;

    if (
      post.kind === undefined &&
      post.to.includes("you") &&
      author !== undefined &&
      author.killed !== true &&
      author.done !== true &&
      post.seq > answeredSeq &&
      post.seq > coordAnswered &&
      (author.role !== "worker" || !writtenTo.has(author.name)) &&
      rawState !== "working" &&
      rawState !== "starting"
    ) {
      seqs.push(post.seq);
    }

    for (const recipient of post.to) {
      if (recipient !== post.agent) {
        writtenTo.add(recipient);
      }
    }
  }

  seqs.reverse();
  return seqs;
}

/** Evaluate stall monitor transition (Alma §5.5). */
export function stallTick(input: StallTickInput): StallTickResult {
  const {
    done,
    states,
    pending,
    monitor,
    now,
    silenceMs,
    repeatMs,
    maxAlerts,
  } = input;
  const keepLastAlert: Pick<SwarmMonitorState, "lastAlertAt"> =
    monitor.lastAlertAt === undefined
      ? {}
      : { lastAlertAt: monitor.lastAlertAt };

  let liveCount = 0;
  let working = false;
  let delivering = false;

  for (const [name, state] of states) {
    if (state === "killed" || state === "stopped") {
      continue;
    }
    liveCount += 1;
    if (state === "working" || state === "starting") {
      working = true;
    }
    if (state === "waiting" && (pending.get(name) ?? 0) > 0) {
      delivering = true;
    }
  }

  if (done || liveCount === 0) {
    return {
      monitor: { alerts: monitor.alerts, ...keepLastAlert },
      alert: false,
    };
  }
  if (working) {
    return {
      monitor: { alerts: 0, ...keepLastAlert },
      alert: false,
    };
  }
  if (delivering) {
    return {
      monitor: { alerts: monitor.alerts, ...keepLastAlert },
      alert: false,
    };
  }
  if (monitor.quietSince === undefined) {
    return {
      monitor: { alerts: monitor.alerts, ...keepLastAlert, quietSince: now },
      alert: false,
    };
  }
  if (now - monitor.quietSince < silenceMs) {
    return {
      monitor: {
        alerts: monitor.alerts,
        ...keepLastAlert,
        quietSince: monitor.quietSince,
      },
      alert: false,
    };
  }
  if (monitor.alerts >= maxAlerts) {
    return {
      monitor: {
        alerts: monitor.alerts,
        ...keepLastAlert,
        quietSince: monitor.quietSince,
      },
      alert: false,
    };
  }
  if (
    monitor.lastAlertAt !== undefined &&
    now - monitor.lastAlertAt < repeatMs
  ) {
    return {
      monitor: {
        alerts: monitor.alerts,
        ...keepLastAlert,
        quietSince: monitor.quietSince,
      },
      alert: false,
    };
  }
  return {
    monitor: {
      alerts: monitor.alerts + 1,
      lastAlertAt: now,
      quietSince: monitor.quietSince,
    },
    alert: true,
  };
}

/** Aggregate non-killed member counts using remapped snapshot states. */
export function computeCounts(
  state: SwarmStateRecord,
  states: ReadonlyMap<string, SwarmMemberState>,
): SwarmCountsView {
  const counts: SwarmCountsView = {
    members: 0,
    working: 0,
    waiting: 0,
    blocked: 0,
    starting: 0,
    stopped: 0,
    done: 0,
    workers: 0,
  };

  for (const member of state.members.values()) {
    if (member.killed === true) {
      continue;
    }
    counts.members += 1;
    if (member.role === "worker") {
      counts.workers += 1;
      if (member.done === true) {
        counts.done += 1;
      }
    }
    const memberState = states.get(member.name) ?? "waiting";
    switch (memberState) {
      case "working":
        counts.working += 1;
        break;
      case "waiting":
        counts.waiting += 1;
        break;
      case "blocked":
        counts.blocked += 1;
        break;
      case "starting":
        counts.starting += 1;
        break;
      case "stopped":
        counts.stopped += 1;
        break;
      case "killed":
        break;
    }
  }

  return counts;
}

/** Aggregate directed mention edges across ALL in-memory posts in first-seen order. */
export function computeEdges(
  posts: readonly SwarmPostRecord[],
): SwarmEdgeView[] {
  const edges = new Map<string, SwarmEdgeView>();
  for (const post of posts) {
    for (const recipient of post.to) {
      const key = `${post.agent}\0${recipient}`;
      const existing = edges.get(key);
      if (existing === undefined) {
        edges.set(key, {
          from: post.agent,
          to: recipient,
          count: 1,
          last: post.seq,
        });
      } else {
        existing.count += 1;
        if (post.seq > existing.last) {
          existing.last = post.seq;
        }
      }
    }
  }
  return [...edges.values()];
}

/** Format a board post as `#<seq> <agent><to><ch>: <body>` with UTF-16 body cap. */
export function postLine(post: SwarmPostRecord, maxBodyUnits: number): string {
  let to = "";
  if (post.all === true) {
    to = " → @all";
  } else if (post.to.length > 0) {
    to = ` → ${post.to.map((recipient) => `@${recipient}`).join(" ")}`;
  }
  const ch =
    post.channel !== undefined &&
    post.channel !== "" &&
    post.channel !== MAIN_CHANNEL
      ? ` [#${post.channel}]`
      : "";
  const body = truncate16(post.text, maxBodyUnits);
  return `#${String(post.seq)} ${post.agent}${to}${ch}: ${body}`;
}

/** Sanitize and cap a Swarm plan according to Alma §1 & §2.3. */
export function sanitizePlan(input: SwarmPlanInput): SwarmPlanView {
  const plan: SwarmPlanView = {};

  if (input.goal !== undefined) {
    const title =
      input.goal.title === undefined
        ? ""
        : slice16(trimJS(input.goal.title), SWARM_LIMITS.planTitleMax);
    const line =
      input.goal.line === undefined
        ? ""
        : slice16(trimJS(input.goal.line), SWARM_LIMITS.planTextMax);
    if (title !== "" || line !== "") {
      plan.goal = {
        ...(title !== "" ? { title } : {}),
        ...(line !== "" ? { line } : {}),
      };
    }
  }

  if (input.tasks !== undefined) {
    const tasks: Record<string, string> = {};
    let taskCount = 0;
    for (const [rawKey, rawValue] of Object.entries(input.tasks)) {
      const key = slice16(
        trimJS(rawKey).toLowerCase(),
        SWARM_LIMITS.planKeyMax,
      );
      if (key === "") {
        continue;
      }
      const alreadyPresent = Object.hasOwn(tasks, key);
      if (!alreadyPresent && taskCount >= SWARM_LIMITS.planTasksMax) {
        continue;
      }
      const value = slice16(trimJS(rawValue), SWARM_LIMITS.planTextMax);
      if (!alreadyPresent) {
        taskCount += 1;
      }
      tasks[key] = value;
    }
    if (taskCount > 0) {
      plan.tasks = tasks;
    }
  }

  if (input.threads !== undefined) {
    const threads: SwarmPlanThread[] = [];
    const limited = input.threads.slice(0, SWARM_LIMITS.planThreadsMax);
    for (let i = 0; i < limited.length; i += 1) {
      const rawThread = limited[i];
      if (rawThread === undefined) {
        continue;
      }
      const rawId =
        rawThread.id === undefined
          ? ""
          : slice16(trimJS(rawThread.id), SWARM_LIMITS.planThreadIdMax);
      const id = rawId !== "" ? rawId : `t${String(i + 1)}`;
      const title = slice16(trimJS(rawThread.title), SWARM_LIMITS.planTitleMax);
      const goal =
        rawThread.goal === undefined
          ? ""
          : slice16(trimJS(rawThread.goal), SWARM_LIMITS.planTextMax);
      const tasks: string[] = [];
      for (const taskName of rawThread.tasks) {
        if (tasks.length >= SWARM_LIMITS.planThreadTasksMax) {
          break;
        }
        const clean = slice16(
          trimJS(taskName).toLowerCase(),
          SWARM_LIMITS.planKeyMax,
        );
        if (clean !== "") {
          tasks.push(clean);
        }
      }
      threads.push({
        id,
        title,
        ...(goal !== "" ? { goal } : {}),
        tasks,
      });
    }
    if (threads.length > 0) {
      plan.threads = threads;
    }
  }

  return plan;
}

/** Clip probe activity text to 200 UTF-16 code units, or null if empty. */
export function memberActivity(probe: SwarmMemberProbe | null): string | null {
  if (
    probe === null ||
    probe.activity === undefined ||
    probe.activity === null
  ) {
    return null;
  }
  const clipped = slice16(trimJS(probe.activity), SWARM_LIMITS.activityMax);
  return clipped !== "" ? clipped : null;
}

/** Compute snapshot ETag from updatedAt, monotonic save revision, last seq, and remapped states/activities. */
export function computeEtag(
  state: SwarmStateRecord,
  lastSeq: number,
  states: ReadonlyMap<string, SwarmMemberState>,
  activities: ReadonlyMap<string, string | null>,
  revision = 0,
): string {
  const parts: string[] = [];
  for (const [name, memberState] of states) {
    const activity = activities.get(name) ?? "";
    parts.push(`${name}:${memberState}:${activity}`);
  }
  return `${state.updatedAt}|${String(revision)}|${String(lastSeq)}|${parts.join(",")}`;
}

/** Parse ISO-8601 timestamp string into epoch milliseconds (0 if unparseable). */
export function parseIsoMs(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/** Convert a persisted board post into its wire representation (with derived `refs`). */
export function postToView(post: SwarmPostRecord): SwarmPostView {
  return {
    seq: post.seq,
    agent: post.agent,
    text: post.text,
    time: parseIsoMs(post.time),
    to: [...post.to],
    ...(post.all === true ? { all: true } : {}),
    ...(post.channel !== undefined &&
    post.channel !== "" &&
    post.channel !== MAIN_CHANNEL
      ? { channel: post.channel }
      : {}),
    ...(post.kind !== undefined ? { kind: post.kind } : {}),
    refs: parseRefs(post.text),
  };
}

/** Clamp `wait()` timeout in seconds (default 240 if omitted/0/non-finite; range [5, 280]). */
export function clampWaitSeconds(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw) || raw === 0) {
    return SWARM_LIMITS.waitDefaultSec;
  }
  if (raw < SWARM_LIMITS.waitMinSec) {
    return SWARM_LIMITS.waitMinSec;
  }
  if (raw > SWARM_LIMITS.waitMaxSec) {
    return SWARM_LIMITS.waitMaxSec;
  }
  return raw;
}

/** Compute group expansion size from `tasks[]` (takes precedence) or clamped `n` in `[0, 12]`. */
export function resolveGroupCount(
  rawN: number | undefined,
  cleanTasks: readonly string[],
): number {
  if (cleanTasks.length > 0) {
    return cleanTasks.length;
  }
  if (rawN === undefined || !Number.isFinite(rawN)) {
    return 0;
  }
  const truncated = Math.trunc(rawN);
  if (truncated <= 0) {
    return 0;
  }
  return Math.min(truncated, SWARM_LIMITS.groupNMax);
}

/**
 * Durable Swarm persistence under `<dataDir>/swarms/sw_<10hex>/`.
 *
 * - `swarm.json` & `plan.json`: atomic tmp+rename writes; unreadable/corrupt
 *   files are warned and skipped without ever overwriting them with empty state.
 * - `board.jsonl`: append-only compact JSON lines; torn/corrupt lines are
 *   skipped on load while reconciling `nextSeq = max(saved || 1, lastValidSeq + 1)`.
 */
import { type Store, rowOf, sqlNumber } from "@yuki/host-core/store";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  PathFlavor,
  SwarmMemberRole,
  SwarmPlanThread,
  SwarmPlanView,
  SwarmPostKind,
} from "@yuki/client-contracts";
import {
  isList,
  isOneOf,
  isRecord,
  isStringArray,
  parseJson,
} from "@yuki/json";
import { DEFAULT_SWARM_TITLE, MAIN_CHANNEL } from "./core";
import {
  SwarmError,
  type SwarmChannelRecord,
  type SwarmDoneRecord,
  type SwarmMemberRecord,
  type SwarmMonitorState,
  type SwarmPostRecord,
  type SwarmStateRecord,
} from "./types";
import { trimJS } from "./utf16";

const SWARM_ID_RE = /^sw_[0-9a-f]{10}$/u;
const TILDE_PREFIX_RE = /^~(?=$|[\\/])/u;
const MEMBER_ROLES: readonly SwarmMemberRole[] = ["coordinator", "worker"];
const POST_KINDS: readonly SwarmPostKind[] = [
  "brief",
  "done",
  "stall",
  "nudge",
  "system",
];

let tempWriteCounter = 0;

export interface LoadedSwarm {
  readonly state: SwarmStateRecord;
  readonly posts: SwarmPostRecord[];
  readonly plan: SwarmPlanView | null;
}

/** Whether `id` matches the `"sw_" + 10 lowercase hex chars` Swarm ID format. */
export function isValidSwarmId(id: string): boolean {
  return SWARM_ID_RE.test(id);
}

/** Normalize a path for containment comparisons according to `flavor`. */
export function normalizePathForCompare(
  target: string,
  flavor: PathFlavor,
): string {
  const mod = flavor === "win32" ? path.win32 : path.posix;
  const normalized = mod.resolve(target);
  return flavor === "win32" ? normalized.toLowerCase() : normalized;
}

/** Resolve a relative path against an absolute anchor using `flavor` rules. */
export function resolvePathAgainst(
  anchor: string,
  relativePath: string,
  flavor: PathFlavor,
): string {
  const mod = flavor === "win32" ? path.win32 : path.posix;
  return mod.resolve(anchor, relativePath);
}

/** True when `candidate` equals `root` or lies strictly inside `root`'s directory subtree. */
export function isPathWithin(
  candidate: string,
  root: string,
  flavor: PathFlavor,
): boolean {
  const mod = flavor === "win32" ? path.win32 : path.posix;
  const normCandidate = normalizePathForCompare(candidate, flavor);
  const normRoot = normalizePathForCompare(root, flavor);
  const rel = mod.relative(normRoot, normCandidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${mod.sep}`) && !mod.isAbsolute(rel))
  );
}

export interface ValidateContainedCwdInput {
  readonly candidate: string;
  readonly flavor: PathFlavor;
  readonly dataDir: string;
  readonly allowedRoots: readonly string[];
  readonly trustedRoots?: readonly string[] | undefined;
  readonly resolveRealDirectory: (path: string) => Promise<string | null>;
}

function resolveLocalRealDirectorySync(target: string): string | null {
  if (target.includes("\0")) {
    return null;
  }
  const trimmed = target.trim();
  if (trimmed === "") {
    return null;
  }
  const resolved = path.resolve(trimmed);
  try {
    const canonical = realpathSync(resolved);
    return statSync(canonical).isDirectory() ? canonical : null;
  } catch {
    return null;
  }
}

function checkContainedCwd(input: {
  readonly realCandidate: string | null;
  readonly flavor: PathFlavor;
  readonly dataDir: string;
  readonly realDataDir: string | null;
  readonly realAllowedRoots: readonly string[];
  readonly realTrustedRoots: readonly string[];
}): string {
  if (
    input.realCandidate === null ||
    input.realCandidate === "" ||
    input.realCandidate.includes("\0")
  ) {
    throw new SwarmError(
      403,
      "bad_cwd",
      "working directory must be an existing directory",
    );
  }

  const { realCandidate, flavor } = input;
  // Explicit task worktree / LayerFS directories live under `<dataDir>/worktrees` or
  // `<dataDir>/layerfs-tasks`. Allow ONLY paths physically contained inside THIS task's own
  // trusted workspace root(s), while keeping every other path inside `dataDir` blocked.
  const inTrusted = input.realTrustedRoots.some((root) =>
    isPathWithin(realCandidate, root, flavor),
  );

  const cleanDataDir = input.dataDir.trim();
  const realDataDir = input.realDataDir ?? cleanDataDir;
  if (
    !inTrusted &&
    ((realDataDir !== "" && isPathWithin(realCandidate, realDataDir, flavor)) ||
      (cleanDataDir !== "" &&
        isPathWithin(realCandidate, cleanDataDir, flavor)))
  ) {
    throw new SwarmError(
      403,
      "bad_cwd",
      "working directory cannot be inside the host data directory",
    );
  }

  if (
    !inTrusted &&
    !input.realAllowedRoots.some((root) =>
      isPathWithin(realCandidate, root, flavor),
    )
  ) {
    throw new SwarmError(
      403,
      "bad_cwd",
      "working directory must stay inside the swarm's allowed project directories",
    );
  }
  return realCandidate;
}

/**
 * Validate and canonicalize a candidate working directory against allowed project
 * directories and host data-directory exclusion using physical directory resolution.
 */
export async function validateContainedCwd(
  input: ValidateContainedCwdInput,
): Promise<string> {
  if (input.candidate.includes("\0")) {
    throw new SwarmError(
      403,
      "bad_cwd",
      "working directory contains invalid characters",
    );
  }
  const candidate = input.candidate.trim();
  if (candidate === "") {
    throw new SwarmError(403, "bad_cwd", "working directory cannot be empty");
  }

  const resolveOne = async (clean: string): Promise<string | null> => {
    try {
      const resolved = await input.resolveRealDirectory(clean);
      return resolved !== null && resolved !== "" && !resolved.includes("\0")
        ? resolved
        : null;
    } catch {
      return null;
    }
  };

  const cache = new Map<string, Promise<string | null>>();
  const resolveDir = async (raw: string): Promise<string | null> => {
    const clean = raw.trim();
    if (clean === "" || clean.includes("\0")) {
      return null;
    }
    let pending = cache.get(clean);
    if (pending === undefined) {
      pending = resolveOne(clean);
      cache.set(clean, pending);
    }
    const resolved = await pending;
    return resolved;
  };

  const realCandidate = await resolveDir(candidate);
  if (realCandidate === null) {
    throw new SwarmError(
      403,
      "bad_cwd",
      "working directory must be an existing directory",
    );
  }

  const [realDataDir, rawTrusted, rawAllowed] = await Promise.all([
    resolveDir(input.dataDir),
    Promise.all(
      (input.trustedRoots ?? []).map(async (root) => {
        const resolved = await resolveDir(root);
        return resolved;
      }),
    ),
    Promise.all(
      input.allowedRoots.map(async (root) => {
        const resolved = await resolveDir(root);
        return resolved;
      }),
    ),
  ]);

  const realTrustedRoots = rawTrusted.filter(
    (root): root is string => root !== null,
  );
  const realAllowedRoots = rawAllowed.filter(
    (root): root is string => root !== null,
  );

  return checkContainedCwd({
    realCandidate,
    flavor: input.flavor,
    dataDir: input.dataDir,
    realDataDir,
    realAllowedRoots,
    realTrustedRoots,
  });
}

/** Validate and canonicalize an explicit `cwd` on the primary (local) machine. */
export function validateLocalCwd(input: {
  readonly rawCwd: string;
  readonly dataDir: string;
  readonly allowedRoots: readonly string[];
  readonly trustedTaskWorkspaceRoots?: readonly string[] | undefined;
  readonly anchorCwd: string | null;
}): string {
  if (input.rawCwd.includes("\0")) {
    throw new SwarmError(
      403,
      "bad_cwd",
      "working directory contains invalid characters",
    );
  }
  const trimmed = input.rawCwd.trim();
  if (trimmed === "") {
    throw new SwarmError(403, "bad_cwd", "working directory cannot be empty");
  }

  const expanded = TILDE_PREFIX_RE.test(trimmed)
    ? trimmed.replace(TILDE_PREFIX_RE, () => os.homedir())
    : trimmed;

  let resolved = "";
  if (path.isAbsolute(expanded)) {
    resolved = path.resolve(expanded);
  } else if (
    input.anchorCwd !== null &&
    input.anchorCwd !== "" &&
    path.isAbsolute(input.anchorCwd)
  ) {
    resolved = path.resolve(input.anchorCwd, expanded);
  } else {
    throw new SwarmError(
      403,
      "bad_cwd",
      "working directory must be an absolute path",
    );
  }

  const flavor: PathFlavor = path.sep === "\\" ? "win32" : "posix";
  const resolvedDataDir = path.resolve(input.dataDir);
  const realCandidate = resolveLocalRealDirectorySync(resolved);
  const realDataDir = resolveLocalRealDirectorySync(resolvedDataDir);
  const realTrustedRoots = (input.trustedTaskWorkspaceRoots ?? [])
    .map((root) => resolveLocalRealDirectorySync(root))
    .filter((root): root is string => root !== null);
  const realAllowedRoots = input.allowedRoots
    .map((root) => resolveLocalRealDirectorySync(root))
    .filter((root): root is string => root !== null);

  return checkContainedCwd({
    realCandidate,
    flavor,
    dataDir: resolvedDataDir,
    realDataDir,
    realAllowedRoots,
    realTrustedRoots,
  });
}

/** Generate a Swarm ID in the `"sw_" + 10 lowercase hex chars` format. */
export function newSwarmId(): string {
  return `sw_${randomBytes(5).toString("hex")}`;
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  tempWriteCounter += 1;
  const tempPath = `${filePath}.${String(process.pid)}.${String(tempWriteCounter)}.tmp`;
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  try {
    writeFileSync(tempPath, payload, "utf8");
    renameSync(tempPath, filePath);
  } catch (error: unknown) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw error;
  }
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function optionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function optionalPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

function decodeMember(
  key: string,
  raw: unknown,
): SwarmMemberRecord | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const role = isOneOf(raw.role, MEMBER_ROLES) ? raw.role : undefined;
  const conversationId =
    typeof raw.conversationId === "string" ? raw.conversationId : undefined;
  const agentId = typeof raw.agentId === "string" ? raw.agentId : "";
  const runtime = typeof raw.runtime === "string" ? raw.runtime : "";
  const joinedAt = typeof raw.joinedAt === "string" ? raw.joinedAt : undefined;
  if (
    role === undefined ||
    conversationId === undefined ||
    joinedAt === undefined
  ) {
    return undefined;
  }
  const channels = isStringArray(raw.channels) ? [...raw.channels] : [];
  const lastReadSeq = optionalPositiveInt(raw.lastReadSeq) ?? 0;

  const model = optionalString(raw.model);
  const parent = optionalString(raw.parent);
  const group = optionalString(raw.group);
  const brief = optionalPositiveInt(raw.brief);
  const wokeAt = optionalPositiveInt(raw.wokeAt);
  const nudgedAt = optionalPositiveInt(raw.nudgedAt);
  const intro = optionalString(raw.intro);
  const introThrough = optionalPositiveInt(raw.introThrough);
  const cwd = optionalString(raw.cwd);
  const workdir = optionalString(raw.workdir);
  const branch = optionalString(raw.branch);
  const answered = optionalPositiveInt(raw.answered);

  return {
    name: key,
    role,
    conversationId,
    agentId,
    runtime,
    ...(model !== undefined ? { model } : {}),
    ...(parent !== undefined ? { parent } : {}),
    ...(group !== undefined ? { group } : {}),
    channels,
    ...(raw.killed === true ? { killed: true } : {}),
    ...(raw.done === true ? { done: true } : {}),
    ...(brief !== undefined ? { brief } : {}),
    lastReadSeq,
    ...(wokeAt !== undefined ? { wokeAt } : {}),
    ...(nudgedAt !== undefined ? { nudgedAt } : {}),
    ...(intro !== undefined ? { intro, introThrough } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(workdir !== undefined ? { workdir } : {}),
    ...(branch !== undefined ? { branch } : {}),
    joinedAt,
    ...(answered !== undefined ? { answered } : {}),
  };
}

function decodeChannels(raw: unknown): SwarmChannelRecord[] {
  if (!isList(raw)) {
    return [{ name: MAIN_CHANNEL }];
  }
  const out: SwarmChannelRecord[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== "string" || item.name === "") {
      continue;
    }
    const createdBy = optionalString(item.createdBy);
    out.push({
      name: item.name,
      ...(item.archived === true ? { archived: true } : {}),
      ...(createdBy !== undefined ? { createdBy } : {}),
    });
  }
  if (out.length === 0) {
    out.push({ name: MAIN_CHANNEL });
  }
  return out;
}

function decodeDone(raw: unknown): SwarmDoneRecord | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const seq = optionalPositiveInt(raw.seq);
  const at = typeof raw.at === "string" ? raw.at : undefined;
  const summary = typeof raw.summary === "string" ? raw.summary : undefined;
  if (seq === undefined || at === undefined || summary === undefined) {
    return undefined;
  }
  return { seq, at, summary };
}

function decodeMonitor(raw: unknown): SwarmMonitorState {
  if (!isRecord(raw)) {
    return { alerts: 0 };
  }
  const alerts = optionalPositiveInt(raw.alerts) ?? 0;
  const lastAlertAt = optionalFiniteNumber(raw.lastAlertAt);
  const quietSince = optionalFiniteNumber(raw.quietSince);
  return {
    alerts,
    ...(lastAlertAt !== undefined ? { lastAlertAt } : {}),
    ...(quietSince !== undefined ? { quietSince } : {}),
  };
}

function decodeState(raw: unknown): SwarmStateRecord | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const id = typeof raw.id === "string" ? raw.id : "";
  if (!SWARM_ID_RE.test(id) || !isRecord(raw.members)) {
    return undefined;
  }
  const members = new Map<string, SwarmMemberRecord>();
  for (const [key, entry] of Object.entries(raw.members)) {
    const member = decodeMember(key, entry);
    if (member === undefined) {
      return undefined;
    }
    members.set(key, member);
  }
  const title =
    typeof raw.title === "string" && raw.title !== ""
      ? raw.title
      : DEFAULT_SWARM_TITLE;
  const taskId = optionalString(raw.taskId);
  const coordinatorSkillInjected =
    typeof raw.coordinatorSkillInjected === "boolean"
      ? raw.coordinatorSkillInjected
      : undefined;
  const createdAt =
    typeof raw.createdAt === "string"
      ? raw.createdAt
      : new Date(0).toISOString();
  const updatedAt =
    typeof raw.updatedAt === "string" ? raw.updatedAt : createdAt;
  const projectId = typeof raw.projectId === "string" ? raw.projectId : null;
  const machineId = typeof raw.machineId === "string" ? raw.machineId : "";
  const cwd = typeof raw.cwd === "string" ? raw.cwd : null;
  const channels = decodeChannels(raw.channels);
  const done = decodeDone(raw.done);
  const monitor = decodeMonitor(raw.monitor);
  const rawNextSeq = optionalPositiveInt(raw.nextSeq);
  const nextSeq = rawNextSeq !== undefined && rawNextSeq > 0 ? rawNextSeq : 1;

  return {
    id,
    title,
    ...(taskId !== undefined ? { taskId } : {}),
    ...(coordinatorSkillInjected !== undefined
      ? { coordinatorSkillInjected }
      : {}),
    createdAt,
    updatedAt,
    projectId,
    machineId,
    cwd,
    members,
    channels,
    ...(done !== undefined ? { done } : {}),
    ...(raw.paused === true ? { paused: true } : {}),
    ...(raw.retired === true ? { retired: true } : {}),
    monitor,
    nextSeq,
  };
}

function decodePost(raw: unknown): SwarmPostRecord | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const seq =
    typeof raw.seq === "number" && Number.isInteger(raw.seq) && raw.seq > 0
      ? raw.seq
      : undefined;
  const agent =
    typeof raw.agent === "string" && raw.agent !== "" ? raw.agent : undefined;
  const text = typeof raw.text === "string" ? raw.text : undefined;
  const time = typeof raw.time === "string" ? raw.time : undefined;
  if (
    seq === undefined ||
    agent === undefined ||
    text === undefined ||
    time === undefined
  ) {
    return undefined;
  }
  const to = isStringArray(raw.to) ? [...raw.to] : [];
  const channel = optionalString(raw.channel);
  const kind = isOneOf(raw.kind, POST_KINDS) ? raw.kind : undefined;

  return {
    seq,
    agent,
    text,
    time,
    to,
    ...(raw.all === true ? { all: true } : {}),
    ...(channel !== undefined && channel !== MAIN_CHANNEL ? { channel } : {}),
    ...(kind !== undefined ? { kind } : {}),
  };
}

function decodePlan(raw: unknown): SwarmPlanView | null {
  if (!isRecord(raw)) {
    return null;
  }
  const plan: SwarmPlanView = {};
  if (isRecord(raw.goal)) {
    const title = optionalString(raw.goal.title);
    const line = optionalString(raw.goal.line);
    if (title !== undefined || line !== undefined) {
      plan.goal = {
        ...(title !== undefined ? { title } : {}),
        ...(line !== undefined ? { line } : {}),
      };
    }
  }
  if (isRecord(raw.tasks)) {
    const tasks: Record<string, string> = {};
    let hasAny = false;
    for (const [k, v] of Object.entries(raw.tasks)) {
      if (typeof v === "string") {
        tasks[k] = v;
        hasAny = true;
      }
    }
    if (hasAny) {
      plan.tasks = tasks;
    }
  }
  if (isList(raw.threads)) {
    const threads: SwarmPlanThread[] = [];
    for (const entry of raw.threads) {
      if (
        !isRecord(entry) ||
        typeof entry.id !== "string" ||
        typeof entry.title !== "string"
      ) {
        continue;
      }
      const goal = optionalString(entry.goal);
      const tasks = isStringArray(entry.tasks) ? [...entry.tasks] : [];
      threads.push({
        id: entry.id,
        title: entry.title,
        ...(goal !== undefined ? { goal } : {}),
        tasks,
      });
    }
    if (threads.length > 0) {
      plan.threads = threads;
    }
  }
  return plan;
}

function serializeMember(member: SwarmMemberRecord): Record<string, unknown> {
  return {
    name: member.name,
    role: member.role,
    conversationId: member.conversationId,
    agentId: member.agentId,
    runtime: member.runtime,
    ...(member.model !== undefined ? { model: member.model } : {}),
    ...(member.parent !== undefined ? { parent: member.parent } : {}),
    ...(member.group !== undefined ? { group: member.group } : {}),
    channels: member.channels,
    ...(member.killed === true ? { killed: true } : {}),
    ...(member.done === true ? { done: true } : {}),
    ...(member.brief !== undefined ? { brief: member.brief } : {}),
    lastReadSeq: member.lastReadSeq,
    ...(member.wokeAt !== undefined ? { wokeAt: member.wokeAt } : {}),
    ...(member.nudgedAt !== undefined ? { nudgedAt: member.nudgedAt } : {}),
    ...(member.intro !== undefined
      ? { intro: member.intro, introThrough: member.introThrough }
      : {}),
    ...(member.cwd !== undefined ? { cwd: member.cwd } : {}),
    ...(member.workdir !== undefined ? { workdir: member.workdir } : {}),
    ...(member.branch !== undefined ? { branch: member.branch } : {}),
    joinedAt: member.joinedAt,
    ...(member.answered !== undefined ? { answered: member.answered } : {}),
  };
}

function serializeState(state: SwarmStateRecord): Record<string, unknown> {
  const membersObj: Record<string, Record<string, unknown>> = {};
  for (const [name, member] of state.members) {
    membersObj[name] = serializeMember(member);
  }
  const channels = state.channels.map((ch) => ({
    name: ch.name,
    ...(ch.archived === true ? { archived: true } : {}),
    ...(ch.createdBy !== undefined ? { createdBy: ch.createdBy } : {}),
  }));
  const monitor: Record<string, unknown> = {
    alerts: state.monitor.alerts,
    ...(state.monitor.lastAlertAt !== undefined
      ? { lastAlertAt: state.monitor.lastAlertAt }
      : {}),
    ...(state.monitor.quietSince !== undefined
      ? { quietSince: state.monitor.quietSince }
      : {}),
  };

  return {
    id: state.id,
    title: state.title,
    ...(state.taskId !== undefined ? { taskId: state.taskId } : {}),
    ...(state.coordinatorSkillInjected !== undefined
      ? { coordinatorSkillInjected: state.coordinatorSkillInjected }
      : {}),
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    projectId: state.projectId,
    machineId: state.machineId,
    cwd: state.cwd,
    members: membersObj,
    channels,
    ...(state.done !== undefined ? { done: state.done } : {}),
    ...(state.paused === true ? { paused: true } : {}),
    ...(state.retired === true ? { retired: true } : {}),
    monitor,
    nextSeq: state.nextSeq,
  };
}

function serializePost(post: SwarmPostRecord): Record<string, unknown> {
  return {
    seq: post.seq,
    agent: post.agent,
    text: post.text,
    time: post.time,
    to: post.to,
    ...(post.all === true ? { all: true } : {}),
    ...(post.channel !== undefined &&
    post.channel !== "" &&
    post.channel !== MAIN_CHANNEL
      ? { channel: post.channel }
      : {}),
    ...(post.kind !== undefined ? { kind: post.kind } : {}),
  };
}

export class SwarmStore {
  readonly #rootDir: string;
  readonly #warn: (message: string) => void;
  /** Swarms whose `board.jsonl` ended without a trailing `\n` on load (torn tail). */
  readonly #needsLeadingNewline = new Set<string>();

  constructor(
    dataDir: string,
    warn?: (message: string) => void,
    private readonly deliveries?: Store,
  ) {
    this.#rootDir = path.join(dataDir, "swarms");
    this.#warn = warn ?? ((): void => {});
  }

  recordDelivery(
    swarmId: string,
    conversationId: string,
    wokeAt: number,
    nudgedAt: number,
    onCommitted: () => void,
  ): void {
    this.deliveries?.run(
      `INSERT INTO swarm_delivery(swarm_id, conversation_id, woke_at, nudged_at)
       VALUES (?, ?, ?, ?) ON CONFLICT(swarm_id, conversation_id) DO UPDATE SET
         woke_at = max(woke_at, excluded.woke_at), nudged_at = max(nudged_at, excluded.nudged_at)`,
      swarmId,
      conversationId,
      wokeAt,
      nudgedAt,
    );
    this.deliveries?.afterCommit(onCommitted);
  }

  restoreDeliveries(state: SwarmStateRecord): void {
    if (!this.deliveries || state.retired === true) {
      return;
    }
    for (const member of state.members.values()) {
      const row = this.deliveries.readOne(
        rowOf({ woke_at: sqlNumber, nudged_at: sqlNumber }),
        "SELECT woke_at, nudged_at FROM swarm_delivery WHERE swarm_id = ? AND conversation_id = ?",
        state.id,
        member.conversationId,
      );
      if (row) {
        applyDelivery(member, row.woke_at, row.nudged_at);
      }
    }
  }

  swarmDir(swarmId: string): string {
    if (!SWARM_ID_RE.test(swarmId)) {
      throw new SwarmError(
        400,
        "bad_swarm_id",
        `invalid swarm id "${swarmId}"`,
      );
    }
    return path.join(this.#rootDir, swarmId);
  }

  saveState(state: SwarmStateRecord): void {
    const filePath = path.join(this.swarmDir(state.id), "swarm.json");
    writeJsonAtomic(filePath, serializeState(state));
  }

  appendPost(swarmId: string, post: SwarmPostRecord): void {
    const dir = this.swarmDir(swarmId);
    mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, "board.jsonl");
    const prefix = this.#needsLeadingNewline.has(swarmId) ? "\n" : "";
    const line = `${prefix}${JSON.stringify(serializePost(post))}\n`;
    appendFileSync(filePath, line, { encoding: "utf8", mode: 0o644 });
    this.#needsLeadingNewline.delete(swarmId);
  }

  savePlan(swarmId: string, plan: SwarmPlanView): void {
    const filePath = path.join(this.swarmDir(swarmId), "plan.json");
    writeJsonAtomic(filePath, plan);
  }

  loadAll(): LoadedSwarm[] {
    this.#needsLeadingNewline.clear();
    if (!existsSync(this.#rootDir)) {
      return [];
    }
    let entries: string[] = [];
    try {
      entries = readdirSync(this.#rootDir)
        .filter((entry) => SWARM_ID_RE.test(entry))
        .toSorted();
    } catch (error: unknown) {
      this.#warn(
        `swarms: failed to read directory ${this.#rootDir}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }

    const loaded: LoadedSwarm[] = [];
    for (const entry of entries) {
      const one = this.#loadOne(path.join(this.#rootDir, entry));
      if (one !== undefined) {
        loaded.push(one);
      }
    }
    return loaded;
  }

  #loadOne(dir: string): LoadedSwarm | undefined {
    const dirName = path.basename(dir);
    if (!SWARM_ID_RE.test(dirName)) {
      this.#warn(`swarms: skipping invalid swarm directory ${dir}`);
      return undefined;
    }

    const statePath = path.join(dir, "swarm.json");
    let stateRaw = "";
    try {
      stateRaw = readFileSync(statePath, "utf8");
    } catch (error: unknown) {
      this.#warn(
        `swarms: skipping unreadable ${statePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }

    let parsedState: unknown = undefined;
    try {
      parsedState = parseJson(stateRaw);
    } catch (error: unknown) {
      this.#warn(
        `swarms: skipping corrupt JSON in ${statePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }

    const state = decodeState(parsedState);
    if (
      state === undefined ||
      !SWARM_ID_RE.test(state.id) ||
      state.id !== dirName
    ) {
      this.#warn(`swarms: skipping invalid swarm state in ${statePath}`);
      return undefined;
    }

    const posts = this.#loadBoard(state.id, path.join(dir, "board.jsonl"));
    let lastValidSeq = 0;
    for (const post of posts) {
      if (post.seq > lastValidSeq) {
        lastValidSeq = post.seq;
      }
    }
    state.nextSeq = Math.max(
      state.nextSeq > 0 ? state.nextSeq : 1,
      lastValidSeq + 1,
    );

    const plan = this.#loadPlan(path.join(dir, "plan.json"));
    return { state, posts, plan };
  }

  #loadBoard(swarmId: string, boardPath: string): SwarmPostRecord[] {
    if (!existsSync(boardPath)) {
      return [];
    }
    let content = "";
    try {
      content = readFileSync(boardPath, "utf8");
    } catch (error: unknown) {
      this.#warn(
        `swarms: failed to read ${boardPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }

    if (content.length > 0 && !content.endsWith("\n")) {
      this.#needsLeadingNewline.add(swarmId);
    }

    const posts: SwarmPostRecord[] = [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i];
      if (rawLine === undefined || trimJS(rawLine) === "") {
        continue;
      }
      try {
        const parsed = parseJson(rawLine);
        const post = decodePost(parsed);
        if (post === undefined) {
          this.#warn(
            `swarms: skipping invalid board line ${String(i + 1)} in ${boardPath}`,
          );
          continue;
        }
        posts.push(post);
      } catch {
        this.#warn(
          `swarms: skipping torn/corrupt board line ${String(i + 1)} in ${boardPath}`,
        );
      }
    }
    return posts;
  }

  #loadPlan(planPath: string): SwarmPlanView | null {
    if (!existsSync(planPath)) {
      return null;
    }
    try {
      const parsed = parseJson(readFileSync(planPath, "utf8"));
      return decodePlan(parsed);
    } catch (error: unknown) {
      this.#warn(
        `swarms: ignoring corrupt plan ${planPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }
}

/** Merge a committed receipt without rewinding an explicit read or a later stop. */
export function applyDelivery(
  member: SwarmMemberRecord,
  wokeAt: number,
  nudgedAt: number,
): void {
  member.lastReadSeq = Math.max(member.lastReadSeq, wokeAt);
  if (wokeAt > (member.wokeAt ?? 0)) {
    member.wokeAt = wokeAt;
  }
  if (nudgedAt > (member.nudgedAt ?? 0)) {
    member.nudgedAt = nudgedAt;
  }
  if (wokeAt >= (member.introThrough ?? member.brief ?? 0)) {
    member.intro = undefined;
    member.introThrough = undefined;
  }
}

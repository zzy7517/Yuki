import { isRecord } from "@yuki/json";
import type {
  ConversationSummary,
  SwarmGetResult,
  SwarmMemberView,
  SwarmPostView,
  SwarmResults,
  SwarmSnapshotView,
  SwarmSummaryMemberView,
  SwarmSummaryView,
} from "@yuki/client-contracts";
import { cleanup, computed, effect, lifecycle, signal, untracked } from "nsh";
import { uiText } from "../i18n";
import { follow, type useHost } from "./host";
import { logProblem } from "./problem-text";

export const SWARM_POLL_MS = 2000;
export const SWARM_ARRIVAL_TTL_MS = 3000;
const GROUP_WINDOW_MS = 120_000;

export type SwarmPanelTab = "overview" | "board" | "members" | "graph";

export interface NestedSwarmMember {
  conversation: ConversationSummary;
  member: SwarmSummaryMemberView;
  swarmId: string;
  swarmTitle: string;
  depth: number;
}

export interface SwarmNestingIndex {
  /** Member conversation IDs nested under a visible coordinator row (excluded from top-level lists). */
  nestedIds: ReadonlySet<string>;
  /** Ordered nested member entries keyed by `coordinatorConversationId`. */
  childrenOf: ReadonlyMap<string, readonly NestedSwarmMember[]>;
  /** Most recently joined live swarm for each participating conversation ID. */
  swarmOfConversation: ReadonlyMap<string, SwarmSummaryView>;
}

export interface SwarmMemberTreeRow {
  member: SwarmMemberView;
  depth: number;
}

export interface SwarmOverviewSection {
  id: string;
  title: string;
  goal: string;
  members: SwarmMemberView[];
}

export type SwarmPostSpan =
  | { kind: "text"; text: string }
  | { kind: "mention"; text: string; isYou: boolean }
  | { kind: "ref"; text: string; seq: number };

export interface ConversationSwarmOptions {
  host: ReturnType<typeof useHost>;
  conversationId: () => string;
  active?: () => boolean;
  pollMs?: number;
}

export interface ConversationSwarmController {
  enabled: () => boolean;
  summary: () => SwarmSummaryView | undefined;
  snapshot: () => SwarmSnapshotView | null;
  arrivedSeqs: () => ReadonlyMap<number, number>;
  panelOpen: () => boolean;
  tab: () => SwarmPanelTab;
  setTab: (next: SwarmPanelTab) => void;
  openPanel: (initialTab?: SwarmPanelTab) => void;
  closePanel: () => void;
  refreshNow: (force?: boolean) => void;
  canPost: () => boolean;
  canKill: () => boolean;
  canEnd: () => boolean;
  post: (text: string, channel?: string) => Promise<SwarmResults["post"]>;
  kill: (name: string) => Promise<SwarmResults["kill"]>;
  end: (summary?: string) => Promise<SwarmResults["end"]>;
}

/** Display title for a swarm snapshot: explicit title, then plan goal title, then fallback. */
export function swarmDisplayTitle(
  snapshot: Pick<SwarmSnapshotView, "swarm" | "plan">,
): string {
  const title = snapshot.swarm.title.trim();
  if (title !== "") {
    return title;
  }
  const goalTitle = snapshot.plan?.goal?.title?.trim() ?? "";
  if (goalTitle !== "") {
    return goalTitle;
  }
  return uiText("swarmUntitled");
}

/** Live workers (excluding the coordinator and killed members), preserving join order. */
export function swarmLiveWorkers(
  members: readonly SwarmMemberView[],
): SwarmMemberView[] {
  return members.filter(
    (member) => member.role !== "coordinator" && member.state !== "killed",
  );
}

/** Open `@you` asks and blocked members waiting on user input. */
export function swarmNeedsYouCounts(
  snapshot: Pick<SwarmSnapshotView, "swarm" | "members">,
): { asks: number; blocked: number; total: number } {
  const asks = snapshot.swarm.asks.length;
  let blocked = 0;
  for (const member of snapshot.members) {
    if (member.state === "blocked") {
      blocked += 1;
    }
  }
  return { asks, blocked, total: asks + blocked };
}

/** Format runtime and model cleanly for member rows, stripping a leading `runtime:` prefix. */
export function formatRuntimeModel(
  runtime: string,
  model: string | null | undefined,
): string {
  const trimmedRuntime = runtime.trim();
  const strippedModel = (model ?? "").replace(/^[^:]+:/u, "").trim();
  if (trimmedRuntime !== "" && strippedModel !== "") {
    return `${trimmedRuntime} · ${strippedModel}`;
  }
  return trimmedRuntime || strippedModel;
}

/** Whether a board post visually groups under the previous post without repeating its header. */
export function isGroupedSwarmPost(
  prev: SwarmPostView | undefined,
  curr: SwarmPostView,
): boolean {
  if (prev === undefined) {
    return false;
  }
  const prevChannel = prev.channel ?? "";
  const currChannel = curr.channel ?? "";
  const groupableKind = curr.kind === undefined || curr.kind === "brief";
  return (
    groupableKind &&
    prev.agent === curr.agent &&
    prevChannel === currChannel &&
    prev.kind === curr.kind &&
    Math.abs(curr.time - prev.time) < GROUP_WINDOW_MS
  );
}

/** Whether a swarm's title or member name for `conversationId` matches a lowercase search query. */
export function matchesSwarmQuery(
  swarm: SwarmSummaryView | undefined,
  conversationId: string,
  lowerQuery: string,
): boolean {
  if (swarm === undefined || lowerQuery === "") {
    return false;
  }
  if (swarm.title.toLowerCase().includes(lowerQuery)) {
    return true;
  }
  const member = swarm.members.find(
    (entry) => entry.conversationId === conversationId,
  );
  return member?.name.toLowerCase().includes(lowerQuery) === true;
}

/**
 * Compute chat-list nesting for all visible conversations from the eager `swarms.list` target.
 *
 * - Workers (and multi-level helpers) nest under their coordinator when the coordinator is present
 *   in `visibleChats`; if the coordinator is archived or missing, workers stay visible at top level
 *   instead of becoming unreachable orphans.
 * - Multi-swarm conflicts resolve by newest `updatedAt` (then `createdAt`).
 * - Cycles in parent links or coordinator links are safely broken.
 */
export function buildSwarmNesting(
  swarms: readonly SwarmSummaryView[],
  visibleChats: readonly ConversationSummary[],
): SwarmNestingIndex {
  const nestedIds = new Set<string>();
  const childrenOf = new Map<string, NestedSwarmMember[]>();
  const swarmOfConversation = new Map<string, SwarmSummaryView>();

  if (swarms.length === 0) {
    return { nestedIds, childrenOf, swarmOfConversation };
  }

  // Match Alma's `memberOf`: newest `createdAt` swarm where the member is not killed wins.
  const byCreated = [...swarms].toSorted(
    (a, b) =>
      b.createdAt - a.createdAt ||
      b.updatedAt - a.updatedAt ||
      a.id.localeCompare(b.id),
  );
  for (const swarm of byCreated) {
    for (const member of swarm.members) {
      if (
        !member.killed &&
        member.conversationId !== "" &&
        !swarmOfConversation.has(member.conversationId)
      ) {
        swarmOfConversation.set(member.conversationId, swarm);
      }
    }
    if (
      swarm.coordinatorConversationId !== "" &&
      !swarmOfConversation.has(swarm.coordinatorConversationId)
    ) {
      swarmOfConversation.set(swarm.coordinatorConversationId, swarm);
    }
  }

  const byId = new Map<string, ConversationSummary>();
  for (const chat of visibleChats) {
    byId.set(chat.id, chat);
  }

  // Nesting priority follows newest updated swarm first so active teams own their workers.
  const byUpdated = [...swarms].toSorted(
    (a, b) =>
      b.updatedAt - a.updatedAt ||
      b.createdAt - a.createdAt ||
      a.id.localeCompare(b.id),
  );
  const claimed = new Set<string>();

  for (const swarm of byUpdated) {
    const leadId = swarm.coordinatorConversationId;
    if (leadId === "" || !byId.has(leadId)) {
      continue;
    }

    const liveByName = new Map<string, SwarmSummaryMemberView>();
    const killedMembers: SwarmSummaryMemberView[] = [];
    for (const member of swarm.members) {
      if (member.killed || member.state === "killed") {
        killedMembers.push(member);
      } else {
        liveByName.set(member.name, member);
      }
    }

    const kids = new Map<string, SwarmSummaryMemberView[]>();
    const directWorkers: SwarmSummaryMemberView[] = [];
    for (const member of swarm.members) {
      if (member.killed || member.state === "killed") {
        continue;
      }
      if (member.role === "coordinator" || member.conversationId === leadId) {
        continue;
      }
      const parentName = member.parent ?? "";
      const parentMember =
        parentName !== "" ? liveByName.get(parentName) : undefined;
      if (
        parentMember !== undefined &&
        parentMember.role !== "coordinator" &&
        parentMember.name !== member.name
      ) {
        const list = kids.get(parentMember.name) ?? [];
        list.push(member);
        kids.set(parentMember.name, list);
      } else {
        directWorkers.push(member);
      }
    }

    const placed: NestedSwarmMember[] = [];
    const visited = new Set<string>();
    const walk = (member: SwarmSummaryMemberView, depth: number): void => {
      if (visited.has(member.name)) {
        return;
      }
      visited.add(member.name);
      const cid = member.conversationId;
      if (cid !== "" && cid !== leadId && !claimed.has(cid)) {
        const conversation = byId.get(cid);
        if (conversation !== undefined) {
          claimed.add(cid);
          nestedIds.add(cid);
          placed.push({
            conversation,
            member,
            swarmId: swarm.id,
            swarmTitle: swarm.title,
            depth,
          });
        }
      }
      for (const child of kids.get(member.name) ?? []) {
        walk(child, depth + 1);
      }
    };

    for (const worker of directWorkers) {
      walk(worker, 1);
    }
    // Catch any live worker left unvisited due to a parent cycle among non-coordinator members.
    for (const member of swarm.members) {
      if (
        !member.killed &&
        member.state !== "killed" &&
        member.role !== "coordinator" &&
        !visited.has(member.name)
      ) {
        walk(member, 1);
      }
    }
    // If a killed worker's conversation is still unarchived, keep it nested rather than duplicating at top level.
    for (const member of killedMembers) {
      const cid = member.conversationId;
      if (cid === "" || cid === leadId || claimed.has(cid)) {
        continue;
      }
      const conversation = byId.get(cid);
      if (conversation !== undefined) {
        claimed.add(cid);
        nestedIds.add(cid);
        placed.push({
          conversation,
          member,
          swarmId: swarm.id,
          swarmTitle: swarm.title,
          depth: 1,
        });
      }
    }

    if (placed.length > 0) {
      const existing = childrenOf.get(leadId);
      if (existing !== undefined) {
        existing.push(...placed);
      } else {
        childrenOf.set(leadId, placed);
      }
    }
  }

  return { nestedIds, childrenOf, swarmOfConversation };
}

/**
 * Members ordered as the Members tab tree: coordinator first, then each worker recursively
 * followed by its own helpers; killed members last at depth 0.
 */
export function buildMemberTree(
  snapshot: Pick<SwarmSnapshotView, "members">,
): SwarmMemberTreeRow[] {
  const byName = new Map<string, SwarmMemberView>();
  for (const member of snapshot.members) {
    byName.set(member.name, member);
  }

  const kids = new Map<string, SwarmMemberView[]>();
  const roots: SwarmMemberView[] = [];
  const killed: SwarmMemberView[] = [];

  for (const member of snapshot.members) {
    if (member.state === "killed") {
      killed.push(member);
      continue;
    }
    const parentName = member.parent ?? "";
    const parent = parentName !== "" ? byName.get(parentName) : undefined;
    if (
      member.role === "coordinator" ||
      parent === undefined ||
      parent.state === "killed" ||
      parent.name === member.name
    ) {
      roots.push(member);
    } else {
      const list = kids.get(parent.name) ?? [];
      list.push(member);
      kids.set(parent.name, list);
    }
  }

  roots.sort((a, b) => {
    const aCoord = a.role === "coordinator" ? 0 : 1;
    const bCoord = b.role === "coordinator" ? 0 : 1;
    return aCoord - bCoord;
  });

  const rows: SwarmMemberTreeRow[] = [];
  const seen = new Set<string>();
  const walk = (member: SwarmMemberView, depth: number): void => {
    if (seen.has(member.name)) {
      return;
    }
    seen.add(member.name);
    rows.push({ member, depth });
    for (const child of kids.get(member.name) ?? []) {
      walk(child, depth + 1);
    }
  };

  for (const root of roots) {
    const depth =
      root.role !== "coordinator" && root.parent === "coordinator" ? 1 : 0;
    walk(root, depth);
  }
  // Break any cycle among live workers whose parents all point within the cycle.
  for (const member of snapshot.members) {
    if (member.state !== "killed" && !seen.has(member.name)) {
      walk(member, 1);
    }
  }
  for (const member of killed) {
    rows.push({ member, depth: 0 });
  }
  return rows;
}

/**
 * Group non-killed workers into Overview plan threads, matching exact member names and numbered
 * group base names (`name-1..k`), followed by any unplaced workers under "Other" or "Tasks".
 */
export function buildOverviewSections(
  snapshot: Pick<SwarmSnapshotView, "members" | "plan">,
  labels?: { tasks: string; other: string },
): SwarmOverviewSection[] {
  const tasksLabel = labels?.tasks ?? uiText("swarmTasksDefault");
  const otherLabel = labels?.other ?? uiText("swarmTasksOther");

  const liveWorkers = swarmLiveWorkers(snapshot.members);
  const byName = new Map<string, SwarmMemberView>();
  for (const worker of liveWorkers) {
    byName.set(worker.name.toLowerCase(), worker);
  }

  const placed = new Set<string>();
  const sections: SwarmOverviewSection[] = [];
  const threads = snapshot.plan?.threads ?? [];

  for (const [index, thread] of threads.entries()) {
    const id = thread.id.trim() || `t${String(index + 1)}`;
    const title = thread.title.trim() || id;
    const goal = thread.goal?.trim() ?? "";
    const members: SwarmMemberView[] = [];

    for (const rawName of thread.tasks) {
      const key = rawName.trim().replace(/^@/u, "").toLowerCase();
      if (key === "") {
        continue;
      }
      const direct = byName.get(key);
      if (direct !== undefined && !placed.has(direct.name)) {
        placed.add(direct.name);
        members.push(direct);
      }
      for (const worker of liveWorkers) {
        if (
          worker.group !== null &&
          worker.group.toLowerCase() === key &&
          !placed.has(worker.name)
        ) {
          placed.add(worker.name);
          members.push(worker);
        }
      }
    }

    if (members.length > 0) {
      sections.push({ id, title, goal, members });
    }
  }

  const rest = liveWorkers.filter((worker) => !placed.has(worker.name));
  if (rest.length > 0) {
    sections.push({
      id: "rest",
      title: sections.length > 0 ? otherLabel : tasksLabel,
      goal: "",
      members: rest,
    });
  }
  return sections;
}

const MENTION_BOUNDARY_RE = /[A-Za-z0-9_@#./-]/u;
const REF_BEFORE_RE = /[A-Za-z0-9_&#]/u;
const REF_AFTER_RE = /[A-Za-z0-9_]/u;
const LEADING_KIND_TAG_RE =
  /^(\s*(?:@#?[A-Za-z][A-Za-z0-9_-]*[\s,:;]*)*)(\[(?:done|stall)\])( ?)/iu;
const POST_TOKEN_RE = /@#?[A-Za-z][A-Za-z0-9_-]*|#\d{1,6}\b/gu;

function stripLeadingKindTag(text: string): string {
  const match = LEADING_KIND_TAG_RE.exec(text);
  if (match === null) {
    return text;
  }
  const prefix = match.at(1) ?? "";
  const trailingSpace = match.at(3) ?? "";
  const rest = text.slice(match[0].length);
  const keepSpace = prefix !== "" && !/\s$/u.test(prefix) ? trailingSpace : "";
  return `${prefix}${keepSpace}${rest}`;
}

function appendTextSpan(out: SwarmPostSpan[], text: string): void {
  if (text === "") {
    return;
  }
  const previous = out.at(-1);
  if (previous?.kind === "text") {
    previous.text += text;
    return;
  }
  out.push({ kind: "text", text });
}

/**
 * Split a swarm board post into plain text, `@mention` (with `isYou`), and `#seq` reference runs.
 * Mirrors Alma's boundary rules: emails (`a@b.com`), paths (`/@foo`), entities (`&#38;`), and
 * identifiers (`foo#1`, `##1`) stay plain text; trailing `-`/`_` are trimmed from mentions.
 * Leading `[done]`/`[stall]` kind markers are stripped at most once from the tag position only.
 */
export function tokenizePostText(
  text: string,
  options?: { stripKindTags?: boolean },
): SwarmPostSpan[] {
  const stripKindTags = options?.stripKindTags ?? true;
  const source = stripKindTags ? stripLeadingKindTag(text) : text;
  const out: SwarmPostSpan[] = [];
  let cursor = 0;

  POST_TOKEN_RE.lastIndex = 0;
  for (
    let match = POST_TOKEN_RE.exec(source);
    match !== null;
    match = POST_TOKEN_RE.exec(source)
  ) {
    const start = match.index;
    const raw = match[0];
    const end = start + raw.length;

    const before = start > 0 ? (source[start - 1] ?? "") : "";
    if (raw.startsWith("@")) {
      if (before !== "" && MENTION_BOUNDARY_RE.test(before)) {
        continue;
      }
      const trimmed = raw.replace(/[-_]+$/u, "");
      if (trimmed === "@" || trimmed === "@#") {
        continue;
      }
      appendTextSpan(out, source.slice(cursor, start));
      out.push({
        kind: "mention",
        text: trimmed,
        isYou: trimmed.toLowerCase() === "@you",
      });
      cursor = start + trimmed.length;
      POST_TOKEN_RE.lastIndex = cursor;
      continue;
    }

    if (raw.startsWith("#")) {
      const after = end < source.length ? (source[end] ?? "") : "";
      if (
        (before !== "" && REF_BEFORE_RE.test(before)) ||
        (after !== "" && REF_AFTER_RE.test(after))
      ) {
        continue;
      }
      const seq = Math.trunc(Number(raw.slice(1)));
      if (!Number.isSafeInteger(seq) || seq <= 0) {
        continue;
      }
      appendTextSpan(out, source.slice(cursor, start));
      out.push({ kind: "ref", text: raw, seq });
      cursor = end;
    }
  }

  if (cursor < source.length) {
    appendTextSpan(out, source.slice(cursor));
  }
  return out;
}

function parseSwarmChangedEvent(
  data: unknown,
): { swarmId: string; conversationIds: string[] } | undefined {
  if (!isRecord(data) || typeof data.swarmId !== "string") {
    return undefined;
  }
  const ids: string[] = [];
  if (Array.isArray(data.conversationIds)) {
    for (const item of data.conversationIds) {
      if (typeof item === "string" && item !== "") {
        ids.push(item);
      }
    }
  }
  return { swarmId: data.swarmId, conversationIds: ids };
}

function findSwarmForConversation(
  swarms: readonly SwarmSummaryView[],
  conversationId: string,
): SwarmSummaryView | undefined {
  if (conversationId === "") {
    return undefined;
  }
  let best: SwarmSummaryView | undefined = undefined;
  for (const swarm of swarms) {
    const matchesCoord = swarm.coordinatorConversationId === conversationId;
    const matchesLiveMember = swarm.members.some(
      (member) => !member.killed && member.conversationId === conversationId,
    );
    const matchesListed = swarm.conversationIds.includes(conversationId);
    if (!matchesCoord && !matchesLiveMember && !matchesListed) {
      continue;
    }
    if (
      best === undefined ||
      swarm.createdAt > best.createdAt ||
      (swarm.createdAt === best.createdAt && swarm.updatedAt > best.updatedAt)
    ) {
      best = swarm;
    }
  }
  return best;
}

function isUnchangedResult(
  result: SwarmGetResult,
): result is { unchanged: true; etag: string; swarm?: never } {
  return "unchanged" in result && result.unchanged === true;
}

function isEmptySwarmResult(
  result: SwarmGetResult,
): result is { swarm: null; unchanged?: never } {
  return "swarm" in result && result.swarm === null;
}

/**
 * Shared reactive Swarm snapshot controller for one open conversation.
 *
 * - Strictly gated on `host.can("swarms.get")` (zero subscriptions/RPCs on legacy hosts).
 * - Subscribes to `"swarms"` eager state target & `swarm_changed` wire events.
 * - Zero idle polling on non-swarm conversations; runs 2s etag polling only while the open
 *   conversation participates in a swarm and the view is active/foregrounded.
 * - Coalesces concurrent fetches, discards stale responses via a monotonic generation counter,
 *   retains the last valid snapshot on read error, and disposes all timers/listeners on cleanup.
 */
export function createConversationSwarm(
  options: ConversationSwarmOptions,
): ConversationSwarmController {
  const { host, conversationId } = options;
  const active = options.active ?? ((): boolean => true);
  const pollMs = options.pollMs ?? SWARM_POLL_MS;

  const enabled = (): boolean => host.can("swarms.get");
  follow(() => (enabled() ? "swarms" : undefined));

  const summary = computed((): SwarmSummaryView | undefined => {
    if (!enabled()) {
      return undefined;
    }
    return findSwarmForConversation(host.list("swarms"), conversationId());
  });

  const snapshot = signal<SwarmSnapshotView | null>(null);
  const arrivedSeqs = signal<ReadonlyMap<number, number>>(new Map());
  const panelOpen = signal(false);
  const tab = signal<SwarmPanelTab>("overview");
  let tabChosen = false;

  let generation = 0;
  let etag = "";
  let lastSwarmId = "";
  let lastSeenSeq = 0;
  let lastSummaryMark = "";
  let empty = false;
  let pendingRefresh = false;
  let inFlight = false;
  let queued = false;
  let queuedForce = false;
  let pollTimer: ReturnType<typeof setTimeout> | undefined = undefined;

  function isForegroundNow(): boolean {
    return untracked(lifecycle) === "active" && untracked(active);
  }

  function stopPoll(): void {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  }

  function resetState(): void {
    generation += 1;
    stopPoll();
    etag = "";
    lastSwarmId = "";
    lastSeenSeq = 0;
    lastSummaryMark = "";
    empty = false;
    pendingRefresh = false;
    inFlight = false;
    queued = false;
    queuedForce = false;
    snapshot.set(null);
    arrivedSeqs.set(new Map());
    panelOpen.set(false);
    tabChosen = false;
  }

  function applySnapshot(next: SwarmSnapshotView): void {
    const now = Date.now();
    const isFirst = lastSwarmId !== next.swarm.id;
    const arrivals = new Map<number, number>();
    if (!isFirst) {
      for (const [seq, at] of untracked(arrivedSeqs)) {
        if (now - at <= SWARM_ARRIVAL_TTL_MS) {
          arrivals.set(seq, at);
        }
      }
    }
    let topSeq = 0;
    for (const entry of next.posts) {
      if (entry.seq > topSeq) {
        topSeq = entry.seq;
      }
      if (!isFirst && entry.seq > lastSeenSeq) {
        arrivals.set(entry.seq, now);
      }
    }
    lastSwarmId = next.swarm.id;
    lastSeenSeq = isFirst ? topSeq : Math.max(lastSeenSeq, topSeq);
    etag = next.etag;
    arrivedSeqs.set(arrivals);
    snapshot.set(next);
  }

  async function runFetch(force: boolean): Promise<void> {
    if (!untracked(enabled) || untracked(host.status) !== "open") {
      return;
    }
    const cid = untracked(conversationId);
    if (cid === "") {
      return;
    }
    if (inFlight) {
      queued = true;
      queuedForce ||= force;
      return;
    }
    inFlight = true;
    const token = generation;
    const requestEtag = force ? "" : etag;
    let receivedEmpty = false;
    try {
      const result = await host.call("swarms", "get", {
        conversationId: cid,
        ...(requestEtag !== "" ? { etag: requestEtag } : {}),
      });
      if (token !== generation || !untracked(enabled)) {
        return;
      }
      if (isUnchangedResult(result)) {
        empty = false;
        etag = result.etag;
      } else if (isEmptySwarmResult(result)) {
        receivedEmpty = true;
        empty = true;
        etag = "";
        lastSwarmId = "";
        lastSeenSeq = 0;
        snapshot.set(null);
        arrivedSeqs.set(new Map());
        panelOpen.set(false);
        stopPoll();
      } else {
        empty = false;
        applySnapshot(result);
      }
    } catch (error) {
      // Read failure represents unknown state: retain last good snapshot and recover on next tick.
      logProblem(error);
    } finally {
      if (token === generation) {
        inFlight = false;
        if (queued) {
          const nextForce = queuedForce;
          queued = false;
          queuedForce = false;
          empty = false;
          void runFetch(nextForce);
        } else if (!receivedEmpty && !empty) {
          armPollIfNeeded();
        }
      }
    }
  }

  function shouldPoll(): boolean {
    if (empty) {
      return false;
    }
    if (!untracked(enabled) || untracked(host.status) !== "open") {
      return false;
    }
    if (untracked(conversationId) === "") {
      return false;
    }
    if (!isForegroundNow()) {
      return false;
    }
    return untracked(summary) !== undefined || untracked(snapshot) !== null;
  }

  function armPollIfNeeded(): void {
    stopPoll();
    if (!shouldPoll()) {
      return;
    }
    const token = generation;
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      if (token !== generation || !shouldPoll()) {
        return;
      }
      void runFetch(false);
    }, pollMs);
  }

  function refreshNow(force = false): void {
    empty = false;
    pendingRefresh = false;
    void runFetch(force);
  }

  // Unified reactive sync: reset on conversation/wire change before fetching, and poll only while active.
  let boundKey = "";
  let previousWire = untracked(host.subscriptionWire);
  effect(() => {
    const isEnabled = enabled();
    const isOpen = host.status() === "open";
    const cid = conversationId();
    const wire = host.subscriptionWire();
    const currentSummary = summary();
    const isForeground = lifecycle() === "active" && active();

    if (!isEnabled || cid === "") {
      previousWire = wire;
      if (boundKey !== "" || untracked(snapshot) !== null) {
        boundKey = "";
        resetState();
      } else {
        stopPoll();
      }
      return;
    }

    if (cid !== boundKey) {
      boundKey = cid;
      previousWire = wire;
      resetState();
    } else if (wire !== previousWire) {
      previousWire = wire;
      generation += 1;
      stopPoll();
      etag = "";
      lastSummaryMark = "";
      empty = false;
      pendingRefresh = false;
      inFlight = false;
      queued = false;
      queuedForce = false;
    }

    if (!isOpen || wire === undefined || !isForeground) {
      stopPoll();
      return;
    }

    const mark = currentSummary
      ? `${currentSummary.id}:${String(currentSummary.updatedAt)}:${String(currentSummary.asks.length)}:${String(currentSummary.counts.working)}:${String(currentSummary.counts.done)}`
      : "";
    if (pendingRefresh) {
      pendingRefresh = false;
      empty = false;
      lastSummaryMark = mark;
      void runFetch(false);
      return;
    }
    if (currentSummary !== undefined) {
      if (mark !== lastSummaryMark) {
        empty = false;
        lastSummaryMark = mark;
        void runFetch(false);
      } else if (!empty && pollTimer === undefined && !inFlight) {
        armPollIfNeeded();
      }
      return;
    }
    lastSummaryMark = "";
    empty = false;
    if (untracked(snapshot) !== null) {
      void runFetch(false);
      return;
    }
    stopPoll();
  });

  // Subscribe to ephemeral `swarm_changed` wire events when capability is present.
  effect(() => {
    if (!enabled()) {
      return;
    }
    const off = host.onEvent("swarms", (event) => {
      if (event.name !== "swarm_changed") {
        return;
      }
      const parsed = parseSwarmChangedEvent(event.data);
      if (parsed === undefined) {
        return;
      }
      const cid = untracked(conversationId);
      const currentSwarmId = untracked(snapshot)?.swarm.id;
      if (
        (currentSwarmId !== undefined && parsed.swarmId === currentSwarmId) ||
        (cid !== "" && parsed.conversationIds.includes(cid))
      ) {
        empty = false;
        if (!isForegroundNow()) {
          pendingRefresh = true;
          return;
        }
        refreshNow(false);
      }
    });
    cleanup(off);
  });

  cleanup(() => {
    generation += 1;
    stopPoll();
  });

  const canPost = (): boolean => host.can("swarms.post");
  const canKill = (): boolean => host.can("swarms.kill");
  const canEnd = (): boolean => host.can("swarms.end");

  function openPanel(initialTab?: SwarmPanelTab): void {
    const current = untracked(snapshot);
    if (!untracked(enabled) || current === null) {
      return;
    }
    if (initialTab !== undefined) {
      tab.set(initialTab);
      tabChosen = true;
    } else if (!tabChosen) {
      tab.set(current.swarm.asks.length > 0 ? "board" : "overview");
      tabChosen = true;
    }
    panelOpen.set(true);
    refreshNow(false);
  }

  function closePanel(): void {
    panelOpen.set(false);
  }

  function setTab(next: SwarmPanelTab): void {
    tab.set(next);
    tabChosen = true;
  }

  function requireSwarmId(
    allowed: () => boolean,
    errorMessage: string,
  ): string {
    const current = untracked(snapshot);
    if (!untracked(allowed) || current === null) {
      throw new Error(errorMessage);
    }
    return current.swarm.id;
  }

  async function post(
    text: string,
    channel?: string,
  ): Promise<SwarmResults["post"]> {
    const swarmId = requireSwarmId(canPost, uiText("swarmPostFailed"));
    const result = await host.call("swarms", "post", {
      swarmId,
      text,
      ...(channel !== undefined && channel !== "" && channel !== "main"
        ? { channel }
        : {}),
    });
    refreshNow(true);
    return result;
  }

  async function kill(name: string): Promise<SwarmResults["kill"]> {
    const swarmId = requireSwarmId(
      canKill,
      uiText("swarmKillMember", { name }),
    );
    const result = await host.call("swarms", "kill", {
      swarmId,
      name,
    });
    refreshNow(true);
    return result;
  }

  async function end(summaryText?: string): Promise<SwarmResults["end"]> {
    const swarmId = requireSwarmId(canEnd, uiText("swarmEnd"));
    const result = await host.call("swarms", "end", {
      swarmId,
      ...(summaryText !== undefined && summaryText !== ""
        ? { summary: summaryText }
        : {}),
    });
    refreshNow(true);
    return result;
  }

  return {
    enabled,
    summary,
    snapshot,
    arrivedSeqs,
    panelOpen,
    tab,
    setTab,
    openPanel,
    closePanel,
    refreshNow,
    canPost,
    canKill,
    canEnd,
    post,
    kill,
    end,
  };
}

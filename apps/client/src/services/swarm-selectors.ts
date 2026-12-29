import type {
  SwarmInfoView,
  SwarmMemberView,
  SwarmPostView,
  SwarmSnapshotView,
  SwarmSummaryMemberView,
  SwarmSummaryView,
} from "@yuki/client-contracts";
import { uiText } from "../i18n";

const GROUP_WINDOW_MS = 120_000;

export interface OrderedSwarmWorker {
  member: SwarmSummaryMemberView;
  depth: number;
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

export function compareSwarmsNewest(
  a: SwarmSummaryView,
  b: SwarmSummaryView,
): number {
  return (
    b.createdAt - a.createdAt ||
    b.updatedAt - a.updatedAt ||
    a.id.localeCompare(b.id)
  );
}

/** Localized alert title and body for active Task Swarm `@you` asks and `[stall]` notices. */
export function swarmAlertCopy(
  asks: number,
  stalls: number,
): { title: string; body: string } {
  const title =
    asks > 0
      ? uiText("swarmAskAttentionTitle")
      : uiText("swarmStallAttentionTitle");
  if (asks > 0 && stalls > 0) {
    return {
      title,
      body: uiText("swarmAskAndStallBody", { asks, stalls }),
    };
  }
  if (asks > 0) {
    return {
      title,
      body:
        asks === 1
          ? uiText("swarmAskAttentionBody")
          : uiText("swarmAskAttentionBodyCount", { count: asks }),
    };
  }
  return {
    title,
    body:
      stalls === 1
        ? uiText("swarmStallAttentionBody")
        : uiText("swarmStallAttentionBodyCount", { count: stalls }),
  };
}

/**
 * Find the swarm belonging to `taskId`, falling back to matching `coordinatorConversationId`
 * against `executionConversationId`. Ties break by newest `createdAt`, `updatedAt`, then `id`.
 */
export function findSwarmForTask(
  swarms: readonly SwarmSummaryView[],
  taskId: string,
  executionConversationId?: string | null,
): SwarmSummaryView | undefined {
  if (swarms.length === 0) {
    return undefined;
  }
  const hasExecId =
    executionConversationId !== undefined &&
    executionConversationId !== null &&
    executionConversationId !== "";
  let byTask: SwarmSummaryView | undefined = undefined;
  let byExec: SwarmSummaryView | undefined = undefined;
  for (const swarm of swarms) {
    if (taskId !== "" && swarm.taskId === taskId) {
      if (byTask === undefined || compareSwarmsNewest(swarm, byTask) < 0) {
        byTask = swarm;
      }
      continue;
    }
    if (
      hasExecId &&
      swarm.coordinatorConversationId === executionConversationId &&
      (byExec === undefined || compareSwarmsNewest(swarm, byExec) < 0)
    ) {
      byExec = swarm;
    }
  }
  return byTask ?? byExec;
}

/**
 * Find the newest swarm containing `conversationId`, preferring live/coordinator participation
 * over retired or killed member records.
 */
export function findSwarmForConversation(
  swarms: readonly SwarmSummaryView[],
  conversationId: string,
): SwarmSummaryView | undefined {
  if (conversationId === "") {
    return undefined;
  }
  let bestLive: SwarmSummaryView | undefined = undefined;
  let bestKilled: SwarmSummaryView | undefined = undefined;
  for (const swarm of swarms) {
    const matchesCoord = swarm.coordinatorConversationId === conversationId;
    const matchesLiveMember = swarm.members.some(
      (member) =>
        !member.killed &&
        member.state !== "killed" &&
        member.conversationId === conversationId,
    );
    const matchesListed = swarm.conversationIds.includes(conversationId);
    if (matchesCoord || matchesLiveMember || matchesListed) {
      if (bestLive === undefined || compareSwarmsNewest(swarm, bestLive) < 0) {
        bestLive = swarm;
      }
      continue;
    }
    if (
      swarm.members.some(
        (member) => member.conversationId === conversationId,
      ) &&
      (bestKilled === undefined || compareSwarmsNewest(swarm, bestKilled) < 0)
    ) {
      bestKilled = swarm;
    }
  }
  return bestLive ?? bestKilled;
}

/**
 * Collect every Swarm worker conversation ID (excluding coordinators) for defensive exclusion from
 * top-level chat lists, Free Chats pickers, and Command Palette.
 */
export function swarmWorkerConversationIds(
  swarms: readonly SwarmSummaryView[],
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const swarm of swarms) {
    for (const member of swarm.members) {
      if (
        member.role !== "coordinator" &&
        member.conversationId !== "" &&
        member.conversationId !== swarm.coordinatorConversationId
      ) {
        ids.add(member.conversationId);
      }
    }
  }
  return ids;
}

/**
 * Find the newest Task Swarm containing `conversationId` (prioritizing live matches, falling back
 * to killed member records so an already-open worker tab keeps its task link).
 */
export function findTaskSwarmMemberByConversation(
  swarms: readonly SwarmSummaryView[],
  conversationId: string,
):
  | {
      swarm: SwarmSummaryView;
      taskId: string;
      member: SwarmSummaryMemberView;
    }
  | undefined {
  if (conversationId === "" || swarms.length === 0) {
    return undefined;
  }
  const sorted = [...swarms].toSorted(compareSwarmsNewest);
  let killedFallback:
    | {
        swarm: SwarmSummaryView;
        taskId: string;
        member: SwarmSummaryMemberView;
      }
    | undefined = undefined;

  for (const swarm of sorted) {
    const taskId = swarm.taskId;
    if (taskId === undefined || taskId === null || taskId === "") {
      continue;
    }
    const liveDirect = swarm.members.find(
      (member) =>
        !member.killed &&
        member.state !== "killed" &&
        member.conversationId === conversationId,
    );
    if (liveDirect !== undefined) {
      return { swarm, taskId, member: liveDirect };
    }
    if (swarm.coordinatorConversationId === conversationId) {
      const coord = swarm.members.find(
        (member) => member.role === "coordinator",
      );
      if (coord !== undefined) {
        return { swarm, taskId, member: coord };
      }
    }
    if (killedFallback === undefined) {
      const killedDirect = swarm.members.find(
        (member) => member.conversationId === conversationId,
      );
      if (killedDirect !== undefined) {
        killedFallback = { swarm, taskId, member: killedDirect };
      }
    }
  }
  return killedFallback;
}

/**
 * Return non-killed Swarm workers (excluding coordinator) in parent-child depth-first order
 * (`depth: 1` for direct workers, `depth >= 2` for helpers), safely breaking parent cycles.
 */
export function orderedSwarmWorkers(
  swarm: SwarmSummaryView,
): readonly OrderedSwarmWorker[] {
  const leadId = swarm.coordinatorConversationId;
  const liveByName = new Map<string, SwarmSummaryMemberView>();
  for (const member of swarm.members) {
    if (!member.killed && member.state !== "killed") {
      liveByName.set(member.name, member);
    }
  }

  const kids = new Map<string, SwarmSummaryMemberView[]>();
  const directWorkers: SwarmSummaryMemberView[] = [];
  for (const member of swarm.members) {
    if (member.killed || member.state === "killed") {
      continue;
    }
    if (
      member.role === "coordinator" ||
      (leadId !== "" && member.conversationId === leadId)
    ) {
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

  const ordered: OrderedSwarmWorker[] = [];
  const visited = new Set<string>();
  const walk = (member: SwarmSummaryMemberView, depth: number): void => {
    if (visited.has(member.name)) {
      return;
    }
    visited.add(member.name);
    ordered.push({ member, depth });
    for (const child of kids.get(member.name) ?? []) {
      walk(child, depth + 1);
    }
  };

  for (const worker of directWorkers) {
    walk(worker, 1);
  }
  // Break any parent cycle among non-coordinator live workers.
  for (const member of swarm.members) {
    if (
      !member.killed &&
      member.state !== "killed" &&
      member.role !== "coordinator" &&
      (leadId === "" || member.conversationId !== leadId) &&
      !visited.has(member.name)
    ) {
      walk(member, 1);
    }
  }
  return ordered;
}

/** Whether a non-finished swarm currently has any active working or starting member. */
export function hasActiveSwarmWork(
  source:
    | Pick<SwarmSummaryView, "done" | "counts">
    | Pick<SwarmInfoView, "done" | "counts">
    | undefined,
): boolean {
  return (
    source !== undefined &&
    source.done === null &&
    (source.counts.working > 0 || source.counts.starting > 0)
  );
}

/** Task IDs whose Swarm is non-finished and has at least one working or starting member. */
export function activeSwarmTaskIds(
  swarms: readonly SwarmSummaryView[],
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const swarm of swarms) {
    if (
      swarm.taskId !== undefined &&
      swarm.taskId !== null &&
      swarm.taskId !== "" &&
      hasActiveSwarmWork(swarm)
    ) {
      ids.add(swarm.taskId);
    }
  }
  return ids;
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
 * Boundary rules keep emails (`a@b.com`), paths (`/@foo`), entities (`&#38;`), and identifiers
 * (`foo#1`, `##1`) as plain text; trailing `-`/`_` are trimmed from mentions.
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

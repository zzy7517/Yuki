/**
 * Canonical Swarm service: single authority over Swarm state, board posts,
 * delivery engine, waiting settle debounce, silent-end nudges, stall monitor,
 * stopped-worker revival, open `@you` asks, and manual coordinator retirement.
 */
import type {
  SwarmChangedEvent,
  SwarmChannelView,
  SwarmDeliveryKind,
  SwarmDoneView,
  SwarmGetResult,
  SwarmMemberRole,
  SwarmMemberState,
  SwarmMemberView,
  SwarmPlanView,
  SwarmPostKind,
  SwarmSummaryMemberView,
  SwarmSummaryView,
  SwarmWorkspaceStrategy,
} from "@yuki/client-contracts";
import { isOneOf } from "@yuki/json";
import { SetsunaSwarmAdapter } from "./adapter";
import {
  briefText,
  clampWaitSeconds,
  computeCounts,
  computeEdges,
  computeEtag,
  DEFAULT_SWARM_TITLE,
  doneSummary,
  isDonePost,
  isSwarmDone,
  isVisibleTo,
  liveChannels,
  MAIN_CHANNEL,
  matchesWait,
  mayManage,
  memberActivity,
  openAsks,
  parseIsoMs,
  pendingFor,
  postLine,
  postToView,
  remapSnapshotState,
  resolveGroupCount,
  resolveRecipients,
  sanitizePlan,
  stallTick,
  stateOf,
  SWARM_LIMITS,
  SWARM_TIMINGS,
  SWARM_WORKSPACE_STRATEGIES,
  validateChannelName,
  validateMemberName,
  validateModelName,
} from "./core";
import {
  formatMemberBrief,
  nudgeText,
  revivePrompt,
  stallText,
  wakeText,
  workerPrompt,
} from "./prompts";
import { newSwarmId, SwarmStore, validateLocalCwd } from "./store";
import {
  SwarmError,
  type SwarmActor,
  type SwarmAddedMember,
  type SwarmAddError,
  type SwarmAddInput,
  type SwarmAddResult,
  type SwarmChannelInput,
  type SwarmChannelResult,
  type SwarmEndInput,
  type SwarmEndResult,
  type SwarmKillInput,
  type SwarmKillResult,
  type SwarmLocation,
  type SwarmMemberLookup,
  type SwarmMemberProbe,
  type SwarmMemberRecord,
  type SwarmModelInput,
  type SwarmModelResult,
  type SwarmPlanInput,
  type SwarmPlanResult,
  type SwarmPostInput,
  type SwarmPostRecord,
  type SwarmPostResult,
  type SwarmReadInput,
  type SwarmReadResult,
  type SwarmRuntimeAdapter,
  type SwarmServiceOptions,
  type SwarmSnapshotQuery,
  type SwarmStateRecord,
  type SwarmStatusResult,
  type SwarmTitleInput,
  type SwarmTitleResult,
  type SwarmWaitInput,
  type SwarmWaitResult,
  type SwarmWorkingCopyResult,
} from "./types";
import { slice16, trimJS, truncate16 } from "./utf16";

interface SwarmLive {
  state: SwarmStateRecord;
  posts: SwarmPostRecord[];
  plan: SwarmPlanView | null;
  /** Monotonic in-memory save counter to prevent same-millisecond ETag collisions. */
  revision: number;
  readonly startedAt: Map<string, number>;
  readonly stoppedAt: Map<string, number>;
  readonly working: Map<string, number>;
  /** Epoch ms until which delivering guard stays active (Infinity while async revive runs). */
  readonly deliveringUntil: Map<string, number>;
  readonly promptedAt: Map<string, number>;
  readonly revivedAt: Map<string, number>;
  readonly asked: Map<string, boolean>;
  readonly seen: Map<string, number>;
  /** Member names and group base names reserved by in-flight `add()` calls. */
  readonly reservingMembers: Set<string>;
  readonly reservingGroups: Set<string>;
}

interface DeliveryDispatch {
  readonly kind: SwarmDeliveryKind;
  readonly text: string;
  readonly postSeqs: number[];
  readonly from?: string | undefined;
  readonly logLabel: string;
  readonly onCommit: (persist: () => void) => void;
  readonly onFailure: (committed: boolean) => void;
  readonly restoreStoppedAtOnFailure?: boolean | undefined;
  readonly skipDeliveringCheck?: boolean | undefined;
}

interface WaitEntry {
  readonly memberName: string;
  readonly since: number;
  readonly mentionsOnly: boolean;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupAbort: () => void;
  readonly resolve: (result: SwarmWaitResult) => void;
}

interface ProbedSwarm {
  readonly offline: boolean;
  readonly probes: Map<string, SwarmMemberProbe | null>;
  readonly rawStates: Map<string, SwarmMemberState>;
  readonly states: Map<string, SwarmMemberState>;
  readonly activities: Map<string, string | null>;
}

export class SwarmService {
  readonly #dataDir: string;
  readonly #store: SwarmStore;
  readonly #adapter: SwarmRuntimeAdapter;
  readonly #now: () => number;
  readonly #warn: (message: string) => void;
  readonly #useTimers: boolean;
  readonly #kickDebounceMs: number;
  readonly #sweepIntervalMs: number;
  readonly #settleMs: number;
  readonly #deliveringGuardMs: number;
  readonly #startGraceMs: number;
  readonly #ownTurnMs: number;
  readonly #reviveCooldownMs: number;
  readonly #doneCutoffMs: number;
  readonly #stallSilenceMs: number;
  readonly #stallRepeatMs: number;
  readonly #stallMax: number;

  readonly #swarms = new Map<string, SwarmLive>();
  readonly #waiters = new Map<string, Set<WaitEntry>>();
  readonly #listeners = new Set<(event: SwarmChangedEvent) => void>();

  #kickTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  #sweepTimer: ReturnType<typeof setInterval> | undefined = undefined;
  #sweeping = false;
  #sweepQueued = false;
  #disposed = false;

  constructor(options: SwarmServiceOptions) {
    this.#dataDir = options.dataDir;
    this.#adapter = options.adapter;
    this.#now = options.now ?? Date.now;
    this.#warn = options.warn ?? ((): void => {});
    this.#store = new SwarmStore(options.dataDir, this.#warn);
    this.#useTimers = options.timer !== false;
    this.#kickDebounceMs =
      options.kickDebounceMs ?? SWARM_TIMINGS.kickDebounceMs;
    this.#sweepIntervalMs =
      options.sweepIntervalMs ?? SWARM_TIMINGS.sweepIntervalMs;
    this.#settleMs = options.settleMs ?? SWARM_TIMINGS.settleMs;
    this.#deliveringGuardMs =
      options.deliveringGuardMs ?? SWARM_TIMINGS.deliveringGuardMs;
    this.#startGraceMs = options.startGraceMs ?? SWARM_TIMINGS.startGraceMs;
    this.#ownTurnMs = options.ownTurnMs ?? SWARM_TIMINGS.ownTurnMs;
    this.#reviveCooldownMs =
      options.reviveCooldownMs ?? SWARM_TIMINGS.reviveCooldownMs;
    this.#doneCutoffMs = options.doneCutoffMs ?? SWARM_TIMINGS.doneCutoffMs;
    this.#stallSilenceMs =
      options.stallSilenceMs ?? SWARM_TIMINGS.stallSilenceMs;
    this.#stallRepeatMs = options.stallRepeatMs ?? SWARM_TIMINGS.stallRepeatMs;
    this.#stallMax = options.stallMax ?? SWARM_TIMINGS.stallMax;
  }

  /** Synchronously hydrate all persisted swarms from disk. */
  load(): void {
    this.#swarms.clear();
    for (const item of this.#store.loadAll()) {
      this.#swarms.set(
        item.state.id,
        this.#createLive(item.state, item.posts, item.plan),
      );
    }
  }

  /** Start background sweep scheduling after host recovery completes. */
  recover(): void {
    if (this.#disposed) {
      return;
    }
    if (this.#useTimers && this.#sweepTimer === undefined) {
      const handle = setInterval(() => {
        void this.sweep();
      }, this.#sweepIntervalMs);
      handle.unref();
      this.#sweepTimer = handle;
      this.#kick(0);
    }
  }

  /** Stop all timers and cleanly release every pending `wait()` caller. */
  dispose(): void {
    this.#disposed = true;
    if (this.#kickTimer !== undefined) {
      clearTimeout(this.#kickTimer);
      this.#kickTimer = undefined;
    }
    if (this.#sweepTimer !== undefined) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = undefined;
    }
    for (const [swarmId, entries] of this.#waiters) {
      const live = this.#swarms.get(swarmId);
      const last = live !== undefined ? live.state.nextSeq - 1 : 0;
      const snapshot = [...entries];
      for (const entry of snapshot) {
        clearTimeout(entry.timer);
        entry.cleanupAbort();
        entry.resolve({ text: "", last, timedOut: true });
      }
      entries.clear();
    }
    this.#waiters.clear();
    this.#listeners.clear();
  }

  /** Subscribe to swarm persistence/state changes (`swarm_changed`). */
  onChange(listener: (event: SwarmChangedEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Look up the newest active (non-killed, non-retired) swarm member bound to `conversationId`. */
  memberByConversation(conversationId: string): SwarmMemberLookup | undefined {
    const hit = this.#findLiveByConversation(conversationId);
    if (hit === undefined) {
      return undefined;
    }
    return {
      swarmId: hit.live.state.id,
      swarmTitle: hit.live.state.title,
      member: hit.member,
    };
  }

  /** Return `"coordinator" | "worker"` if `conversationId` belongs to a live swarm member. */
  roleOfConversation(conversationId: string): SwarmMemberRole | undefined {
    return this.memberByConversation(conversationId)?.member.role;
  }

  /** True when `conversationId` belongs to a live (non-killed, non-retired) swarm member. */
  isSwarmConversation(conversationId: string): boolean {
    return this.memberByConversation(conversationId) !== undefined;
  }

  /** Return an overriding location when this member owns a `share`/`branch` copy or custom inherited `cwd`. */
  locationOfConversation(conversationId: string): SwarmLocation | undefined {
    const hit = this.memberByConversation(conversationId);
    if (hit === undefined) {
      return undefined;
    }
    const customCwd = hit.member.workdir ?? hit.member.cwd;
    if (customCwd === undefined || customCwd === "") {
      return undefined;
    }
    return {
      cwd: customCwd,
      additionalDirectories: [],
      note: "",
    };
  }

  /** Return up to `limit` (default 50) newest non-retired swarms sorted descending by `updatedAt`. */
  list(limit?: number): SwarmSummaryView[] {
    const cap =
      limit !== undefined && Number.isFinite(limit) && limit > 0
        ? Math.min(Math.trunc(limit), SWARM_LIMITS.listSwarmsMax)
        : SWARM_LIMITS.listSwarmsMax;

    const sorted = [...this.#swarms.values()]
      .filter((live) => live.state.retired !== true)
      .toSorted((a, b) => {
        if (a.state.updatedAt !== b.state.updatedAt) {
          return a.state.updatedAt > b.state.updatedAt ? -1 : 1;
        }
        if (a.state.createdAt !== b.state.createdAt) {
          return a.state.createdAt > b.state.createdAt ? -1 : 1;
        }
        if (a.state.id !== b.state.id) {
          return a.state.id < b.state.id ? -1 : 1;
        }
        return 0;
      });

    const now = this.#now();
    const out: SwarmSummaryView[] = [];
    for (const live of sorted.slice(0, cap)) {
      const probed = this.#probeSwarm(live, now);
      const asks = openAsks(live.state, live.posts, probed.rawStates);
      const counts = computeCounts(live.state, probed.states);
      const coordinatorConversationId =
        live.state.members.get("coordinator")?.conversationId ?? "";
      const conversationIds: string[] = [];
      const members: SwarmSummaryMemberView[] = [];

      for (const member of live.state.members.values()) {
        if (member.killed !== true && member.conversationId !== "") {
          conversationIds.push(member.conversationId);
        }
        members.push({
          name: member.name,
          role: member.role,
          conversationId: member.conversationId,
          agentId: member.agentId !== "" ? member.agentId : null,
          runtime: member.runtime,
          model: member.model ?? null,
          parent: member.parent ?? null,
          group: member.group ?? null,
          state: probed.states.get(member.name) ?? "waiting",
          done: member.done === true,
          killed: member.killed === true,
        });
      }

      const doneView: SwarmDoneView | null =
        live.state.done === undefined
          ? null
          : {
              seq: live.state.done.seq,
              at: parseIsoMs(live.state.done.at),
              summary: live.state.done.summary,
            };

      out.push({
        id: live.state.id,
        title: live.state.title,
        coordinatorConversationId,
        conversationIds,
        members,
        done: doneView,
        counts,
        asks,
        stalls: live.state.monitor.alerts,
        createdAt: parseIsoMs(live.state.createdAt),
        updatedAt: parseIsoMs(live.state.updatedAt),
      });
    }
    return out;
  }

  /** Compute a full snapshot (or `{ unchanged: true, etag }` / `{ swarm: null }`). */
  snapshot(query: SwarmSnapshotQuery): SwarmGetResult {
    const live = this.#locateForSnapshot(query);
    if (live === undefined) {
      return { swarm: null };
    }

    const now = this.#now();
    // Exact Alma ordering:
    // 1. rawStates -> 2. openAsks(rawStates) -> 3. remap usage_limit/disconnected -> stopped -> 4. etag/counts/members.
    const probed = this.#probeSwarm(live, now);
    const asks = openAsks(live.state, live.posts, probed.rawStates);
    const lastPost = live.posts.at(-1);
    const lastSeq = lastPost?.seq ?? 0;
    const etag = computeEtag(
      live.state,
      lastSeq,
      probed.states,
      probed.activities,
      live.revision,
    );

    if (query.etag !== undefined && query.etag !== "" && query.etag === etag) {
      return { unchanged: true, etag };
    }

    const counts = computeCounts(live.state, probed.states);
    const edges = computeEdges(live.posts);

    const postCounts = new Map<string, number>();
    const lastPostAt = new Map<string, number>();
    const postBySeq = new Map<number, SwarmPostRecord>();
    for (const post of live.posts) {
      postCounts.set(post.agent, (postCounts.get(post.agent) ?? 0) + 1);
      lastPostAt.set(post.agent, parseIsoMs(post.time));
      postBySeq.set(post.seq, post);
    }

    let me: string | null = null;
    const members: SwarmMemberView[] = [];
    for (const member of live.state.members.values()) {
      if (
        query.conversationId !== undefined &&
        query.conversationId !== "" &&
        member.conversationId === query.conversationId
      ) {
        me = member.name;
      }
      const briefPost =
        member.brief === undefined ? undefined : postBySeq.get(member.brief);
      const briefSummary =
        briefPost === undefined ? null : briefText(briefPost.text) || null;
      const unread =
        member.killed === true ? 0 : pendingFor(member, live.posts).length;

      members.push({
        name: member.name,
        role: member.role,
        conversationId: member.conversationId,
        agentId: member.agentId !== "" ? member.agentId : null,
        runtime: member.runtime,
        model: member.model ?? null,
        parent: member.parent ?? null,
        group: member.group ?? null,
        state: probed.states.get(member.name) ?? "waiting",
        done: member.done === true,
        posts: postCounts.get(member.name) ?? 0,
        lastPostAt: lastPostAt.get(member.name) ?? null,
        activity: probed.activities.get(member.name) ?? null,
        unread,
        brief: briefSummary,
        channels: liveChannels(live.state, member.channels),
        workdir: member.workdir ?? null,
        joinedAt: parseIsoMs(member.joinedAt),
      });
    }

    const snapshotPosts = live.posts
      .slice(-SWARM_LIMITS.snapshotPostsMax)
      .map((post) => postToView(post));
    const channels: SwarmChannelView[] = live.state.channels.map((ch) => ({
      name: ch.name,
      ...(ch.archived === true ? { archived: true } : {}),
      ...(ch.createdBy !== undefined ? { createdBy: ch.createdBy } : {}),
    }));
    const doneView: SwarmDoneView | null =
      live.state.done === undefined
        ? null
        : {
            seq: live.state.done.seq,
            at: parseIsoMs(live.state.done.at),
            summary: live.state.done.summary,
          };

    return {
      etag,
      me,
      swarm: {
        id: live.state.id,
        title: live.state.title,
        coordinatorConversationId:
          live.state.members.get("coordinator")?.conversationId ?? "",
        createdAt: parseIsoMs(live.state.createdAt),
        updatedAt: parseIsoMs(live.state.updatedAt),
        done: doneView,
        counts,
        stalls: live.state.monitor.alerts,
        asks,
      },
      members,
      posts: snapshotPosts,
      total: live.posts.length,
      edges,
      channels,
      plan: live.plan,
    };
  }

  /** Add one worker or a numbered group (`n` / `tasks[]`); creates the swarm if caller is not in one. */
  async add(actor: SwarmActor, input: SwarmAddInput): Promise<SwarmAddResult> {
    if (this.#disposed) {
      throw new SwarmError(409, "swarm_inactive", "swarm service is disposed");
    }
    if (actor.kind !== "conversation") {
      throw new SwarmError(
        400,
        "no_pane",
        "only a conversation member can add workers to a swarm",
      );
    }
    if (actor.conversationId === "") {
      throw new SwarmError(400, "no_pane", "missing conversation identity");
    }
    if (!this.#adapter.canSwarm(actor.conversationId)) {
      throw new SwarmError(
        403,
        "swarm_not_allowed",
        "Swarm mode is only available in a single-agent project or free chat.",
      );
    }

    const baseName = validateMemberName(input.name);
    const cleanBrief = trimJS(input.brief);
    if (cleanBrief === "") {
      throw new SwarmError(400, "bad_brief", "a brief is required");
    }

    const rawWorkspace = input.workspace ?? "inherit";
    if (!isOneOf(rawWorkspace, SWARM_WORKSPACE_STRATEGIES)) {
      throw new SwarmError(
        400,
        "bad_workspace",
        `invalid workspace strategy "${String(rawWorkspace)}"`,
      );
    }
    const workspace: SwarmWorkspaceStrategy = rawWorkspace;

    if (
      input.tasks !== undefined &&
      input.tasks.length > SWARM_LIMITS.membersMax
    ) {
      throw new SwarmError(400, "too_many", "a swarm has at most 40 members");
    }
    const cleanTasks: string[] = [];
    if (input.tasks !== undefined) {
      for (const task of input.tasks) {
        const trimmed = trimJS(task);
        if (trimmed !== "") {
          cleanTasks.push(trimmed);
        }
      }
    }
    const groupCount = resolveGroupCount(input.n, cleanTasks);
    const names: string[] =
      groupCount > 0
        ? Array.from(
            { length: groupCount },
            (_, idx) => `${baseName}-${String(idx + 1)}`,
          )
        : [baseName];
    for (const memberName of names) {
      if (memberName.length > SWARM_LIMITS.memberNameMax) {
        throw new SwarmError(
          400,
          "bad_name",
          `expanded member name "${memberName}" exceeds ${String(SWARM_LIMITS.memberNameMax)} characters`,
        );
      }
    }

    if (input.cwd !== undefined && input.cwd.includes("\0")) {
      throw new SwarmError(
        403,
        "bad_cwd",
        "working directory contains invalid characters",
      );
    }

    const existingHit = this.#findLiveByConversation(actor.conversationId);
    const createdNewSwarm = existingHit === undefined;
    const { live, member: adder } =
      existingHit ?? this.#buildNewSwarm(actor.conversationId, input.title);

    // Validate uniqueness, 40-member cap, and base-name/group collisions (including killed members & pending reservations).
    this.#validateNewNames(live, baseName, names);

    // Resolve member channel list and home channel.
    const memberChannels = this.#resolveAddChannels(
      live,
      adder,
      input.channels,
    );
    const homeChannel =
      memberChannels.length > 1 ? memberChannels[1] : undefined;

    // Resolve working directory (explicit `input.cwd` is validated & canonicalized inside try/finally).
    const explicitCwd = input.cwd === undefined ? "" : trimJS(input.cwd);
    let baseCwd =
      explicitCwd !== ""
        ? explicitCwd
        : (adder.workdir ?? adder.cwd ?? live.state.cwd ?? "");
    if (workspace !== "inherit" && baseCwd === "") {
      throw new SwarmError(
        400,
        "no_cwd",
        "working copy requires a working directory",
      );
    }

    const requestedRuntime =
      input.runtime !== undefined && trimJS(input.runtime) !== ""
        ? trimJS(input.runtime)
        : undefined;
    const requestedAssignee =
      input.assignee !== undefined && trimJS(input.assignee) !== ""
        ? trimJS(input.assignee)
        : undefined;
    const explicitModel =
      input.model !== undefined && trimJS(input.model) !== ""
        ? validateModelName(input.model)
        : undefined;
    const sameRuntimeAndAgent =
      requestedAssignee === undefined &&
      (requestedRuntime === undefined || requestedRuntime === adder.runtime);
    const requestedModel =
      explicitModel ??
      (sameRuntimeAndAgent && adder.model !== undefined && adder.model !== ""
        ? adder.model
        : undefined);

    // Register new swarm immediately so concurrent adds see it, and reserve pending names.
    if (createdNewSwarm) {
      this.#swarms.set(live.state.id, live);
    }
    for (const memberName of names) {
      live.reservingMembers.add(memberName);
    }
    if (groupCount > 0) {
      live.reservingGroups.add(baseName);
    }

    const added: SwarmAddedMember[] = [];
    const errors: SwarmAddError[] = [];

    interface PreparedLaunch {
      readonly name: string;
      readonly index: number;
      readonly workCopy: SwarmWorkingCopyResult;
      readonly conversationId: string;
      readonly agentId: string;
      readonly runtime: string;
      readonly model: string | null;
    }

    const prepared: PreparedLaunch[] = [];

    try {
      if (explicitCwd !== "") {
        baseCwd = await this.#validateExplicitCwd(live, adder, explicitCwd);
        if (this.#isInactiveForAdd(live, adder)) {
          throw new SwarmError(
            409,
            "swarm_inactive",
            "swarm is no longer active",
          );
        }
      }

      const results = await Promise.all(
        names.map(
          async (
            memberName,
            index,
          ): Promise<
            | { readonly ok: true; readonly launch: PreparedLaunch }
            | {
                readonly ok: false;
                readonly name: string;
                readonly error: string;
              }
          > => {
            let workCopy: SwarmWorkingCopyResult | undefined = undefined;
            try {
              workCopy = await this.#adapter.prepareWorkingCopy({
                swarmId: live.state.id,
                memberName,
                machineId: live.state.machineId,
                baseCwd,
                workspace,
              });
              const chat = await this.#adapter.createMemberChat({
                swarmId: live.state.id,
                memberName,
                parentConversationId: adder.conversationId,
                parentAgentId: adder.agentId,
                ...(requestedRuntime !== undefined ? { requestedRuntime } : {}),
                ...(requestedAssignee !== undefined
                  ? { requestedAssignee }
                  : {}),
                ...(requestedModel !== undefined ? { requestedModel } : {}),
                cwd: workCopy.cwd,
                ...(workCopy.workdir !== undefined
                  ? { workdir: workCopy.workdir }
                  : {}),
              });
              return {
                ok: true,
                launch: {
                  name: memberName,
                  index,
                  workCopy,
                  conversationId: chat.conversationId,
                  agentId: chat.agentId,
                  runtime: chat.runtime,
                  model: chat.model,
                },
              };
            } catch (error: unknown) {
              if (workCopy?.cleanup !== undefined) {
                try {
                  await workCopy.cleanup();
                } catch {
                  // Best-effort cleanup of partially created working copy.
                }
              }
              return {
                ok: false,
                name: memberName,
                error: error instanceof Error ? error.message : String(error),
              };
            }
          },
        ),
      );

      for (const item of results) {
        if (item.ok) {
          prepared.push(item.launch);
        } else {
          errors.push({ name: item.name, error: item.error });
        }
      }

      if (this.#isInactiveForAdd(live, adder)) {
        await Promise.allSettled(
          prepared.map(async (launch) => {
            try {
              await this.#adapter.stopMemberChat(launch.conversationId);
            } catch {
              // Best-effort stop of chat created before swarm became inactive.
            }
            if (launch.workCopy.cleanup !== undefined) {
              try {
                await launch.workCopy.cleanup();
              } catch {
                // Best-effort cleanup of working copy created before swarm became inactive.
              }
            }
          }),
        );
        throw new SwarmError(
          409,
          "swarm_inactive",
          "swarm is no longer active",
        );
      }

      if (prepared.length === 0) {
        return {
          swarm: live.state.id,
          title: live.state.title,
          added,
          errors,
        };
      }

      // If caller passed a title on an existing swarm? Alma sets title on creation (or if coordinator passes title on first add).
      if (
        !createdNewSwarm &&
        adder.role === "coordinator" &&
        input.title !== undefined &&
        trimJS(input.title) !== ""
      ) {
        live.state.title = slice16(trimJS(input.title), SWARM_LIMITS.titleMax);
      }

      const now = this.#now();
      const nowIso = new Date(now).toISOString();
      const briefSeq = live.state.nextSeq;

      // Register all launched members before writing the brief post so `resolveRecipients`
      // records all added member names in `board.jsonl` (`post.to`) durably.
      const launchedMembers: {
        readonly member: SwarmMemberRecord;
        readonly launch: PreparedLaunch;
      }[] = [];

      for (const launch of prepared) {
        const inheritedCustomCwd =
          workspace === "inherit" &&
          launch.workCopy.cwd !== "" &&
          launch.workCopy.cwd !== (live.state.cwd ?? "")
            ? launch.workCopy.cwd
            : undefined;
        const member: SwarmMemberRecord = {
          name: launch.name,
          role: "worker",
          conversationId: launch.conversationId,
          agentId: launch.agentId,
          runtime: launch.runtime,
          ...(launch.model !== null && launch.model !== ""
            ? { model: launch.model }
            : {}),
          parent: adder.name,
          ...(groupCount > 0 ? { group: baseName } : {}),
          channels: [...memberChannels],
          brief: briefSeq,
          lastReadSeq: briefSeq,
          wokeAt: briefSeq,
          ...(inheritedCustomCwd !== undefined
            ? { cwd: inheritedCustomCwd }
            : {}),
          ...(launch.workCopy.workdir !== undefined &&
          launch.workCopy.workdir !== ""
            ? { workdir: launch.workCopy.workdir }
            : {}),
          ...(launch.workCopy.branch !== undefined &&
          launch.workCopy.branch !== ""
            ? { branch: launch.workCopy.branch }
            : {}),
          joinedAt: nowIso,
        };
        live.state.members.set(member.name, member);
        live.startedAt.set(member.name, now);
        launchedMembers.push({ member, launch });
        added.push({
          name: member.name,
          conversationId: member.conversationId,
          runtime: member.runtime,
          model: member.model ?? null,
          ...(member.workdir !== undefined ? { workdir: member.workdir } : {}),
        });
      }

      // Merge per-member tasks into plan.json BEFORE `#append` so synchronous `onChange`
      // listeners immediately observe the updated plan (Alma §2.1).
      if (cleanTasks.length > 0) {
        const mergedTasks: Record<string, string> = {
          ...live.plan?.tasks,
        };
        for (const { member, launch } of launchedMembers) {
          const taskText = cleanTasks[launch.index];
          if (taskText !== undefined && taskText !== "") {
            mergedTasks[member.name] = slice16(
              taskText,
              SWARM_LIMITS.planTextMax,
            );
          }
        }
        const nextPlan: SwarmPlanView = {
          ...live.plan,
          tasks: mergedTasks,
        };
        live.plan = nextPlan;
        this.#store.savePlan(live.state.id, nextPlan);
      }

      // Write the single public brief post (`kind: "brief"`).
      this.#append(
        live,
        adder.name,
        `@${baseName} ${cleanBrief}`,
        homeChannel,
        "brief",
      );

      // Deliver initial intro prompts to every newly added member.
      for (const { member, launch } of launchedMembers) {
        const ownBrief = formatMemberBrief({
          brief: cleanBrief,
          memberName: member.name,
          groupSize: groupCount,
          task: cleanTasks[launch.index],
          workdir: member.workdir,
          workspace,
          promptBranch: launch.workCopy.promptBranch ?? launch.workCopy.branch,
          adder: adder.name,
        });
        const introText = workerPrompt(
          live.state,
          member,
          briefSeq,
          ownBrief,
          adder.name,
        );
        this.#dispatchDelivery(live, member, now, {
          kind: "intro",
          text: introText,
          postSeqs: [briefSeq],
          from: adder.name,
          logLabel: "intro",
          onCommit: () => {
            // Brief cursor is already initialized to `briefSeq` and persisted by `#append`.
          },
          onFailure: () => {
            member.intro = introText;
            this.#safePersistState(live, "intro failure");
          },
        });
      }

      return {
        swarm: live.state.id,
        title: live.state.title,
        added,
        errors,
      };
    } finally {
      for (const memberName of names) {
        live.reservingMembers.delete(memberName);
      }
      if (groupCount > 0) {
        live.reservingGroups.delete(baseName);
      }
      if (
        live.state.members.size === 1 &&
        live.reservingMembers.size === 0 &&
        live.posts.length === 0
      ) {
        this.#swarms.delete(live.state.id);
      }
    }
  }

  /** Append a post to the shared board as an authenticated member or `"you"`. */
  post(actor: SwarmActor, input: SwarmPostInput): SwarmPostResult {
    const { live, from } = this.#resolveActor(actor, input.swarmId);
    const text = trimJS(input.text);
    if (text === "") {
      throw new SwarmError(400, "bad_text", "post text is required");
    }

    let channel: string | undefined = undefined;
    if (input.channel !== undefined && trimJS(input.channel) !== "") {
      const chName = validateChannelName(input.channel);
      if (chName !== MAIN_CHANNEL) {
        const found = live.state.channels.find(
          (ch) => ch.name === chName && ch.archived !== true,
        );
        if (found === undefined) {
          throw new SwarmError(
            404,
            "no_channel",
            `no open channel "#${chName}"`,
          );
        }
        channel = chName;
      }
    }

    const post = this.#append(live, from, text, channel);
    return {
      post: postToView(post),
      etag: this.#currentEtag(live),
    };
  }

  /** Read visible posts for the calling member and advance `lastReadSeq` to board head. */
  read(actor: SwarmActor, input?: SwarmReadInput): SwarmReadResult {
    if (actor.kind !== "conversation") {
      throw new SwarmError(
        400,
        "no_pane",
        "only a conversation member can read the board",
      );
    }
    const { live, member } = this.#resolveConversationSwarm(
      actor.conversationId,
    );
    const visible = live.posts.filter((post) => isVisibleTo(member, post));
    const since = input?.since;
    let filtered =
      since !== undefined && Number.isFinite(since)
        ? visible.filter((post) => post.seq > since)
        : visible.slice(-SWARM_LIMITS.readDefaultWindow);

    if (input?.mentions === true) {
      filtered = filtered.filter((post) => post.to.includes(member.name));
    }

    const last = live.state.nextSeq - 1;
    if (last > member.lastReadSeq) {
      member.lastReadSeq = last;
      this.#save(live);
    }

    const text = filtered
      .map((post) => postLine(post, SWARM_LIMITS.readPostLineMax))
      .join("\n\n");
    return { text, last };
  }

  /** Wait until a matching post arrives, timeout elapses (default 240s, [5,280]s), or `signal` aborts. */
  async wait(
    actor: SwarmActor,
    input?: SwarmWaitInput,
  ): Promise<SwarmWaitResult> {
    if (actor.kind !== "conversation") {
      throw new SwarmError(
        400,
        "no_pane",
        "only a conversation member can wait on the board",
      );
    }
    const { live, member } = this.#resolveConversationSwarm(
      actor.conversationId,
    );
    const since =
      input?.since !== undefined && Number.isFinite(input.since)
        ? input.since
        : member.lastReadSeq;
    const mentionsOnly =
      input?.all !== undefined ? !input.all : (input?.mentionsOnly ?? true);
    const timeoutSec = clampWaitSeconds(input?.timeout);

    const immediate: SwarmPostRecord[] = [];
    for (const post of live.posts) {
      if (matchesWait(member, post, since, mentionsOnly)) {
        immediate.push(post);
      }
    }
    if (immediate.length > 0) {
      const lastHit = immediate.at(-1);
      const last = lastHit?.seq ?? live.state.nextSeq - 1;
      if (last > member.lastReadSeq) {
        member.lastReadSeq = last;
        this.#save(live);
      }
      return {
        text: immediate
          .map((post) => postLine(post, SWARM_LIMITS.readPostLineMax))
          .join("\n\n"),
        last,
        timedOut: false,
      };
    }

    if (this.#disposed || input?.signal?.aborted === true) {
      return { text: "", last: live.state.nextSeq - 1, timedOut: true };
    }

    const existingEntries = this.#waiters.get(live.state.id);
    if (existingEntries !== undefined) {
      let memberWaiters = 0;
      for (const existing of existingEntries) {
        if (existing.memberName === member.name) {
          memberWaiters += 1;
        }
      }
      if (memberWaiters >= SWARM_LIMITS.waitersPerMemberMax) {
        throw new SwarmError(
          429,
          "too_many_waiters",
          `at most ${String(SWARM_LIMITS.waitersPerMemberMax)} concurrent waits per member`,
        );
      }
    }

    const waitResult = await new Promise<SwarmWaitResult>((resolve) => {
      let settled = false;
      let entries = this.#waiters.get(live.state.id);
      if (entries === undefined) {
        entries = new Set<WaitEntry>();
        this.#waiters.set(live.state.id, entries);
      }

      const finish = (result: SwarmWaitResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(entry.timer);
        entry.cleanupAbort();
        entries.delete(entry);
        if (entries.size === 0) {
          this.#waiters.delete(live.state.id);
        }
        resolve(result);
      };

      const onAbort = (): void => {
        finish({ text: "", last: live.state.nextSeq - 1, timedOut: true });
      };

      const signal = input?.signal;
      if (signal !== undefined) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        finish({ text: "", last: live.state.nextSeq - 1, timedOut: true });
      }, timeoutSec * 1000);
      timer.unref();

      const entry: WaitEntry = {
        memberName: member.name,
        since,
        mentionsOnly,
        timer,
        cleanupAbort: () => {
          if (signal !== undefined) {
            signal.removeEventListener("abort", onAbort);
          }
        },
        resolve: finish,
      };
      entries.add(entry);
    });
    return waitResult;
  }

  /** Format a human/agent-readable status summary of the swarm. */
  status(actor: SwarmActor, swarmId?: string): SwarmStatusResult {
    const { live } = this.#resolveActor(actor, swarmId);
    const now = this.#now();
    const probed = this.#probeSwarm(live, now);
    const asks = openAsks(live.state, live.posts, probed.rawStates);
    const counts = computeCounts(live.state, probed.states);
    const postCounts = new Map<string, number>();
    for (const post of live.posts) {
      postCounts.set(post.agent, (postCounts.get(post.agent) ?? 0) + 1);
    }

    const lines: string[] = [
      `Swarm "${live.state.title}" (${live.state.id})${live.state.done !== undefined ? ` [done: ${live.state.done.summary}]` : ""}`,
      `Members: ${String(counts.members)} (${String(counts.working)} working, ${String(counts.waiting)} waiting, ${String(counts.blocked)} blocked, ${String(counts.starting)} starting, ${String(counts.stopped)} stopped; ${String(counts.done)}/${String(counts.workers)} workers done)`,
    ];

    for (const member of live.state.members.values()) {
      if (member.killed === true) {
        continue;
      }
      const state = probed.states.get(member.name) ?? "waiting";
      const channels = liveChannels(live.state, member.channels)
        .map((ch) => `#${ch}`)
        .join(", ");
      const modelSuffix =
        member.model !== undefined ? ` · ${member.model}` : "";
      const doneFlag = member.done === true ? ", done" : "";
      lines.push(
        `- @${member.name} (${member.role}, ${state}${doneFlag}) [${member.runtime}${modelSuffix}] posts=${String(postCounts.get(member.name) ?? 0)} channels=${channels}`,
      );
    }

    if (asks.length > 0) {
      lines.push(
        `Open asks (@you): ${asks.map((seq) => `#${String(seq)}`).join(" ")}`,
      );
    }
    if (live.state.monitor.alerts > 0) {
      lines.push(`Stall alerts: ${String(live.state.monitor.alerts)}`);
    }

    return { text: lines.join("\n") };
  }

  /** Rename the swarm (`coordinator` or `you` only; capped to 80 UTF-16 code units). */
  title(actor: SwarmActor, input: SwarmTitleInput): SwarmTitleResult {
    const { live, from } = this.#resolveActor(actor, input.swarmId);
    if (from !== "coordinator" && from !== "you") {
      throw new SwarmError(
        403,
        "coordinator_only",
        "only the coordinator can change the swarm title",
      );
    }
    const clipped = slice16(trimJS(input.title), SWARM_LIMITS.titleMax);
    if (clipped === "") {
      throw new SwarmError(400, "bad_title", "title is required");
    }
    live.state.title = clipped;
    this.#save(live);
    return { title: clipped };
  }

  /** Update and persist the swarm plan (`coordinator` or `you` only). */
  plan(actor: SwarmActor, input: SwarmPlanInput): SwarmPlanResult {
    const { live, from } = this.#resolveActor(actor, input.swarmId);
    if (from !== "coordinator" && from !== "you") {
      throw new SwarmError(
        403,
        "coordinator_only",
        "only the coordinator can update the swarm plan",
      );
    }
    const sanitized = sanitizePlan(input);
    live.plan = sanitized;
    this.#store.savePlan(live.state.id, sanitized);
    this.#save(live);
    return { ok: true, plan: sanitized };
  }

  /** List, create/unarchive, subscribe, unsubscribe, or archive swarm channels. */
  channel(actor: SwarmActor, input: SwarmChannelInput): SwarmChannelResult {
    const { live, from, member } = this.#resolveActor(actor, input.swarmId);

    const buildResult = (): SwarmChannelResult => {
      const channels: SwarmChannelView[] = live.state.channels.map((ch) => ({
        name: ch.name,
        ...(ch.archived === true ? { archived: true } : {}),
        ...(ch.createdBy !== undefined ? { createdBy: ch.createdBy } : {}),
      }));
      const yours =
        member !== undefined
          ? liveChannels(live.state, member.channels)
          : live.state.channels
              .filter((ch) => ch.archived !== true)
              .map((ch) => ch.name);
      return { channels, yours };
    };

    switch (input.action) {
      case "list":
        return buildResult();

      case "create": {
        const chName = validateChannelName(input.name ?? "");
        const existing =
          chName === MAIN_CHANNEL
            ? undefined
            : live.state.channels.find((ch) => ch.name === chName);
        if (
          chName !== MAIN_CHANNEL &&
          existing === undefined &&
          live.state.channels.length >= SWARM_LIMITS.channelsMax
        ) {
          throw new SwarmError(
            400,
            "too_many_channels",
            `a swarm has at most ${String(SWARM_LIMITS.channelsMax)} channels`,
          );
        }

        const targetsToSubscribe: SwarmMemberRecord[] = [];
        if (input.members !== undefined) {
          for (const rawName of input.members) {
            const targetName = trimJS(rawName).toLowerCase();
            const target = live.state.members.get(targetName);
            if (target === undefined) {
              continue;
            }
            if (target.name !== from && !mayManage(live.state, from, target)) {
              throw new SwarmError(
                403,
                "not_yours",
                `cannot manage channel subscriptions for "${target.name}"`,
              );
            }
            targetsToSubscribe.push(target);
          }
        }

        if (chName !== MAIN_CHANNEL) {
          if (existing !== undefined) {
            existing.archived = undefined;
          } else {
            live.state.channels.push({ name: chName, createdBy: from });
          }
        }
        if (member !== undefined && !member.channels.includes(chName)) {
          member.channels.push(chName);
        }
        for (const target of targetsToSubscribe) {
          if (!target.channels.includes(chName)) {
            target.channels.push(chName);
          }
        }
        this.#save(live);
        return buildResult();
      }

      case "subscribe": {
        const chName = validateChannelName(input.name ?? "");
        if (chName === MAIN_CHANNEL) {
          throw new SwarmError(400, "main", "cannot subscribe to #main");
        }
        const open = live.state.channels.find(
          (ch) => ch.name === chName && ch.archived !== true,
        );
        if (open === undefined) {
          throw new SwarmError(
            404,
            "no_channel",
            `no open channel "#${chName}"`,
          );
        }
        const target = this.#resolveChannelTarget(
          live,
          from,
          member,
          input.member,
        );
        if (!target.channels.includes(chName)) {
          target.channels.push(chName);
          this.#save(live);
        }
        return buildResult();
      }

      case "unsubscribe": {
        const chName = validateChannelName(input.name ?? "");
        if (chName === MAIN_CHANNEL) {
          throw new SwarmError(400, "main", "cannot unsubscribe from #main");
        }
        const open = live.state.channels.find(
          (ch) => ch.name === chName && ch.archived !== true,
        );
        if (open === undefined) {
          throw new SwarmError(
            404,
            "no_channel",
            `no open channel "#${chName}"`,
          );
        }
        const target = this.#resolveChannelTarget(
          live,
          from,
          member,
          input.member,
        );
        const idx = target.channels.indexOf(chName);
        if (idx !== -1) {
          target.channels.splice(idx, 1);
          this.#save(live);
        }
        return buildResult();
      }

      case "archive": {
        const chName = validateChannelName(input.name ?? "");
        if (chName === MAIN_CHANNEL) {
          throw new SwarmError(400, "main", "cannot archive #main");
        }
        const found = live.state.channels.find((ch) => ch.name === chName);
        if (found === undefined) {
          throw new SwarmError(404, "no_channel", `no channel "#${chName}"`);
        }
        if (
          from !== "coordinator" &&
          from !== "you" &&
          found.createdBy !== from
        ) {
          throw new SwarmError(
            403,
            "not_yours",
            `only the coordinator or creator can archive "#${chName}"`,
          );
        }
        found.archived = true;
        this.#save(live);
        return buildResult();
      }

      default: {
        const unreachable: never = input.action;
        return unreachable;
      }
    }
  }

  /** Permanently kill a member or numbered group (non-recursive; refuses coordinator & unmanaged targets). */
  async kill(
    actor: SwarmActor,
    input: SwarmKillInput,
  ): Promise<SwarmKillResult> {
    const { live, from } = this.#resolveActor(actor, input.swarmId);
    const targetName = trimJS(input.name).toLowerCase();

    const targets: SwarmMemberRecord[] = [];
    for (const member of live.state.members.values()) {
      if (
        member.killed !== true &&
        (member.name === targetName || member.group === targetName)
      ) {
        targets.push(member);
      }
    }
    if (targets.length === 0) {
      throw new SwarmError(404, "no_member", `no live member "${targetName}"`);
    }
    for (const target of targets) {
      if (target.role === "coordinator") {
        throw new SwarmError(400, "coordinator", "cannot kill the coordinator");
      }
      if (!mayManage(live.state, from, target)) {
        throw new SwarmError(
          403,
          "not_yours",
          `"${target.name}" is not your helper`,
        );
      }
    }

    const killedNames: string[] = [];
    for (const target of targets) {
      target.killed = true;
      killedNames.push(target.name);
      this.#cancelWaitersForMember(live, target.name);
    }

    this.#append(
      live,
      from,
      `Killed ${killedNames.join(", ")}.`,
      undefined,
      "system",
    );

    await Promise.allSettled(
      targets.map(async (target) => {
        if (target.conversationId !== "") {
          await this.#adapter.stopMemberChat(target.conversationId);
        }
      }),
    );

    return {
      killed: killedNames,
      etag: this.#currentEtag(live),
    };
  }

  /** Switch a single non-working member's model (refuses codex & group names). */
  async model(
    actor: SwarmActor,
    input: SwarmModelInput,
  ): Promise<SwarmModelResult> {
    const { live, from } = this.#resolveActor(actor, input.swarmId);
    const targetName = trimJS(input.name).toLowerCase();
    const target = live.state.members.get(targetName);
    if (target === undefined || target.killed === true) {
      throw new SwarmError(404, "no_member", `no live member "${targetName}"`);
    }
    if (target.name !== from && !mayManage(live.state, from, target)) {
      throw new SwarmError(
        403,
        "not_yours",
        `"${target.name}" is not your helper`,
      );
    }

    const cleanModel = validateModelName(input.model);
    if (target.runtime === "codex") {
      throw new SwarmError(
        400,
        "unsupported",
        "switching models is not supported for codex",
      );
    }

    const now = this.#now();
    const probe = this.#adapter.probeMember(
      target.conversationId,
      target.agentId,
    );
    const rawState = stateOf(
      target,
      probe,
      this.#startedRecently(live, target, now),
    );
    const currentState = remapSnapshotState(rawState, probe);
    if (
      currentState === "working" ||
      currentState === "blocked" ||
      probe?.laneBusy === true
    ) {
      throw new SwarmError(409, "busy", `@${target.name} is currently busy`);
    }

    live.promptedAt.set(target.name, now);
    const switched = await this.#adapter.switchMemberModel(
      target.conversationId,
      target.agentId,
      cleanModel,
    );
    target.model = switched.model;
    this.#save(live);
    return { ok: true, model: switched.model };
  }

  /** End the swarm from the panel (`you`) or `coordinator`, leaving chats unkilled & reopenable. */
  end(actor: SwarmActor, input?: SwarmEndInput): SwarmEndResult {
    const { live, from } = this.#resolveActor(actor, input?.swarmId);
    if (from !== "you" && from !== "coordinator") {
      throw new SwarmError(
        403,
        "coordinator_only",
        "only the user or coordinator can end the swarm",
      );
    }
    const rawSummary =
      input?.summary === undefined ? "" : trimJS(input.summary);
    const summary =
      rawSummary !== ""
        ? slice16(rawSummary, SWARM_LIMITS.doneSummaryMax)
        : "Ended from the swarm panel.";

    const post = this.#append(
      live,
      from,
      `[done] ${summary}`,
      undefined,
      "system",
      (appended) => {
        live.state.done = {
          seq: appended.seq,
          at: appended.time,
          summary,
        };
      },
    );

    return {
      done: {
        seq: post.seq,
        at: parseIsoMs(post.time),
        summary,
      },
      etag: this.#currentEtag(live),
    };
  }

  /** Run one sweep across all non-retired swarms (coalescing concurrent calls into at most one follow-up). */
  async sweep(): Promise<void> {
    if (this.#disposed) {
      return;
    }
    if (this.#sweeping) {
      this.#sweepQueued = true;
      return;
    }
    this.#sweeping = true;
    try {
      do {
        this.#sweepQueued = false;
        await this.#runSweepPass(this.#now());
      } while (this.#shouldRunFollowUpSweep());
    } finally {
      this.#sweeping = false;
      this.#sweepQueued = false;
    }
  }

  #shouldRunFollowUpSweep(): boolean {
    return this.#sweepQueued && !this.#disposed;
  }

  async #runSweepPass(now: number): Promise<void> {
    const swarms = [...this.#swarms.values()];
    for (const live of swarms) {
      if (this.#disposed) {
        return;
      }
      if (live.state.retired === true) {
        continue;
      }
      if (live.state.done !== undefined) {
        const doneAt = parseIsoMs(live.state.done.at);
        if (doneAt > 0 && now - doneAt > this.#doneCutoffMs) {
          continue;
        }
      }
      await this.#sweepOne(live, now);
    }
  }

  /** Called when an agent reply lane finishes in Setsuna; arms waiting settle & kick. */
  onLaneSettled(conversationId: string): void {
    const hit = this.#findLiveByConversation(conversationId);
    if (hit === undefined) {
      return;
    }
    const now = this.#now();
    if (!hit.live.stoppedAt.has(hit.member.name)) {
      hit.live.stoppedAt.set(hit.member.name, now);
    }
    this.#kick(this.#kickDebounceMs);
  }

  /** Called when the human sends a message directly inside a member's chat. */
  onUserChatMessage(conversationId: string): void {
    this.#recordAnswerInChat(conversationId);
  }

  /** Called when the human answers a native ask card in a member's chat or Inbox. */
  onNativeAskAnswered(conversationId: string): void {
    this.#recordAnswerInChat(conversationId);
  }

  /**
   * Retire any active swarm whose coordinator chat was manually archived (Postmortem #483).
   * Kills all live workers so future posts cannot revive them, marks swarm done,
   * stops worker turns, and best-effort archives each worker conversation.
   */
  async retireByCoordinatorConversation(
    coordinatorConversationId: string,
  ): Promise<string[]> {
    if (coordinatorConversationId === "") {
      return [];
    }
    const matching: SwarmLive[] = [];
    for (const live of this.#swarms.values()) {
      if (live.state.retired === true) {
        continue;
      }
      const coord = live.state.members.get("coordinator");
      if (coord?.conversationId === coordinatorConversationId) {
        matching.push(live);
      }
    }
    if (matching.length === 0) {
      return [];
    }

    const archivedWorkerIds: string[] = [];
    const nowIso = new Date(this.#now()).toISOString();

    for (const live of matching) {
      const workers: SwarmMemberRecord[] = [];
      for (const member of live.state.members.values()) {
        this.#cancelWaitersForMember(live, member.name);
        if (member.role === "worker" && member.killed !== true) {
          member.killed = true;
          workers.push(member);
        }
      }
      live.state.retired = true;
      live.state.done ??= {
        seq: Math.max(0, live.state.nextSeq - 1),
        at: nowIso,
        summary: "The coordinator's chat was archived.",
      };
      this.#save(live);

      await Promise.allSettled(
        workers.map(async (worker) => {
          if (worker.conversationId !== "") {
            await this.#adapter.stopMemberChat(worker.conversationId);
          }
        }),
      );

      for (const worker of workers) {
        if (worker.conversationId === "") {
          continue;
        }
        try {
          if (this.#adapter.archiveMemberChat(worker.conversationId)) {
            archivedWorkerIds.push(worker.conversationId);
          }
        } catch (error: unknown) {
          this.#warn(
            `swarm ${live.state.id}: failed to archive @${worker.name}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    return archivedWorkerIds;
  }

  #buildNewSwarm(
    conversationId: string,
    requestedTitle: string | undefined,
  ): { readonly live: SwarmLive; readonly member: SwarmMemberRecord } {
    if (!this.#adapter.canSwarm(conversationId)) {
      throw new SwarmError(
        403,
        "swarm_not_allowed",
        "Swarm mode is only available in a single-agent project or free chat.",
      );
    }
    const inspected = this.#adapter.inspectConversation(conversationId);
    if (inspected === undefined) {
      throw new SwarmError(
        404,
        "no_chat",
        `conversation "${conversationId}" not found`,
      );
    }
    const nowIso = new Date(this.#now()).toISOString();
    const rawTitle =
      requestedTitle !== undefined
        ? slice16(trimJS(requestedTitle), SWARM_LIMITS.titleMax)
        : "";
    const title = rawTitle !== "" ? rawTitle : DEFAULT_SWARM_TITLE;
    const coordinator: SwarmMemberRecord = {
      name: "coordinator",
      role: "coordinator",
      conversationId,
      agentId: inspected.agentId,
      runtime: inspected.runtime,
      ...(inspected.model !== null && inspected.model !== ""
        ? { model: inspected.model }
        : {}),
      channels: [MAIN_CHANNEL],
      lastReadSeq: 0,
      joinedAt: nowIso,
    };
    const members = new Map<string, SwarmMemberRecord>([
      ["coordinator", coordinator],
    ]);
    const state: SwarmStateRecord = {
      id: newSwarmId(),
      title,
      createdAt: nowIso,
      updatedAt: nowIso,
      projectId: inspected.projectId,
      machineId: inspected.machineId,
      cwd: inspected.cwd,
      members,
      channels: [{ name: MAIN_CHANNEL }],
      monitor: { alerts: 0 },
      nextSeq: 1,
    };
    return {
      live: this.#createLive(state, [], null),
      member: coordinator,
    };
  }

  #createLive(
    state: SwarmStateRecord,
    posts: SwarmPostRecord[],
    plan: SwarmPlanView | null,
  ): SwarmLive {
    return {
      state,
      posts,
      plan,
      revision: 0,
      startedAt: new Map(),
      stoppedAt: new Map(),
      working: new Map(),
      deliveringUntil: new Map(),
      promptedAt: new Map(),
      revivedAt: new Map(),
      asked: new Map(),
      seen: new Map(),
      reservingMembers: new Set(),
      reservingGroups: new Set(),
    };
  }

  #findLiveByConversation(
    conversationId: string,
  ):
    | { readonly live: SwarmLive; readonly member: SwarmMemberRecord }
    | undefined {
    if (conversationId === "") {
      return undefined;
    }
    let best:
      | { readonly live: SwarmLive; readonly member: SwarmMemberRecord }
      | undefined = undefined;
    for (const live of this.#swarms.values()) {
      if (live.state.retired === true) {
        continue;
      }
      for (const member of live.state.members.values()) {
        if (
          member.killed !== true &&
          member.conversationId === conversationId &&
          (best === undefined ||
            live.state.createdAt >= best.live.state.createdAt)
        ) {
          best = { live, member };
        }
      }
    }
    return best;
  }

  #locateForSnapshot(query: SwarmSnapshotQuery): SwarmLive | undefined {
    if (query.swarmId !== undefined && query.swarmId !== "") {
      return this.#swarms.get(query.swarmId);
    }
    if (query.conversationId !== undefined && query.conversationId !== "") {
      return this.#findLiveByConversation(query.conversationId)?.live;
    }
    return undefined;
  }

  #resolveConversationSwarm(conversationId: string): {
    readonly live: SwarmLive;
    readonly member: SwarmMemberRecord;
  } {
    if (conversationId === "") {
      throw new SwarmError(400, "no_pane", "missing conversation identity");
    }
    if (!this.#adapter.canSwarm(conversationId)) {
      throw new SwarmError(
        403,
        "swarm_not_allowed",
        "Swarm mode is only available in a single-agent project or free chat.",
      );
    }
    const hit = this.#findLiveByConversation(conversationId);
    if (hit === undefined) {
      throw new SwarmError(
        404,
        "not_in_swarm",
        "no swarm for this conversation",
      );
    }
    return hit;
  }

  #resolveActor(
    actor: SwarmActor,
    swarmId?: string,
  ): {
    readonly live: SwarmLive;
    readonly from: string;
    readonly member?: SwarmMemberRecord | undefined;
  } {
    switch (actor.kind) {
      case "conversation": {
        const hit = this.#resolveConversationSwarm(actor.conversationId);
        return { live: hit.live, from: hit.member.name, member: hit.member };
      }
      case "you": {
        const live =
          swarmId !== undefined && swarmId !== ""
            ? this.#swarms.get(swarmId)
            : undefined;
        if (live === undefined) {
          throw new SwarmError(404, "not_found", "swarm not found");
        }
        return { live, from: "you" };
      }
      case "monitor": {
        const live =
          swarmId !== undefined && swarmId !== ""
            ? this.#swarms.get(swarmId)
            : undefined;
        if (live === undefined) {
          throw new SwarmError(404, "not_found", "swarm not found");
        }
        return { live, from: "monitor" };
      }
      default: {
        const unreachable: never = actor;
        return unreachable;
      }
    }
  }

  #resolveChannelTarget(
    live: SwarmLive,
    from: string,
    caller: SwarmMemberRecord | undefined,
    requestedMember: string | undefined,
  ): SwarmMemberRecord {
    if (requestedMember !== undefined && trimJS(requestedMember) !== "") {
      const name = trimJS(requestedMember).toLowerCase();
      const target = live.state.members.get(name);
      if (target === undefined) {
        throw new SwarmError(404, "no_member", `no member "${name}"`);
      }
      if (target.name !== from && !mayManage(live.state, from, target)) {
        throw new SwarmError(
          403,
          "not_yours",
          `cannot manage channel subscriptions for "${target.name}"`,
        );
      }
      return target;
    }
    if (caller === undefined) {
      throw new SwarmError(
        404,
        "no_member",
        "specify a member when modifying channel subscriptions as you",
      );
    }
    return caller;
  }

  #isInactiveForAdd(live: SwarmLive, adder: SwarmMemberRecord): boolean {
    return (
      this.#disposed || live.state.retired === true || adder.killed === true
    );
  }

  async #validateExplicitCwd(
    live: SwarmLive,
    adder: SwarmMemberRecord,
    rawCwd: string,
  ): Promise<string> {
    const anchorCwd = adder.cwd ?? live.state.cwd;
    if (this.#adapter instanceof SetsunaSwarmAdapter) {
      const resolved = await this.#adapter.resolveAllowedCwd({
        rawCwd,
        machineId: live.state.machineId,
        conversationId: adder.conversationId,
        projectId: live.state.projectId,
        swarmCwd: live.state.cwd,
        anchorCwd,
      });
      return resolved;
    }
    const allowedRoots: string[] = [];
    if (live.state.cwd !== null && live.state.cwd !== "") {
      allowedRoots.push(live.state.cwd);
    }
    if (adder.cwd !== undefined && adder.cwd !== "") {
      allowedRoots.push(adder.cwd);
    }
    return validateLocalCwd({
      rawCwd,
      dataDir: this.#dataDir,
      allowedRoots,
      anchorCwd,
    });
  }

  #validateNewNames(
    live: SwarmLive,
    baseName: string,
    names: readonly string[],
  ): void {
    for (const candidate of names) {
      const existing = live.state.members.get(candidate);
      if (existing !== undefined) {
        if (existing.killed === true) {
          throw new SwarmError(
            409,
            "name_taken",
            `"${candidate}" was killed; names are not reused, pick another`,
          );
        }
        throw new SwarmError(
          409,
          "name_taken",
          `there is already a @${candidate}`,
        );
      }
      if (live.reservingMembers.has(candidate)) {
        throw new SwarmError(
          409,
          "name_taken",
          `there is already a @${candidate}`,
        );
      }
    }

    const totalPending = live.state.members.size + live.reservingMembers.size;
    if (totalPending + names.length > SWARM_LIMITS.membersMax) {
      throw new SwarmError(400, "too_many", "a swarm has at most 40 members");
    }

    if (
      live.reservingMembers.has(baseName) ||
      live.reservingGroups.has(baseName)
    ) {
      throw new SwarmError(
        409,
        "name_taken",
        `there is already a @${baseName}`,
      );
    }
    for (const existing of live.state.members.values()) {
      if (existing.name === baseName || existing.group === baseName) {
        throw new SwarmError(
          409,
          "name_taken",
          `there is already a @${baseName}`,
        );
      }
    }
  }

  #resolveAddChannels(
    live: SwarmLive,
    adder: SwarmMemberRecord,
    requested: readonly string[] | undefined,
  ): string[] {
    const out: string[] = [MAIN_CHANNEL];
    const seen = new Set<string>([MAIN_CHANNEL]);
    if (requested !== undefined && requested.length > 0) {
      for (const raw of requested) {
        const chName = validateChannelName(raw);
        if (chName !== MAIN_CHANNEL) {
          const open = live.state.channels.find(
            (ch) => ch.name === chName && ch.archived !== true,
          );
          if (open === undefined) {
            throw new SwarmError(
              404,
              "no_channel",
              `no open channel "#${chName}"`,
            );
          }
        }
        if (!seen.has(chName)) {
          seen.add(chName);
          out.push(chName);
        }
      }
      return out;
    }

    for (const inherited of liveChannels(live.state, adder.channels)) {
      if (!seen.has(inherited)) {
        seen.add(inherited);
        out.push(inherited);
      }
    }
    return out;
  }

  #startedRecently(
    live: SwarmLive,
    member: SwarmMemberRecord,
    now: number,
  ): boolean {
    if (member.conversationId === "") {
      return true;
    }
    const started =
      live.startedAt.get(member.name) ?? parseIsoMs(member.joinedAt);
    return now - started < this.#startGraceMs;
  }

  #probeSwarm(live: SwarmLive, now: number): ProbedSwarm {
    const probes = new Map<string, SwarmMemberProbe | null>();
    const rawStates = new Map<string, SwarmMemberState>();
    const states = new Map<string, SwarmMemberState>();
    const activities = new Map<string, string | null>();
    let offline = false;

    for (const member of live.state.members.values()) {
      if (member.killed === true) {
        probes.set(member.name, null);
        rawStates.set(member.name, "killed");
        states.set(member.name, "killed");
        activities.set(member.name, null);
        continue;
      }
      const probe = this.#adapter.probeMember(
        member.conversationId,
        member.agentId,
      );
      if (probe === null) {
        offline = true;
      }
      probes.set(member.name, probe);
      const rawState = stateOf(
        member,
        probe,
        this.#startedRecently(live, member, now),
      );
      rawStates.set(member.name, rawState);
      states.set(member.name, remapSnapshotState(rawState, probe));
      activities.set(member.name, memberActivity(probe));
    }

    return { offline, probes, rawStates, states, activities };
  }

  #currentEtag(live: SwarmLive): string {
    const now = this.#now();
    const probed = this.#probeSwarm(live, now);
    const lastPost = live.posts.at(-1);
    return computeEtag(
      live.state,
      lastPost?.seq ?? 0,
      probed.states,
      probed.activities,
      live.revision,
    );
  }

  #persistState(live: SwarmLive): void {
    live.revision += 1;
    live.state.updatedAt = new Date(this.#now()).toISOString();
    this.#store.saveState(live.state);
  }

  #safePersistState(live: SwarmLive, context: string): void {
    try {
      this.#persistState(live);
    } catch (error: unknown) {
      this.#warn(
        `swarm ${live.state.id}: failed to save state (${context}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  #notifyChanged(live: SwarmLive): void {
    const conversationIds: string[] = [];
    for (const member of live.state.members.values()) {
      if (member.killed !== true && member.conversationId !== "") {
        conversationIds.push(member.conversationId);
      }
    }
    const event: SwarmChangedEvent = {
      swarmId: live.state.id,
      conversationIds,
    };
    const listeners = [...this.#listeners];
    for (const listener of listeners) {
      try {
        listener(event);
      } catch (error: unknown) {
        this.#warn(
          `swarm ${live.state.id}: change listener error: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  #save(live: SwarmLive): void {
    this.#persistState(live);
    this.#notifyChanged(live);
  }

  #append(
    live: SwarmLive,
    from: string,
    rawText: string,
    channel?: string,
    kind?: SwarmPostKind,
    beforeSave?: (post: SwarmPostRecord) => void,
  ): SwarmPostRecord {
    // 1. Truncate to 16,000 UTF-16 code units BEFORE mention / [done] parsing.
    const body = truncate16(rawText, SWARM_LIMITS.postTextMax);
    const { to, all } = resolveRecipients(live.state, from, body);
    const resolvedKind: SwarmPostKind | undefined =
      kind ?? (isDonePost(body) ? "done" : undefined);

    const seq = live.state.nextSeq;
    live.state.nextSeq += 1;
    const time = new Date(this.#now()).toISOString();
    const normalizedChannel =
      channel !== undefined && channel !== "" && channel !== MAIN_CHANNEL
        ? channel
        : undefined;

    const post: SwarmPostRecord = {
      seq,
      agent: from,
      text: body,
      time,
      to,
      ...(all ? { all: true } : {}),
      ...(normalizedChannel !== undefined
        ? { channel: normalizedChannel }
        : {}),
      ...(resolvedKind !== undefined ? { kind: resolvedKind } : {}),
    };

    // Persist append-only board entry before mutating swarm.json.
    this.#store.appendPost(live.state.id, post);
    live.posts.push(post);
    if (live.posts.length > SWARM_LIMITS.postsMax) {
      live.posts.splice(0, live.posts.length - SWARM_LIMITS.postsMax);
    }

    // 2. Self-cursor advance & worker [done] (preserves Alma §4.3 self-post cursor behavior).
    const author = live.state.members.get(from);
    if (author !== undefined) {
      author.lastReadSeq = Math.max(author.lastReadSeq, post.seq);
      if (author.role === "worker" && post.kind === "done") {
        author.done = true;
      }
    }

    // 3. Coordinator `[done]` without leading `@mention` finishes the swarm.
    if (
      from === "coordinator" &&
      isSwarmDone(body) &&
      live.state.done === undefined
    ) {
      live.state.done = {
        seq: post.seq,
        at: post.time,
        summary: doneSummary(body),
      };
    }

    // 4. Addressing a finished member (by non-monitor) reopens that member.
    if (from !== "monitor") {
      for (const recipient of post.to) {
        const target = live.state.members.get(recipient);
        if (target !== undefined && target.done === true) {
          target.done = false;
        }
      }
    }

    // 5. Directed post by `you` or non-done directed post by `coordinator` reopens a done (non-retired) swarm.
    if (
      live.state.retired !== true &&
      live.state.done !== undefined &&
      post.seq > live.state.done.seq &&
      post.to.length > 0 &&
      (from === "you" || (from === "coordinator" && !isSwarmDone(body)))
    ) {
      live.state.done = undefined;
    }

    // 6. Any non-monitor post resets stall alerts & quietSince (preserving lastAlertAt).
    if (from !== "monitor") {
      const lastAlertAt = live.state.monitor.lastAlertAt;
      live.state.monitor = {
        alerts: 0,
        ...(lastAlertAt !== undefined ? { lastAlertAt } : {}),
      };
    }

    beforeSave?.(post);
    this.#save(live);
    this.#kick(this.#kickDebounceMs);
    this.#notifyWaiters(live, post);
    return post;
  }

  #kick(delayMs: number): void {
    if (this.#disposed || !this.#useTimers) {
      return;
    }
    // Leading debounce: ignore if a kick timer is already armed (Alma §1).
    if (this.#kickTimer !== undefined) {
      return;
    }
    const handle = setTimeout(() => {
      this.#kickTimer = undefined;
      void this.sweep();
    }, delayMs);
    handle.unref();
    this.#kickTimer = handle;
  }

  #notifyWaiters(live: SwarmLive, post: SwarmPostRecord): void {
    const entries = this.#waiters.get(live.state.id);
    if (entries === undefined || entries.size === 0) {
      return;
    }
    let cursorAdvanced = false;
    const snapshot = [...entries];
    for (const entry of snapshot) {
      const member = live.state.members.get(entry.memberName);
      if (member === undefined || member.killed === true) {
        entry.resolve({
          text: "",
          last: live.state.nextSeq - 1,
          timedOut: true,
        });
        continue;
      }
      if (matchesWait(member, post, entry.since, entry.mentionsOnly)) {
        if (post.seq > member.lastReadSeq) {
          member.lastReadSeq = post.seq;
          cursorAdvanced = true;
        }
        entry.resolve({
          text: postLine(post, SWARM_LIMITS.readPostLineMax),
          last: post.seq,
          timedOut: false,
        });
      }
    }
    if (cursorAdvanced) {
      this.#save(live);
    }
  }

  #cancelWaitersForMember(live: SwarmLive, memberName: string): void {
    const entries = this.#waiters.get(live.state.id);
    if (entries === undefined) {
      return;
    }
    const snapshot = [...entries];
    for (const entry of snapshot) {
      if (entry.memberName === memberName) {
        entry.resolve({
          text: "",
          last: live.state.nextSeq - 1,
          timedOut: true,
        });
      }
    }
  }

  #recordAnswerInChat(conversationId: string): void {
    const hit = this.#findLiveByConversation(conversationId);
    if (hit === undefined) {
      return;
    }
    const last = hit.live.state.nextSeq - 1;
    if (last > (hit.member.answered ?? 0)) {
      hit.member.answered = last;
      this.#save(hit.live);
    }
  }

  #isDelivering(live: SwarmLive, memberName: string, now: number): boolean {
    const until = live.deliveringUntil.get(memberName);
    if (until === undefined) {
      return false;
    }
    if (now >= until) {
      live.deliveringUntil.delete(memberName);
      return false;
    }
    return true;
  }

  #noteAnswer(
    live: SwarmLive,
    member: SwarmMemberRecord,
    rawState: SwarmMemberState,
    probe: SwarmMemberProbe | null,
    now: number,
  ): boolean {
    const last = live.state.nextSeq - 1;
    if (rawState === "blocked") {
      live.asked.set(
        member.name,
        probe !== null && probe.blockedKind === "ask",
      );
      live.seen.set(member.name, last);
      return false;
    }
    if (rawState === "waiting" || rawState === "stopped") {
      live.asked.set(member.name, false);
      live.seen.set(member.name, last);
      return false;
    }
    if (rawState === "working") {
      const wasStopped = live.stoppedAt.has(member.name);
      const prompted = live.promptedAt.get(member.name);
      const own =
        this.#isDelivering(live, member.name, now) ||
        (prompted !== undefined && now - prompted < this.#ownTurnMs);
      const answered =
        live.asked.get(member.name) === true || (wasStopped && !own);
      live.asked.set(member.name, false);
      const seenSeq = live.seen.get(member.name) ?? 0;
      if (answered && seenSeq > (member.answered ?? 0)) {
        member.answered = seenSeq;
        return true;
      }
    }
    return false;
  }

  async #sweepOne(live: SwarmLive, now: number): Promise<void> {
    const probed = this.#probeSwarm(live, now);
    if (probed.offline) {
      return;
    }

    let dirty = false;
    const pendingCounts = new Map<string, number>();

    for (const member of live.state.members.values()) {
      if (member.killed === true) {
        continue;
      }
      const rawState = probed.rawStates.get(member.name) ?? "waiting";
      const probe = probed.probes.get(member.name) ?? null;

      // 1. Track user answers BEFORE mutating stoppedAt (Postmortem #509).
      if (this.#noteAnswer(live, member, rawState, probe, now)) {
        dirty = true;
      }

      // 2. Track working vs continuous non-working timestamps.
      if (rawState === "working" || rawState === "blocked") {
        live.working.set(member.name, now);
        live.stoppedAt.delete(member.name);
      } else if (!live.stoppedAt.has(member.name)) {
        live.stoppedAt.set(member.name, now);
      }

      // 3. Pending board posts for this member.
      const todo = pendingFor(member, live.posts);
      pendingCounts.set(member.name, todo.length);

      // 4. Stopped worker revival (2-minute cooldown; never revives coordinator or killed).
      if (
        rawState === "stopped" &&
        todo.length > 0 &&
        member.role === "worker" &&
        live.state.done === undefined &&
        live.state.retired !== true &&
        probe !== null &&
        probe.machineOnline &&
        probe.agentExists
      ) {
        await this.#revive(live, member, todo, now);
        continue;
      }

      // 5. Waiting settle debounce (4s continuous waiting, or fresh chat awaiting deferred intro).
      const hasDeferredIntro =
        member.intro !== undefined && member.intro !== "";
      const canDeliverDeferredIntro =
        hasDeferredIntro &&
        (rawState === "waiting" ||
          (rawState === "starting" &&
            probe !== null &&
            probe.exists &&
            !probe.archived &&
            probe.machineOnline &&
            probe.agentExists &&
            !probe.laneBusy));
      if (rawState !== "waiting" && !canDeliverDeferredIntro) {
        continue;
      }
      const stoppedSince = live.stoppedAt.get(member.name) ?? now;
      if (now - stoppedSince < this.#settleMs) {
        continue;
      }

      // 6a. Pending deferred intro takes top priority.
      if (canDeliverDeferredIntro && member.intro !== undefined) {
        const introText = member.intro;
        this.#dispatchDelivery(live, member, now, {
          kind: "intro",
          text: introText,
          postSeqs: member.brief !== undefined ? [member.brief] : [],
          ...(member.parent !== undefined ? { from: member.parent } : {}),
          logLabel: "deferred intro",
          onCommit: (persist) => {
            member.intro = undefined;
            try {
              persist();
            } catch (error: unknown) {
              member.intro = introText;
              throw error;
            }
          },
          onFailure: (committed) => {
            if (committed) {
              member.intro = introText;
              this.#safePersistState(live, "deferred intro rollback");
            }
          },
          restoreStoppedAtOnFailure: true,
        });
        continue;
      }

      if (rawState !== "waiting") {
        continue;
      }

      // 6b. Deliver latest 8 pending board mentions.
      if (todo.length > 0) {
        this.#deliverPending(live, member, todo, now);
        continue;
      }

      // 6c. Silent turn-end nudge (at most once per woke seq; committed transactionally).
      if (live.working.has(member.name)) {
        const woke = member.wokeAt ?? member.brief ?? 0;
        const posted = live.posts.some(
          (post) => post.agent === member.name && post.seq > woke,
        );
        const shouldNudge =
          member.role === "worker" &&
          member.done !== true &&
          !posted &&
          member.nudgedAt !== woke &&
          live.state.done === undefined;
        if (!shouldNudge) {
          live.working.delete(member.name);
        } else if (!this.#isDelivering(live, member.name, now)) {
          const beforeNudgedAt = member.nudgedAt;
          this.#dispatchDelivery(live, member, now, {
            kind: "nudge",
            text: nudgeText(member, member.parent ?? "coordinator"),
            postSeqs: [],
            logLabel: "nudge",
            onCommit: (persist) => {
              member.nudgedAt = woke;
              try {
                persist();
              } catch (error: unknown) {
                if (member.nudgedAt === woke) {
                  member.nudgedAt = beforeNudgedAt;
                }
                throw error;
              }
            },
            onFailure: (committed) => {
              if (committed && member.nudgedAt === woke) {
                member.nudgedAt = beforeNudgedAt;
                this.#safePersistState(live, "nudge rollback");
              }
              live.working.set(member.name, now);
            },
            restoreStoppedAtOnFailure: true,
          });
        }
      }
    }

    // 7. Stall monitor evaluation (uses remapped states so usage_limit/disconnected count as stopped).
    const prevMonitor = live.state.monitor;
    const tick = stallTick({
      done: live.state.done !== undefined,
      states: probed.states,
      pending: pendingCounts,
      monitor: prevMonitor,
      now,
      silenceMs: this.#stallSilenceMs,
      repeatMs: this.#stallRepeatMs,
      maxAlerts: this.#stallMax,
    });
    if (
      tick.monitor.alerts !== prevMonitor.alerts ||
      tick.monitor.lastAlertAt !== prevMonitor.lastAlertAt ||
      tick.monitor.quietSince !== prevMonitor.quietSince
    ) {
      live.state.monitor = tick.monitor;
      dirty = true;
    }

    if (dirty) {
      this.#save(live);
    }

    if (tick.alert) {
      const coord = live.state.members.get("coordinator");
      if (
        coord !== undefined &&
        coord.killed !== true &&
        probed.states.get("coordinator") !== "killed"
      ) {
        this.#append(
          live,
          "monitor",
          stallText(live.state, probed.states, live.posts),
          undefined,
          "stall",
        );
      }
    }
  }

  #dispatchDelivery(
    live: SwarmLive,
    member: SwarmMemberRecord,
    now: number,
    spec: DeliveryDispatch,
  ): boolean {
    if (
      spec.skipDeliveringCheck !== true &&
      this.#isDelivering(live, member.name, now)
    ) {
      return false;
    }

    const beforeStoppedAt = live.stoppedAt.get(member.name);
    const deliveryState = { committed: false, persisted: false };
    const persistDeferred = (): void => {
      this.#persistState(live);
      deliveryState.persisted = true;
    };
    const commitDelivery = (): void => {
      spec.onCommit(persistDeferred);
      deliveryState.committed = true;
    };

    live.deliveringUntil.set(member.name, Number.POSITIVE_INFINITY);
    live.promptedAt.set(member.name, now);
    live.working.set(member.name, now);
    live.stoppedAt.delete(member.name);

    let ok = false;
    try {
      ok = this.#adapter.deliverMessage(
        member.conversationId,
        member.agentId,
        {
          text: spec.text,
          data: {
            event: "swarm_delivery",
            swarmId: live.state.id,
            swarmTitle: live.state.title,
            deliveryKind: spec.kind,
            postSeqs: spec.postSeqs,
            ...(spec.from !== undefined ? { from: spec.from } : {}),
          },
        },
        commitDelivery,
      );
    } catch (error: unknown) {
      this.#warn(
        `swarm ${live.state.id}: ${spec.logLabel} to @${member.name} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      ok = false;
    }

    const doneAt = this.#now();
    live.promptedAt.set(member.name, doneAt);

    if (ok) {
      if (!deliveryState.committed) {
        try {
          commitDelivery();
        } catch (error: unknown) {
          this.#warn(
            `swarm ${live.state.id}: post-delivery commit for ${spec.logLabel} to @${member.name} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (deliveryState.persisted) {
        this.#notifyChanged(live);
      }
      live.deliveringUntil.set(member.name, doneAt + this.#deliveringGuardMs);
      return true;
    }

    live.deliveringUntil.delete(member.name);
    live.working.delete(member.name);
    if (
      spec.restoreStoppedAtOnFailure === true &&
      beforeStoppedAt !== undefined
    ) {
      live.stoppedAt.set(member.name, beforeStoppedAt);
    }
    try {
      spec.onFailure(deliveryState.committed);
    } catch (error: unknown) {
      this.#warn(
        `swarm ${live.state.id}: ${spec.logLabel} failure handler for @${member.name} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return false;
  }

  #deliverPending(
    live: SwarmLive,
    member: SwarmMemberRecord,
    todo: readonly SwarmPostRecord[],
    now: number,
  ): void {
    const firstPending = todo[0];
    const lastPending = todo.at(-1);
    if (firstPending === undefined || lastPending === undefined) {
      return;
    }

    const shown = todo.slice(-SWARM_LIMITS.deliveryBatchMax);
    const lastSeq = lastPending.seq;
    const text = wakeText(
      member,
      shown,
      live.state.title,
      todo.length,
      firstPending.seq,
    );
    const postSeqs = shown.map((post) => post.seq);
    const senders = [...new Set(shown.map((post) => post.agent))];
    const from = senders.length === 1 ? senders[0] : undefined;

    const beforeRead = member.lastReadSeq;
    const beforeWoke = member.wokeAt;

    this.#dispatchDelivery(live, member, now, {
      kind: "wake",
      text,
      postSeqs,
      ...(from !== undefined ? { from } : {}),
      logLabel: "deliver",
      onCommit: (persist) => {
        member.lastReadSeq = Math.max(member.lastReadSeq, lastSeq);
        member.wokeAt = lastSeq;
        try {
          persist();
        } catch (error: unknown) {
          if (member.wokeAt === lastSeq) {
            member.lastReadSeq = beforeRead;
            member.wokeAt = beforeWoke;
          }
          throw error;
        }
      },
      onFailure: (committed) => {
        // Roll back cursor iff wokeAt was not overwritten by a newer delivery (Alma §6.3).
        if (committed && member.wokeAt === lastSeq) {
          member.lastReadSeq = beforeRead;
          member.wokeAt = beforeWoke;
          this.#safePersistState(live, "wake rollback");
        }
      },
      restoreStoppedAtOnFailure: true,
    });
  }

  async #revive(
    live: SwarmLive,
    member: SwarmMemberRecord,
    todo: readonly SwarmPostRecord[],
    now: number,
  ): Promise<void> {
    if (this.#isDelivering(live, member.name, now) || todo.length === 0) {
      return;
    }
    const lastRevive = live.revivedAt.get(member.name);
    if (lastRevive !== undefined && now - lastRevive < this.#reviveCooldownMs) {
      return;
    }
    const firstPending = todo[0];
    const lastPending = todo.at(-1);
    if (firstPending === undefined || lastPending === undefined) {
      return;
    }

    live.revivedAt.set(member.name, now);
    live.startedAt.set(member.name, now);
    live.deliveringUntil.set(member.name, Number.POSITIVE_INFINITY);

    const beforeRead = member.lastReadSeq;
    const beforeWoke = member.wokeAt;
    const lastSeq = lastPending.seq;
    const shown = todo.slice(-SWARM_LIMITS.deliveryBatchMax);
    const briefPost =
      member.brief === undefined
        ? undefined
        : live.posts.find((post) => post.seq === member.brief);
    const text = revivePrompt(
      live.state,
      member,
      briefPost?.text,
      shown,
      todo.length,
      firstPending.seq,
    );
    const parentMember =
      live.state.members.get(member.parent ?? "coordinator") ??
      live.state.members.get("coordinator");

    try {
      // Omit `requestedRuntime` so custom agents are preserved via `parentAgentId: member.agentId`.
      const created = await this.#adapter.createMemberChat({
        swarmId: live.state.id,
        memberName: member.name,
        parentConversationId: parentMember?.conversationId ?? "",
        parentAgentId: member.agentId,
        ...(member.model !== undefined ? { requestedModel: member.model } : {}),
        cwd: member.workdir ?? member.cwd ?? live.state.cwd ?? "",
        ...(member.workdir !== undefined ? { workdir: member.workdir } : {}),
      });

      if (member.killed === true || live.state.retired === true) {
        await this.#adapter.stopMemberChat(created.conversationId);
        return;
      }

      member.conversationId = created.conversationId;
      member.agentId = created.agentId;
      member.runtime = created.runtime;
      if (created.model !== null && created.model !== "") {
        member.model = created.model;
      }
      this.#save(live);

      const postSeqs = shown.map((post) => post.seq);
      this.#dispatchDelivery(live, member, this.#now(), {
        kind: "revive",
        text,
        postSeqs,
        logLabel: "revive deliver",
        skipDeliveringCheck: true,
        onCommit: (persist) => {
          member.lastReadSeq = Math.max(member.lastReadSeq, lastSeq);
          member.wokeAt = lastSeq;
          try {
            persist();
          } catch (error: unknown) {
            if (member.wokeAt === lastSeq) {
              member.lastReadSeq = beforeRead;
              member.wokeAt = beforeWoke;
            }
            throw error;
          }
        },
        onFailure: (committed) => {
          if (committed && member.wokeAt === lastSeq) {
            member.lastReadSeq = beforeRead;
            member.wokeAt = beforeWoke;
          }
          member.intro = text;
          this.#safePersistState(live, "revive delivery failure");
        },
      });
    } catch (error: unknown) {
      this.#warn(
        `swarm ${live.state.id}: revive @${member.name} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      if (live.deliveringUntil.get(member.name) === Number.POSITIVE_INFINITY) {
        live.deliveringUntil.delete(member.name);
        live.promptedAt.set(member.name, this.#now());
      }
    }
  }
}

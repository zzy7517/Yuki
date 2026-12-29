/**
 * Construct the product modules and register their wire operations. The registered
 * operations determine hello.ops. Bind consumers before recovery starts work and
 * register each disposer as soon as its resource is available.
 */
import type { SessionMemoryScope } from "./plugins/types";
import { type HostTool } from "@botiverse/oar/mcp";
import {
  isTaskBranchPrefix,
  type GlobalLeaderView,
  type MachineView,
  type UpgradeBusy,
} from "@yuki/client-contracts";
import { PromptShortcuts } from "./prompts";
import { HostSchedules } from "./schedules";
import { registerLayerOps } from "./layerfs-ops";
import { prepareProjectWorkspace } from "@yuki/reposcan";
import { basename, dirname, join } from "node:path";
import type { Agents, AgentSnapshot } from "./agents";

import { Artifacts } from "./artifacts";
import { registerArtifactsWire } from "./artifacts/wire";
import { attachmentBytes, Attachments } from "./attachments";
import { Engine } from "./conversations/engine";
import { AgentCollaboration } from "./collab";
import {
  type ConversationRecord,
  Conversations,
  Timeline,
} from "./conversations/store";
import { ChatTitles } from "./conversations/title";
import { Views } from "./conversations/views";
import { machineAt, type MachineDeps, type MachineOf } from "./machine-work";
import { type MachineRecord } from "./machines";
import { Places } from "./places";
import { type Projects } from "./projects";
import { type RustAccelerationService } from "./rust-acceleration";
import { RuntimeProfiles } from "./runtime-profiles";
import { RUNTIME_UNNAMED, type Offering } from "@yuki/runtimes";
import { type Sessions, spokeIn } from "./sessions";

import { machineInSentence } from "./sessions/failure";
import { describeConversation } from "./conversations/scope";
import { ConversationDrafts } from "./conversations/drafts";
import { RuntimeBindings } from "./runtime-bindings";
import { Settings } from "./settings";
import { type LeaderMemory } from "./memory";
import {
  BUILTIN_PLUGIN_DEFAULTS,
  HostPluginManager,
  attachBloodPluginHost,
  type IsolatedHostPluginSpec,
  createPluginReviewSessionService,
  createPluginWorkspaceService,
  registerBuiltinPlugins,
  registerPluginsWire,
  type SessionConversationId,
} from "./plugins";
import { type MemoryLogPlugin } from "./plugins/memory-log";
import { productMemory } from "./memory/product";
import { type LocalDaemon } from "./local-daemon";
import { type SshHosts } from "./ssh/hosts";
import { shellQuote } from "./ssh/run";
import { messageOf, type Store } from "@yuki/host-core/store";
import { Tasks } from "./tasks";
import { startBloodTaskServices } from "./tasks/blood-services";
import { BRANCH_PREFIX_SETTING } from "./tasks/branch-name";
import { type TaskBrowsersDeps } from "./tasks/browser";
import { type LeaderReportBatchConfig } from "./tasks/leader-report-batcher";
import { workspaceTaskLabels } from "./tasks/chats";
import { TaskDrafts } from "./tasks/drafts";
import { leaderRole } from "./tasks/standing";
import { SharedReports } from "./tasks/shared-reports";
import { LeaderFactsDelta } from "./tasks/leader-facts-delta";
import { registerChannels } from "./channels";
import { UsageLedger } from "./usage";
import { PriceCatalog } from "./usage/pricing";
import { SubscriptionUsage } from "./subscription";
import { subscriptionRoute } from "./subscription/route";
import { interruptibleWork } from "./upgrade/busy";
import { conversationRuntimes } from "./conversations/runtimes";
import { type Wire } from "@yuki/host-core/pipe/wire-service";
import { registerProductTargets } from "./product-targets";
import { registerAgentOps, type AgentPlacementsHook } from "./agent-ops";
import { registerProjectOps } from "./project-ops";
import { registerConversationTargets } from "./conversations/targets";
import { registerConversationWire } from "./conversations/wire";
import { registerSessionWire } from "./sessions/wire";
import { registerRustAccelerationOps } from "./rust-acceleration-ops";
import {
  registerSwarmWire,
  SetsunaSwarmAdapter,
  SwarmService,
  type SwarmAdapterTaskRecord,
  type SwarmLocation,
} from "./swarms";

interface ProductDeps {
  store: Store;
  wire: Wire;
  agents: Agents;
  projects: Projects;
  sessions: Sessions;
  runtimes: Offering;
  primary: MachineRecord;
  primaryView: MachineView;
  warn: (message: string) => void;
  home: string;
  os: string;
  /** The git program clones and the task board's question run; a test hands in a scripted one. */
  git?: string;
  /** Whether a directory is inside a git work tree; a test answers for the machine. */
  isRepository?: ((path: string) => Promise<boolean>) | undefined;
  /** The task and chat archives: `false` disables periodic checks, `now` supplies the clock. */
  timer?: boolean | undefined;
  now?: (() => number) | undefined;
  /** The host's data directory. */
  dataDir: string;
  /** Where the task board keeps its worktrees: `<data dir>/worktrees` unless the host was given another place. */
  worktreesDir: string;
  /** False leaves tasks where they are: the board alone, for a test of it. */
  taskRuns?: boolean | undefined;
  /** How long an agent may take to tidy a chat's title; a test hands in a short one. */
  namingTimeoutMs?: number | undefined;
  /** Optional embedded browser overrides (for tests and custom launches). */
  browsers?:
    | Pick<
        TaskBrowsersDeps,
        "limits" | "managedLaunch" | "platform" | "arch" | "createLocalEngine"
      >
    | undefined;
  /** Optional coalescing/rate-limit overrides for Worker reports delivered to the global Leader. */
  leaderReportBatch?: LeaderReportBatchConfig | undefined;
  /** Where a skill is placed for an agent is looked at again when what it follows changes. */
  placements: AgentPlacementsHook;
  /** Model pricing catalog; defaults to the bundled snapshot. */
  pricing?: PriceCatalog | undefined;
  /** The SSH hosts, whose folders are walked and added as projects. */
  ssh: SshHosts;
  isolatedPlugins?: readonly IsolatedHostPluginSpec[] | undefined;
  /** Optional local SessionBroker hosting primary-machine sessions out of process. */
  localDaemon?: LocalDaemon | undefined;
  /** Optional per-host Rust build acceleration (huacnlee/cargo). */
  rustAcceleration: RustAccelerationService;
  /** Per-machine isolated runtime account profiles. */
  runtimeProfiles?: RuntimeProfiles | undefined;
}

export interface Product {
  memory: LeaderMemory;
  plugins: HostPluginManager;
  memoryLog: MemoryLogPlugin;
  engine: Engine;
  /** The files messages and comments carry: its rows, its directory, and what readers are told. */
  attachments: Attachments;
  /** Persistent versioned artifacts store (`~/.yuki/artifacts/`). */
  artifacts: Artifacts;
  views: Views;
  places: Places;
  /** The sessions the replies and the runs work in. */
  sessions: Sessions;
  /** The task board: what a client reads and moves by hand, and what runs its tasks. */
  tasks: Tasks;
  /** Multi-agent Swarm coordination service (shared board + independent member chats). */
  swarms: SwarmService;
  /** User-configured recurring independent sessions landing in the Inbox. */
  schedules: HostSchedules;
  /** User-configured reusable prompt shortcuts triggered via `/` in composers. */
  prompts: PromptShortcuts;
  /** Aggregated token and cost ledger (`usage` target + conversation totals). */
  usage: UsageLedger;
  /** End the replies a process that went away left in flight, and say so where they were. */
  recover(): void;
  /**
   * What a stop of the host ends on this machine right now (`upgrade/`): the task runs and the
   * replies under way here. Work on SSH hosts goes on there and is not listed.
   */
  interruptible(): UpgradeBusy[];
  /** The chat-platform accounts. Stopped before the replies, so a reply is not sent back as the host goes. */
  channels: { stop(): void };
  dispose(): Promise<void>;
}

type ProductRelease = () => void | Promise<void>;

export async function registerProduct(deps: ProductDeps): Promise<Product> {
  // Register each release as soon as its owner exists. On failure no Product escapes to
  // startHost, so this boundary must unwind its own partial construction.
  const offs: ProductRelease[] = [];
  const release = async (): Promise<void> => {
    for (const off of offs.splice(0).reverse()) {
      try {
        const pending = off();
        if (pending) {
          await pending;
        }
      } catch (error) {
        deps.warn(`[product] cleanup failed: ${messageOf(error)}`);
      }
    }
  };
  let releasing: Promise<void> | undefined = undefined;
  const dispose = async (): Promise<void> => {
    await (releasing ??= release());
  };
  try {
    return await assembleProduct(deps, offs, dispose);
  } catch (error) {
    await dispose();
    throw error;
  }
}

/** Construct services, connect collaborators, then publish operations. Recovery runs separately. */
async function assembleProduct(
  deps: ProductDeps,
  offs: ProductRelease[],
  dispose: () => Promise<void>,
): Promise<Product> {
  let releaseSsh = (): void => {
    deps.ssh.dispose();
  };
  offs.push(() => {
    releaseSsh();
  });
  const blood = await startBloodTaskServices(
    deps.localDaemon?.bloodServerBin,
    deps.warn,
  );
  offs.push(blood.shutdown.bind(blood));
  const { store, wire, agents, projects, sessions, runtimes, primary, ssh } =
    deps;
  const agentOf = (agentId: string): AgentSnapshot | undefined =>
    agents.get(agentId);

  // Send user actions immediately. Sessions pace token updates separately.
  const pushChats = (): void => {
    wire.pushNow("conversations");
    wire.pushNow("archivedConversations");
  };
  const moved = (conversationIds: readonly string[]): void => {
    pushChats();
    wire.pushNow("agents");
    for (const id of conversationIds) {
      wire.pushNow(`conversations.${id}`);
    }
  };
  const listsMoved = (): void => {
    wire.pushNow("agents");
    wire.pushNow("projects");
    pushChats();
  };

  // Runtime names come from the machine where the agent runs.
  const labelOf = (id: string, machineId?: string | null): string =>
    machineId != null && ssh.byMachine(machineId) !== undefined
      ? ssh.runtimes(machineId).label(id)
      : (runtimes.seats.get(id)?.label ?? RUNTIME_UNNAMED);
  const machineNamed = (machineId?: string | null): string | null => {
    const record = machineId == null ? undefined : ssh.byMachine(machineId);
    if (record === undefined) {
      return null;
    }
    return machineInSentence(record.label);
  };
  const attachments = new Attachments(store, {
    dir: join(deps.dataDir, "attachments"),
    // A file for an agent on an SSH machine is pushed there, under the remote program's root.
    // One that cannot be put there is named with why (`Attachments.tell`); this never throws.
    send: async (machineId, path, bytes) => {
      try {
        const link = ssh.linkOf(machineId);
        if (link === undefined) {
          return;
        }
        const remote = `"$HOME"/.yuki-remote/uploads/${shellQuote(basename(dirname(path)))}/${shellQuote(basename(path))}`;
        return await link.putFile(remote, bytes);
      } catch {
        return undefined;
      }
    },
  });
  const clock = deps.now ? { now: deps.now } : {};
  const artifacts = new Artifacts(store, {
    dir: join(deps.dataDir, "artifacts"),
    ...clock,
  });
  const pushArtifactToRemote = async (
    machineId: string,
    cacheFilename: string,
    bytes: Buffer,
  ): Promise<string | undefined> => {
    try {
      const link = ssh.linkOf(machineId);
      if (link === undefined) {
        return undefined;
      }
      const remote = `"$HOME"/.yuki-remote/artifacts-cache/${shellQuote(cacheFilename)}`;
      return await link.putFile(remote, bytes);
    } catch {
      return undefined;
    }
  };
  const conversations = new Conversations(store, clock);
  const timeline = new Timeline(store, clock);
  const settings = new Settings(store);
  const leaderInstructions = (): string => {
    const value = settings.get("leader.instructions");
    return typeof value === "string" ? value : "";
  };
  const runtimeProfiles =
    deps.runtimeProfiles ??
    new RuntimeProfiles(store, {
      primary,
      dataDir: deps.dataDir,
      runtimes,
      ssh: {
        isMachine: (machineId) => ssh.byMachine(machineId) !== undefined,
        requireRuntimes: (machineId) => ssh.requireRuntimes(machineId),
      },
      hostHomeDir: deps.home,
      ...clock,
    });
  // Each participant sees reports since the project last enabled sharing.
  const sharedReports = new SharedReports({
    store,
    ...clock,
    shownIn: (conversationId, agentId) =>
      conversations.participant(conversationId, agentId)?.lastSeq,
    since: (projectId) => {
      const at = settings.get(`reports.since.${projectId}`);
      return typeof at === "number" ? at : undefined;
    },
    nameOf: (agentId) => agents.get(agentId)?.name ?? "a deleted agent",
  });
  const leaderFactsDelta = new LeaderFactsDelta({
    store,
    ...clock,
  });
  const globalLeader = (): GlobalLeaderView | null => {
    const id = settings.get("leader.globalChat");
    const chat = typeof id === "string" ? conversations.get(id) : undefined;
    if (!chat) {
      return null;
    }
    const policy = describeConversation(chat, projects.get(chat.projectId));
    if (
      !policy.canBeGlobalLeader ||
      chat.stewardId === null ||
      agents.get(chat.stewardId)?.systemRole !== null
    ) {
      return null;
    }
    return { conversationId: chat.id, agentId: chat.stewardId };
  };
  const isLeadingTurn = (who: {
    agentId: string;
    conversationId: string | null;
    projectId: string | null;
  }): boolean =>
    leaderRole(
      {
        agentId: who.agentId,
        project:
          who.projectId === null ? undefined : projects.get(who.projectId),
        conversationId: who.conversationId,
      },
      globalLeader(),
    ) === "global";

  const plugins = new HostPluginManager({
    dataDir: deps.dataDir,
    warn: deps.warn,
    wire,
  });
  offs.push(plugins.stop.bind(plugins));
  registerBuiltinPlugins(plugins);
  if (deps.isolatedPlugins !== undefined && deps.isolatedPlugins.length > 0) {
    const bridge = attachBloodPluginHost(plugins, { onWarn: deps.warn });
    offs.push(bridge.stop.bind(bridge));
    for (const spec of deps.isolatedPlugins) {
      bridge.register(spec);
    }
  }

  const {
    memory,
    memoryLog,
    memoryNote,
    sessionMemoryScope,
    executionMemorySession,
    registerMemory,
    disposeMemory,
  } = productMemory({
    store,
    conversations,
    timeline,
    globalLeader,
    settings,
    projects,
    agents,
    sessions,
    wire,
    ssh,
    primaryId: primary.id,
    dataDir: deps.dataDir,
    plugins,
    warn: deps.warn,
  });

  offs.push(disposeMemory);
  const places = new Places({
    store,
    wire,
    projects,
    machineId: primary.id,
    home: deps.home,
    os: deps.os,
    warn: deps.warn,
    ...(deps.git === undefined ? {} : { git: deps.git }),
    ssh,
  });
  // The machines the rules of this file work on: this one, and every SSH host (`machine-work.ts`).
  const machineDeps: MachineDeps = {
    primary,
    places,
    projects,
    git: deps.git ?? "git",
    worktreesDir: deps.worktreesDir,
    agentsHome: agents.home,
    warn: deps.warn,
    ssh,
  };
  const machineOf: MachineOf = (machineId) => machineAt(machineId, machineDeps);
  const bindings = new RuntimeBindings(
    agents,
    settings,
    machineOf,
    listsMoved,
    (profileId) => runtimeProfiles.get(profileId)?.label,
  );

  let engineRef: Engine | undefined = undefined;
  let tasksRef: Tasks | undefined = undefined;
  const requireEngine = (): Engine => {
    if (engineRef === undefined) {
      throw new Error("Engine not initialized");
    }
    return engineRef;
  };
  const swarmAdapter = new SetsunaSwarmAdapter({
    bloodTasks: blood.bloodTasks,
    dataDir: deps.dataDir,
    primary,
    store,
    engine: {
      isLaneBusy: (conversationId, agentId): boolean =>
        requireEngine().isLaneBusy(conversationId, agentId),
      deliver: (
        conversationId,
        agentId,
        row,
        commitDelivery,
      ): ReturnType<Engine["deliver"]> =>
        requireEngine().deliver(conversationId, agentId, row, commitDelivery),
      stop: async (conversationId): Promise<unknown> => {
        const result = await requireEngine().stop(conversationId);
        return result;
      },
      questions: {
        pending: (): ReturnType<Engine["questions"]["pending"]> =>
          requireEngine().questions.pending(),
      },
    },
    conversations,
    timeline,
    agents,
    projects,
    sessions,
    bindings,
    machineOf,
    sshOnline: (machineId): boolean => ssh.online(machineId),
    branchPrefix: (_repoRoot, generated): string => {
      const stored = settings.get(BRANCH_PREFIX_SETTING);
      return isTaskBranchPrefix(stored) ? `${stored}/${generated}` : generated;
    },
    tasks: {
      get: (taskId): SwarmAdapterTaskRecord | undefined => {
        const found = tasksRef?.board.find(taskId);
        if (found === undefined) {
          return undefined;
        }
        return {
          id: found.id,
          status: found.status,
          executionMode: found.executionMode,
          archivedAt: found.archivedAt ?? null,
          assigneeAgent: found.assigneeAgentId,
          createdBy: found.createdBy,
          projectId: found.projectId,
          ...(found.modelOverride === undefined
            ? {}
            : { modelOverride: found.modelOverride }),
          ...(found.layerMachineId === undefined
            ? {}
            : { layerMachineId: found.layerMachineId }),
          workspaces: found.workspaces,
        };
      },
      setModelOverride: (taskId, model): void => {
        tasksRef?.board.setModelOverride(taskId, model);
      },
      onSwarmReopened: (taskId): void => {
        tasksRef?.handleSwarmReopened(taskId);
      },
      waitingForQuestion: (taskId): boolean =>
        tasksRef?.waitingForQuestion(taskId) === true,
      hasOpenExecutorRun: (taskId): boolean =>
        tasksRef?.hasOpenExecutorRun(taskId) === true,
      isPlan: (taskId): boolean => tasksRef?.board.isPlan(taskId) === true,
      isBugReviewTask: (taskId): boolean =>
        tasksRef?.board.isBugReviewTask(taskId) === true,
      deliverCoordinator: (
        taskId,
        conversationId,
        payload,
        commitDelivery,
      ): boolean =>
        tasksRef?.deliverSwarmCoordinatorMessage(
          taskId,
          conversationId,
          payload,
          commitDelivery,
        ) === true,
    },
    onConversationCreated: (conversationId): void => {
      requireEngine().publishConversation(conversationId);
    },
    onConversationChanged: (conversationIds): void => {
      moved(conversationIds);
    },
  });
  const swarms = new SwarmService({
    dataDir: deps.dataDir,
    adapter: swarmAdapter,
    deliveryStore: store,
    warn: deps.warn,
    onSwarmDone: async (event): Promise<void> => {
      await tasksRef?.handleSwarmDone(event);
    },
    ...clock,
    ...(deps.timer === undefined ? {} : { timer: deps.timer }),
  });
  swarms.load();
  offs.push(() => {
    swarms.dispose();
  });

  const engine = new Engine({
    conversations,
    timeline,
    ...clock,
    pluginSlashNames: () => plugins.slashNames(),
    memoryNote,
    projectWorkspace: (project, machineId) => {
      const targetMachine = machineId ?? project.machineId ?? primary.id;
      const directories = projects
        .directoriesOnMachine(project.id, targetMachine)
        .map((one) => one.path);
      return targetMachine === primary.id
        ? prepareProjectWorkspace(deps.dataDir, project.id, directories)
        : ssh.requireProgram(targetMachine).request("project.workspace", {
            projectId: project.id,
            directories,
          });
    },
    store,
    agents,
    projects,
    sessions,
    attachments,
    artifacts,
    pushArtifactToRemote,
    warn: deps.warn,
    label: labelOf,
    elsewhere: machineNamed,
    changed: moved,
    machines: {
      primaryId: primary.id,
      online: (machineId) =>
        machineId === primary.id ? true : ssh.online(machineId),
      standing: (machineId) =>
        machineId === primary.id
          ? deps.localDaemon
            ? deps.localDaemon.standing()
            : "online"
          : ssh.standing(machineId),
      daemonHosted: (machineId) => sessions.isDaemonHosted(machineId),
    },
    onAsks: (): void => {
      wire.pushNow("inbox");
    },
    onAskAnswered: (conversationId): void => {
      swarms.onNativeAskAnswered(conversationId);
    },
    taskIdOfConversation: (conversationId): string | undefined =>
      conversations.get(conversationId)?.taskId ??
      swarms.taskIdOfConversation(conversationId),
    globalLeader,
    leaderInstructions,
    factsDelta: (who) => {
      if (!isLeadingTurn(who)) {
        return;
      }
      return leaderFactsDelta.for({
        conversationId: who.conversationId,
        upToSeq: who.upToSeq,
      });
    },
    reports: sharedReports,
    swarmLocation: (conversationId): SwarmLocation | undefined =>
      swarms.locationOfConversation(conversationId),
    swarmMemberContext: (
      conversationId,
    ):
      | {
          readonly role: "coordinator" | "worker";
          readonly memberName: string;
          readonly swarmId: string;
          readonly swarmTitle: string;
        }
      | undefined => {
      const hit = swarms.memberByConversation(conversationId);
      return hit === undefined
        ? undefined
        : {
            role: hit.member.role,
            memberName: hit.member.name,
            swarmId: hit.swarmId,
            swarmTitle: hit.swarmTitle,
          };
    },
  });
  engineRef = engine;
  offs.push(
    engine.onLaneSettled((conversationId): void => {
      swarms.onLaneSettled(conversationId);
    }),
  );
  const sessionPluginTools = (context: {
    agentId: string;
    conversationId: SessionConversationId;
    projectId?: string;
    taskId?: string;
  }): { tools: readonly HostTool[]; instructions?: string } => {
    const resolveMemoryScope = (): SessionMemoryScope | undefined =>
      sessionMemoryScope(context);
    const initialScope = resolveMemoryScope();
    const bundle = plugins.sessionToolBundle({
      agentId: context.agentId,
      conversationId: context.conversationId,
      ...(context.projectId === undefined
        ? {}
        : { projectId: context.projectId }),
      ...(context.taskId === undefined ? {} : { taskId: context.taskId }),
      ...(initialScope === undefined
        ? {}
        : { memoryScope: initialScope, resolveMemoryScope }),
    });
    if (bundle.tools.length === 0) {
      return { tools: [] };
    }
    return {
      tools: bundle.tools,
      ...(bundle.instructions.length === 0
        ? {}
        : { instructions: bundle.instructions.join("\n\n") }),
    };
  };
  sessions.useLeaderPolicy(
    (record) => record.taskId === null && isLeadingTurn(record),
  );

  const drafts = new ConversationDrafts();
  const checkIdle = (chat: ConversationRecord): void => {
    engine.requireIdleProjectChat(chat.id);
  };
  const defaultAgent = (): unknown => settings.get("chat.defaultAgent");
  const channels = registerChannels({
    defaultAgent,
    hasAgent: (id) => !!agents.get(id),
    canBindChannel: (chat) =>
      describeConversation(chat, projects.get(chat.projectId)).canBindChannel &&
      !swarms.isSwarmConversation(chat.id),
    createDirect: (id, name) => {
      const home = agents.ensureHome(id);
      const record = conversations.create(
        {
          directoryIds: [projects.requirePrimary(home).id],
          agentIds: [id],
          stewardId: id,
          name,
        },
        { project: home, directories: home.directories, agentOf },
      );
      engine.publishConversation(record.id);
      return record.id;
    },
    store,
    wire,
    engine,
    warn: deps.warn,
    ...clock,
    files: {
      save: (conversationId, file) =>
        attachments.save({ kind: "conversation", id: conversationId }, file),
      read: async (id) => {
        const found = await attachments.read(id);
        if (found === undefined) {
          return;
        }
        return {
          name: found.attachment.name,
          contentType: found.attachment.contentType,
          bytes: await attachmentBytes(found.path),
        };
      },
    },
  });
  offs.push(() => {
    channels.dispose();
  });
  // A chat of one is named after what is said in it first (`conversations/title.ts`): the title
  // is written after the user's row, and the reply it woke is never held up by it.
  const titles = new ChatTitles({
    conversations,
    timeline,
    projects,
    agents,
    sessions,
    settings,
    changed: moved,
    warn: deps.warn,
    ...clock,
    ...(deps.namingTimeoutMs === undefined
      ? {}
      : { tidyTimeoutMs: deps.namingTimeoutMs }),
  });
  sessions.useChatTitles(titles);
  const pricing = deps.pricing ?? new PriceCatalog();
  const tasks = new Tasks({
    bloodTasks: blood.bloodTasks,
    bloodWorkspace: blood.bloodWorkspace,
    bindings,
    swarms,
    conversationDrafts: drafts,
    hostRuntimes: async (machineId) =>
      machineId === primary.id
        ? runtimes.rows()
        : ssh.requireRuntimes(machineId).infos(),
    engine,
    store,
    wire,
    agents,
    attachments,
    artifacts,
    pushArtifactToRemote,
    conversationChanged: (id): void => {
      moved([id]);
    },
    projects,
    machineOf,
    conversations,
    // A draft an agent proposes is a row of the conversation's timeline (`tasks/drafts.ts`), and
    // moves the conversation as any row does: its readers are told as it is written.
    drafts: new TaskDrafts(timeline, (conversationId) => {
      moved([conversationId]);
    }),
    settings,
    sessions,
    runtimeLabel: labelOf,
    primary,
    warn: deps.warn,
    ...(deps.git === undefined ? {} : { git: deps.git }),
    ...(deps.isRepository === undefined
      ? {}
      : { isRepository: deps.isRepository }),
    ...(deps.timer === undefined ? {} : { timer: deps.timer }),
    ...clock,
    ...(deps.taskRuns === undefined ? {} : { runs: deps.taskRuns }),
    ...(deps.browsers === undefined ? {} : { browsers: deps.browsers }),
    ...(deps.leaderReportBatch === undefined
      ? {}
      : { leaderReportBatch: deps.leaderReportBatch }),
    factsDelta: leaderFactsDelta,
    pricing,
    dataDir: deps.dataDir,
    worktreesDir: deps.worktreesDir,
    ssh,
    ...(deps.localDaemon === undefined
      ? {}
      : { localDaemon: deps.localDaemon }),
    // The turn an agent of a conversation is writing, which a proposal it makes hangs its row on.
    turnOf: (agentId, conversationId) =>
      engine.writingIn(conversationId, agentId),
    // What a Leader's tools and turns need of the rest of the host (`ADR-0004`).
    globalLeader,
    sessionTools: sessionPluginTools,
    executionMemorySession,
    chatQuestions: engine.questions,
    // A copy for a free chat. Project reports stay on the task.
    post: (input) => {
      const row = timeline.append({
        conversationId: input.conversationId,
        kind: "message",
        author: "agent",
        agentId: input.agentId,
        text: input.text,
        data: {
          event: "task_result",
          taskId: input.taskId,
          ...(input.sourceMessageId === undefined
            ? {}
            : { sourceMessageId: input.sourceMessageId }),
          ...(input.sourceRevision === undefined
            ? {}
            : { sourceRevision: input.sourceRevision }),
        },
      });
      moved([row.conversationId]);
    },
  });
  tasksRef = tasks;

  offs.push(() => {
    tasks.dispose();
  });
  const { workspaceRuntime, conversationRuntime } = conversationRuntimes({
    agents,
    projects,
    primaryId: primary.id,
    supportsBloodRuntime: (id) =>
      deps.localDaemon?.supportsBloodRuntime(id) === true,
    runtimes,
    ssh,
    tasks,
    swarmLocation: (conversationId) =>
      swarms.locationOfConversation(conversationId),
  });
  const views = new Views({
    conversations,
    timeline,
    abilities: (conversation) => engine.abilities(conversation),
    workspaceTasks: (ids) => workspaceTaskLabels(store, ids),
    pendingMemberStatus: (conversation, agentId) =>
      tasks.pendingMemberStatus(conversation, agentId),
    queuedEditLease: (messageId) => engine.editLockOf(messageId),
  });
  const schedules = new HostSchedules({
    store,
    wire,
    projects,
    agents,
    bindings,
    engine,
    sessions,
    ...(deps.localDaemon === undefined
      ? {}
      : { localDaemon: deps.localDaemon }),
    inbox: tasks.inbox,
    ssh,
    primaryMachineId: primary.id,
    dataDir: deps.dataDir,
    runtimeProfiles,
    runtimeOf: (runtimeId) => runtimes.seats.get(runtimeId)?.runtime,
    now: deps.now,
    timer: deps.timer,
    warn: deps.warn,
  });

  let releaseSchedules = (): void => {
    schedules.stop();
  };
  offs.push(() => {
    releaseSchedules();
  });
  const prompts = new PromptShortcuts({
    store,
    wire,
    now: deps.now,
  });

  const collaboration = new AgentCollaboration({
    store,
    now: deps.now ?? Date.now,
    agents,
    projects,
    engine,
    warn: deps.warn,
    changed: (): void => {
      wire.push("collaboration");
    },
  });
  const usage = new UsageLedger(store, {
    pricing,
    now: deps.now,
    onPricingChange: () => {
      tasks.notifyAllUsage();
      sessions.pushAllUsage();
      for (const conversation of conversations.list()) {
        wire.push(`conversations.${conversation.id}`);
      }
    },
  });
  const subscription = new SubscriptionUsage(
    subscriptionRoute({
      primaryId: primary.id,
      settings,
      runtimeProfiles,
      runtimes,
      ssh,
    }),
    clock,
  );
  offs.push(
    sessions.connectProduct({
      conversationTools: (agentId, conversationId, scope) =>
        tasks.serveConversationTools(agentId, conversationId, scope),
      browserTools: (agentId, conversationId, scope) =>
        tasks.serveBrowserTools(agentId, conversationId, scope),
      onUsage: (record) => {
        wire.push("usage");
        const chat = spokeIn(record);
        if (chat !== null) {
          wire.push(`conversations.${chat}`);
        }
        if (record.taskId !== null) {
          tasks.notifyUsage(record.taskId);
        }
      },
    }),
  );

  const agentViews = () => {
    const statuses = agents.statuses();
    const selected = defaultAgent();
    return agents.list().map((agent) => ({
      ...agents.view(agent, statuses.get(agent.id) ?? "idle"),
      ...(bindings.has(agent.id) ? { runtimeOnly: true } : {}),
      ...(agent.id === selected ? { isDefault: true } : {}),
    }));
  };
  /* ---------------------------------------------------------------- targets */

  const { manage } = registerProductTargets({
    offs,
    primary,
    runtimeProfiles,
    sessions,
    subscription,
    wire,
    ssh,
    runtimes,
    store,
    deps,
    usage,
    agentViews,
    agents,
    schedules,
    bindings,
    globalLeader,
    defaultAgent,
    settings,
    memory,
    projects,
    engine,
    views,
    leaderInstructions,
    collaboration,
    tasks,
  });
  const { showConversation, hideConversation, shown, draftSummary } =
    registerConversationTargets({
      views,
      wire,
      drafts,
      conversations: engine.conversations,
      usage,
      offs,
      settings,
      deps,
      pushChats,
      sessions,
      onRemovedConversations: (ids) => {
        tasks.inbox.archiveForConversations(ids);
      },
    });
  const { membersOn } = registerAgentOps({
    agents,
    primary,
    projects,
    ssh,
    offs,
    wire,
    machineOf,
    listsMoved,
    bindings,
    settings,
    globalLeader,
    engine,
    sessions,
    deps,
    defaultAgent,
    memory,
    schedules,
    runtimes,
    manage,
  });
  registerProjectOps({
    primary,
    listsMoved,
    store,
    wire,
    projects,
    offs,
    places,
    ssh,
    machineOf,
    settings,
    memory,
    schedules,
    deps,
    sessions,
    agents,
  });
  const { draftFreeChat } = registerConversationWire({
    drafts,
    engine,
    projects,
    views,
    agents,
    agentOf,
    settings,
    primary,
    defaultAgent,
    artifacts,
    tasks,
    offs,
    wire,
    store,
    registerMemory,
    pushChats,
    titles,
    moved,
    globalLeader,
    checkIdle,
    deps,
    conversationRuntime,
    workspaceRuntime,
    sessions,
    attachments,
    membersOn,
    showConversation,
    hideConversation,
    draftSummary,
    swarms,
  });
  offs.push(registerSwarmWire(wire, swarms));
  registerSessionWire({
    sessions,
    engine,
    agents,
    projects,
    globalLeader,
    primary,
    ssh,
    offs,
    wire,
    runtimeProfiles,
    deps,
    tasks,
    agentOf,
    drafts,
    membersOn,
    showConversation,
    hideConversation,
  });
  const layer = registerLayerOps({
    wire,
    primary,
    ssh,
    agents,
    projects,
    settings,
    store,
    engine,
    worktreesDir: deps.worktreesDir,
    dataDir: deps.dataDir,
    defaultAgent,
    draftFreeChat,
    globalLeaderAgent: () => globalLeader()?.agentId ?? null,
    notifyChanged: (conversationId) => {
      moved([conversationId]);
    },
    updateSlots: (machineId, slots) => {
      tasks.updateLayerSlots(machineId, slots);
    },
    warn: deps.warn,
  });
  offs.push(...layer.offs);
  offs.push(
    engine.connectProduct({
      tasks,
      overview: (who) =>
        isLeadingTurn(who) ? tasks.overview() || undefined : undefined,
      onCreated(conversationId) {
        showConversation(conversationId);
        listsMoved();
      },
      onWorking: (reply, conversation) => {
        channels.working(reply, conversation);
      },
      onReply(reply, conversation) {
        channels.deliver(reply, conversation);
        void layer.onReply(conversation.id);
      },
      onEnd: (reply) => {
        channels.done(reply);
      },
      onUserMessage(conversationId, messageId) {
        swarms.onUserChatMessage(conversationId);
        memory.enqueue(messageId);
        void titles.afterUserMessage(conversationId, messageId);
        plugins.emitDomainEvent({
          kind: "conversation:message",
          conversationId,
          messageId,
          at: deps.now?.() ?? Date.now(),
        });
      },
    }),
  );

  registerRustAccelerationOps({ offs, deps, wire });
  const readOnlyWs = tasks.readOnlyWorkspace();
  plugins.attachServices({
    wire,
    workspace: createPluginWorkspaceService({
      conversations,
      listTasks: () => tasks.board.list({ usage: false }),
      getTask: (taskId) => tasks.board.detail(taskId),
      listWorkspaces: () => tasks.workspacesSnapshot(),
      status: readOnlyWs.status,
      diff: readOnlyWs.diff,
      diffBatch: readOnlyWs.diffBatch,
      pullRequestDiff: readOnlyWs.pullRequestDiff,
      file: readOnlyWs.file,
    }),
    reviewSession: createPluginReviewSessionService({
      agents,
      projects,
      sessions,
      primaryMachineId: primary.id,
      isMachineOnline: (machineId) =>
        machineId === primary.id ? true : ssh.online(machineId),
    }),
  });

  offs.push(places.register());
  tasks.register({
    schedules,
    showChat: (id) => {
      showConversation(id);
      return (): void => {
        hideConversation(id);
      };
    },
    collaboration: collaboration.tools({
      agents,
      projects,
      machineName: (machineId) =>
        machineId == null || machineId === primary.id
          ? primary.name
          : (machineNamed(machineId) ?? machineId),
      board: tasks.board,
      turnOf: (agentId, conversationId) =>
        engine.writingIn(conversationId, agentId),
      busy: {
        anywhere: (projectId, agentId) =>
          engine.busyAnywhere(projectId, agentId),
        in: (conversationId, agentId) => engine.busyIn(conversationId, agentId),
      },
      runsIn: (agentId, projectId) => {
        const agent = agents.get(agentId);
        const project = projects.get(projectId);
        if (agent === undefined || project === undefined) {
          return false;
        }
        const machineId = agent.machineId ?? primary.id;
        return project.mode === "git"
          ? projects.checkoutsOnMachine(project.id, machineId).length > 0
          : machineId === project.machineId;
      },
      globalLeader,
    }),
  });
  releaseSsh = ssh.register();
  releaseSchedules = schedules.register();
  offs.push(prompts.register());
  offs.push(
    registerPluginsWire({
      wire,
      plugins,
      settings,
      defaultEnabled: BUILTIN_PLUGIN_DEFAULTS,
      warn: deps.warn,
    }),
  );
  offs.push(
    registerArtifactsWire({
      wire,
      store,
      artifacts,
      conversations,
      timeline,
      projects,
      workspaceWhere: (owner, directoryId) =>
        tasks.workspaceWhere(owner, directoryId),
      recordTaskArtifact: (taskId, actor, entry) => {
        tasks.board.recordArtifact(taskId, actor, entry);
      },
      conversationChanged: (id) => {
        moved([id]);
      },
      taskChanged: (taskId) => {
        wire.pushNow(`tasks.${taskId}`);
        wire.push("tasks");
      },
      ...clock,
    }),
  );
  // The board publishes every edit. Plugins also need to distinguish status transitions.
  const lastTaskStatuses = new Map<string, string>();
  for (const t of tasks.board.list({ usage: false })) {
    lastTaskStatuses.set(t.id, t.status);
  }
  offs.push(
    tasks.board.onChange(({ taskId, kind }) => {
      const now = deps.now?.() ?? Date.now();
      plugins.emitDomainEvent({
        kind: "task:updated",
        taskId,
        change: kind,
        at: now,
      });
      if (kind === "removed") {
        lastTaskStatuses.delete(taskId);
      } else {
        const current = tasks.board.find(taskId);
        if (current) {
          const prevStatus = lastTaskStatuses.get(taskId);
          if (prevStatus !== current.status) {
            lastTaskStatuses.set(taskId, current.status);
            plugins.emitDomainEvent({
              kind: "task:status_changed",
              taskId,
              status: current.status,
              at: now,
            });
          }
        }
      }
      // Paced, not at once: every move on the board is read over the whole task table for the
      // projects, and a burst of them is one change to a page.
      wire.push("projects");
      wire.pushNow("agents");
      if (kind === "removed") {
        // Hard-deleting a task cascades its task-workspace free chats in SQLite; unpublish any
        // targets whose conversation row vanished and refresh conversation lists.
        for (const id of [...shown.keys()]) {
          if (!drafts.has(id) && conversations.get(id) === undefined) {
            hideConversation(id);
          }
        }
        pushChats();
      } else {
        const boundChats = [
          ...conversations.workspaceSessions(taskId).map((c) => c.id),
          ...drafts.forTask(taskId).map((d) => d.chat.id),
        ];
        if (boundChats.length > 0) {
          pushChats();
          for (const chatId of boundChats) {
            wire.pushNow(`conversations.${chatId}`);
          }
        }
      }
    }),
  );
  // Backfill the repository flag once for projects created before probing was available.
  const probeProjects = async (): Promise<void> => {
    try {
      if ((await projects.probeExisting()) > 0) {
        wire.pushNow("projects");
      }
    } catch (error) {
      deps.warn(`[projects] git could not be asked: ${messageOf(error)}`);
    }
  };
  void probeProjects();

  return {
    engine,
    attachments,
    artifacts,
    views,
    places,
    sessions,
    tasks,
    swarms,
    schedules,
    prompts,
    usage,
    recover(): void {
      engine.recover();
      collaboration.recover();
      schedules.recover();
      sessions.recoverNativeChildren();
      tasks.reconcileSwarms();
      swarms.recover();
    },
    interruptible: () =>
      interruptibleWork({
        primaryId: primary.id,
        agents,
        conversations,
        timeline,
        tasks,
        sessions,
        schedules,
      }),
    channels,
    memory,
    plugins,
    memoryLog,
    dispose,
  };
}

/*
 * The lists (`agents`, `machines`, `projects`, `conversations`, and the task board as `tasks`)
 * are sent to a client with its `hello`, and every conversation, session and task is a target of
 * its own. A module registers what its target can be asked to do and what it shows, and says when
 * its state moved; which sections really changed, and when they go out, is the pipe's (`pipe/`).
 *
 * The vocabulary is the clients' (`@yuki/client-contracts`): every action here is one the client
 * already calls. What this host does not have, it does not register, and the client leaves the
 * place for it empty: plugins, routines, Captain, providers, and an agent loop of this host's
 * own. The task board is here (`tasks/`): read and moved by hand, and its tasks are run
 * (`tasks/runner.ts`) in sessions of their own, which this file opens the host's tools for.
 *
 * Projects are added from a page too (`projects.add`, `projects.createFresh`), as orca adds
 * repositories (`git.ts`, `projects.ts`), on this machine or on an SSH host (`ssh/hosts.ts`,
 * whose own target `sshHosts` is registered here); and the repositories inside a folder are
 * looked for, to add several at once (`projects.scanNested`, `nested.ts`).
 */
import { type HostTool } from "@botiverse/oar/mcp";
import {
  type GlobalLeaderView,
  type MachineView,
  isSubscriptionSource,
  type UpgradeBusy,
} from "@yuki/client-contracts";
import { PromptShortcuts } from "./prompts";
import { HostSchedules } from "./schedules";
import { registerLayerOps } from "./layerfs-ops";
import { prepareProjectWorkspace } from "@yuki/reposcan";
import { basename, dirname, join } from "node:path";
import { Agents, type AgentSnapshot } from "./agents";
import { Artifacts } from "./artifacts";
import { registerArtifactsWire } from "./artifacts/wire";
import { attachmentBytes, Attachments } from "./attachments";
import { type Engine, Engine as EngineClass } from "./conversations/engine";
import { AgentCollaboration } from "./collab";
import { type ConversationRecord } from "./conversations/store";
import { ChatTitles } from "./conversations/title";
import { Views } from "./conversations/views";
import { machineAt, type MachineDeps, type MachineOf } from "./machine-work";
import { type MachineRecord } from "./machines";
import { Places } from "./places";
import {
  agentOtherMachine,
  machineCheckoutMissing,
  type Projects,
} from "./projects";
import { type RustAccelerationService } from "./rust-acceleration";
import { RuntimeProfiles } from "./runtime-profiles";
import {
  accountUsageOf,
  magpieCards,
  RUNTIME_UNNAMED,
  type Offering,
} from "@yuki/runtimes";
import { Sessions, spokeIn } from "./sessions";
import { machineInSentence } from "./sessions/failure";
import { describeConversation } from "./conversations/scope";
import { ConversationDrafts } from "./conversations/drafts";
import { RuntimeBindings } from "./runtime-bindings";
import { Settings } from "./settings";
import { type LeaderMemory } from "./memory";
import {
  BUILTIN_PLUGIN_DEFAULTS,
  HostPluginManager,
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
import { messageOf, type Store } from "./store";
import { Tasks } from "./tasks";
import { type TaskBrowsersDeps } from "./tasks/browser";
import { type LeaderReportBatchConfig } from "./tasks/leader-report-batcher";
import { TaskDrafts } from "./tasks/drafts";
import { leaderRole, projectsLedBy } from "./tasks/standing";
import { SharedReports } from "./tasks/shared-reports";
import { LeaderFactsDelta } from "./tasks/leader-facts-delta";
import { registerChannels } from "./channels";
import { UsageLedger } from "./usage";
import { PriceCatalog } from "./usage/pricing";
import { SourceFailure, SubscriptionUsage } from "./subscription";
import { Refusal } from "./wire";
import { type Wire } from "./pipe/wire-service";
import { registerProductTargets } from "./product-targets";
import { registerAgentOps, type AgentPlacementsHook } from "./agent-ops";
import { registerProjectOps } from "./project-ops";
import { registerConversationTargets } from "./conversations/targets";
import { registerConversationWire } from "./conversations/wire";
import { registerSessionWire } from "./sessions/wire";
import { registerRustAccelerationOps } from "./rust-acceleration-ops";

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
  dispose(): void;
}

export function registerProduct(deps: ProductDeps): Product {
  // Register each release as soon as its owner exists. On failure no Product escapes to
  // startHost, so this boundary must unwind its own partial construction.
  const offs: (() => void)[] = [];
  const dispose = () => {
    for (const off of offs.splice(0).reverse()) {
      try {
        off();
      } catch (error) {
        deps.warn(`[product] cleanup failed: ${messageOf(error)}`);
      }
    }
  };
  try {
    return assembleProduct(deps, offs, dispose);
  } catch (error) {
    dispose();
    throw error;
  }
}

/** Construct services, connect collaborators, then publish operations. Recovery runs separately. */
function assembleProduct(
  deps: ProductDeps,
  offs: (() => void)[],
  dispose: () => void,
): Product {
  let releaseSsh = () => deps.ssh.dispose();
  offs.push(() => releaseSsh());
  const { store, wire, agents, projects, sessions, runtimes, primary, ssh } =
    deps;
  function workspaceRuntime(agentId: string, projectId: string) {
    const agent = agents.get(agentId);
    if (!agent) throw new Refusal("unknown_agent", "Unknown agent");
    const project = projects.require(projectId);
    const machineId = agent.machineId ?? primary.id;
    let cwd: string;
    if (project.mode === "git") {
      const dirs = projects.directoriesOnMachine(project.id, machineId);
      if (dirs.length === 0) {
        throw machineCheckoutMissing(
          project,
          machineId,
          project.repos.map((one) => one.id),
        );
      }
      cwd = dirs[0]!.path;
    } else {
      if (project.machineId !== machineId)
        throw agentOtherMachine(agent, project.machineId);
      cwd = projects.requirePrimary(project).path;
    }
    const runtime =
      machineId === primary.id
        ? runtimes.seats.get(agent.runtime)?.runtime
        : ssh.requireRuntimes(machineId).get(agent.runtime);
    if (!runtime) throw new Refusal("unknown_runtime", "Unknown runtime");
    return { runtime, cwd, machineId };
  }
  async function conversationRuntime(
    agentId: string,
    conversation: ConversationRecord,
  ) {
    const policy = describeConversation(
      conversation,
      projects.get(conversation.projectId),
    );
    if (policy.workspace.kind !== "task_workspace")
      return workspaceRuntime(agentId, conversation.projectId);
    const agent = agents.get(agentId);
    if (!agent) throw new Refusal("unknown_agent", "Unknown agent");
    const resolved = await tasks.workspaceLocation(
      policy.workspace.taskId,
      policy.workspace.directoryId,
      agent,
    );
    const runtime =
      resolved.machineId === primary.id
        ? runtimes.seats.get(agent.runtime)?.runtime
        : ssh.requireRuntimes(resolved.machineId).get(agent.runtime);
    if (!runtime) throw new Refusal("unknown_runtime", "Unknown runtime");
    return { runtime, cwd: resolved.cwd, machineId: resolved.machineId };
  }
  const agentOf = (agentId: string): AgentSnapshot | undefined =>
    agents.get(agentId);

  /**
   * A conversation's lists or timelines moved because someone just did something (a message, a
   * stop, a reply that began or ended): the frames go now. What a runtime streams is not this:
   * a session's own state is paced (`sessions`), token by token.
   */
  const pushChats = () => {
    wire.pushNow("conversations");
    wire.pushNow("archivedConversations");
  };
  const moved = (conversationIds: readonly string[]): void => {
    pushChats();
    wire.pushNow("agents");
    for (const id of conversationIds) wire.pushNow(`conversations.${id}`);
  };
  const listsMoved = (): void => {
    wire.pushNow("agents");
    wire.pushNow("projects");
    pushChats();
  };

  /**
   * What a runtime is called in a sentence ("Claude Code"): by what the machine it runs on says
   * of it when that is an SSH host, whose list is the one that matters there, and else by this
   * machine's registry; without a name, not by an id a reader would not know (`runtimes.ts`).
   */
  const labelOf = (id: string, machineId?: string | null): string =>
    machineId != null && ssh.byMachine(machineId) !== undefined
      ? ssh.runtimes(machineId).label(id)
      : (runtimes.seats.get(id)?.label ?? RUNTIME_UNNAMED);
  /**
   * The machine an agent runs on, as a sentence names it when it is not this one: the SSH host's
   * own name, or "that machine" when the name would not read in a sentence (a page shows a
   * sentence only when it reads as one: `test/sentence.ts`). Null for this machine.
   */
  const machineNamed = (machineId?: string | null): string | null => {
    const record = machineId == null ? undefined : ssh.byMachine(machineId);
    if (record === undefined) return null;
    return machineInSentence(record.label);
  };
  const attachments = new Attachments(store, {
    dir: join(deps.dataDir, "attachments"),
    // A file for an agent on an SSH machine is pushed there, under the remote program's root.
    // One that cannot be put there is named with why (`Attachments.tell`); this never throws.
    send: async (machineId, path, bytes) => {
      try {
        const link = ssh.linkOf(machineId);
        if (link === undefined) return undefined;
        const remote = `"$HOME"/.yuki-remote/uploads/${shellQuote(basename(dirname(path)))}/${shellQuote(basename(path))}`;
        return await link.putFile(remote, bytes);
      } catch {
        return undefined;
      }
    },
  });
  const artifacts = new Artifacts(store, {
    dir: join(deps.dataDir, "artifacts"),
    ...(deps.now === undefined ? {} : { now: deps.now }),
  });
  const pushArtifactToRemote = async (
    machineId: string,
    cacheFilename: string,
    bytes: Buffer,
  ): Promise<string | undefined> => {
    try {
      const link = ssh.linkOf(machineId);
      if (link === undefined) return undefined;
      const remote = `"$HOME"/.yuki-remote/artifacts-cache/${shellQuote(cacheFilename)}`;
      return await link.putFile(remote, bytes);
    } catch {
      return undefined;
    }
  };
  let deliver:
    | ((
        reply: import("./conversations/store").MessageRecord,
        conversation: import("./conversations/store").ConversationRecord,
      ) => void)
    | undefined;
  let onUserMessage:
    | ((conversationId: string, messageId: string) => void)
    | undefined;
  let working: typeof deliver;
  let ended:
    | ((reply: import("./conversations/store").MessageRecord) => void)
    | undefined;
  const engine: Engine = new EngineClass({
    ...(deps.now === undefined ? {} : { now: deps.now }),
    pluginSlashNames: () => plugins.slashNames(),
    memoryNote: (chat, agent, message, options) =>
      memoryNote(chat, agent, message, options),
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
    scheduleFor: (conversation) => tasks.scheduleFor(conversation),
    workspaceLocation: (taskId, directoryId, agent) =>
      tasks.workspaceLocation(taskId, directoryId, agent),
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
    onReply: (reply, conversation) => deliver?.(reply, conversation),
    onWorking: (reply, conversation) => working?.(reply, conversation),
    onEnd: (reply) => ended?.(reply),
    onAsks: () => wire.pushNow("inbox"),
    onUserMessage: (conversationId, messageId) =>
      onUserMessage?.(conversationId, messageId),
    // A conversation made with its first message is a target of its own from then on.
    onCreated: (conversationId) => {
      showConversation(conversationId);
      listsMoved();
    },
    // A host that starts again takes up the requests between agents it finds open.
    onRecover: () => collaboration.recover(),
    // A Leader's turn opens with where the tasks it sees stand (`ADR-0004`): counts only, said
    globalLeader: () => globalLeader(),
    leaderInstructions: () => leaderInstructions(),
    // by the role the agent has in this turn (`tasks/standing.ts`).
    overview: (who) => {
      if (!isLeadingTurn(who)) return undefined;
      // Only the global Leader has projects to manage, and it sees every one of them, one
      // project on the host or twenty.
      return tasks.overview() || undefined;
    },
    factsDelta: (who) => {
      if (!isLeadingTurn(who)) return undefined;
      return leaderFactsDelta.for({
        conversationId: who.conversationId,
        upToSeq: who.upToSeq,
      });
    },
    // The task reports a project shares with its agents (`tasks/shared-reports.ts`), made below.
    reports: {
      for: (project, agentId, chat) =>
        sharedReports.for(project, agentId, chat),
      told: (projectId, agentId, seen) =>
        sharedReports.told(projectId, agentId, seen),
    },
  });
  // The default is host-owned and only consulted for new bindings.
  const settings = new Settings(store);
  const leaderInstructions = () => {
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
      ...(deps.now === undefined ? {} : { now: deps.now }),
    });
  const bindings = new RuntimeBindings(
    agents,
    settings,
    (id) => machineOf(id),
    listsMoved,
    (profileId) => runtimeProfiles.get(profileId)?.label,
  );
  /**
   * What a project shares with its agents of each other's task reports (`ADR-0004`): told to a
   * turn in front of its words, by how far that agent got in the project's reports. News only
   * from when the project's switch was last turned on.
   */
  // Said to be what it is: its callbacks read the engine, whose type would otherwise wait on it.
  const sharedReports: SharedReports = new SharedReports({
    store,
    ...(deps.now === undefined ? {} : { now: deps.now }),
    shownIn: (conversationId, agentId) =>
      engine.conversations.participant(conversationId, agentId)?.lastSeq,
    since: (projectId) => {
      const at = settings.get(`reports.since.${projectId}`);
      return typeof at === "number" ? at : undefined;
    },
    nameOf: (agentId) => agents.get(agentId)?.name ?? "a deleted agent",
  });
  const leaderFactsDelta = new LeaderFactsDelta({
    store,
    ...(deps.now === undefined ? {} : { now: deps.now }),
  });
  /** A live unbound (`agent_home`) free chat with an ordinary agent. */
  const leaderEntry = (
    chat: ConversationRecord | undefined,
  ): GlobalLeaderView | null => {
    if (chat === undefined) return null;
    const policy = describeConversation(chat, projects.get(chat.projectId));
    if (
      !policy.canBeGlobalLeader ||
      chat.stewardId === null ||
      agents.get(chat.stewardId)?.systemRole !== null
    )
      return null;
    return { conversationId: chat.id, agentId: chat.stewardId };
  };
  const globalLeader = (): GlobalLeaderView | null => {
    const id = settings.get("leader.globalChat");
    return typeof id === "string"
      ? leaderEntry(engine.conversations.get(id))
      : null;
  };
  const isLeadingTurn = (who: {
    agentId: string;
    conversationId: string | null;
    projectId: string | null;
  }): boolean =>
    projectsLedBy(
      {
        agentId: who.agentId,
        project:
          who.projectId === null ? undefined : projects.get(who.projectId),
        conversationId: who.conversationId,
      },
      globalLeader(),
      projects.list(),
    ) !== undefined;

  const plugins = new HostPluginManager({
    dataDir: deps.dataDir,
    warn: deps.warn,
    wire,
  });
  offs.push(() => {
    void plugins
      .stop()
      .catch((error) => deps.warn(`[plugins] ${messageOf(error)}`));
  });
  registerBuiltinPlugins(plugins);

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
    engine,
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
  const sessionPluginTools = (context: {
    agentId: string;
    conversationId: SessionConversationId;
    projectId?: string;
    taskId?: string;
  }): { tools: readonly HostTool[]; instructions?: string } => {
    const resolveMemoryScope = () => sessionMemoryScope(context);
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
    if (bundle.tools.length === 0) return { tools: [] };
    return {
      tools: bundle.tools,
      ...(bundle.instructions.length === 0
        ? {}
        : { instructions: bundle.instructions.join("\n\n") }),
    };
  };
  sessions.useLeaderPolicy((record) => {
    if (record.taskId !== null) return false;
    const chat = record.conversationId
      ? engine.conversations.get(record.conversationId)
      : undefined;
    if (chat !== undefined) {
      const policy = describeConversation(chat, projects.get(chat.projectId));
      if (!policy.canBeGlobalLeader) return false;
    }
    const projectId = record.projectId ?? chat?.projectId;
    return (
      leaderRole(
        {
          agentId: record.agentId,
          conversationId: record.conversationId,
          project: projectId ? projects.get(projectId) : undefined,
        },
        globalLeader(),
      ) !== undefined
    );
  });

  const drafts = new ConversationDrafts();
  const checkIdle = (chat: ConversationRecord) =>
    engine.requireIdleProjectChat(chat.id);
  const defaultAgent = () => settings.get("chat.defaultAgent");
  const channels = registerChannels({
    defaultAgent,
    hasAgent: (id) => !!agents.get(id),
    canBindChannel: (chat) =>
      describeConversation(chat, projects.get(chat.projectId)).canBindChannel,
    createDirect: (id, name) => {
      const home = agents.ensureHome(id);
      const record = engine.conversations.create(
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
    ...(deps.now === undefined ? {} : { now: deps.now }),
    files: {
      save: (conversationId, file) =>
        attachments.save({ kind: "conversation", id: conversationId }, file),
      read: async (id) => {
        const found = await attachments.read(id);
        if (found === undefined) return undefined;
        return {
          name: found.attachment.name,
          contentType: found.attachment.contentType,
          bytes: await attachmentBytes(found.path),
        };
      },
    },
  });
  offs.push(() => channels.dispose());
  let onLayerReply: ((conversationId: string) => void) | undefined;
  deliver = (reply, conversation) => {
    channels.deliver(reply, conversation);
    onLayerReply?.(conversation.id);
  };
  working = (reply, conversation) => channels.working(reply, conversation);
  ended = (reply) => channels.done(reply);
  const workspaceTaskMeta = (taskId: string) => {
    const row = store.get<{
      number: number;
      title: string;
      archived_at: number | null;
    }>("SELECT number, title, archived_at FROM task WHERE id = ?", taskId);
    if (row === undefined) return undefined;
    return {
      number: Number(row.number),
      title: row.title,
      archived: row.archived_at !== null,
    };
  };
  const workspaceTaskMetas = (taskIds: readonly string[]) => {
    const out = new Map<
      string,
      { number: number; title: string; archived: boolean }
    >();
    if (taskIds.length === 0) return out;
    const rows = store.all<{
      id: string;
      number: number;
      title: string;
      archived_at: number | null;
    }>(
      "SELECT id, number, title, archived_at FROM task WHERE id IN (SELECT value FROM json_each(?))",
      JSON.stringify(taskIds),
    );
    for (const row of rows) {
      out.set(row.id, {
        number: Number(row.number),
        title: row.title,
        archived: row.archived_at !== null,
      });
    }
    return out;
  };
  const views = new Views({
    conversations: engine.conversations,
    timeline: engine.timeline,
    projects,
    abilities: (conversation) => engine.abilities(conversation),
    workspaceTask: workspaceTaskMeta,
    workspaceTasks: workspaceTaskMetas,
    pendingMemberStatus: (conversation, agentId) =>
      tasks.pendingMemberStatus(conversation, agentId),
    queuedEditLease: (messageId) => engine.editLockOf(messageId),
  });
  // A chat of one is named after what is said in it first (`conversations/title.ts`): the title
  // is written after the user's row, and the reply it woke is never held up by it.
  const titles = new ChatTitles({
    conversations: engine.conversations,
    timeline: engine.timeline,
    projects,
    agents,
    sessions,
    settings,
    changed: moved,
    warn: deps.warn,
    ...(deps.now === undefined ? {} : { now: deps.now }),
    ...(deps.namingTimeoutMs === undefined
      ? {}
      : { tidyTimeoutMs: deps.namingTimeoutMs }),
  });
  sessions.useChatTitles(titles);
  onUserMessage = (conversationId, messageId) => {
    memory.enqueue(messageId);
    void titles.afterUserMessage(conversationId, messageId);
    plugins.emitDomainEvent({
      kind: "conversation:message",
      conversationId,
      messageId,
      at: deps.now?.() ?? Date.now(),
    });
  };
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

  const pricing = deps.pricing ?? new PriceCatalog();
  const tasks: Tasks = new Tasks({
    bindings,
    conversationDrafts: drafts,
    hostRuntimes: async (machineId) =>
      machineId === primary.id
        ? await runtimes.rows()
        : await ssh.requireRuntimes(machineId).infos(),
    engine,
    showChat: (id) => {
      showConversation(id);
      return () => hideConversation(id);
    },
    store,
    wire,
    agents,
    attachments,
    artifacts,
    schedules: () => schedules,
    pushArtifactToRemote,
    conversationChanged: (id) => moved([id]),
    projects,
    machineOf,
    conversations: engine.conversations,
    // A draft an agent proposes is a row of the conversation's timeline (`tasks/drafts.ts`), and
    // moves the conversation as any row does: its readers are told as it is written.
    drafts: new TaskDrafts(engine.timeline, (conversationId) =>
      moved([conversationId]),
    ),
    settings: new Settings(store),
    sessions,
    runtimeLabel: labelOf,
    primary,
    warn: deps.warn,
    ...(deps.git === undefined ? {} : { git: deps.git }),
    ...(deps.isRepository === undefined
      ? {}
      : { isRepository: deps.isRepository }),
    ...(deps.timer === undefined ? {} : { timer: deps.timer }),
    ...(deps.now === undefined ? {} : { now: deps.now }),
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
    occupied: () => engine.occupancies(),
    sessionTools: sessionPluginTools,
    executionMemorySession,
    // Agents asking other agents (`collab/`): made after the board, since its tools read it.
    collaboration: (who) =>
      collaboration.tools({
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
          in: (conversationId, agentId) =>
            engine.busyIn(conversationId, agentId),
        },
        runsIn: (agentId, projectId) => {
          const agent = agents.get(agentId);
          const project = projects.get(projectId);
          if (agent === undefined || project === undefined) return false;
          const machineId = agent.machineId ?? primary.id;
          return project.mode === "git"
            ? projects.checkoutsOnMachine(project.id, machineId).length > 0
            : machineId === project.machineId;
        },
        globalLeader,
      })(who),
    chatQuestions: () => engine.pendingAsks(),
    answerChat: (id, response) => engine.answerListed(id, response),
    // A copy for a free chat. Project reports stay on the task.
    post: (input) => {
      const row = engine.timeline.append({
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

  offs.push(() => tasks.dispose());
  const schedules = new HostSchedules({
    store,
    wire,
    projects,
    agents,
    bindings,
    engine,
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

  let releaseSchedules = () => schedules.stop();
  offs.push(() => releaseSchedules());
  const prompts = new PromptShortcuts({
    store,
    wire,
    now: deps.now,
  });

  /**
   * Agents asking other agents (`collab/`). A request is a row of the host's before any turn is
   * started, and the answer a row before the one who asked is woken; the tools are in
   * `collab/tools.ts`, and who may ask whom is said there.
   */
  const collaboration = new AgentCollaboration({
    store,
    now: deps.now ?? Date.now,
    agents,
    projects,
    engine,
    warn: deps.warn,
    changed: () => wire.push("collaboration"),
  });
  const usage = new UsageLedger(store, {
    pricing,
    now: deps.now,
    onPricingChange: () => {
      tasks.notifyAllUsage();
      sessions.pushAllUsage();
      for (const conversation of engine.conversations.list()) {
        wire.push(`conversations.${conversation.id}`);
      }
    },
  });
  // Plan allowances, read where each source's sign-in is: this machine's own clients here, and a
  // machine that runs the remote program's there (`runtime.accountUsage` over the connection).
  const subscription = new SubscriptionUsage(
    {
      machines: () => [primary.id, ...ssh.machineViews().map((one) => one.id)],
      profiles: (machineId) =>
        runtimeProfiles.list({ machineId }).flatMap((profile) =>
          isSubscriptionSource(profile.runtime)
            ? [
                {
                  id: profile.id,
                  source: profile.runtime,
                  label: profile.label,
                },
              ]
            : [],
        ),
      magpie: {
        enabled: (id) => settings.get(`subscription.magpie.${id}`) === true,
        set: (id, on) => settings.set(`subscription.magpie.${id}`, on),
        read: async (id, enabled) =>
          id === primary.id
            ? magpieCards(enabled)
            : ssh
                .requireRuntimes(id)
                .rpc("runtime.magpieCards", { enabled }, 3000),
      },
      read: async (machineId, source, timeoutMs, profileId) => {
        const profile =
          profileId === undefined
            ? undefined
            : runtimeProfiles.requireFor(profileId, machineId, source);
        if (machineId !== primary.id) {
          try {
            const remote = ssh.requireRuntimes(machineId);
            if (!remote.get(source)) return { kind: "no_reader" };
            if (
              profile !== undefined &&
              !remote.hasCapability("runtime.profilePrepare")
            ) {
              return {
                kind: "snapshot",
                snapshot: {
                  kind: "unsupported",
                  reason: "capability_unavailable",
                },
              };
            }
            return await remote.rpc(
              "runtime.accountUsage",
              {
                runtimeId: source,
                timeoutMs,
                ...(profile === undefined
                  ? {}
                  : {
                      profile: {
                        id: profile.id,
                        sharedHostAssets: profile.sharedHostAssets,
                      },
                    }),
              },
              timeoutMs + 5_000,
            );
          } catch {
            // Not linked, its program not running, or the answer never came: nothing of another
            // machine's stands in for it, and nothing of it is used for this one.
            throw new SourceFailure("machine_offline");
          }
        }
        const runtime = runtimes.seats.get(source)?.runtime;
        if (runtime === undefined) return { kind: "no_reader" };
        if (profile !== undefined) {
          const prepared = await runtimeProfiles.prepareLocal(profile, {
            syncSharedAssets: false,
            scrubProcessInjection: true,
          });
          return await accountUsageOf(runtime, {
            timeoutMs,
            env: prepared.env,
            isolatedProfile: true,
          });
        }
        return await accountUsageOf(runtime, { timeoutMs });
      },
    },
    { now: deps.now },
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
      engine,
      usage,
      offs,
      settings,
      deps,
      pushChats,
      sessions,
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
  const { createFreeChat } = registerConversationWire({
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
  });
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
    sessions,
    settings,
    store,
    engine,
    board: tasks.board,
    worktreesDir: deps.worktreesDir,
    dataDir: deps.dataDir,
    defaultAgent,
    createFreeChat,
    globalLeaderAgent: () => globalLeader()?.agentId ?? null,
    notifyChanged: (conversationId) => moved([conversationId]),
    updateSlots: (machineId, slots) => tasks.updateLayerSlots(machineId, slots),
    warn: deps.warn,
  });
  onLayerReply = (conversationId) => {
    void layer.onReply(conversationId);
  };
  offs.push(...layer.offs);

  registerRustAccelerationOps({ offs, deps, wire });
  const readOnlyWs = tasks.readOnlyWorkspace();
  plugins.attachServices({
    wire,
    workspace: createPluginWorkspaceService({
      conversations: engine.conversations,
      listTasks: () => tasks.board.list({ usage: false }),
      getTask: (taskId) => tasks.board.detail(taskId),
      listWorkspaces: () => tasks.workspacesSnapshot(),
      status: readOnlyWs.status,
      diff: readOnlyWs.diff,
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
  tasks.register();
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
      conversations: engine.conversations,
      timeline: engine.timeline,
      projects,
      workspaceWhere: (owner, directoryId) =>
        tasks.workspaceWhere(owner, directoryId),
      recordTaskArtifact: (taskId, actor, entry) =>
        tasks.board.recordArtifact(taskId, actor, entry),
      conversationChanged: (id) => moved([id]),
      taskChanged: (taskId) => {
        wire.pushNow(`tasks.${taskId}`);
        wire.push("tasks");
      },
      ...(deps.now === undefined ? {} : { now: deps.now }),
    }),
  );
  // A task that moved says so on its project too: how many of them are done, and when one last
  // changed. The list is read again and sent only if that changed it. And on the agents: a run
  // that started or ended is work of an agent's that began or ended (`Agents.statuses`), and the
  // board is told of both.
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
          if (!drafts.has(id) && engine.conversations.get(id) === undefined)
            hideConversation(id);
        }
        pushChats();
      } else {
        const boundChats = [
          ...engine.conversations.workspaceSessions(taskId).map((c) => c.id),
          ...drafts.forTask(taskId).map((d) => d.chat.id),
        ];
        if (boundChats.length > 0) {
          pushChats();
          for (const chatId of boundChats)
            wire.pushNow(`conversations.${chatId}`);
        }
      }
    }),
  );
  // Whether the projects there already are sit in git work trees was never asked before this
  // version: asked now, once, and not each time they are listed.
  void projects
    .probeExisting()
    .then((written) => {
      if (written > 0) wire.pushNow("projects");
    })
    .catch((error: unknown) =>
      deps.warn(`[projects] git could not be asked: ${messageOf(error)}`),
    );

  return {
    engine,
    attachments,
    artifacts,
    views,
    places,
    sessions,
    tasks,
    schedules,
    prompts,
    usage,
    recover(): void {
      engine.recover();
      schedules.recover();
      sessions.recoverNativeChildren();
    },
    interruptible(): UpgradeBusy[] {
      const onThisMachine = (machineId: string | null): boolean =>
        machineId === null || machineId === primary.id;
      const tasksAtWork: UpgradeBusy[] = tasks.localRuns().flatMap((run) => {
        const task = tasks.board.find(run.taskId);
        return task === undefined
          ? []
          : [{ kind: "task" as const, name: task.title, number: task.number }];
      });
      // A reply of a task's own is its run's, counted above. One whose agent is on an SSH host
      // goes on there: the host lets its session go and reads the rest when it is back.
      const replies = engine.timeline
        .active()
        .filter((row) => row.author === "agent" && row.status !== "stopping")
        .flatMap((row) => {
          const conversation = engine.conversations.get(row.conversationId);
          const machineId = agents.get(row.agentId ?? "")?.machineId ?? null;
          if (
            conversation === undefined ||
            conversation.taskId !== undefined ||
            !onThisMachine(machineId)
          )
            return [];
          if (sessions.isDaemonHosted(machineId)) {
            // Daemon-hosted chats survive host restart once their session has opened (`nativeId`
            // persisted) or while queued in the durable queue; only block during the brief window
            // between `working` and `session.start` returning.
            if (row.status === "queued") return [];
            const participant =
              row.agentId === null
                ? undefined
                : engine.conversations.participant(
                    row.conversationId,
                    row.agentId,
                  );
            const session =
              participant?.sessionId == null
                ? undefined
                : sessions.get(participant.sessionId);
            if (session?.nativeId != null) return [];
          }
          return [{ kind: "reply" as const, name: conversation.name }];
        });
      for (const record of sessions.localBackground()) {
        const task = record.taskId
          ? tasks.board.find(record.taskId)
          : undefined;
        if (task) {
          if (!tasksAtWork.some((item) => item.number === task.number))
            tasksAtWork.push({
              kind: "task",
              name: task.title,
              number: task.number,
            });
        } else {
          const chat = record.conversationId
            ? engine.conversations.get(record.conversationId)
            : undefined;
          replies.push({
            kind: "reply",
            name:
              chat?.name ?? agents.get(record.agentId)?.name ?? record.runtime,
          });
        }
      }
      for (const run of schedules.runningLocal()) {
        replies.push({ kind: "reply", name: run.name });
      }
      return [...tasksAtWork, ...replies];
    },
    channels,
    memory,
    plugins,
    memoryLog,
    dispose,
  };
}

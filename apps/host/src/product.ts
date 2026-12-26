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
import type { HostTool } from "@botiverse/oar/mcp";
import type {
  AgentFields,
  ConversationArgs,
  GlobalLeaderView,
  LayerGuide,
  LayerAction,
  MachineView,
  MemberView,
  MessageArtifactCitation,
  PlaceListing,
  PlaceRef,
  PlaceResolved,
  ProjectView,
  ThinkingLevel,
} from "@yuki/client-contracts";
import {
  ATTACH_CHUNK_BYTES,
  isSubscriptionSource,
  isThinkingLevel,
  parseChatAnswer,
} from "@yuki/client-contracts";
import { open as openFile } from "node:fs/promises";
import releasePackages from "./layerfs-packages.json" with { type: "json" };
import { addGitProject, registerProjectGitOps } from "./project-git-ops";
import { PromptShortcuts } from "./prompts";
import { createLayerInstallChat } from "./layerfs-chat";
import { HostSchedules } from "./schedules";
import { installTask, setLayerLimit } from "./tasks/layerfs";
import { sendLayerPackage } from "./ssh/deploy";
import {
  createLayerGuard,
  prepareProjectWorkspace,
  layerGuide,
  layerPackageDir,
  layerPackages,
  manageLayer,
  manageLayerDetailed,
  managedLayerBuildDir,
  managedLayerDir,
} from "@yuki/reposcan";
import { PlaceError } from "@yuki/places";
import { basename, dirname, join } from "node:path";
import { Agents, scopedModel, type AgentSnapshot } from "./agents";
import { Artifacts } from "./artifacts";
import { registerArtifactsWire } from "./artifacts/wire";
import { attachmentBytes, Attachments } from "./attachments";
import type { Args } from "./wire";
import {
  chatArchiveSettings,
  registerChatArchive,
} from "./conversations/archive";
import { type Engine, Engine as EngineClass } from "./conversations/engine";
import type { AgentRequestEnd, AgentRequestView } from "@yuki/client-contracts";
import { AgentCollaboration, type AgentRequest } from "./collab";
import type { ConversationRecord } from "./conversations/store";
import { dictate, validRecording } from "@yuki/runtimes";
import { ThinRuntime } from "./ssh/runtimes";
import type { DictationInput, UpgradeBusy } from "@yuki/client-contracts";
import {
  observedCommandList,
  readList,
  readSlash,
} from "./conversations/inventory";
import {
  ChatTitles,
  namingSettings,
  saveNamingSettings,
} from "./conversations/title";
import { Views } from "./conversations/views";
import { createRepository } from "./git";
import { MachineResourceService } from "./machine-resources";
import {
  machineAt,
  type Machine,
  type MachineDeps,
  type MachineOf,
} from "./machine-work";
import type { MachineRecord } from "./machines";
import { Places, folderNameOk } from "./places";
import {
  agentOtherMachine,
  directoryOtherMachine,
  keptOf,
  machineCheckoutMissing,
  type DirectoryRecord,
  type ProjectRecord,
  type Projects,
} from "./projects";
import type { RustAccelerationService } from "./rust-acceleration";
import { RuntimeProfiles } from "./runtime-profiles";
import {
  accountUsageOf,
  applyProfileEnvOverlay,
  magpieCards,
  RUNTIME_UNNAMED,
  RuntimeAdmin,
  adminRequest,
  type Offering,
} from "@yuki/runtimes";
import {
  type SessionRecord,
  Sessions,
  spokeIn,
  type TaskToolServer,
} from "./sessions";
import { machineInSentence } from "./sessions/failure";
import { exportVoyage } from "./sessions/voyage";
import {
  describeConversation,
  directRecipient,
  isSoloChat,
  leaderOf,
} from "./conversations/scope";
import { ConversationDrafts } from "./conversations/drafts";
import { structuredRequest } from "./sessions/structured";
import { RuntimeBindings } from "./runtime-bindings";
import { Settings } from "./settings";
import type { LeaderMemory } from "./memory";
import {
  BUILTIN_PLUGIN_DEFAULTS,
  HostPluginManager,
  createPluginReviewSessionService,
  createPluginWorkspaceService,
  registerBuiltinPlugins,
  registerPluginsWire,
  type SessionConversationId,
} from "./plugins";
import type { MemoryLogPlugin } from "./plugins/memory-log";
import { registerProjectUpdate } from "./project-update";
import { productMemory } from "./memory/product";
import type { LocalDaemon } from "./local-daemon";
import type { SshHosts } from "./ssh/hosts";
import { shellQuote } from "./ssh/run";
import { messageOf, newId, type Store } from "./store";
import { Tasks } from "./tasks";
import type { TaskBrowsersDeps } from "./tasks/browser";
import type { LeaderReportBatchConfig } from "./tasks/leader-report-batcher";
import { TaskDrafts } from "./tasks/drafts";
import { leaderRole, projectsLedBy } from "./tasks/standing";
import { SharedReports } from "./tasks/shared-reports";
import { LeaderFactsDelta } from "./tasks/leader-facts-delta";
import { registerChannels } from "./channels";
import { UsageLedger } from "./usage";
import { PriceCatalog } from "./usage/pricing";
import { SourceFailure, SubscriptionUsage } from "./subscription";
import { op, publish, Refusal } from "./wire";
import type { Wire } from "./pipe/wire-service";

/**
 * The board chooses a session's MCP tools from the conversation its turn speaks in. A session
 * that is an instance of an agent's context in a project belongs to no one chat: it is served
 * once, and reads the chat of the turn under way each time it is asked (`scope.chat`).
 */
export interface ConversationToolsHook {
  serve(
    agentId: string,
    conversationId: string | null,
    scope?: {
      /** The project whose chats share the session; a chat's own session has none. */
      projectId?: string;
      chat: () => string | null;
      /** The request of another agent the turn under way answers, when it answers one. */
      request: () => string | null;
    },
  ): Promise<TaskToolServer | undefined>;
}

/**
 * Built-in `yuki-browser` MCP server provider for non-Leader Worker and ordinary chat sessions.
 */
export interface BrowserToolsHook {
  serve(
    agentId: string,
    conversationId: string | null,
    scope?: {
      projectId?: string;
      chat: () => string | null;
      isLeader: () => boolean;
    },
  ): Promise<TaskToolServer | undefined>;
}

/**
 * Told when an agent's runtime or its machine changed, and when it was deleted: where a skill is
 * placed for an agent follows those (`skills/index.ts`). That library is made after the product,
 * so it answers from when it is there; until then nothing is placed, as nothing is ticked.
 */
export interface AgentPlacementsHook {
  changed(agentId: string): void;
  projectDeleted?(project: ProjectRecord): Promise<void> | void;
}

/** Notified whenever a session writes a row to `usage`. */
export interface UsageHook {
  onUsage(record: SessionRecord): void;
}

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
  conversationTools: ConversationToolsHook;
  browserTools?: BrowserToolsHook | undefined;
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
  /** Optional hook called by `Sessions` whenever a usage row is recorded. */
  usageHook?: UsageHook | undefined;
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

/** What an agent form sends, read with what cannot be had refused. `whole` is a create. */
function agentFields(args: Args, whole: boolean): Partial<AgentFields> {
  // An absent name on a create is refused as a blank one, with a code a page can show.
  const name = whole
    ? (args.optionalString("name") ?? "")
    : args.optionalString("name");
  const instructions = args.optionalString("instructions");
  const persona = args.optionalString("persona");
  const runtime = args.optionalString("runtime");
  const model = args.nullableString("model");
  const level = args.nullableString("thinkingLevel");
  const machineId = args.nullableString("machineId");
  const profileId = args.nullableString("profileId");
  const plugins = args.strings("plugins");
  if (level !== undefined && level !== null && !isThinkingLevel(level))
    throw new Refusal("unknown_level", `${level} is not a thinking level`, {
      level,
    });
  return {
    ...(name === undefined ? {} : { name }),
    ...(instructions === undefined ? {} : { instructions }),
    ...(persona === undefined ? {} : { persona }),
    ...(runtime === undefined
      ? {}
      : { runtime: runtime as Exclude<AgentFields["runtime"], undefined> }),
    ...(model === undefined ? {} : { model }),
    ...(level === undefined
      ? {}
      : { thinkingLevel: level as ThinkingLevel | null }),
    ...(machineId === undefined ? {} : { machineId }),
    ...(profileId === undefined ? {} : { profileId }),
    ...(plugins.length === 0 ? {} : { plugins }),
  };
}

/** What a new project's name may not be, as "Add project" says it (`folderNameOk`). */
const NAME_INVALID =
  'a project\'s name is one folder\'s name: no separator or control character, not "." or ".." or ".git", and nothing a folder cannot be called';

/**
 * The refusals that are about a machine and not about a place of it: nothing could be asked of it
 * (not connected, no program to ask there, ssh itself refused), or the asking went. A step that
 * fails with one of these never reached the directory, and what it says is the machine's.
 */
const UNASKED = new Set([
  "not_connected",
  "unsupported",
  "offline",
  "unknown_machine",
  "ssh_failed",
]);

/** What a failed step said of itself, for the detail a page shows underneath its own sentence. */
function detailOf(error: unknown): string {
  if (error instanceof PlaceError)
    return error.failure.detail ?? error.failure.code;
  return messageOf(error);
}

/**
 * A step of a rule that failed, said as the rule's own refusal (`code`) — unless what failed was
 * the machine itself, which is the machine's to say (`UNASKED`), and no directory's.
 */
function stepFailed(
  code: string,
  text: string,
  error: unknown,
  params: Record<string, string>,
): Refusal {
  if (error instanceof Refusal && UNASKED.has(error.problem.code)) return error;
  return new Refusal(code, text, { ...params, detail: detailOf(error) });
}

/**
 * A new project: a directory of `name` under `parent`, made a repository with one empty commit on
 * it (orca's `repos:create`), then added. The rule is written once, of the machine it is on: what
 * the machine does of each step — the folder made, the repository initialised, the project added,
 * and what a failure leaves behind — is the machine's (`machine-work.ts`). The name is one
 * folder's name by the machine's own rules (`folderNameOk`), never git's own `.git`. A target that
 * is there already is refused unless it is an empty directory, which is taken as it is; a target
 * that is a project already, however its parent is spelled (a link), is that project. Only what
 * this call made is taken away on a failure.
 */
async function freshProject(
  machine: Machine,
  input: { parent: string; name: string },
): Promise<{ record: ProjectRecord; existed: boolean }> {
  const name = input.name;
  const rules = await machine.rules();
  if (!folderNameOk(name, rules))
    throw new Refusal("name_invalid", NAME_INVALID, { name });
  const parent = await machine.place<PlaceResolved>({
    op: "resolve",
    path: input.parent,
  });
  if (!parent.exists)
    throw new Refusal("not_found", "there is nothing at that path", {
      path: parent.path,
    });
  if (!parent.directory)
    throw new Refusal("not_directory", `${parent.path} is not a directory`, {
      path: parent.path,
    });
  const target = rules.join(parent.path, name);
  const known = await machine.projectAt(target);
  if (known !== undefined) return { record: known, existed: true };
  const there = await machine.place<PlaceResolved>({
    op: "resolve",
    path: target,
  });
  let made = false;
  if (there.exists) {
    if (!there.directory)
      throw new Refusal("not_directory", `${target} is not a directory`, {
        path: target,
      });
    let entries: PlaceListing["entries"];
    try {
      entries = (
        await machine.place<PlaceListing>({
          op: "list",
          path: target,
          files: true,
        })
      ).entries;
    } catch (error) {
      throw stepFailed(
        "target_inaccessible",
        `${target} could not be read: ${detailOf(error)}`,
        error,
        { path: target },
      );
    }
    if (entries.length > 0)
      throw new Refusal(
        "target_not_empty",
        `${name} already exists at this location and is not empty`,
        { name, path: target },
      );
  } else {
    try {
      await machine.place<PlaceRef>({
        op: "mkdir",
        parent: parent.path,
        name,
      });
    } catch (error) {
      throw stepFailed(
        "create_directory_failed",
        `${target} could not be made: ${detailOf(error)}`,
        error,
        { path: target },
      );
    }
    made = true;
  }
  try {
    await createRepository(target, machine.git);
  } catch (error) {
    // Only what this call made goes: the directory, if it was made here; else the repository it
    // made in the empty directory that was there.
    await machine.discard(made ? target : rules.join(target, ".git"));
    throw error;
  }
  return await machine.addProject({ path: target, name });
}

export function registerProduct(deps: ProductDeps): Product {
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
  /** A request as the person reads it (`collaboration` target). */
  const requestView = (one: AgentRequest): AgentRequestView => {
    const end = (
      agentId: string,
      projectId: string | null,
      conversationId: string | null,
    ): AgentRequestEnd => ({ agentId, projectId, conversationId });
    const task =
      one.taskId === null || one.taskNumber === null
        ? null
        : {
            id: one.taskId,
            number: one.taskNumber,
            title: tasks.board.find(one.taskId)?.title ?? "",
          };
    return {
      id: one.id,
      kind: one.kind,
      status: one.status,
      text: one.text,
      result: one.result,
      detail: one.detail,
      from: end(one.fromAgentId, one.fromProjectId, one.fromConversationId),
      to: end(one.toAgentId, one.toProjectId, one.toConversationId),
      task,
      createdAt: one.createdAt,
      updatedAt: one.updatedAt,
    };
  };
  deps.conversationTools.serve = (agentId, conversationId, scope) =>
    tasks.serveConversationTools(agentId, conversationId, scope);
  if (deps.browserTools !== undefined) {
    deps.browserTools.serve = (agentId, conversationId, scope) =>
      tasks.serveBrowserTools(agentId, conversationId, scope);
  }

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
  if (deps.usageHook !== undefined) {
    deps.usageHook.onUsage = (record) => {
      wire.push("usage");
      const chat = spokeIn(record);
      if (chat !== null) {
        wire.push(`conversations.${chat}`);
      }
      if (record.taskId !== null) {
        tasks.notifyUsage(record.taskId);
      }
    };
  }

  const agentViews = () => {
    const statuses = agents.statuses();
    const selected = defaultAgent();
    return agents.list().map((agent) => ({
      ...agents.view(agent, statuses.get(agent.id) ?? "idle"),
      ...(bindings.has(agent.id) ? { runtimeOnly: true } : {}),
      ...(agent.id === selected ? { isDefault: true } : {}),
    }));
  };
  // Membership, title and history of an execution chat belong to its task.
  const editableChat = (id: string) => {
    const chat = drafts.get(id)?.chat ?? engine.conversations.get(id);
    if (
      chat !== undefined &&
      !describeConversation(chat, projects.get(chat.projectId)).canUpdateMeta
    )
      throw new Refusal(
        "task_chat",
        "This conversation is managed by its task.",
      );
    return id;
  };
  const conversationNow = (id: string) =>
    views.summary(engine.conversations.require(id));

  /* ---------------------------------------------------------------- targets */

  const offs: (() => void)[] = [];
  const admin = new RuntimeAdmin();
  offs.push(() => admin.dispose());
  const manage = async (
    runtimeId: string,
    machineId: string | undefined,
    raw: unknown,
    profileId?: string,
  ) => {
    const request = adminRequest(raw);
    const targetMachineId = machineId ?? primary.id;
    const profile =
      profileId === undefined
        ? undefined
        : runtimeProfiles.requireFor(profileId, targetMachineId, runtimeId);
    const after = (
      result: import("@yuki/client-contracts").RuntimeAdminResult,
    ) => {
      if (
        result.kind === "done" &&
        (result.status === "logged_in" || result.status === "logged_out")
      ) {
        void sessions
          .releaseProfile(targetMachineId, runtimeId, profile?.id ?? null)
          .catch(() => undefined);
        if (isSubscriptionSource(runtimeId)) {
          subscription.invalidate(targetMachineId, runtimeId, profile?.id);
          wire.pushNow("subscription");
          if (result.status === "logged_in") {
            void subscription
              .refresh({
                machineId: targetMachineId,
                source: runtimeId,
                ...(profile === undefined ? {} : { profileId: profile.id }),
                force: true,
              })
              .then(() => wire.pushNow("subscription"))
              .catch(() => undefined);
          }
        }
      }
      return result;
    };
    if (machineId !== undefined && machineId !== primary.id) {
      const remote = ssh.requireRuntimes(machineId);
      if (!remote.get(runtimeId))
        throw new Refusal("unknown_runtime", "Unknown machine runtime");
      if (
        profile !== undefined &&
        !remote.hasCapability("runtime.profilePrepare")
      ) {
        throw new Refusal(
          "remote_upgrade_required",
          "Reconnect this SSH machine to upgrade the remote daemon before using isolated account profiles.",
          { machineId },
        );
      }
      return after(
        await remote.rpc(
          "runtime.admin",
          {
            runtimeId,
            request,
            ...(profile === undefined
              ? {}
              : {
                  profile: {
                    id: profile.id,
                    sharedHostAssets: profile.sharedHostAssets,
                  },
                }),
          },
          660_000,
        ),
      );
    }
    const runtime = runtimes.seats.get(runtimeId)?.runtime;
    if (!runtime)
      throw new Refusal("unknown_runtime", "Unknown machine runtime");
    if (profile !== undefined) {
      if (
        request.action === "poll" ||
        request.action === "answer" ||
        request.action === "cancel"
      ) {
        return after(
          await admin.runValidated(runtime, request, {
            profileId: profile.id,
          }),
        );
      }
      const prepared = await runtimeProfiles.prepareLocal(profile, {
        scrubProcessInjection: true,
      });
      return after(
        await admin.runValidated(runtime, request, {
          profileId: profile.id,
          env: prepared.env,
        }),
      );
    }
    return after(await admin.runValidated(runtime, request));
  };
  const machineResources = new MachineResourceService({
    primaryId: primary.id,
    store,
    ssh,
    sessions,
    localDaemon: deps.localDaemon,
    diskPath: deps.dataDir,
    timer: deps.timer,
    now: deps.now,
    onPrimaryChanged: () => wire.push("machines"),
  });
  offs.push(
    usage.register(wire, { timer: deps.timer }),
    subscription.register(wire),
    publish(
      wire,
      "agents",
      { list: agentViews, deleted: () => agents.deleted() },
      { eager: true },
    ),
    publish(
      wire,
      "runtimeProfiles",
      { list: () => runtimeProfiles.list({ includeDeleting: true }) },
      { eager: true },
    ),
    op(
      wire,
      "runtimeProfiles",
      "create",
      async (args) => {
        const profile = await runtimeProfiles.create({
          machineId: args.nullableString("machineId") ?? primary.id,
          runtime: args.string("runtime"),
          label: args.string("label"),
          sharedHostAssets: args.optionalBoolean("sharedHostAssets") === true,
        });
        wire.pushNow("runtimeProfiles");
        if (isSubscriptionSource(profile.runtime)) {
          wire.pushNow("subscription");
        }
        return { profile };
      },
      { unordered: true },
    ),
    op(
      wire,
      "runtimeProfiles",
      "update",
      async (args) => {
        const label = args.optionalString("label");
        const sharedHostAssets = args.optionalBoolean("sharedHostAssets");
        const profile = await runtimeProfiles.update({
          profileId: args.string("profileId"),
          ...(label === undefined ? {} : { label }),
          ...(sharedHostAssets === undefined ? {} : { sharedHostAssets }),
        });
        wire.pushNow("runtimeProfiles");
        if (isSubscriptionSource(profile.runtime)) {
          wire.pushNow("subscription");
        }
        if (
          sharedHostAssets !== undefined &&
          profile.machineId !== primary.id
        ) {
          void schedules.syncMachine(profile.machineId).catch(() => undefined);
        }
        return { profile };
      },
      { unordered: true },
    ),
    op(
      wire,
      "runtimeProfiles",
      "delete",
      async (args) => {
        const profileId = args.string("profileId");
        const force = args.optionalBoolean("force") === true;
        const { record, credentialsCleared, cleanupStatus } =
          await runtimeProfiles.delete(profileId, {
            force,
            isRuntimeOnlyAgent: (agentId) => bindings.has(agentId),
            checkDefaultReferences: (agentIds) => {
              const idSet = new Set(agentIds);
              const door = globalLeader();
              if (door && idSet.has(door.agentId)) {
                return "This account is used by the global Leader. Switch the global Leader configuration first.";
              }
              const defAgent = defaultAgent();
              const usedIn = [
                typeof defAgent === "string" && idSet.has(defAgent)
                  ? "default agent"
                  : undefined,
                namingSettings(settings).agentId &&
                idSet.has(namingSettings(settings).agentId!)
                  ? "chat naming"
                  : undefined,
                memory.view().agentId && idSet.has(memory.view().agentId!)
                  ? "memory"
                  : undefined,
                projects
                  .list()
                  .some((p) =>
                    p.machineConfigs.some(
                      (c) => c.defaultAgentId && idSet.has(c.defaultAgentId),
                    ),
                  )
                  ? "project defaults"
                  : undefined,
              ].filter((one): one is string => one !== undefined);
              if (usedIn.length > 0) {
                return `This account is used by ${usedIn.join(", ")}. Switch those settings first.`;
              }
              return undefined;
            },
            releaseBoundAgents: async (agentIds) => {
              for (const id of agentIds) {
                sessions.retireAgent(id);
                await sessions.releaseAgent(id);
              }
            },
            beforeLocalRemove: async (target) => {
              await admin.cancelProfile(target.runtime, target.id);
            },
          });
        if (isSubscriptionSource(record.runtime)) {
          subscription.invalidate(record.machineId, record.runtime, record.id);
          wire.pushNow("subscription");
        }
        if (record.machineId !== primary.id) {
          void schedules.syncMachine(record.machineId).catch(() => undefined);
        }
        wire.pushNow("runtimeProfiles");
        return { profileId: record.id, credentialsCleared, cleanupStatus };
      },
      { unordered: true },
    ),
    // This machine, and the SSH hosts: each online while the remote program runs on it.
    publish(
      wire,
      "machines",
      {
        list: () => {
          const primaryResources = machineResources.latestPrimary();
          const primaryView =
            primaryResources === undefined
              ? deps.primaryView
              : { ...deps.primaryView, resources: primaryResources };
          return [primaryView, ...ssh.machineViews()];
        },
      },
      { eager: true },
    ),
    publish(
      wire,
      "projects",
      {
        singleLeader: () => true,
        // Each with its historical main chat, when it has one: the chat a click on the project used to open.
        list: () =>
          projects.views().map((view) => ({
            ...view,
            mainConversationId:
              view.kind === "project"
                ? (engine.conversations.mainOf(view.id)?.id ?? null)
                : null,
          })),
        deleted: () => projects.deleted(),
      },
      { eager: true },
    ),
    publish(
      wire,
      "conversations",
      {
        list: () => views.summaries(),
        archiveCounts: () => engine.conversations.archiveCounts(),
        archiveSettings: () => chatArchiveSettings(settings),
        // How chats are named after what is said in them: the settings are the host's own, and
        // every client reads the same ones whatever machine it is on.
        settings: () => namingSettings(settings),
        leaderInstructions,
        memory: () => memory.view(),
        // The free chat that is the global Leader's door, and every agent at work in a project's chat.
        globalLeader,
        occupied: () => engine.occupancies(),
      },
      { eager: true },
    ),
    publish(wire, "archivedConversations", {
      list: () => views.summaries(true),
    }),
    // The requests between agents, for a project's page and a chat's information: the host's
    // record, read-only here. Eager, so a page has it from hello.
    publish(
      wire,
      "collaboration",
      {
        list: () => collaboration.requests.list().map(requestView),
      },
      { eager: true },
    ),
  );
  op(
    wire,
    "machines",
    "resources",
    async (args) =>
      await machineResources.sampleMachine(args.string("machineId")),
    { unordered: true },
  );
  op(wire, "collaboration", "list", (args) => ({
    requests: collaboration.requests
      .list({
        projectId: args.optionalString("projectId"),
        conversationId: args.optionalString("conversationId"),
        taskId: args.optionalString("taskId"),
      })
      .map(requestView),
  }));
  op(wire, "collaboration", "cancel", (args) => {
    const asked = collaboration.requests.require(args.string("requestId"));
    const open = collaboration.requests.open(asked.id);
    if (open === undefined)
      throw new Refusal(
        "request_finished",
        "That request is finished already: there is nothing to take back.",
        { requestId: asked.id },
      );
    return {
      request: requestView(
        collaboration.cancel(open, "cancelled from the project's page", true),
      ),
    };
  });

  /** A conversation is a target of its own, from startup or from its creation. */
  const shown = new Map<string, () => void>();
  const draftMember = (agentId: string): MemberView => ({
    agentId,
    sessionId: null,
    lastSeq: 0,
    status: "idle",
  });
  const draftSummary = (chat: ConversationRecord) => {
    const agentId = chat.stewardId ?? chat.directAgentId ?? null;
    return {
      ...views.summary(chat),
      participants: agentId ? [draftMember(agentId)] : [],
    };
  };
  const hideConversation = (id: string): void => {
    shown.get(id)?.();
    shown.delete(id);
  };
  const showConversation = (id: string): void => {
    if (shown.has(id)) return;
    shown.set(
      id,
      publish(wire, `conversations.${id}`, {
        info: () => {
          const draft = drafts.get(id);
          if (draft) return views.info(draft.chat);
          const conversation = engine.conversations.get(id);
          return conversation === undefined ? null : views.info(conversation);
        },
        members: () => {
          const draft = drafts.get(id);
          if (draft) {
            const agentId =
              draft.chat.stewardId ?? draft.chat.directAgentId ?? null;
            return agentId ? [draftMember(agentId)] : [];
          }
          return views.membersOf(id);
        },
        timeline: () => views.timeline(id),
        usage: () => usage.conversation(id),
      }),
    );
  };
  for (const conversation of engine.conversations.list())
    showConversation(conversation.id);
  offs.push(
    registerChatArchive({
      wire,
      settings,
      conversations: engine.conversations,
      timer: deps.timer,
      now: deps.now ?? Date.now,
      warn: deps.warn,
      removed: (ids) => {
        for (const id of ids) hideConversation(id);
        pushChats();
        wire.pushNow("projects");
        wire.pushNow("channels");
      },
    }),
  );
  sessions.showAll();

  /* ---------------------------------------------------------------- agents */

  /**
   * Every member of a conversation is to run on the machine of every project it works in
   * (`agent_other_machine`), and a project on an SSH host needs its host linked
   * (`machine_offline`): asked before anything is written. An agent the store is to refuse
   * (`unknown_agent`) is left to it.
   */
  const membersOn = (
    projectList: readonly ProjectRecord[],
    agentIds: readonly string[],
  ): void => {
    const machines = new Set<string>();
    for (const project of projectList) {
      for (const agentId of agentIds) {
        const agent = agents.get(agentId);
        if (agent === undefined) continue;
        const machineId = agent.machineId ?? primary.id;
        if (project.mode === "local") {
          if (machineId !== project.machineId)
            throw agentOtherMachine(agent, machineId);
        } else {
          if (projects.checkoutsOnMachine(project.id, machineId).length === 0)
            throw machineCheckoutMissing(
              project,
              machineId,
              project.repos.map((one) => one.id),
            );
        }
        machines.add(machineId);
      }
      if (project.machineId !== null) machines.add(project.machineId);
    }
    for (const machineId of machines)
      if (machineId !== primary.id) ssh.requireRuntimes(machineId);
  };

  offs.push(
    // May wait on a machine: an agent on an SSH host has its directory made there first.
    op(
      wire,
      "agents",
      "create",
      async (args) => {
        const fields = agentFields(args, true) as AgentFields;
        // Asked first, so that a refusal leaves nothing anywhere: the agent's own directory is
        // the machine's to make, on this one or on an SSH host.
        const draft = agents.draft(fields);
        const placed = await machineOf(draft.machineId).agentHome(newId());
        const agent = agents.create(fields, placed);
        listsMoved();
        return { agent };
      },
      { unordered: true },
    ),
    op(
      wire,
      "agents",
      "resolveRuntime",
      async (args) => ({
        agent: await bindings.resolve(agentFields(args, false)),
      }),
      { unordered: true },
    ),
    op(
      wire,
      "agents",
      "library",
      async (args) => {
        const machineId = args.string("machineId");
        const target = args.string("target");
        if (target !== "skills" && target !== "mcp")
          throw new Error("Unknown library");
        const action = args.optionalString("action");
        return ssh.requireRuntimes(machineId).rpc(
          "runtime.library",
          {
            machineId,
            target,
            ...(action ? { action, input: args.raw("input") } : {}),
          },
          120_000,
        );
      },
      { unordered: true },
    ),
    op(wire, "conversations", "setLeaderInstructions", async (args) => {
      const instructions = args.string("instructions").trim();
      settings.set("leader.instructions", instructions);
      const door = globalLeader();
      if (door && !engine.busyIn(door.conversationId, door.agentId)) {
        await sessions.releaseIdleConversation(door.conversationId);
      }
      wire.pushNow("conversations");
      return { instructions };
    }),
    op(wire, "agents", "setDefault", (args) => {
      const agentId =
        args.raw("agentId") === null ? null : args.string("agentId");
      if (agentId !== null) agents.require(agentId);
      settings.set("chat.defaultAgent", agentId);
      wire.pushNow("agents");
      return { agentId };
    }),
    op(wire, "agents", "update", async (args) => {
      const agentId = args.string("agentId");
      bindings.checkEditable(agentId);
      const before = agents.require(agentId);
      const fields = agentFields(args, false);
      const avatarSeed = args.optionalString("avatarSeed");
      // What changes how the agent answers waits for the answers under way.
      const answering =
        fields.runtime !== undefined ||
        fields.profileId !== undefined ||
        fields.model !== undefined ||
        fields.thinkingLevel !== undefined ||
        fields.instructions !== undefined;
      const status = agents.statuses().get(agentId) ?? "idle";
      // A run of a task is work too: its session would be opened again under the run. The run is
      // stopped on the task, and an agent is changed once it has.
      const onATask = agents.running().has(agentId);
      if (answering && status !== "idle")
        throw new Refusal(
          "busy",
          onATask
            ? "the agent is working on a task: wait for its run to end, or stop the run on the task"
            : "the agent is answering; stop its replies first",
          {
            agentId,
            status,
          },
        );
      const after = agents.update(agentId, fields, avatarSeed);
      // Where a skill is placed for the agent follows its runtime and its machine, so those are
      // looked at again (`skills/index.ts`).
      if (
        after.runtime !== before.runtime ||
        (after.machineId ?? primary.id) !== (before.machineId ?? primary.id)
      )
        deps.placements.changed(agentId);
      if (
        after.runtime !== before.runtime ||
        (after.profileId ?? null) !== (before.profileId ?? null)
      ) {
        sessions.retireAgent(agentId);
        await sessions.releaseAgent(agentId);
      } else if (
        after.instructions !== before.instructions &&
        after.model === before.model &&
        after.thinkingLevel === before.thinkingLevel
      )
        await sessions.releaseAgent(agentId);
      else if (
        after.model !== before.model ||
        after.thinkingLevel !== before.thinkingLevel
      )
        await sessions.remodel(
          agentId,
          after.model === null
            ? null
            : after.model.slice(after.runtime.length + 1),
        );
      listsMoved();
      return {
        agent: agents.view(
          agents.require(agentId),
          agents.statuses().get(agentId) ?? "idle",
        ),
      };
    }),
    op(wire, "agents", "delete", async (args) => {
      const agentId = args.string("agentId");
      bindings.checkEditable(agentId);
      const agent = agents.require(agentId);
      if (agent.systemRole)
        throw new Refusal(
          "agent_in_use",
          "Built-in system agents cannot be deleted.",
          { reason: "system", agentId },
        );
      const door = globalLeader();
      if (door?.agentId === agentId)
        throw new Refusal(
          "global_leader_chat",
          "This agent is with the chat that is the global Leader's door. Choose another door, or end it, first.",
          { conversationId: door.conversationId },
        );
      const usedIn = [
        defaultAgent() === agentId ? "default" : undefined,
        namingSettings(settings).agentId === agentId ? "naming" : undefined,
        memory.view().agentId === agentId ? "memory" : undefined,
      ].filter((one): one is string => one !== undefined);
      if (usedIn.length > 0)
        throw new Refusal(
          "agent_in_use",
          "Choose another agent in settings first.",
          { reason: "settings", agentId, settings: usedIn.join(",") },
        );
      agents.delete(agentId);
      projects.clearDeletedAgent(agentId);
      schedules.onAgentDeleted(agentId);
      // Release any idle live runtime processes without dropping the persisted session rows.
      await sessions.releaseAgent(agentId);
      wire.pushNow("channels");
      // It is not ticked for a skill any more: what was placed for it goes, where it was the last.
      deps.placements.changed(agentId);
      listsMoved();
      wire.pushNow("places");
      return { agentId };
    }),
    // The primary's, or an SSH machine's, asked there through its remote program: each CLI's own
    // `--version` runs on that machine, never on this one (`machine_offline` when it is not linked).
    op(
      wire,
      "agents",
      "runtimeAccount",
      async (args) => {
        const result = await manage(
          args.string("runtime"),
          args.optionalString("machineId"),
          { action: "account" },
          args.optionalString("profileId"),
        );
        if (result.kind !== "account")
          throw new Refusal(
            "account_unavailable",
            "Runtime account unavailable",
          );
        return { account: result.account };
      },
      { unordered: true },
    ),
    op(
      wire,
      "agents",
      "runtimeAdmin",
      async (args) =>
        manage(
          args.string("runtime"),
          args.optionalString("machineId"),
          args.raw("request"),
          args.optionalString("profileId"),
        ),
      { unordered: true },
    ),
    op(
      wire,
      "agents",
      "runtimes",
      async (args) => {
        const fresh = args.optionalBoolean("fresh") === true;
        const runtimeId = args.optionalString("runtime");
        const idsOnly = args.optionalBoolean("ids") === true;
        const machineId = args.nullableString("machineId") ?? primary.id;
        const there = machineId !== primary.id;
        // Names only: a form learns which runtimes to ask, then asks the one it is
        // showing without waiting for the others to list their models.
        if (idsOnly) {
          const ids = there
            ? ssh.requireRuntimes(machineId).listed()
            : runtimes.listed();
          return { runtimes: [], ids: [...ids] };
        }
        if (runtimeId !== undefined) {
          const row = there
            ? await ssh.requireRuntimes(machineId).info(runtimeId, fresh)
            : await runtimes.row(runtimeId, fresh);
          return { runtimes: [row] };
        }
        // The primary's rows are the inventory's own, read-only: the wire sends a list.
        const rows = there
          ? await ssh.requireRuntimes(machineId).infos(fresh)
          : await runtimes.rows(fresh);
        return { runtimes: [...rows] };
      },
      { unordered: true },
    ),
  );

  /* ---------------------------------------------------------------- projects */

  /** This host has one machine: a call that names another is refused, as for a conversation. */
  const onPrimary = (args: Args): string => {
    const machineId = args.nullableString("machineId") ?? primary.id;
    if (machineId !== primary.id)
      throw new Refusal("unknown_machine", "this host has one machine", {
        machineId,
      });
    return machineId;
  };
  /** A project that moved the lists: the recent places show it, and so does the page. */
  const projectMoved = (directoryChange?: string): void => {
    listsMoved();
    if (directoryChange)
      for (const row of store.all<{ id: string }>(
        "SELECT id FROM conversation WHERE project_id = ? AND direct_agent_id IS NOT NULL",
        directoryChange,
      ))
        wire.pushNow(`conversations.${row.id}`);
    wire.pushNow("places");
  };
  /**
   * The project at a path, brought back if it was put away: adding a directory that is a project
   * already is asking for that project, wherever it went.
   */
  const added = (found: {
    record: ProjectRecord;
    existed: boolean;
  }): { project: ProjectView; existed: boolean } => ({
    project: projects.view(
      found.existed && found.record.archived
        ? projects.update(found.record.id, { archived: false })
        : found.record,
    ),
    existed: found.existed,
  });

  offs.push(
    op(wire, "projects", "create", async (args) => {
      onPrimary(args);
      const path = await places.directory(args.string("path"));
      const found = projects.ensure({
        machineId: primary.id,
        path,
        name: args.optionalString("name")?.trim() || basename(path),
        git: keptOf(await projects.probe(path)),
      });
      // A project is a place that was used: the list of recent places shows it.
      projectMoved();
      return { project: projects.view(found.record), existed: found.existed };
    }),
    // A directory that is there, as "Add project" gives one: the root of its work tree stands in
    // for a subdirectory, and the project there already is returned (`projects.add`). On an SSH
    // host the directory is the host's to ask of (`ssh/hosts.ts`): the same rule, by its word.
    op(
      wire,
      "projects",
      "add",
      async (args) => {
        const machineId = args.nullableString("machineId") ?? primary.id;
        const path = args.string("path");
        const name = args.optionalString("name");
        if (args.optionalBoolean("asGit") === true) {
          return await addGitProject(
            { projects, ssh, primary, machineOf, projectMoved },
            { machineId, path, name },
          );
        }
        const found = await machineOf(machineId).addProject({
          path,
          name,
        });
        // Said after the project is as it will be: one put away comes back first.
        const result = added(found);
        projectMoved();
        return result;
      },
      { unordered: true },
    ),
    /**
     * A new project: a directory of `name` under `parent`, made a repository with one empty
     * commit on it (orca's `repos:create`), then added. The rule is the same on every machine
     * (`freshProject`); the machine it names is what makes the directory, initialises the
     * repository and adds the project (`machine-work.ts`).
     */
    op(
      wire,
      "projects",
      "createFresh",
      async (args) => {
        const machineId = args.nullableString("machineId") ?? primary.id;
        const name = (args.optionalString("name") ?? "").trim();
        if (name === "")
          throw new Refusal("name_required", "a new project needs a name");
        const found = await freshProject(machineOf(machineId), {
          parent: args.string("parent"),
          name,
        });
        const result = added(found);
        projectMoved();
        return result;
      },
      { unordered: true },
    ),
    op(wire, "projects", "createEmpty", (args) => {
      const machineId = args.nullableString("machineId") ?? primary.id;
      machineOf(machineId);
      const project = projects.createEmpty(machineId, args.string("name"));
      projectMoved();
      return { project: projects.view(project) };
    }),
    registerProjectUpdate({
      wire,
      projects,
      settings,
      memory,
      projectMoved,
      onArchived: (projectId) => schedules.onProjectArchived(projectId),
      now: deps.now ?? Date.now,
    }),
    op(wire, "projects", "delete", async (args) => {
      const one = args.optionalString("projectId");
      const list = args.strings("projectIds");
      const ids = [...new Set([...(one === undefined ? [] : [one]), ...list])];
      const beforeById = new Map<string, ProjectRecord>();
      for (const id of ids) {
        const record = projects.get(id);
        if (record !== undefined) beforeById.set(id, record);
      }
      const deleted = settings.transaction(() => {
        const removed = projects.delete(ids);
        for (const id of removed) memory.discardProject(id);
        return removed;
      });
      schedules.onProjectDeleted(deleted);
      await Promise.all(
        deleted.flatMap((id) => {
          const record = beforeById.get(id);
          return [
            sessions.releaseProject(id),
            ...(record === undefined
              ? []
              : [Promise.resolve(deps.placements.projectDeleted?.(record))]),
          ];
        }),
      );
      projectMoved();
      return { deleted };
    }),
    /**
     * A directory the project works in: found as `projects.add` finds one (a work tree's root
     * standing in for a subdirectory, a directory another project works in being shared), on the
     * project's own machine, and listed last. The primary directory does not move.
     */
    op(
      wire,
      "projects",
      "addDirectory",
      async (args) => {
        const project = projects.require(args.string("projectId"));
        if (project.mode === "git" || project.machineId === null) {
          throw new Refusal(
            "not_local_project",
            "Use checkout binding for Git projects.",
            { projectId: project.id },
          );
        }
        const machineId = args.nullableString("machineId") ?? project.machineId;
        if (machineId !== project.machineId)
          throw directoryOtherMachine(
            { id: "", path: args.string("path") },
            project.machineId,
          );
        const found = await machineOf(machineId).directoryAt(
          args.string("path"),
        );
        const added = await projects.addDirectory({
          projectId: project.id,
          machineId,
          path: found.path,
          ...(machineId === primary.id
            ? {}
            : { found: { path: found.path, repository: found.repository } }),
        });
        projectMoved(added.record.id);
        return {
          project: projects.view(added.record),
          directory: projects.directoryView(
            added.record.directories.find(
              (one) => one.id === added.directory.id,
            ) ?? added.directory,
          ),
          existed: added.existed,
        };
      },
      { unordered: true },
    ),
    /**
     * Take a directory out of the project. Nothing on the disk goes; a conversation or a task of
     * this project that works in it is refused with what uses it.
     */
    op(wire, "projects", "removeDirectory", (args) => {
      const project = projects.removeDirectory({
        projectId: args.string("projectId"),
        directoryId: args.string("directoryId"),
      });
      projectMoved(project.id);
      return { project: projects.view(project) };
    }),
    op(wire, "projects", "reorderDirectories", (args) => {
      const project = projects.reorderDirectories({
        projectId: args.string("projectId"),
        directoryIds: args.strings("directoryIds"),
      });
      projectMoved(project.id);
      return { project: projects.view(project) };
    }),
    op(wire, "projects", "setPrimaryDirectory", (args) => {
      const project = projects.setPrimaryDirectory({
        projectId: args.string("projectId"),
        directoryId: args.string("directoryId"),
      });
      projectMoved(project.id);
      return { project: projects.view(project) };
    }),
    // A walk of the project's directory: on this machine, here; on an SSH host, there, by the
    // remote program (`ssh/hosts.ts`, `files`), which asks nothing of ssh when none is joined.
    // The same path on this machine would answer of another computer, or of nothing, so it is
    // never read for a host's project. Found by id, a project of a host that was forgotten is one
    // still.
    op(
      wire,
      "projects",
      "files",
      async (args) => {
        const record = projects.require(args.string("projectId"));
        const named = args.optionalString("directoryId");
        if (record.mode === "git") {
          const checkout =
            named !== undefined
              ? record.checkouts.find((one) => one.directoryId === named)
              : record.checkouts[0];
          if (checkout === undefined) {
            throw new Refusal(
              named !== undefined
                ? "directory_not_in_project"
                : "project_has_no_directory",
              named !== undefined
                ? `${named} is not one of ${record.name}'s bound directories`
                : `${record.name} has no bound checkout yet.`,
              { projectId: record.id },
            );
          }
          return await machineOf(checkout.machineId).files(
            checkout.directory.path,
            args.optionalInteger("limit"),
          );
        }
        const directory =
          named === undefined
            ? projects.requirePrimary(record)
            : projects.directory(named);
        if (directory === undefined || directory.machineId !== record.machineId)
          throw new Refusal(
            "directory_not_in_project",
            `${named ?? ""} is not one of ${record.name}'s directories`,
            { projectId: record.id, directoryId: named ?? "" },
          );
        if (!record.directories.some((one) => one.id === directory.id))
          throw new Refusal(
            "directory_not_in_project",
            `${directory.path} is not one of ${record.name}'s directories`,
            { projectId: record.id, directoryId: directory.id },
          );
        return await machineOf(record.machineId!).files(
          directory.path,
          args.optionalInteger("limit"),
        );
      },
      { unordered: true },
    ),
    registerProjectGitOps({
      wire,
      projects,
      agents,
      places,
      ssh,
      primary,
      machineOf,
      projectMoved,
    }),
    // The repositories inside a directory, for adding several projects at once
    // (`@yuki/reposcan`, after orca's scan before an import). On this machine, read of its own
    // filesystem. On an SSH host, found there by the same scan over the kept connection
    // (`ssh/hosts.ts`): the host has to be connected, as the contracts say.
    op(
      wire,
      "projects",
      "scanNested",
      async (args) => {
        const machineId = args.nullableString("machineId") ?? primary.id;
        return await machineOf(machineId).scanNested(args.string("path"));
      },
      { unordered: true },
    ),
  );

  /* ---------------------------------------------------------------- conversations */

  /** A free chat starts in its agent's own directory, including the global Leader's chat. */
  const createFreeChat = (
    agent: AgentSnapshot,
    name?: string,
    stewardId?: string | null,
  ) => {
    const project = agents.ensureHome(agent.id);
    const directory = projects.requirePrimary(project);
    membersOn([project], [agent.id]);
    return engine.conversations.create(
      {
        directoryIds: [directory.id],
        agentIds: [agent.id],
        name,
        stewardId,
      },
      { project, directories: [directory], agentOf },
    );
  };
  const createFreeChatDraft = (
    agent: AgentSnapshot,
    name?: string,
    stewardId?: string | null,
  ) => {
    const project = agents.ensureHome(agent.id);
    const directory = projects.requirePrimary(project);
    membersOn([project], [agent.id]);
    const chat = engine.conversations.draft(
      {
        directoryIds: [directory.id],
        agentIds: [agent.id],
        name,
        stewardId,
      },
      { project, directories: [directory], agentOf },
    );
    showConversation(chat.id);
    drafts.register({ chat, close: () => hideConversation(chat.id) });
    return chat;
  };

  /** Only on first setup: a stored null means the user deliberately cleared the entry.
   * Never implicitly grant an SSH agent the cross-project view, nor seat one that cannot be a
   * Leader (`ensureGlobalLeader` names it and asks): another is never picked in its place. */
  const initialGlobalLeader = (): AgentSnapshot | undefined => {
    // Anything kept under the key counts, a value that cannot be read included: it is not known
    // that nobody chose, so nobody is granted.
    if (settings.has("leader.globalChat")) return undefined;
    const local = agents
      .list()
      .filter(
        (agent) =>
          agent.systemRole === null &&
          (agent.machineId ?? primary.id) === primary.id,
      );
    const preferred = defaultAgent();
    return local.length === 1
      ? local[0]
      : local.find((agent) => agent.id === preferred);
  };

  /**
   * Always creates a brand-new independent project chat (`ownContext: true`).
   * Never reuses an existing `(project, agent)` conversation and never revives an archived chat.
   */
  const prepareProjectChat = (
    project: ProjectRecord,
    agentId: string | null,
    name?: string,
  ) => {
    if (project.kind !== "project")
      throw new Refusal("project_required", "Choose a project");
    if (project.archived)
      throw new Refusal("project_archived", "Restore the project first.", {
        projectId: project.id,
      });
    if (!agentId)
      throw new Refusal("agent_required", "Choose an agent for this chat.", {
        projectId: project.id,
      });
    const agent = agents.require(agentId);
    if (agent.systemRole)
      throw new Refusal("unknown_agent", "Choose a project agent.", {
        id: agentId,
      });
    if (project.mode === "local") {
      projects.requirePrimary(project);
    }
    membersOn([project], [agentId]);
    const agentMachine = agent.machineId ?? primary.id;
    const chosen =
      project.mode === "git"
        ? projects.directoriesOnMachine(project.id, agentMachine)
        : project.directories;
    return {
      input: {
        directoryIds: chosen.map((one) => one.id),
        agentIds: [agentId],
        directAgentId: agentId,
        stewardId: agentId,
        ownContext: true,
        name,
      },
      deps: { project, directories: chosen, agentOf },
    };
  };
  const projectChat = (
    project: ProjectRecord,
    agentId: string | null,
    name?: string,
  ) => {
    const spec = prepareProjectChat(project, agentId, name);
    return engine.conversations.create(spec.input, spec.deps);
  };
  const projectChatDraft = (
    project: ProjectRecord,
    agentId: string | null,
    name?: string,
  ) => {
    const spec = prepareProjectChat(project, agentId, name);
    const chat = engine.conversations.draft(spec.input, spec.deps);
    showConversation(chat.id);
    drafts.register({ chat, close: () => hideConversation(chat.id) });
    return chat;
  };

  // The project main chat is no longer an address: every message says its conversation.
  const send = async (args: Args<ConversationArgs["send"]>) => {
    const mode = args.optionalString("mode");
    if (mode !== undefined && mode !== "queue" && mode !== "steer")
      throw new Refusal("unknown_mode", `${mode} is not a way to send`, {
        mode,
      });
    const blocks = args.raw("blocks");
    const rawArtifactRefs = args.raw("artifactRefs");
    let artifactRefs: MessageArtifactCitation[] | undefined;
    if (rawArtifactRefs !== undefined) {
      if (!Array.isArray(rawArtifactRefs))
        throw new Refusal("bad_args", "artifactRefs must be a list");
      artifactRefs = [];
      for (const item of rawArtifactRefs) {
        if (typeof item !== "object" || item === null)
          throw new Refusal("bad_args", "each artifactRef must be an object");
        const rec = item as Record<string, unknown>;
        const artifactId =
          typeof rec.artifactId === "string" ? rec.artifactId.trim() : "";
        if (artifactId === "")
          throw new Refusal("bad_args", "artifactRef needs artifactId");
        const found = artifacts.get(artifactId);
        const rawVer = rec.version;
        if (
          rawVer !== undefined &&
          (typeof rawVer !== "number" ||
            !Number.isInteger(rawVer) ||
            rawVer < 1)
        )
          throw new Refusal(
            "bad_args",
            "artifactRef.version must be a positive integer",
          );
        const title =
          typeof rec.title === "string" && rec.title.trim() !== ""
            ? rec.title.trim()
            : found?.title;
        const version =
          typeof rawVer === "number" ? rawVer : found?.currentVersion;
        artifactRefs.push({
          artifactId,
          ...(title !== undefined ? { title } : {}),
          ...(version !== undefined ? { version } : {}),
        });
      }
    }
    const targetId = args.string("conversationId");
    const initial = drafts.get(targetId);
    const conv = initial?.chat ?? engine.conversations.get(targetId);
    const policy =
      conv === undefined
        ? undefined
        : describeConversation(conv, projects.get(conv.projectId));
    if (policy?.workspace.kind === "task_workspace") {
      const steward = conv?.stewardId ? agents.get(conv.stewardId) : undefined;
      if (!steward)
        throw new Refusal("no_agent", "No agent is assigned to this session.");
      await tasks.workspaceLocation(
        policy.workspace.taskId,
        policy.workspace.directoryId,
        steward,
      );
    }
    // A concurrent send may have saved the draft during the directory check.
    // Never use that check for a replacement draft with the same id.
    const pending = drafts.get(targetId);
    if (pending && pending !== initial)
      throw new Refusal("no_workspace", "This workspace is unavailable");
    return await engine.send(
      {
        expectedAgentId: args.optionalString("expectedAgentId"),
        conversationId: args.string("conversationId"),
        text: (args.optionalString("text") ?? "").trim(),
        mentions: args.strings("mentions"),
        ...(mode === undefined ? {} : { mode }),
        clientId: args.optionalString("clientId"),
        blocks: Array.isArray(blocks)
          ? (blocks as [number, number][])
          : undefined,
        attachments: args.strings("attachments"),
        ...(artifactRefs !== undefined && artifactRefs.length > 0
          ? { artifactRefs }
          : {}),
      },
      pending,
    );
  };

  offs.push(
    op(wire, "conversations", "openProjectChat", (args) => {
      const projectId = args.string("projectId");
      const agentId = args.string("agentId");
      const name = args.optionalString("name");
      if (args.optionalBoolean("draft") === true) {
        const chat = projectChatDraft(
          projects.require(projectId),
          agentId,
          name,
        );
        return { conversation: draftSummary(chat), draft: true as const };
      }
      const record = store.transaction(() =>
        projectChat(projects.require(projectId), agentId, name),
      );
      engine.publishConversation(record.id);
      wire.pushNow(`conversations.${record.id}`);
      return { conversation: views.summary(record) };
    }),
    op(wire, "conversations", "discardDraft", (args) => ({
      discarded: drafts.discard(args.string("conversationId")),
    })),
    op(wire, "conversations", "create", async (args) => {
      const rawWorkspaceTask = args.raw("workspaceTask");
      const asDraft = args.optionalBoolean("draft") === true;
      const agentIds = [...new Set(args.strings("agentIds"))].filter(
        (id) => id !== "",
      );
      const named = args.nullableString("stewardId");
      if (rawWorkspaceTask !== undefined) {
        if (
          typeof rawWorkspaceTask !== "object" ||
          rawWorkspaceTask === null ||
          Array.isArray(rawWorkspaceTask)
        )
          throw new Refusal("bad_args", "workspaceTask must be an object");
        const wt = rawWorkspaceTask as Record<string, unknown>;
        if (typeof wt.taskId !== "string" || wt.taskId.trim() === "")
          throw new Refusal("bad_args", "workspaceTask.taskId is required");
        if (wt.cwd !== undefined || wt.path !== undefined)
          throw new Refusal(
            "bad_args",
            "Task workspace chats never accept a client path",
          );
        const requested = new Set(agentIds);
        if (named) requested.add(named);
        if (requested.size > 1)
          throw new Refusal("one_agent", "A free chat has one agent.", {
            count: requested.size,
          });
        const chosen = named ?? agentIds[0];
        const { chat, draft } = await tasks.createWorkspaceChatDraft({
          taskId: wt.taskId.trim(),
          directoryId:
            typeof wt.directoryId === "string" && wt.directoryId.trim() !== ""
              ? wt.directoryId.trim()
              : undefined,
          agentId: chosen,
          name: args.optionalString("name"),
          resumeId:
            typeof wt.resumeId === "string" && wt.resumeId.trim() !== ""
              ? wt.resumeId.trim()
              : undefined,
        });
        return {
          conversation: draft ? draftSummary(chat) : views.summary(chat),
          ...(draft ? { draft: true as const } : {}),
        };
      }
      const givenProjectId = args.optionalString("projectId")?.trim();
      const legacy = [
        ...new Set(
          args
            .strings("projectIds")
            .map((id) => id.trim())
            .filter((id) => id !== ""),
        ),
      ];
      const namedDirectories = [
        ...new Set(
          args
            .strings("directoryIds")
            .map((id) => id.trim())
            .filter((id) => id !== ""),
        ),
      ];
      const resolveInputs = () => {
        let project: ProjectRecord;
        let directories: DirectoryRecord[];
        const ownerId = givenProjectId || legacy[0];
        if (ownerId) {
          if (legacy[0] && legacy[0] !== ownerId)
            throw new TypeError(
              "conversations.create: projectId is to be the first of projectIds",
            );
          if (namedDirectories.length && legacy.length > 1)
            throw new TypeError(
              "Specify directoryIds or legacy projectIds, not both",
            );
          directories =
            legacy.length > 1
              ? projects.legacyDirectories(legacy, true)
              : projects.selection(ownerId, namedDirectories);
          project = projects.require(ownerId);
        } else if (namedDirectories.length) {
          const owners = projects.projectsOfDirectory(namedDirectories[0]!);
          if (owners.length !== 1)
            throw new Refusal(
              "project_required",
              "Specify the project for these directories",
            );
          project = owners[0]!;
          directories = projects.selection(project.id, namedDirectories);
        } else {
          // No project: a free chat with the one agent named, in that agent's own directory.
          if (agentIds.length === 0)
            throw new Refusal(
              "no_members",
              "a conversation needs at least one member",
            );
          if (agentIds.length !== 1)
            throw new Refusal("one_agent", "a bot has one agent", {
              count: agentIds.length,
            });
          return {
            kind: "free" as const,
            agent: agents.require(agentIds[0]!),
          };
        }
        if (project.kind === "agent_home") {
          membersOn([project], agentIds);
          return { kind: "agent_home" as const, project, directories };
        }
        const requested = new Set(agentIds);
        if (named) requested.add(named);
        if (requested.size > 1)
          throw new Refusal("one_agent", "A project chat has one agent.", {
            count: requested.size,
          });
        const chosen = named ?? agentIds[0];
        return { kind: "project" as const, project, agentId: chosen ?? null };
      };
      if (asDraft) {
        const target = resolveInputs();
        let chat: ConversationRecord;
        if (target.kind === "free") {
          chat = createFreeChatDraft(
            target.agent,
            args.optionalString("name"),
            named,
          );
        } else if (target.kind === "agent_home") {
          chat = engine.conversations.draft(
            {
              directoryIds: target.directories.map((one) => one.id),
              agentIds,
              name: args.optionalString("name"),
              stewardId: named,
            },
            {
              project: target.project,
              directories: target.directories,
              agentOf,
            },
          );
          showConversation(chat.id);
          drafts.register({ chat, close: () => hideConversation(chat.id) });
        } else {
          chat = projectChatDraft(
            target.project,
            target.agentId,
            args.optionalString("name"),
          );
        }
        return { conversation: draftSummary(chat), draft: true as const };
      }
      const record = store.transaction(() => {
        const target = resolveInputs();
        if (target.kind === "free") {
          return createFreeChat(
            target.agent,
            args.optionalString("name"),
            named,
          );
        }
        if (target.kind === "agent_home") {
          return engine.conversations.create(
            {
              directoryIds: target.directories.map((one) => one.id),
              agentIds,
              name: args.optionalString("name"),
              stewardId: named,
            },
            {
              project: target.project,
              directories: target.directories,
              agentOf,
            },
          );
        }
        return projectChat(
          target.project,
          target.agentId,
          args.optionalString("name"),
        );
      });
      engine.publishConversation(record.id);
      return { conversation: views.summary(record) };
    }),
    ...registerMemory(),
    op(wire, "conversations", "setSettings", (args) => {
      const naming = saveNamingSettings(settings, {
        mode: args.raw("mode"),
        agentId: args.raw("agentId"),
        model: args.raw("model"),
      });
      pushChats();
      return { settings: naming };
    }),
    // A chat's name taken from what is said in it again (the row's menu): the title is written at
    // once, and tidied again once when an agent was chosen for it, out of this call's way. The
    // tidy is not waited for: a client's later calls stand behind this one until it is answered,
    // and a model takes its time.
    op(wire, "conversations", "regenerateName", (args) => {
      const id = editableChat(args.string("conversationId"));
      const record = titles.regenerate(id);
      moved([id]);
      return { conversation: views.summary(record) };
    }),
    // What an agent would answer for a sample title, for the settings' try-out: nothing is
    // written, and the answer is the title and how long it took to write it.
    op(
      wire,
      "conversations",
      "tryTitle",
      async (args) => {
        const chosen =
          args.optionalString("agentId") ?? namingSettings(settings).agentId;
        if (chosen === null)
          throw new Refusal("no_agent", "no agent was chosen to name a chat");
        return await titles.tryWith(chosen, args.optionalString("text"));
      },
      { unordered: true },
    ),
    op(wire, "conversations", "update", (args) => {
      const id = editableChat(args.string("conversationId"));
      const archived = args.optionalBoolean("archived");
      if (archived && globalLeader()?.conversationId === id)
        throw new Refusal(
          "global_leader_chat",
          "Change or unset the global Leader before archiving this chat.",
          { conversationId: id },
        );
      // The directories a legacy multi-agent topic works in, in order (`ADR-0003`).
      if (args.raw("directoryIds") !== undefined) {
        const current = engine.conversations.require(id);
        const project = projects.get(current.projectId);
        const policy = describeConversation(current, project);
        if (project === undefined || policy.scope !== "project")
          throw new Refusal(
            "directory_not_in_project",
            "This chat is not in a project, so it works in no directory of one.",
            { conversationId: id },
          );
        const named = [...new Set(args.strings("directoryIds"))].filter(
          (one) => one.trim() !== "",
        );
        if (named.length === 0)
          throw new Refusal(
            "directories_incomplete",
            "A chat works in at least one directory.",
            { conversationId: id },
          );
        if (!policy.canEditDirectories)
          throw new Refusal(
            "project_directories",
            "Manage directories on the project.",
            { projectId: project.id },
          );
        const chosen = projects.selection(project.id, named);
        engine.conversations.setDirectories(
          id,
          chosen.map((one) => one.id),
        );
      }
      const name = args.optionalString("name");
      const goal = args.optionalString("goal");
      const decided = args.optionalString("decided");
      const record = engine.conversations.update(id, {
        ...(name !== undefined ? { name } : {}),
        ...(goal !== undefined ? { goal } : {}),
        ...(decided !== undefined ? { decided } : {}),
        ...(archived !== undefined ? { archived } : {}),
      });
      moved([id]);
      wire.pushNow("channels");
      return { conversation: views.summary(record) };
    }),
    op(wire, "conversations", "invite", (args) => {
      const id = editableChat(args.string("conversationId"));
      const chat = engine.conversations.require(id);
      const project = projects.require(chat.projectId);
      const policy = describeConversation(chat, project);
      const one = args.optionalString("agentId");
      const joining = one === undefined ? args.strings("agentIds") : [one];
      if (chat.directAgentId || policy.workspace.kind === "task_workspace")
        throw new Refusal(
          "one_agent",
          "Single-agent chats cannot add participants.",
        );
      if (policy.scope === "project") {
        store.transaction(() => {
          for (const agentId of [...new Set(joining)]) {
            const agent = agents.require(agentId);
            const machineId = agent.machineId ?? primary.id;
            if (project.mode === "local" && machineId !== project.machineId)
              throw agentOtherMachine(agent, project.machineId);
            if (
              project.mode === "git" &&
              projects.checkoutsOnMachine(project.id, machineId).length === 0
            )
              throw machineCheckoutMissing(
                project,
                machineId,
                project.repos.map((one) => one.id),
              );
            engine.conversations.touch(id, agentId);
          }
        });
        moved([id]);
        return { conversation: conversationNow(id) };
      }
      membersOn([project], joining);
      engine.conversations.invite(id, joining, { project, agentOf });
      moved([id]);
      return { conversation: conversationNow(id) };
    }),
    op(wire, "conversations", "remove", async (args) => {
      const id = editableChat(args.string("conversationId"));
      const chat = engine.conversations.require(id);
      const policy = describeConversation(chat, projects.get(chat.projectId));
      // Who took part in a project's chat is a record of the past, and is kept.
      if (policy.scope !== "project")
        await engine.part(id, args.string("agentId"));
      moved([id]);
      return { conversation: conversationNow(id) };
    }),
    op(wire, "conversations", "setModelOverride", (args) => {
      const id = editableChat(args.string("conversationId"));
      const chat = engine.conversations.require(id);
      const agent = agents.require(args.string("agentId"));
      const project = projects.require(chat.projectId);
      if (
        agent.systemRole ||
        chat.archived ||
        project.archived ||
        (chat.directAgentId
          ? directRecipient(chat)
          : globalLeader()?.conversationId === id
            ? globalLeader()?.agentId
            : undefined) !== agent.id
      )
        throw new Refusal(
          "leader_changed",
          "Select the current recipient again.",
        );
      checkIdle(chat);
      const model = scopedModel(agent, args.nullableString("model"));
      store.run(
        "UPDATE conversation SET model_override = ? WHERE id = ?",
        model ?? null,
        id,
      );
      moved([id]);
      return { conversation: conversationNow(id) };
    }),
    op(wire, "conversations", "switchProjectAgent", async (args) => {
      const id = editableChat(args.string("conversationId"));
      const previous = args.string("previousAgentId");
      const agentId = args.string("agentId");
      const draft = drafts.get(id);
      if (draft) {
        const asked = draft.chat;
        const project = projects.require(asked.projectId);
        const policy = describeConversation(asked, project);
        if (
          !asked.directAgentId ||
          policy.scope !== "project" ||
          asked.archived ||
          project.archived
        )
          throw new Refusal(
            "not_addressable_here",
            "Choose an active project chat.",
          );
        if (directRecipient(asked) !== previous)
          throw new Refusal(
            "leader_changed",
            "The chat changed. Select the agent again.",
          );
        const next = agents.require(agentId);
        if (next.systemRole !== null)
          throw new Refusal("unknown_agent", "Choose a project agent.", {
            id: next.id,
          });
        if (previous === agentId) return { conversation: draftSummary(asked) };
        if (draft.fork !== undefined)
          throw new Refusal(
            "fork_agent_locked",
            "Send a message before switching agents on a forked chat.",
          );
        membersOn([project], [next.id]);
        asked.stewardId = next.id;
        asked.directAgentId = next.id;
        if (asked.nameSource === "agent") asked.name = next.name;
        asked.updatedAt = deps.now?.() ?? Date.now();
        wire.pushNow(`conversations.${id}`);
        return { conversation: draftSummary(asked) };
      }
      await engine.switchProjectAgent(id, previous, agentId);
      moved([id]);
      return { conversation: conversationNow(id) };
    }),
    op(wire, "conversations", "setSteward", async (args) => {
      const id = editableChat(args.string("conversationId"));
      const draft = drafts.get(id);
      const asked = draft?.chat ?? engine.conversations.require(id);
      const askedProject = projects.get(asked.projectId);
      const policy = describeConversation(asked, askedProject);
      // Legacy clients cannot supply the previous recipient required for a handoff.
      if (policy.scope === "project")
        throw new Refusal(
          "leader_is_project_wide",
          "A project’s chat is the agent it is with. Open that agent’s own chat instead.",
        );
      if (asked.archived)
        throw new Refusal("archived", "This conversation is archived.");
      const agentId = args.nullableString("agentId") ?? null;
      let createdHome = false;
      if (policy.workspace.kind === "task_workspace") {
        if (agentId === null)
          throw new Refusal(
            "bad_args",
            "A task-workspace chat requires an agent.",
          );
        const next = agents.require(agentId);
        if (next.systemRole !== null)
          throw new Refusal("unknown_agent", "Choose a regular agent.", {
            id: next.id,
          });
        await tasks.workspaceLocation(
          policy.workspace.taskId,
          policy.workspace.directoryId,
          next,
        );
        if (draft && drafts.get(id) === draft) {
          const project = projects.require(asked.projectId);
          if (project.kind === "agent_home" && project.ownerAgentId !== agentId)
            throw new Refusal(
              "not_your_home",
              "Choose the owner of this directory.",
            );
          if (draft.fork !== undefined && agentId !== asked.stewardId)
            throw new Refusal(
              "fork_agent_locked",
              "Send a message before switching agents on a forked chat.",
            );
          asked.stewardId = agentId;
          if (asked.nameSource === "agent") asked.name = next.name;
          asked.updatedAt = deps.now?.() ?? Date.now();
          wire.pushNow(`conversations.${id}`);
          return { conversation: draftSummary(asked) };
        }
      } else if (agentId !== null) {
        const next = agents.require(agentId);
        if (next.systemRole !== null)
          throw new Refusal("unknown_agent", "Choose a regular agent.", {
            id: next.id,
          });
        const bound = [projects.require(asked.projectId)];
        if (policy.migratesAgentHome) {
          createdHome = projects.homeOf(next.id) === undefined;
          const nextHome = agents.ensureHome(next.id);
          membersOn([nextHome], [agentId]);
          if (draft && drafts.get(id) === draft) {
            if (draft.fork !== undefined && agentId !== asked.stewardId)
              throw new Refusal(
                "fork_agent_locked",
                "Send a message before switching agents on a forked chat.",
              );
            const nextDir = projects.requirePrimary(nextHome);
            asked.projectId = nextHome.id;
            asked.directoryIds = [nextDir.id];
            asked.stewardId = agentId;
            if (asked.nameSource === "agent") asked.name = next.name;
            asked.updatedAt = deps.now?.() ?? Date.now();
            if (createdHome) wire.pushNow("projects");
            wire.pushNow(`conversations.${id}`);
            return { conversation: draftSummary(asked) };
          }
        } else {
          membersOn(bound, [agentId]);
        }
      } else if (draft) {
        throw new Refusal(
          "steward_required",
          "a bot answers as its one agent; there is nobody else to name",
        );
      }
      // The chat that is the global Leader's door is the global Leader because of who it is
      // with: another agent in it would be the global Leader without anyone choosing that.
      if (
        agentId !== null &&
        agentId !== engine.conversations.require(id).stewardId &&
        globalLeader()?.conversationId === id
      )
        throw new Refusal(
          "global_leader_chat",
          "This chat is the global Leader's door. Choose another door, or end it, before changing who it is with.",
          { conversationId: id },
        );
      await engine.appoint(id, agentId);
      wire.pushNow("channels");
      if (createdHome) wire.pushNow("projects");
      moved([id]);
      return { conversation: conversationNow(id) };
    }),
    // A second window opening the home page must get the same chat. The choice, creation and
    // binding are a single write.
    op(wire, "conversations", "ensureGlobalLeader", (args) => {
      const result = store.transaction(() => {
        const existing = globalLeader();
        if (existing) return { globalLeader: existing, created: false };
        const requested = args.optionalString("agentId");
        const initial =
          requested === undefined ? initialGlobalLeader() : undefined;
        // First setup seats nobody on a runtime no Leader session can be confined on: the one
        // it would have picked is named for the page to say why, and the person chooses.
        if (initial !== undefined && !agents.canLead(initial))
          throw new Refusal(
            "global_leader_required",
            `${initial.name} cannot be the global Leader. Choose an agent for the global Leader chat.`,
            { agentId: initial.id },
          );
        const agent =
          requested === undefined ? initial : agents.require(requested);
        if (!agent || agent.systemRole !== null)
          throw new Refusal(
            "global_leader_required",
            "Choose an agent for the global Leader chat.",
          );
        const chat = createFreeChat(agent);
        settings.set("leader.globalChat", chat.id);
        return {
          globalLeader: { conversationId: chat.id, agentId: agent.id },
          created: true,
        };
      });
      if (result.created) {
        engine.publishConversation(result.globalLeader.conversationId);
      }
      return { globalLeader: result.globalLeader };
    }),
    // Only an explicit Leader switch can move the same conversation across agents or machines.
    op(wire, "conversations", "switchGlobalLeader", async (args) => {
      const id = editableChat(args.string("conversationId"));
      const previous = args.string("previousAgentId");
      const agentId = args.string("agentId");
      const current = globalLeader();
      if (current?.conversationId !== id || current.agentId !== previous)
        throw new Refusal(
          "leader_changed",
          "The Leader changed. Select the agent again.",
        );
      if (previous === agentId) return { globalLeader: current };
      const next = agents.require(agentId);
      if (next.systemRole !== null)
        throw new Refusal(
          "global_leader_required",
          "Choose an ordinary agent for the Leader chat.",
        );
      const createdHome = projects.homeOf(next.id) === undefined;
      membersOn([agents.ensureHome(next.id)], [next.id]);
      await engine.appoint(id, next.id, "idleOnly");
      if (createdHome) wire.pushNow("projects");
      wire.pushNow("channels");
      moved([id]);
      return { globalLeader: { conversationId: id, agentId: next.id } };
    }),
    op(wire, "conversations", "send", (args) => send(args)),
    // A message the runtime is still holding for a later turn (`Session.queue`) can be taken
    // back until that turn starts. Anything else has already been said.
    op(wire, "conversations", "recall", async (args) => ({
      conversationId: args.string("conversationId"),
      recalled: await engine.recall(
        args.string("conversationId"),
        args.string("messageId"),
      ),
    })),
    op(wire, "conversations", "editQueuedLock", async (args) => {
      const conversationId = args.string("conversationId");
      const result = await engine.lockQueuedEdit(
        conversationId,
        args.string("messageId"),
      );
      return { conversationId, ...result };
    }),
    op(wire, "conversations", "editQueuedUnlock", (args) => {
      const conversationId = args.string("conversationId");
      return {
        conversationId,
        unlocked: engine.unlockQueuedEdit(
          conversationId,
          args.string("messageId"),
        ),
      };
    }),
    op(wire, "conversations", "editQueuedSave", (args) => {
      const conversationId = args.string("conversationId");
      const rawBlocks = args.raw("blocks");
      const blocks = Array.isArray(rawBlocks)
        ? (rawBlocks as [number, number][])
        : undefined;
      const result = engine.saveQueuedEdit(
        conversationId,
        args.string("messageId"),
        {
          text: args.string("text"),
          ...(blocks !== undefined ? { blocks } : {}),
        },
      );
      return { conversationId, ...result };
    }),
    // A one-seat chat can take a queued message back and deliver it into the turn under way.
    op(wire, "conversations", "deliverNow", async (args) => {
      const conversationId = args.string("conversationId");
      const landed = await engine.deliverNow(
        conversationId,
        args.string("messageId"),
      );
      return { conversationId, landed, delivered: landed !== "rejected" };
    }),
    op(wire, "conversations", "stop", async (args) => ({
      stopped: await engine.stop(
        args.string("conversationId"),
        args.optionalString("messageId"),
      ),
    })),
    // Retract a tail user message whose reply was stopped before producing any output.
    op(wire, "conversations", "retract", (args) =>
      engine.retract({
        conversationId: editableChat(args.string("conversationId")),
        messageId: args.string("messageId"),
        keepMessage: args.optionalBoolean("keepMessage"),
      }),
    ),
    op(
      wire,
      "conversations",
      "dictation",
      async (args) => {
        const id = args.string("conversationId");
        const draft = drafts.get(id);
        const conversation = draft?.chat ?? engine.conversations.require(id);
        const agentId = args.string("agentId");
        const project = projects.get(conversation.projectId);
        const memberCount = draft
          ? (conversation.stewardId ?? conversation.directAgentId)
            ? 1
            : 0
          : engine.conversations.participants(conversation.id).length;
        const isMember = draft
          ? (conversation.stewardId ?? conversation.directAgentId) === agentId
          : engine.conversations
              .participants(conversation.id)
              .some((one) => one.agentId === agentId);
        // A dictation is sent in a chat one agent answers.
        if (
          conversation.archived ||
          !isSoloChat(conversation, project, memberCount) ||
          (leaderOf(conversation, project) !== agentId && !isMember)
        )
          throw new Refusal("wrong_agent", "Choose an agent of this chat");
        const { runtime, cwd } = await conversationRuntime(
          agentId,
          conversation,
        );
        const data = args.optionalString("data");
        let input: DictationInput = { kind: "sources" };
        if (data !== undefined) {
          const location = args.string("location");
          if (
            location !== "cloud" &&
            location !== "host-local" &&
            location !== "unknown"
          )
            throw new Refusal(
              "invalid_location",
              "Select the recognizer location",
            );
          if (!validRecording(data))
            return { kind: "unavailable" as const, code: "invalid_audio" };
          input = { kind: "transcribe", id: args.string("id"), location, data };
        }
        if (runtime instanceof ThinRuntime)
          return runtime.runtimes.rpc(
            "runtime.dictation",
            { runtimeId: runtime.id, cwd, input },
            90000,
          );
        return dictate(runtime, cwd, input);
      },
      { unordered: true },
    ),
    op(
      wire,
      "conversations",
      "inventory",
      async (args) => {
        const kind = args.string("kind");
        if (
          kind !== "commands" &&
          kind !== "skills" &&
          kind !== "mcpServers" &&
          kind !== "tools"
        )
          throw new Refusal("bad_inventory", "Unknown inventory");
        const { runtime, cwd, machineId } = workspaceRuntime(
          args.string("agentId"),
          args.string("projectId"),
        );
        const result = await readList(runtime, cwd, kind);
        if (kind === "commands" && result.kind !== "ok") {
          const observed = sessions.observedCommands({
            machineId,
            runtime: runtime.id,
            cwd,
          });
          if (observed !== undefined) {
            return observedCommandList(
              observed.commands,
              observed.observedAt,
              result.kind === "unavailable",
            );
          }
        }
        return result;
      },
      { unordered: true },
    ),
    op(
      wire,
      "conversations",
      "commands",
      async (args) => {
        const id = args.string("conversationId");
        const draft = drafts.get(id);
        const conversation = draft?.chat ?? engine.conversations.require(id);
        const project = projects.get(conversation.projectId);
        const leader = leaderOf(conversation, project);
        // The commands of the agent a slash command would go to: who a message that names
        // nobody wakes. A chat whose agent is not there yet has none to list.
        if (leader === null) return { commands: [] };
        const { runtime, cwd, machineId } = await conversationRuntime(
          leader,
          conversation,
        );
        const sessionId = draft
          ? null
          : (engine.conversations.participant(conversation.id, leader)
              ?.sessionId ?? null);
        const observed = sessions.observedCommands({
          sessionId,
          machineId,
          runtime: runtime.id,
          cwd,
        });
        return readSlash(runtime, cwd, [], observed?.commands);
      },
      { unordered: true },
    ),
    op(wire, "conversations", "resetContext", async (args) => {
      const scope = args.optionalString("scope");
      if (scope !== undefined && scope !== "project")
        throw new Refusal("bad_scope", "scope is project, or left out", {
          scope,
        });
      return await engine.resetContext(
        editableChat(args.string("conversationId")),
        scope,
      );
    }),
    // A direct chat's runtime asked the person (`data.ask`). The answer goes to the runtime
    // through `Session.answerQuestion`, and the turn goes on.
    op(wire, "conversations", "answerAsk", async (args) => {
      const answer = parseChatAnswer(args.raw("answer"));
      if (answer === undefined)
        throw new Refusal(
          "bad_answer",
          "an answer is a choice, some text, or a decline",
        );
      return await engine.answerAsk({
        conversationId: args.string("conversationId"),
        messageId: args.string("messageId"),
        requestId: args.string("requestId"),
        answer,
      });
    }),
    op(wire, "conversations", "retry", (args) =>
      engine.retry(args.string("conversationId"), args.string("messageId")),
    ),
    // Edit a user message, drop what came after it, and re-run from there.
    op(wire, "conversations", "rewind", async (args) =>
      engine.rewind({
        conversationId: editableChat(args.string("conversationId")),
        messageId: args.string("messageId"),
        text: args.optionalString("text"),
      }),
    ),
    op(wire, "conversations", "read", (args) => {
      const id = args.string("conversationId");
      engine.conversations.require(id);
      engine.conversations.markRead(id, args.optionalInteger("seq") ?? 0);
      pushChats();
      wire.pushNow(`conversations.${id}`);
      return { conversation: conversationNow(id) };
    }),
    op(
      wire,
      "conversations",
      "history",
      (args) => {
        const id = args.string("conversationId");
        engine.conversations.require(id);
        const beforeSeq = args.optionalInteger("beforeSeq");
        const afterSeq = args.optionalInteger("afterSeq");
        const aroundMessageId = args.optionalString("aroundMessageId");
        const includeProcess = args.optionalBoolean("includeProcess");
        const limit = args.optionalInteger("limit");
        if (
          [beforeSeq, afterSeq, aroundMessageId].filter(
            (value) => value !== undefined,
          ).length > 1
        )
          throw new Refusal("bad_args", "Choose one history cursor");
        return views.history(id, {
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
          ...(afterSeq !== undefined ? { afterSeq } : {}),
          ...(aroundMessageId !== undefined ? { aroundMessageId } : {}),
          ...(includeProcess !== undefined ? { includeProcess } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
      },
      { unordered: true },
    ),
    /*
     * A file arrives a chunk at a time, and the last chunk makes it (`attachments.ts`): a phone
     * sends a screenshot over a link that drops, and a chunk sent again is the same chunk. What a
     * message carries is the ids `send` names, and a file nothing sends yet is a draft's: taken
     * back with `unattach`, or swept after a week.
     */
    op(wire, "conversations", "attach", async (args) => {
      const conversationId = args.string("conversationId");
      const draft = drafts.get(conversationId);
      const conversation =
        draft?.chat ?? engine.conversations.require(conversationId);
      return {
        attachment: await attachments.put(
          engine.attachmentOwner(conversation),
          {
            uploadId: args.string("uploadId"),
            name: args.string("name"),
            contentType: args.optionalString("contentType"),
            index: args.integer("index"),
            last: args.optionalBoolean("last"),
            data: args.string("data"),
          },
          draft?.uploads,
        ),
      };
    }),
    op(wire, "conversations", "unattach", async (args) => {
      const conversationId = args.string("conversationId");
      const draft = drafts.get(conversationId);
      const conversation =
        draft?.chat ?? engine.conversations.require(conversationId);
      return {
        removed: draft
          ? await drafts.unattach(conversationId, args.string("attachmentId"))
          : await attachments.drop(
              engine.attachmentOwner(conversation),
              args.string("attachmentId"),
            ),
      };
    }),
    op(
      wire,
      "conversations",
      "attachment",
      async (args) => {
        engine.conversations.require(args.string("conversationId"));
        const file = await attachments.read(args.string("attachmentId"));
        if (file === undefined)
          throw new Refusal("not_found", "there is no such file");
        return {
          contentType: file.attachment.contentType,
          data: (await attachmentBytes(file.path)).toString("base64"),
        };
      },
      { unordered: true },
    ),
    /**
     * Chunked attachment read over the Wire (symmetric with 384 KiB uploads) so relayed clients
     * can fetch images and files up to 20 MiB over the encrypted WebSocket without HTTP side-channels.
     */
    op(
      wire,
      "attachments",
      "readChunk",
      async (args) => {
        const file = await attachments.read(args.string("attachmentId"));
        if (file === undefined)
          throw new Refusal("not_found", "there is no such file");
        const offset = Math.max(0, args.optionalInteger("offset") ?? 0);
        const requested = args.optionalInteger("length") ?? ATTACH_CHUNK_BYTES;
        const length = Math.max(1, Math.min(requested, ATTACH_CHUNK_BYTES));
        const size = file.attachment.size;
        if (offset >= size) {
          return {
            id: file.attachment.id,
            name: file.attachment.name,
            contentType: file.attachment.contentType,
            size,
            offset,
            data: "",
            done: true,
          };
        }
        const toRead = Math.min(length, size - offset);
        const buf = Buffer.alloc(toRead);
        const handle = await openFile(file.path, "r");
        try {
          const { bytesRead } = await handle.read(buf, 0, toRead, offset);
          const slice = buf.subarray(0, bytesRead);
          return {
            id: file.attachment.id,
            name: file.attachment.name,
            contentType: file.attachment.contentType,
            size,
            offset,
            data: slice.toString("base64"),
            done: offset + bytesRead >= size,
          };
        } finally {
          await handle.close();
        }
      },
      { unordered: true },
    ),
  );

  /* ---------------------------------------------------------------- sessions */

  const sessionOf = (args: Args): SessionRecord =>
    sessions.require(args.string("session"));
  /**
   * The chat a session is looked at from. A chat's own session is that chat's. An instance of
   * an agent's context in a project is no chat's: it is the one of the chat whose turn is under
   * way in it, or else the agent's direct chat, or the first of the project's chats whose member
   * row points at it.
   */
  const sessionChat = (
    source: SessionRecord,
  ): ConversationRecord | undefined => {
    if (source.conversationId !== null)
      return engine.conversations.get(source.conversationId);
    if (source.projectId === null) return undefined;
    const speaking = sessions.chatOf(source);
    const spoken =
      speaking === null ? undefined : engine.conversations.get(speaking);
    if (spoken !== undefined) return spoken;
    const direct = engine.conversations.directOf(
      source.projectId,
      source.agentId,
    );
    if (
      direct !== undefined &&
      engine.conversations.participant(direct.id, source.agentId)?.sessionId ===
        source.id
    )
      return direct;
    const mark = engine.conversations
      .participantsOfProject(source.projectId, source.agentId)
      .find((one) => one.sessionId === source.id);
    return mark === undefined
      ? undefined
      : engine.conversations.get(mark.conversationId);
  };

  const sourceOf = (args: Args) => {
    const source = sessionOf(args);
    if (
      source.retired ||
      source.purpose !== "chat" ||
      (source.conversationId === null && source.projectId === null) ||
      source.taskId !== null
    )
      throw new Refusal("inactive_session", "Choose an active chat session");
    const found = sessionChat(source);
    if (found === undefined)
      throw new Refusal("inactive_session", "Choose an active chat session");
    const chat = found;
    const member = engine.conversations.participant(chat.id, source.agentId);
    const agent = agents.require(source.agentId);
    if (
      chat.archived ||
      member?.sessionId !== source.id ||
      agent.runtime !== source.runtime
    )
      throw new Refusal("inactive_session", "The chat session has changed");
    const bound = [projects.require(chat.projectId)];
    const policy = describeConversation(chat, bound[0], {
      globalLeaderId: globalLeader()?.conversationId,
    });
    if (policy.workspace.kind !== "task_workspace") {
      membersOn(bound, [agent.id]);
    } else if (agent.machineId && agent.machineId !== primary.id) {
      ssh.requireRuntimes(agent.machineId);
    }
    return { source, chat, agent, bound, policy };
  };
  offs.push(
    op(
      wire,
      "sessions",
      "subagent",
      async (args) => {
        const { source, chat, agent } = sourceOf(args);
        const live = sessions.live(source.id);
        if (!live || live.gone)
          throw new Refusal(
            "inactive_session",
            "Send a message to reopen the chat first",
          );
        const action = args.string("action");
        if (action === "spawn") {
          const task = args.string("text").trim();
          if (task.length > 64000)
            throw new Refusal("task_too_long", "Task too long");
          const machine = agent.machineId ?? primary.id;
          const runtimeId = args.optionalString("runtime") ?? source.runtime;
          const runtime = await sessions.runtimeForSubagent(machine, runtimeId);
          if (!runtime) throw new Refusal("unknown_runtime", "Unknown runtime");
          let remoteProfile:
            | { readonly id: string; readonly sharedHostAssets?: boolean }
            | undefined;
          let localProfileId: string | undefined;
          let localProfileEnv:
            | import("@yuki/runtimes").ProfileEnvOverlay
            | undefined;
          if (agent.profileId && runtimeId === source.runtime) {
            const profile = runtimeProfiles.requireFor(
              agent.profileId,
              machine,
              runtimeId,
            );
            const isSsh =
              runtime instanceof ThinRuntime &&
              runtime.runtimes.machineId !== primary.id;
            if (isSsh) {
              remoteProfile = {
                id: profile.id,
                sharedHostAssets: profile.sharedHostAssets,
              };
            } else {
              const prepared = await runtimeProfiles.prepareLocal(profile);
              localProfileId = profile.id;
              localProfileEnv = prepared.env;
            }
          }
          const withLocalEnv = <R extends typeof runtime>(base: R): R =>
            localProfileEnv === undefined
              ? base
              : Object.assign(Object.create(base) as R, {
                  session: async (
                    installation: Parameters<R["session"]>[0],
                    options: Parameters<R["session"]>[1],
                  ) =>
                    await base.session(installation, {
                      ...options,
                      env: applyProfileEnvOverlay(options.env, localProfileEnv),
                    }),
                });
          const id = await live.children.spawn(
            withLocalEnv(runtime),
            source.cwd,
            runtimeId === source.runtime ? source.model : null,
            task,
            runtime instanceof ThinRuntime
              ? {
                  forHostId: (childId) =>
                    withLocalEnv(
                      runtime.forHostId(
                        `subagent:${source.id}:${childId}`,
                        remoteProfile
                          ? { profile: remoteProfile }
                          : localProfileId
                            ? { profileId: localProfileId }
                            : undefined,
                      ),
                    ),
                }
              : undefined,
          );
          return { id };
        }
        const id = args.string("id");
        await live.children.control(
          id,
          action,
          args.optionalString("text"),
          args.optionalInteger("turn"),
          async (report) => {
            await engine.send({
              conversationId: chat.id,
              text: report,
              mentions: [agent.id],
              mode: "queue",
            });
          },
        );
        return { id };
      },
      { unordered: true },
    ),
    op(
      wire,
      "sessions",
      "exportVoyage",
      async (args) => {
        const { source } = sourceOf(args);
        if (args.optionalBoolean("confirmed") !== true)
          throw new Refusal(
            "confirmation_required",
            "Confirm the export first",
          );
        const live = sessions.live(source.id);
        if (!live || live.gone)
          throw new Refusal(
            "inactive_session",
            "Send a message to reopen the chat first",
          );
        return exportVoyage(deps.dataDir, source, live.session);
      },
      { unordered: true },
    ),
    op(
      wire,
      "sessions",
      "nativeActions",
      async (args) => {
        const { source, agent, policy } = sourceOf(args);
        const available = await sessions.nativeActions(source, agent);
        return policy.canFork ? available : { ...available, fork: false };
      },
      { unordered: true },
    ),
    op(
      wire,
      "sessions",
      "structuredOutput",
      async (args) => {
        const { source, agent, chat } = sourceOf(args);
        const request = structuredRequest(args.string("schema"));
        const prompt = args.string("prompt");
        if (prompt.length > 64_000)
          throw new Refusal("question_too_long", "Prompt too long");
        const result = await sessions.oneshot(agent, {
          conversationId: chat.id,
          cwd: source.cwd,
          prompt,
          outputSchema: request.schema,
          name: "JSON",
          timeoutMs: 120_000,
        });
        if (result.end.status !== "completed")
          throw new Refusal(
            "structured_failed",
            result.timedOut
              ? "The JSON request timed out"
              : "The JSON request failed",
          );
        return {
          json: request.result(
            result.structuredOutput,
            result.text,
            source.runtime,
          ),
        };
      },
      { unordered: true },
    ),
    op(wire, "sessions", "fork", async (args) => {
      const { source, chat, agent, bound, policy } = sourceOf(args);
      if (!policy.canFork)
        throw new Refusal(
          "fork_unavailable",
          "This conversation cannot be forked.",
        );
      const name = args.string("name").trim();
      if (name.length > 160 || name.includes("\0"))
        throw new Refusal("invalid_name", "Use a name of up to 160 characters");
      if (!source.nativeId || sessions.live(source.id)?.running)
        throw new Refusal(
          "session_busy",
          "Wait for the current reply to finish",
        );
      const messageId = args.optionalString("messageId");
      let forkThrough: string | undefined;
      if (messageId !== undefined) {
        const row = engine.timeline.get(messageId);
        if (
          row?.conversationId !== chat.id ||
          row.agentId !== agent.id ||
          row.author !== "agent" ||
          row.status !== "done" ||
          row.data.forkSession !== source.id ||
          typeof row.data.forkAnchor !== "string" ||
          !row.data.forkAnchor.trim()
        )
          throw new Refusal(
            "fork_unavailable",
            "This reply has no fork point in the current session",
          );
        forkThrough = row.data.forkAnchor;
      }
      const available = await sessions.nativeActions(source, agent);
      if (!available.fork)
        throw new Refusal(
          "fork_unavailable",
          "This runtime does not support forking sessions.",
        );
      let resolvedCwd = source.cwd;
      if (policy.workspace.kind === "task_workspace") {
        const loc = await tasks.workspaceLocation(
          policy.workspace.taskId,
          policy.workspace.directoryId,
          agent,
        );
        resolvedCwd = loc.cwd;
      }
      const directories = chat.directoryIds
        .map((dirId) => projects.directory(dirId))
        .filter((one): one is DirectoryRecord => one !== undefined);
      // Strictly inherit the source conversation's scope and workspace binding so forks never
      // escape their class (e.g. task-workspace -> task-workspace, project -> project, free -> free).
      // Persisted only when the first message is sent; closing/discarding drops it cleanly.
      const child =
        policy.workspace.kind === "task_workspace"
          ? engine.conversations.draft(
              {
                name,
                agentIds: [agent.id],
                directoryIds: chat.directoryIds,
                stewardId: agent.id,
                ownContext: true,
              },
              {
                workspaceTaskId: policy.workspace.taskId,
                ...(policy.workspace.directoryId === undefined
                  ? {}
                  : { workspaceDirectoryId: policy.workspace.directoryId }),
                project: bound[0]!,
                directories,
                agentOf,
              },
            )
          : policy.scope === "project"
            ? engine.conversations.draft(
                {
                  name,
                  agentIds: [agent.id],
                  directoryIds: chat.directoryIds,
                  directAgentId: agent.id,
                  stewardId: agent.id,
                  ownContext: true,
                },
                {
                  project: bound[0]!,
                  directories,
                  agentOf,
                },
              )
            : engine.conversations.draft(
                {
                  name,
                  agentIds: [agent.id],
                  directoryIds: chat.directoryIds,
                  stewardId: agent.id,
                  ownContext: true,
                },
                {
                  project: bound[0]!,
                  directories,
                  agentOf,
                },
              );
      const additionalDirectories =
        policy.workspace.kind === "task_workspace"
          ? []
          : chat.directoryIds
              .slice(1)
              .map((dirId) => projects.directory(dirId)?.path)
              .filter((path): path is string => path !== undefined);
      showConversation(child.id);
      drafts.register({
        chat: child,
        close: () => hideConversation(child.id),
        fork: {
          sourceSessionId: source.id,
          forkFrom: source.nativeId,
          ...(forkThrough === undefined ? {} : { forkThrough }),
          cwd: resolvedCwd,
          restrictFork: false,
          additionalDirectories,
        },
      });
      return { conversationId: child.id, name, draft: true as const };
    }),
    op(wire, "sessions", "setGoal", async (args) => {
      const budget = args.optionalInteger("tokenBudget");
      const status = args.optionalString("status");
      return {
        set: await sessions.setGoal(sessionOf(args).id, {
          objective: args.string("objective"),
          ...(status !== undefined ? { status } : {}),
          ...(budget === undefined ? {} : { tokenBudget: budget }),
        }),
      };
    }),
    op(wire, "sessions", "clearGoal", async (args) => ({
      cleared: await sessions.clearGoal(sessionOf(args).id),
    })),
    op(
      wire,
      "sessions",
      "resources",
      async (args) => ({
        resources: await sessions.resources(sessionOf(args).id),
      }),
      { unordered: true },
    ),
    op(
      wire,
      "sessions",
      "nativeFile",
      async (args) => ({
        path: await sessions.nativeFile(sessionOf(args).id),
      }),
      { unordered: true },
    ),
    op(wire, "sessions", "stopTask", async (args) => ({
      stopped: await sessions.stopTask(
        sessionOf(args).id,
        args.string("taskId"),
      ),
    })),
    op(
      wire,
      "sessions",
      "breakdown",
      async (args) =>
        await sessions.breakdownReport(sessionOf(args).id, {
          includeRuntime: args.optionalBoolean("includeRuntime") ?? true,
        }),
      { unordered: true },
    ),
    op(wire, "sessions", "resync", (args) => {
      const record = sessionOf(args);
      wire.pushNow(`sessions.${record.id}`);
      return { session: record.id };
    }),
    op(
      wire,
      "sessions",
      "history",
      (args) =>
        sessions.history(
          sessionOf(args),
          args.optionalInteger("beforeSeq"),
          args.optionalInteger("limit"),
        ),
      { unordered: true },
    ),
    op(
      wire,
      "sessions",
      "image",
      (args) => {
        const image = sessions.image(
          sessionOf(args),
          args.string("entryId"),
          args.optionalInteger("index") ?? -1,
        );
        if (image === undefined)
          throw new Refusal(
            "not_found",
            "there is no such picture in that message",
          );
        return image;
      },
      { unordered: true },
    ),
    op(
      wire,
      "sessions",
      "nativeChildDetail",
      (args) => {
        const sessionId = args.string("session");
        const record = sessions.get(sessionId);
        if (record === undefined || record.retired) {
          throw new Refusal("not_found", "Session not found");
        }
        const taskId = args.optionalString("taskId");
        if (taskId !== undefined && record.taskId !== taskId) {
          throw new Refusal(
            "forbidden",
            "Session does not belong to this task",
          );
        }
        const conversationId = args.optionalString("conversationId");
        if (conversationId !== undefined) {
          const ownsConversation =
            record.conversationId === conversationId ||
            (record.projectId !== null &&
              engine.conversations.participant(conversationId, record.agentId)
                ?.sessionId === record.id);
          if (!ownsConversation) {
            throw new Refusal(
              "forbidden",
              "Session does not belong to this conversation",
            );
          }
        }
        const childKey = args.string("childKey");
        const afterSeq = args.optionalInteger("afterSeq");
        const detail = sessions.nativeChildDetail(
          record.id,
          childKey,
          afterSeq,
        );
        if (detail === undefined) {
          throw new Refusal("not_found", "Subagent not found");
        }
        return detail;
      },
      { unordered: true },
    ),
  );

  // The client selects a machine, never a binary, a download origin or a path.
  const installing = new Set<string>();
  const localLayerGuard = createLayerGuard();
  const layerDetailed = async (
    machineId: string,
    action: LayerAction | "guide",
  ): Promise<LayerGuide & { detail?: string }> => {
    if (installing.has(machineId)) return { status: "installing" };
    if (action === "install") installing.add(machineId);
    try {
      const local = machineId === primary.id;
      if (!local && !ssh.byMachine(machineId))
        throw new Refusal("unknown_machine", "Unknown machine");
      if (!local && !ssh.online(machineId)) return { status: "offline" };
      const program = local ? undefined : ssh.requireProgram(machineId);
      if (program && !program.hello.capabilities.includes("worktree.layerfs"))
        return { status: "upgrade" };

      // Check the execution machine before consulting any distribution source.
      // An installed program (or admin policy) also works with a broken catalog.
      const inspect = async (): Promise<LayerGuide> => {
        if (!program)
          return action === "guide"
            ? layerGuide(deps.worktreesDir, {}, localLayerGuard)
            : {
                status: await manageLayer(
                  deps.worktreesDir,
                  "status",
                  {},
                  undefined,
                  undefined,
                  localLayerGuard,
                ),
              };
        if (
          action === "guide" &&
          program.hello.capabilities.includes("worktree.layerGuide")
        )
          return program.request(
            "worktree.layerGuide",
            { packages: {} },
            15_000,
          );
        return {
          status: await program.request(
            "worktree.layerfs",
            { action: "status", packages: {} },
            15_000,
          ),
        };
      };
      const state = action === "disable" ? undefined : await inspect();
      const target = program
        ? program.hello.platform + "-" + program.hello.arch
        : process.platform + "-" + process.arch;
      const pin =
        state?.status === "noPackage"
          ? (await layerPackages(deps.dataDir, releasePackages))[target]
          : undefined;
      if (state && pin) state.status = "installable";
      if (action === "status" || action === "guide")
        return state ?? { status: "failed" };
      if (
        state &&
        !["automatic", "available", "disabled", "installable"].includes(
          state.status,
        )
      )
        return state;
      const packages = pin ? { [target]: pin } : {};
      if (!program)
        return manageLayerDetailed(
          deps.worktreesDir,
          action,
          packages,
          undefined,
          layerPackageDir(deps.dataDir),
          localLayerGuard,
        );
      const connected = () => ssh.program(machineId) === program;
      if (!connected()) return { status: "offline" };
      if (pin?.url === "") {
        const link = ssh.linkOf(machineId);
        if (!link) return { status: "offline" };
        try {
          await sendLayerPackage(
            link,
            layerPackageDir(deps.dataDir),
            pin.sha256,
          );
        } catch {
          return { status: connected() ? "downloadFailed" : "offline" };
        }
        if (!connected()) return { status: "offline" };
      }
      return {
        status: await program.request(
          "worktree.layerfs",
          { action, packages },
          action === "install" ? 30 * 60_000 : 15_000,
        ),
      };
    } catch (error) {
      if (
        machineId !== primary.id &&
        ssh.byMachine(machineId) &&
        !ssh.online(machineId)
      )
        return { status: "offline" };
      throw error;
    } finally {
      if (action === "install") installing.delete(machineId);
    }
  };
  const layer = async (
    machineId: string,
    action: LayerAction | "guide",
  ): Promise<LayerGuide> => {
    const { detail: _detail, ...guide } = await layerDetailed(
      machineId,
      action,
    );
    return guide;
  };
  const layerMachineLabel = (machineId: string): string =>
    machineId === primary.id
      ? primary.name
      : (ssh.byMachine(machineId)?.label ?? machineId);
  const layerChat = createLayerInstallChat({
    primaryId: primary.id,
    agents,
    projects,
    settings,
    engine,
    defaultAgent,
    globalLeaderAgent: () => globalLeader()?.agentId ?? null,
    machineLabel: layerMachineLabel,
    inspectTarget: async (machineId) => {
      const local = machineId === primary.id;
      if (!local && !ssh.byMachine(machineId))
        throw new Refusal("unknown_machine", "Unknown machine");
      if (local) {
        if (
          store.value(
            "SELECT status FROM machine WHERE id=? AND kind='primary'",
            machineId,
          ) !== "online"
        )
          throw new Refusal("machine_offline", "The primary is offline.", {
            machineId,
          });
      } else if (!ssh.online(machineId)) {
        throw new Refusal("machine_offline", "The machine is offline.", {
          machineId,
        });
      }
      const guide = await layer(machineId, "guide");
      const program = local ? undefined : ssh.program(machineId);
      const remoteHome = local
        ? undefined
        : store.value<string | null>(
            "SELECT home FROM machine WHERE id = ?",
            machineId,
          );
      const remoteBase = remoteHome
        ? `${remoteHome.replace(/\/+$/, "")}/.yuki-remote/worktrees/.layerfs`
        : "~/.yuki-remote/worktrees/.layerfs";
      return {
        machineId,
        machineName: layerMachineLabel(machineId),
        platform: program ? program.hello.platform : process.platform,
        arch: program ? program.hello.arch : process.arch,
        installDir:
          guide.installDir ??
          (local
            ? managedLayerDir(deps.worktreesDir)
            : `${remoteBase}/tools/local`),
        buildDir:
          guide.buildDir ??
          (local
            ? managedLayerBuildDir(deps.worktreesDir)
            : `${remoteBase}/build`),
        guide,
      };
    },
    createFreeChat,
    publishConversation: (conversationId) => {
      engine.publishConversation(conversationId);
      wire.pushNow(`conversations.${conversationId}`);
    },
    checkStatus: async (machineId) => (await layer(machineId, "status")).status,
    verifyAndEnable: (machineId) => layerDetailed(machineId, "install"),
    notifyChanged: (conversationId) => moved([conversationId]),
    warn: deps.warn,
  });
  onLayerReply = (conversationId) => {
    void layerChat.onReply(conversationId);
  };
  offs.push(
    op(wire, "layerfs", "installChat", (args) => layerChat.open(args), {
      unordered: true,
    }),
    op(
      wire,
      "layerfs",
      "installTask",
      (args) =>
        installTask(
          {
            primary,
            store,
            agents,
            projects,
            sessions,
            board: tasks.board,
            defaultAgent,
            missing: async () =>
              (await layer(primary.id, "status")).status === "noPackage",
          },
          args,
        ),
      { unordered: true },
    ),
    op(
      wire,
      "layerfs",
      "guide",
      (args) => layer(args.string("machineId"), "guide"),
      { unordered: true },
    ),
    op(
      wire,
      "layerfs",
      "status",
      async (args) => (await layer(args.string("machineId"), "status")).status,
      { unordered: true },
    ),
    op(
      wire,
      "layerfs",
      "install",
      async (args) => (await layer(args.string("machineId"), "install")).status,
      { unordered: true },
    ),
    op(
      wire,
      "layerfs",
      "disable",
      async (args) => (await layer(args.string("machineId"), "disable")).status,
      { unordered: true },
    ),
    op(
      wire,
      "layerfs",
      "setLimit",
      async (args) => {
        const { machineId, result } = await setLayerLimit(
          { primary, worktreesDir: deps.worktreesDir, ssh },
          args,
        );
        if (result.slots !== undefined) {
          tasks.updateLayerSlots(machineId, result.slots);
        }
        return result;
      },
      { unordered: true },
    ),
  );
  offs.push(
    deps.rustAcceleration.register(),
    op(
      wire,
      "rustAcceleration",
      "status",
      async (args) => ({
        host: await deps.rustAcceleration.status(
          args.nullableString("machineId"),
          { checkLatest: args.optionalBoolean("checkLatest") === true },
        ),
      }),
      { unordered: true },
    ),
    op(
      wire,
      "rustAcceleration",
      "setEnabled",
      async (args) => {
        const enabled = args.optionalBoolean("enabled");
        if (enabled === undefined) {
          throw new Refusal(
            "invalid_args",
            "rustAcceleration.setEnabled needs enabled (true or false)",
          );
        }
        return {
          host: await deps.rustAcceleration.setEnabled(
            args.nullableString("machineId"),
            enabled,
          ),
        };
      },
      { unordered: true },
    ),
    op(
      wire,
      "rustAcceleration",
      "install",
      async (args) => ({
        host: await deps.rustAcceleration.install(
          args.nullableString("machineId"),
          args.optionalString("version"),
        ),
      }),
      { unordered: true },
    ),
    op(
      wire,
      "rustAcceleration",
      "update",
      async (args) =>
        await deps.rustAcceleration.update(
          args.nullableString("machineId"),
          args.optionalString("version"),
        ),
      { unordered: true },
    ),
    op(
      wire,
      "rustAcceleration",
      "rollback",
      async (args) => ({
        host: await deps.rustAcceleration.rollback(
          args.nullableString("machineId"),
          args.optionalString("version"),
        ),
      }),
      { unordered: true },
    ),
    op(
      wire,
      "rustAcceleration",
      "uninstall",
      async (args) => ({
        host: await deps.rustAcceleration.uninstall(
          args.nullableString("machineId"),
          args.optionalBoolean("removeCache") === true,
        ),
      }),
      { unordered: true },
    ),
  );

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

  offs.push(
    places.register(),
    tasks.register(),
    ssh.register(),
    schedules.register(),
    prompts.register(),
    registerPluginsWire({
      wire,
      plugins,
      settings,
      defaultEnabled: BUILTIN_PLUGIN_DEFAULTS,
      warn: deps.warn,
    }),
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
    dispose(): void {
      machineResources.stop();
      disposeMemory();
      void plugins.stop();
      channels.dispose();
      for (const off of offs.reverse()) off();
    },
  };
}

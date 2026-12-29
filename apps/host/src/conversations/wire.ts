import {
  type ConversationArgs,
  type GlobalLeaderView,
  type MessageArtifactCitation,
  ATTACH_CHUNK_BYTES,
  parseChatAnswer,
  type DictationInput,
  type ConversationSummary,
  type SendResult,
} from "@yuki/client-contracts";
import { open as openFile } from "node:fs/promises";
import { type Agents, scopedModel, type AgentSnapshot } from "../agents";
import { type Artifacts } from "../artifacts";
import { attachmentBytes, type Attachments } from "../attachments";
import { type Args, op, Refusal } from "@yuki/host-core/wire";
import { type Engine } from "../conversations/engine";
import { type ConversationRecord } from "../conversations/store";
import { dictate, validRecording } from "@yuki/runtimes";
import { ThinRuntime } from "../ssh/thin-runtime";
import {
  observedCommandList,
  readList,
  readSlash,
} from "../conversations/inventory";
import {
  type ChatTitles,
  namingSettings,
  saveChatSettings,
} from "../conversations/title";
import { type Views } from "../conversations/views";
import { registerReplySuggestions } from "./reply-suggestions";
import { type MachineRecord } from "../machines";
import {
  agentOtherMachine,
  machineCheckoutMissing,
  type DirectoryRecord,
  type ProjectRecord,
  type Projects,
} from "../projects";
import { type Sessions } from "../sessions";
import {
  describeConversation,
  directRecipient,
  isSoloChat,
  leaderOf,
} from "../conversations/scope";
import type { SwarmService } from "../swarms";
import { type ConversationDrafts } from "../conversations/drafts";
import { type Settings } from "../settings";
import { type Store } from "@yuki/host-core/store";
import { type Tasks } from "../tasks";
import { type Wire } from "@yuki/host-core/pipe/wire-service";
import type { ResolvedConversationRuntime } from "./runtimes";
import { slashCatalog } from "./slash";

interface ConversationWireDeps {
  drafts: ConversationDrafts;
  engine: Engine;
  projects: Projects;
  views: Views;
  agents: Agents;
  agentOf: (agentId: string) => AgentSnapshot | undefined;
  settings: Settings;
  primary: MachineRecord;
  defaultAgent: () => unknown;
  artifacts: Artifacts;
  tasks: Tasks;
  offs: (() => void)[];
  wire: Wire;
  store: Store;
  registerMemory: () => (() => void)[];
  pushChats: () => void;
  titles: ChatTitles;
  moved: (conversationIds: readonly string[]) => void;
  globalLeader: () => GlobalLeaderView | null;
  checkIdle: (chat: ConversationRecord) => void;
  deps: { now?: (() => number) | undefined };
  conversationRuntime: (
    agentId: string,
    conversation: ConversationRecord,
  ) => Promise<ResolvedConversationRuntime>;
  workspaceRuntime: (
    agentId: string,
    projectId: string,
  ) => ResolvedConversationRuntime;
  sessions: Sessions;
  attachments: Attachments;
  membersOn: (
    projectList: readonly ProjectRecord[],
    agentIds: readonly string[],
  ) => void;
  showConversation: (id: string) => void;
  hideConversation: (id: string) => void;
  draftSummary: (chat: ConversationRecord) => ReturnType<Views["summary"]>;
  swarms?: Pick<SwarmService, "syncMemberModel"> | undefined;
}

export function registerConversationWire({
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
}: ConversationWireDeps) {
  // Membership, title and history of an execution chat or Swarm worker belong to its task.
  const nonTaskChat = (id: string): string => {
    const chat = drafts.get(id)?.chat ?? engine.conversations.get(id);
    if (
      chat !== undefined &&
      describeConversation(chat, projects.get(chat.projectId)).scope === "task"
    ) {
      throw new Refusal(
        "task_chat",
        "This conversation is managed by its task.",
      );
    }
    return id;
  };
  const editableChat = (id: string): string => {
    const chat = drafts.get(id)?.chat ?? engine.conversations.get(id);
    if (
      chat !== undefined &&
      !describeConversation(chat, projects.get(chat.projectId)).canUpdateMeta
    ) {
      throw new Refusal(
        "task_chat",
        "This conversation is managed by its task.",
      );
    }
    return id;
  };
  const conversationNow = (id: string): ConversationSummary =>
    views.summary(engine.conversations.require(id));

  /** A free chat starts in its agent's own directory, including the global Leader's chat. */
  const draftFreeChat = (
    agent: AgentSnapshot,
    name?: string,
    stewardId?: string | null,
  ): ConversationRecord => {
    const project = agents.ensureHome(agent.id);
    const directory = projects.requirePrimary(project);
    membersOn([project], [agent.id]);
    return engine.conversations.draft(
      {
        directoryIds: [directory.id],
        agentIds: [agent.id],
        name,
        stewardId,
      },
      { project, directories: [directory], agentOf },
    );
  };
  const createFreeChat = (
    agent: AgentSnapshot,
    name?: string,
    stewardId?: string | null,
  ): ConversationRecord => {
    const chat = draftFreeChat(agent, name, stewardId);
    engine.conversations.insertDraft(chat, [agent.id]);
    return chat;
  };
  const createFreeChatDraft = (
    agent: AgentSnapshot,
    name?: string,
    stewardId?: string | null,
  ): ConversationRecord => {
    const chat = draftFreeChat(agent, name, stewardId);
    showConversation(chat.id);
    drafts.register({
      chat,
      close: () => {
        hideConversation(chat.id);
      },
    });
    return chat;
  };

  /** Only on first setup: a stored null means the user deliberately cleared the entry.
   * Never implicitly grant an SSH agent the cross-project view, nor seat one that cannot be a
   * Leader (`ensureGlobalLeader` names it and asks): another is never picked in its place. */
  const initialGlobalLeader = (): AgentSnapshot | undefined => {
    // Anything kept under the key counts, a value that cannot be read included: it is not known
    // that nobody chose, so nobody is granted.
    if (settings.has("leader.globalChat")) {
      return undefined;
    }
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
    if (project.kind !== "project") {
      throw new Refusal("project_required", "Choose a project");
    }
    if (project.archived) {
      throw new Refusal("project_archived", "Restore the project first.", {
        projectId: project.id,
      });
    }
    if (agentId === null || agentId === "") {
      throw new Refusal("agent_required", "Choose an agent for this chat.", {
        projectId: project.id,
      });
    }
    const agent = agents.require(agentId);
    if (agent.systemRole) {
      throw new Refusal("unknown_agent", "Choose a project agent.", {
        id: agentId,
      });
    }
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
  ): ConversationRecord => {
    const spec = prepareProjectChat(project, agentId, name);
    return engine.conversations.create(spec.input, spec.deps);
  };
  const projectChatDraft = (
    project: ProjectRecord,
    agentId: string | null,
    name?: string,
  ): ConversationRecord => {
    const spec = prepareProjectChat(project, agentId, name);
    const chat = engine.conversations.draft(spec.input, spec.deps);
    showConversation(chat.id);
    drafts.register({
      chat,
      close: () => {
        hideConversation(chat.id);
      },
    });
    return chat;
  };

  // The project main chat is no longer an address: every message says its conversation.
  const send = async (
    args: Args<ConversationArgs["send"]>,
  ): Promise<SendResult> => {
    const mode = args.optionalString("mode");
    if (mode !== undefined && mode !== "queue" && mode !== "steer") {
      throw new Refusal("unknown_mode", `${mode} is not a way to send`, {
        mode,
      });
    }
    const blocks = args.raw("blocks");
    const rawArtifactRefs = args.raw("artifactRefs");
    let artifactRefs: MessageArtifactCitation[] | undefined;
    if (rawArtifactRefs !== undefined) {
      if (!Array.isArray(rawArtifactRefs)) {
        throw new Refusal("bad_args", "artifactRefs must be a list");
      }
      artifactRefs = [];
      for (const item of rawArtifactRefs) {
        if (typeof item !== "object" || item === null) {
          throw new Refusal("bad_args", "each artifactRef must be an object");
        }
        const rec = item as Record<string, unknown>;
        const artifactId =
          typeof rec.artifactId === "string" ? rec.artifactId.trim() : "";
        if (artifactId === "") {
          throw new Refusal("bad_args", "artifactRef needs artifactId");
        }
        const found = artifacts.get(artifactId);
        const rawVer = rec.version;
        if (
          rawVer !== undefined &&
          (typeof rawVer !== "number" ||
            !Number.isInteger(rawVer) ||
            rawVer < 1)
        ) {
          throw new Refusal(
            "bad_args",
            "artifactRef.version must be a positive integer",
          );
        }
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
      const steward =
        conv?.stewardId !== undefined &&
        conv.stewardId !== null &&
        conv.stewardId !== ""
          ? agents.get(conv.stewardId)
          : undefined;
      if (!steward) {
        throw new Refusal("no_agent", "No agent is assigned to this session.");
      }
      await tasks.workspaceLocation(
        policy.workspace.taskId,
        policy.workspace.directoryId,
        steward,
      );
    }
    // A concurrent send may have saved the draft during the directory check.
    // Never use that check for a replacement draft with the same id.
    const pending = drafts.get(targetId);
    if (pending && pending !== initial) {
      throw new Refusal("no_workspace", "This workspace is unavailable");
    }
    return engine.send(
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
  );
  offs.push(
    op(wire, "conversations", "discardDraft", (args) => ({
      discarded: drafts.discard(args.string("conversationId")),
    })),
  );
  offs.push(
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
        ) {
          throw new Refusal("bad_args", "workspaceTask must be an object");
        }
        const wt = rawWorkspaceTask as Record<string, unknown>;
        if (typeof wt.taskId !== "string" || wt.taskId.trim() === "") {
          throw new Refusal("bad_args", "workspaceTask.taskId is required");
        }
        if (wt.cwd !== undefined || wt.path !== undefined) {
          throw new Refusal(
            "bad_args",
            "Task workspace chats never accept a client path",
          );
        }
        const requested = new Set(agentIds);
        if (named !== undefined && named !== null && named !== "") {
          requested.add(named);
        }
        if (requested.size > 1) {
          throw new Refusal("one_agent", "A free chat has one agent.", {
            count: requested.size,
          });
        }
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
        const ownerId = (givenProjectId ?? "") || legacy[0];
        if (ownerId !== undefined && ownerId !== "") {
          if (
            legacy[0] !== undefined &&
            legacy[0] !== "" &&
            legacy[0] !== ownerId
          ) {
            throw new TypeError(
              "conversations.create: projectId is to be the first of projectIds",
            );
          }
          if (namedDirectories.length > 0 && legacy.length > 1) {
            throw new TypeError(
              "Specify directoryIds or legacy projectIds, not both",
            );
          }
          directories =
            legacy.length > 1
              ? projects.legacyDirectories(legacy, true)
              : projects.selection(ownerId, namedDirectories);
          project = projects.require(ownerId);
        } else if (namedDirectories.length) {
          const owners = projects.projectsOfDirectory(namedDirectories[0]!);
          if (owners.length !== 1) {
            throw new Refusal(
              "project_required",
              "Specify the project for these directories",
            );
          }
          project = owners[0]!;
          directories = projects.selection(project.id, namedDirectories);
        } else {
          // No project: a free chat with the one agent named, in that agent's own directory.
          if (agentIds.length === 0) {
            throw new Refusal(
              "no_members",
              "a conversation needs at least one member",
            );
          }
          if (agentIds.length !== 1) {
            throw new Refusal("one_agent", "a bot has one agent", {
              count: agentIds.length,
            });
          }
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
        if (named !== undefined && named !== null && named !== "") {
          requested.add(named);
        }
        if (requested.size > 1) {
          throw new Refusal("one_agent", "A project chat has one agent.", {
            count: requested.size,
          });
        }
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
          drafts.register({
            chat,
            close: () => {
              hideConversation(chat.id);
            },
          });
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
  );
  offs.push(...registerMemory());
  offs.push(
    registerReplySuggestions({ wire, engine, agents, sessions, settings }),
  );
  offs.push(
    op(wire, "conversations", "setSettings", (args) => {
      const updated = saveChatSettings(settings, {
        adhdMode: args.optionalBoolean("adhdMode"),
        mode: args.raw("mode"),
        agentId: args.raw("agentId"),
        model: args.raw("model"),
      });
      pushChats();
      return { settings: updated };
    }),
  );
  offs.push(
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
  );
  offs.push(
    // What an agent would answer for a sample title, for the settings' try-out: nothing is
    // written, and the answer is the title and how long it took to write it.
    op(
      wire,
      "conversations",
      "tryTitle",
      async (args) => {
        const chosen =
          args.optionalString("agentId") ?? namingSettings(settings).agentId;
        if (chosen === null) {
          throw new Refusal("no_agent", "no agent was chosen to name a chat");
        }
        return titles.tryWith(chosen, args.optionalString("text"));
      },
      { unordered: true },
    ),
  );
  offs.push(
    op(wire, "conversations", "update", (args) => {
      const id = editableChat(args.string("conversationId"));
      const archived = args.optionalBoolean("archived");
      if (archived === true && globalLeader()?.conversationId === id) {
        throw new Refusal(
          "global_leader_chat",
          "Change or unset the global Leader before archiving this chat.",
          { conversationId: id },
        );
      }
      // The directories a legacy multi-agent topic works in, in order (`ADR-0003`).
      if (args.raw("directoryIds") !== undefined) {
        const current = engine.conversations.require(id);
        const project = projects.get(current.projectId);
        const policy = describeConversation(current, project);
        if (project === undefined || policy.scope !== "project") {
          throw new Refusal(
            "directory_not_in_project",
            "This chat is not in a project, so it works in no directory of one.",
            { conversationId: id },
          );
        }
        const named = [...new Set(args.strings("directoryIds"))].filter(
          (one) => one.trim() !== "",
        );
        if (named.length === 0) {
          throw new Refusal(
            "directories_incomplete",
            "A chat works in at least one directory.",
            { conversationId: id },
          );
        }
        if (!policy.canEditDirectories) {
          throw new Refusal(
            "project_directories",
            "Manage directories on the project.",
            { projectId: project.id },
          );
        }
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
      if (archived !== undefined) {
        wire.pushNow("inbox");
      }
      return { conversation: views.summary(record) };
    }),
  );
  offs.push(
    op(wire, "conversations", "invite", (args) => {
      const id = nonTaskChat(args.string("conversationId"));
      const chat = engine.conversations.require(id);
      const project = projects.require(chat.projectId);
      const policy = describeConversation(chat, project);
      const one = args.optionalString("agentId");
      const joining = one === undefined ? args.strings("agentIds") : [one];
      if (
        (chat.directAgentId !== undefined && chat.directAgentId !== "") ||
        (chat.swarmId !== undefined && chat.swarmId !== "") ||
        policy.workspace.kind === "task_workspace"
      ) {
        throw new Refusal(
          "one_agent",
          "Single-agent chats cannot add participants.",
        );
      }
      if (policy.scope === "project") {
        store.transaction(() => {
          for (const agentId of [...new Set(joining)]) {
            const agent = agents.require(agentId);
            const machineId = agent.machineId ?? primary.id;
            if (project.mode === "local" && machineId !== project.machineId) {
              throw agentOtherMachine(agent, project.machineId);
            }
            if (
              project.mode === "git" &&
              projects.checkoutsOnMachine(project.id, machineId).length === 0
            ) {
              throw machineCheckoutMissing(
                project,
                machineId,
                project.repos.map((one) => one.id),
              );
            }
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
  );
  offs.push(
    op(wire, "conversations", "remove", async (args) => {
      const id = editableChat(args.string("conversationId"));
      const chat = engine.conversations.require(id);
      const policy = describeConversation(chat, projects.get(chat.projectId));
      // Who took part in a project's chat is a record of the past, and is kept.
      if (policy.scope !== "project") {
        await engine.part(id, args.string("agentId"));
      }
      moved([id]);
      return { conversation: conversationNow(id) };
    }),
  );
  offs.push(
    op(wire, "conversations", "setModelOverride", (args) => {
      const id = nonTaskChat(args.string("conversationId"));
      const chat = engine.conversations.require(id);
      const agent = agents.require(args.string("agentId"));
      const project = projects.require(chat.projectId);
      const isSwarmWorker = chat.swarmId !== undefined && chat.swarmId !== "";
      let recipient: string | null = null;
      if (chat.directAgentId !== undefined && chat.directAgentId !== "") {
        recipient = directRecipient(chat);
      } else if (isSwarmWorker) {
        recipient = chat.stewardId;
      } else if (globalLeader()?.conversationId === id) {
        recipient = globalLeader()?.agentId ?? null;
      }
      if (
        agent.systemRole ||
        chat.archived ||
        project.archived ||
        recipient !== agent.id
      ) {
        throw new Refusal(
          "leader_changed",
          "Select the current recipient again.",
        );
      }
      checkIdle(chat);
      const model = scopedModel(agent, args.nullableString("model"));
      store.run(
        "UPDATE conversation SET model_override = ? WHERE id = ?",
        model ?? null,
        id,
      );
      if (isSwarmWorker) {
        swarms?.syncMemberModel(id, model ?? null);
      }
      moved([id]);
      return { conversation: conversationNow(id) };
    }),
  );
  offs.push(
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
          asked.directAgentId === undefined ||
          asked.directAgentId === "" ||
          policy.scope !== "project" ||
          asked.archived ||
          project.archived
        ) {
          throw new Refusal(
            "not_addressable_here",
            "Choose an active project chat.",
          );
        }
        if (directRecipient(asked) !== previous) {
          throw new Refusal(
            "leader_changed",
            "The chat changed. Select the agent again.",
          );
        }
        const next = agents.require(agentId);
        if (next.systemRole !== null) {
          throw new Refusal("unknown_agent", "Choose a project agent.", {
            id: next.id,
          });
        }
        if (previous === agentId) {
          return { conversation: draftSummary(asked) };
        }
        if (draft.fork !== undefined) {
          throw new Refusal(
            "fork_agent_locked",
            "Send a message before switching agents on a forked chat.",
          );
        }
        membersOn([project], [next.id]);
        asked.stewardId = next.id;
        asked.directAgentId = next.id;
        if (asked.nameSource === "agent") {
          asked.name = next.name;
        }
        asked.updatedAt = deps.now?.() ?? Date.now();
        wire.pushNow(`conversations.${id}`);
        return { conversation: draftSummary(asked) };
      }
      await engine.switchProjectAgent(id, previous, agentId);
      moved([id]);
      return { conversation: conversationNow(id) };
    }),
  );
  offs.push(
    op(wire, "conversations", "setSteward", async (args) => {
      const id = nonTaskChat(args.string("conversationId"));
      const draft = drafts.get(id);
      const asked = draft?.chat ?? engine.conversations.require(id);
      const askedProject = projects.get(asked.projectId);
      const policy = describeConversation(asked, askedProject);
      if (asked.swarmId !== undefined && asked.swarmId !== "") {
        throw new Refusal(
          "swarm_active",
          "Cannot switch agent on a Swarm worker conversation.",
        );
      }
      // Legacy clients cannot supply the previous recipient required for a handoff.
      if (policy.scope === "project") {
        throw new Refusal(
          "leader_is_project_wide",
          "A project’s chat is the agent it is with. Open that agent’s own chat instead.",
        );
      }
      if (asked.archived) {
        throw new Refusal("archived", "This conversation is archived.");
      }
      const agentId = args.nullableString("agentId") ?? null;
      let createdHome = false;
      if (policy.workspace.kind === "task_workspace") {
        if (agentId === null) {
          throw new Refusal(
            "bad_args",
            "A task-workspace chat requires an agent.",
          );
        }
        const next = agents.require(agentId);
        if (next.systemRole !== null) {
          throw new Refusal("unknown_agent", "Choose a regular agent.", {
            id: next.id,
          });
        }
        await tasks.workspaceLocation(
          policy.workspace.taskId,
          policy.workspace.directoryId,
          next,
        );
        if (draft && drafts.get(id) === draft) {
          const project = projects.require(asked.projectId);
          if (
            project.kind === "agent_home" &&
            project.ownerAgentId !== agentId
          ) {
            throw new Refusal(
              "not_your_home",
              "Choose the owner of this directory.",
            );
          }
          if (draft.fork !== undefined && agentId !== asked.stewardId) {
            throw new Refusal(
              "fork_agent_locked",
              "Send a message before switching agents on a forked chat.",
            );
          }
          asked.stewardId = agentId;
          if (asked.nameSource === "agent") {
            asked.name = next.name;
          }
          asked.updatedAt = deps.now?.() ?? Date.now();
          wire.pushNow(`conversations.${id}`);
          return { conversation: draftSummary(asked) };
        }
      } else if (agentId !== null) {
        const next = agents.require(agentId);
        if (next.systemRole !== null) {
          throw new Refusal("unknown_agent", "Choose a regular agent.", {
            id: next.id,
          });
        }
        const bound = [projects.require(asked.projectId)];
        if (policy.migratesAgentHome) {
          createdHome = projects.homeOf(next.id) === undefined;
          const nextHome = agents.ensureHome(next.id);
          membersOn([nextHome], [agentId]);
          if (draft && drafts.get(id) === draft) {
            if (draft.fork !== undefined && agentId !== asked.stewardId) {
              throw new Refusal(
                "fork_agent_locked",
                "Send a message before switching agents on a forked chat.",
              );
            }
            const nextDir = projects.requirePrimary(nextHome);
            asked.projectId = nextHome.id;
            asked.directoryIds = [nextDir.id];
            asked.stewardId = agentId;
            if (asked.nameSource === "agent") {
              asked.name = next.name;
            }
            asked.updatedAt = deps.now?.() ?? Date.now();
            if (createdHome) {
              wire.pushNow("projects");
            }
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
      ) {
        throw new Refusal(
          "global_leader_chat",
          "This chat is the global Leader's door. Choose another door, or end it, before changing who it is with.",
          { conversationId: id },
        );
      }
      await engine.appoint(id, agentId);
      wire.pushNow("channels");
      if (createdHome) {
        wire.pushNow("projects");
      }
      moved([id]);
      return { conversation: conversationNow(id) };
    }),
  );
  offs.push(
    // A second window opening the home page must get the same chat. The choice, creation and
    // binding are a single write.
    op(wire, "conversations", "ensureGlobalLeader", (args) => {
      const result = store.transaction(() => {
        const existing = globalLeader();
        if (existing) {
          return { globalLeader: existing, created: false };
        }
        const requested = args.optionalString("agentId");
        const initial =
          requested === undefined ? initialGlobalLeader() : undefined;
        // First setup seats nobody on a runtime no Leader session can be confined on: the one
        // it would have picked is named for the page to say why, and the person chooses.
        if (initial !== undefined && !agents.canLead(initial)) {
          throw new Refusal(
            "global_leader_required",
            `${initial.name} cannot be the global Leader. Choose an agent for the global Leader chat.`,
            { agentId: initial.id },
          );
        }
        const agent =
          requested === undefined ? initial : agents.require(requested);
        if (!agent || agent.systemRole !== null) {
          throw new Refusal(
            "global_leader_required",
            "Choose an agent for the global Leader chat.",
          );
        }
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
  );
  offs.push(
    // Only an explicit Leader switch can move the same conversation across agents or machines.
    op(wire, "conversations", "switchGlobalLeader", async (args) => {
      const id = editableChat(args.string("conversationId"));
      const previous = args.string("previousAgentId");
      const agentId = args.string("agentId");
      const current = globalLeader();
      if (current?.conversationId !== id || current.agentId !== previous) {
        throw new Refusal(
          "leader_changed",
          "The Leader changed. Select the agent again.",
        );
      }
      if (previous === agentId) {
        return { globalLeader: current };
      }
      const next = agents.require(agentId);
      if (next.systemRole !== null) {
        throw new Refusal(
          "global_leader_required",
          "Choose an ordinary agent for the Leader chat.",
        );
      }
      const createdHome = projects.homeOf(next.id) === undefined;
      membersOn([agents.ensureHome(next.id)], [next.id]);
      await engine.appoint(id, next.id, "idleOnly");
      if (createdHome) {
        wire.pushNow("projects");
      }
      wire.pushNow("channels");
      moved([id]);
      return { globalLeader: { conversationId: id, agentId: next.id } };
    }),
  );
  offs.push(op(wire, "conversations", "send", (args) => send(args)));
  offs.push(
    // A message the runtime is still holding for a later turn (`Session.queue`) can be taken
    // back until that turn starts. Anything else has already been said.
    op(wire, "conversations", "recall", async (args) => ({
      conversationId: args.string("conversationId"),
      recalled: await engine.recall(
        args.string("conversationId"),
        args.string("messageId"),
      ),
    })),
  );
  offs.push(
    op(wire, "conversations", "editQueuedLock", async (args) => {
      const conversationId = args.string("conversationId");
      const result = await engine.lockQueuedEdit(
        conversationId,
        args.string("messageId"),
      );
      return { conversationId, ...result };
    }),
  );
  offs.push(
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
  );
  offs.push(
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
  );
  offs.push(
    // A one-seat chat can take a queued message back and deliver it into the turn under way.
    op(wire, "conversations", "deliverNow", async (args) => {
      const conversationId = args.string("conversationId");
      const landed = await engine.deliverNow(
        conversationId,
        args.string("messageId"),
      );
      return { conversationId, landed, delivered: landed !== "rejected" };
    }),
  );
  offs.push(
    op(wire, "conversations", "stop", async (args) => ({
      stopped: await engine.stop(
        args.string("conversationId"),
        args.optionalString("messageId"),
      ),
    })),
  );
  offs.push(
    // Retract a tail user message whose reply was stopped before producing any output.
    op(wire, "conversations", "retract", (args) =>
      engine.retract({
        conversationId: editableChat(args.string("conversationId")),
        messageId: args.string("messageId"),
        keepMessage: args.optionalBoolean("keepMessage"),
      }),
    ),
  );
  offs.push(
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
        const draftMember =
          conversation.stewardId ?? conversation.directAgentId;
        const members = draft
          ? []
          : engine.conversations.participants(conversation.id);
        const memberCount = draft
          ? Number((draftMember ?? "") !== "")
          : members.length;
        const isMember = draft
          ? draftMember === agentId
          : members.some((one) => one.agentId === agentId);
        // A dictation is sent in a chat one agent answers.
        if (
          conversation.archived ||
          !isSoloChat(conversation, project, memberCount) ||
          (leaderOf(conversation, project) !== agentId && !isMember)
        ) {
          throw new Refusal("wrong_agent", "Choose an agent of this chat");
        }
        const { runtime, cwd } = await conversationRuntime(
          agentId,
          conversation,
        );
        if ("bloodOnly" in runtime) {
          throw new Refusal("unknown_runtime", "Unknown runtime");
        }
        const data = args.optionalString("data");
        let input: DictationInput = { kind: "sources" };
        if (data !== undefined) {
          const location = args.string("location");
          if (
            location !== "cloud" &&
            location !== "host-local" &&
            location !== "unknown"
          ) {
            throw new Refusal(
              "invalid_location",
              "Select the recognizer location",
            );
          }
          if (!validRecording(data)) {
            return { kind: "unavailable" as const, code: "invalid_audio" };
          }
          input = { kind: "transcribe", id: args.string("id"), location, data };
        }
        if (runtime instanceof ThinRuntime) {
          return runtime.runtimes.rpc(
            "runtime.dictation",
            { runtimeId: runtime.id, cwd, input },
            90000,
          );
        }
        return dictate(runtime, cwd, input);
      },
      { unordered: true },
    ),
  );
  offs.push(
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
        ) {
          throw new Refusal("bad_inventory", "Unknown inventory");
        }
        const { runtime, cwd, machineId } = workspaceRuntime(
          args.string("agentId"),
          args.string("projectId"),
        );
        const result =
          "bloodOnly" in runtime
            ? { kind: "unsupported" as const, code: "no_inventory" }
            : await readList(runtime, cwd, kind);
        if (kind === "commands" && result.kind !== "ok") {
          const observed = await sessions.observedCommands({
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
  );
  offs.push(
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
        if (leader === null) {
          return { commands: [] };
        }
        const { runtime, cwd, machineId } = await conversationRuntime(
          leader,
          conversation,
        );
        const sessionId = draft
          ? null
          : (engine.conversations.participant(conversation.id, leader)
              ?.sessionId ?? null);
        const observed = await sessions.observedCommands({
          sessionId,
          machineId,
          runtime: runtime.id,
          cwd,
        });
        if ("bloodOnly" in runtime) {
          return {
            status:
              observed === undefined
                ? ("unavailable" as const)
                : ("ok" as const),
            commands: slashCatalog(observed?.commands ?? [], []),
          };
        }
        return readSlash(runtime, cwd, [], observed?.commands);
      },
      { unordered: true },
    ),
  );
  offs.push(
    op(wire, "conversations", "resetContext", async (args) => {
      const scope = args.optionalString("scope");
      if (scope !== undefined && scope !== "project") {
        throw new Refusal("bad_scope", "scope is project, or left out", {
          scope,
        });
      }
      return engine.resetContext(
        editableChat(args.string("conversationId")),
        scope,
      );
    }),
  );
  offs.push(
    // A direct chat's runtime asked the person (`data.ask`). The answer goes to the runtime
    // through `Session.answerQuestion`, and the turn goes on.
    op(wire, "conversations", "answerAsk", async (args) => {
      const answer = parseChatAnswer(args.raw("answer"));
      if (answer === undefined) {
        throw new Refusal(
          "bad_answer",
          "an answer is a choice, some text, or a decline",
        );
      }
      return engine.questions.answerReply({
        conversationId: args.string("conversationId"),
        messageId: args.string("messageId"),
        requestId: args.string("requestId"),
        answer,
      });
    }),
  );
  offs.push(
    op(wire, "conversations", "retry", (args) =>
      engine.retry(args.string("conversationId"), args.string("messageId")),
    ),
  );
  offs.push(
    // Edit a user message, drop what came after it, and re-run from there.
    op(wire, "conversations", "rewind", async (args) =>
      engine.rewind({
        conversationId: editableChat(args.string("conversationId")),
        messageId: args.string("messageId"),
        text: args.optionalString("text"),
      }),
    ),
  );
  offs.push(
    op(wire, "conversations", "read", (args) => {
      const id = args.string("conversationId");
      const conversation = engine.conversations.require(id);
      const taskChat = describeConversation(conversation).scope === "task";
      let seq = args.optionalInteger("seq") ?? 0;
      // Older clients can acknowledge a progress note after a still-streaming answer.
      if (taskChat) {
        for (const reply of engine.timeline.active(id)) {
          seq = Math.min(seq, reply.seq - 1);
        }
      }
      engine.conversations.markRead(id, seq);
      const isSwarmWorker =
        conversation.swarmId !== undefined && conversation.swarmId !== "";
      if (!taskChat && !isSwarmWorker) {
        pushChats();
      } else if (taskChat && seq > conversation.readSeq) {
        wire.pushNow("taskChats");
      }
      wire.pushNow(`conversations.${id}`);
      return { conversation: conversationNow(id) };
    }),
  );
  offs.push(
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
        ) {
          throw new Refusal("bad_args", "Choose one history cursor");
        }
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
  );
  offs.push(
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
  );
  offs.push(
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
  );
  offs.push(
    op(
      wire,
      "conversations",
      "attachment",
      async (args) => {
        engine.conversations.require(args.string("conversationId"));
        const file = await attachments.read(args.string("attachmentId"));
        if (file === undefined) {
          throw new Refusal("not_found", "there is no such file");
        }
        return {
          contentType: file.attachment.contentType,
          data: (await attachmentBytes(file.path)).toString("base64"),
        };
      },
      { unordered: true },
    ),
  );
  offs.push(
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
        if (file === undefined) {
          throw new Refusal("not_found", "there is no such file");
        }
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
  return { draftFreeChat };
}

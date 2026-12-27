import { type GlobalLeaderView } from "@yuki/client-contracts";
import { type Agents, type AgentSnapshot } from "../agents";
import { type Args, op, Refusal } from "@yuki/host-core/wire";
import { type Engine } from "../conversations/engine";
import { type ConversationRecord } from "../conversations/store";
import { ThinRuntime } from "../ssh/thin-runtime";
import { type MachineRecord } from "../machines";
import {
  type DirectoryRecord,
  type ProjectRecord,
  type Projects,
} from "../projects";
import { type RuntimeProfiles } from "../runtime-profiles";
import { applyProfileEnvOverlay } from "@yuki/runtimes";
import { type SessionRecord, type Sessions } from "../sessions";
import { exportVoyage } from "../sessions/voyage";
import { describeConversation } from "../conversations/scope";
import { type ConversationDrafts } from "../conversations/drafts";
import { structuredRequest } from "../sessions/structured";
import { type SshHosts } from "../ssh/hosts";
import { type Tasks } from "../tasks";
import { type Wire } from "@yuki/host-core/pipe/wire-service";

interface SessionWireDeps {
  sessions: Sessions;
  engine: Engine;
  agents: Agents;
  projects: Projects;
  globalLeader: () => GlobalLeaderView | null;
  primary: MachineRecord;
  ssh: SshHosts;
  offs: (() => void)[];
  wire: Wire;
  runtimeProfiles: RuntimeProfiles;
  deps: { dataDir: string };
  tasks: Tasks;
  agentOf: (agentId: string) => AgentSnapshot | undefined;
  drafts: ConversationDrafts;
  membersOn: (
    projectList: readonly ProjectRecord[],
    agentIds: readonly string[],
  ) => void;
  showConversation: (id: string) => void;
  hideConversation: (id: string) => void;
}

export function registerSessionWire({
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
}: SessionWireDeps): void {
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
    if (source.conversationId !== null) {
      return engine.conversations.get(source.conversationId);
    }
    if (source.projectId === null) {
      return undefined;
    }
    const speaking = sessions.chatOf(source);
    const spoken =
      speaking === null ? undefined : engine.conversations.get(speaking);
    if (spoken !== undefined) {
      return spoken;
    }
    const direct = engine.conversations.directOf(
      source.projectId,
      source.agentId,
    );
    if (
      direct !== undefined &&
      engine.conversations.participant(direct.id, source.agentId)?.sessionId ===
        source.id
    ) {
      return direct;
    }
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
    ) {
      throw new Refusal("inactive_session", "Choose an active chat session");
    }
    const found = sessionChat(source);
    if (found === undefined) {
      throw new Refusal("inactive_session", "Choose an active chat session");
    }
    const chat = found;
    const member = engine.conversations.participant(chat.id, source.agentId);
    const agent = agents.require(source.agentId);
    if (
      chat.archived ||
      member?.sessionId !== source.id ||
      agent.runtime !== source.runtime
    ) {
      throw new Refusal("inactive_session", "The chat session has changed");
    }
    const bound = [projects.require(chat.projectId)];
    const policy = describeConversation(chat, bound[0], {
      globalLeaderId: globalLeader()?.conversationId,
    });
    if (policy.workspace.kind !== "task_workspace") {
      membersOn(bound, [agent.id]);
    } else if (
      agent.machineId !== null &&
      agent.machineId !== "" &&
      agent.machineId !== primary.id
    ) {
      ssh.requireRuntimes(agent.machineId);
    }
    return { source, chat, agent, bound, policy };
  };
  offs.push(
    op(
      wire,
      "sessions",
      "subagent",
      async (args): Promise<{ id: string }> => {
        const { source, chat, agent } = sourceOf(args);
        const live = sessions.live(source.id);
        if (!live || live.gone) {
          throw new Refusal(
            "inactive_session",
            "Send a message to reopen the chat first",
          );
        }
        const action = args.string("action");
        if (action === "spawn") {
          const task = args.string("text").trim();
          if (task.length > 64_000) {
            throw new Refusal("task_too_long", "Task too long");
          }
          const machine = agent.machineId ?? primary.id;
          const runtimeId = args.optionalString("runtime") ?? source.runtime;
          const runtime = await sessions.runtimeForSubagent(machine, runtimeId);
          if (!runtime) {
            throw new Refusal("unknown_runtime", "Unknown runtime");
          }
          let remoteProfile:
            | { readonly id: string; readonly sharedHostAssets?: boolean }
            | undefined;
          let localProfileId: string | undefined;
          let localProfileEnv:
            | import("@yuki/runtimes").ProfileEnvOverlay
            | undefined;
          if (
            agent.profileId !== undefined &&
            agent.profileId !== null &&
            agent.profileId !== "" &&
            runtimeId === source.runtime
          ) {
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
                    base.session(installation, {
                      ...options,
                      env: applyProfileEnvOverlay(options.env, localProfileEnv),
                    }),
                });
          const localProfile =
            localProfileId !== undefined && localProfileId !== ""
              ? { profileId: localProfileId }
              : undefined;
          const childProfile = remoteProfile
            ? { profile: remoteProfile }
            : localProfile;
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
                        childProfile,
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
  );
  offs.push(
    op(
      wire,
      "sessions",
      "exportVoyage",
      async (args) => {
        const { source } = sourceOf(args);
        if (args.optionalBoolean("confirmed") !== true) {
          throw new Refusal(
            "confirmation_required",
            "Confirm the export first",
          );
        }
        const live = sessions.live(source.id);
        if (!live || live.gone) {
          throw new Refusal(
            "inactive_session",
            "Send a message to reopen the chat first",
          );
        }
        return exportVoyage(deps.dataDir, source, live.session);
      },
      { unordered: true },
    ),
  );
  offs.push(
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
  );
  offs.push(
    op(
      wire,
      "sessions",
      "structuredOutput",
      async (args) => {
        const { source, agent, chat } = sourceOf(args);
        const request = structuredRequest(args.string("schema"));
        const prompt = args.string("prompt");
        if (prompt.length > 64_000) {
          throw new Refusal("question_too_long", "Prompt too long");
        }
        const result = await sessions.oneshot(agent, {
          conversationId: chat.id,
          cwd: source.cwd,
          prompt,
          outputSchema: request.schema,
          name: "JSON",
          timeoutMs: 120_000,
        });
        if (result.end.status !== "completed") {
          throw new Refusal(
            "structured_failed",
            result.timedOut
              ? "The JSON request timed out"
              : "The JSON request failed",
          );
        }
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
  );
  offs.push(
    op(wire, "sessions", "fork", async (args) => {
      const { source, chat, agent, bound, policy } = sourceOf(args);
      if (!policy.canFork) {
        throw new Refusal(
          "fork_unavailable",
          "This conversation cannot be forked.",
        );
      }
      const name = args.string("name").trim();
      if (name.length > 160 || name.includes("\0")) {
        throw new Refusal("invalid_name", "Use a name of up to 160 characters");
      }
      if (
        source.nativeId === null ||
        source.nativeId === "" ||
        sessions.live(source.id)?.running === true
      ) {
        throw new Refusal(
          "session_busy",
          "Wait for the current reply to finish",
        );
      }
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
        ) {
          throw new Refusal(
            "fork_unavailable",
            "This reply has no fork point in the current session",
          );
        }
        forkThrough = row.data.forkAnchor;
      }
      const available = await sessions.nativeActions(source, agent);
      if (!available.fork) {
        throw new Refusal(
          "fork_unavailable",
          "This runtime does not support forking sessions.",
        );
      }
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
        close: () => {
          hideConversation(child.id);
        },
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
  );
  offs.push(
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
  );
  offs.push(
    op(wire, "sessions", "clearGoal", async (args) => ({
      cleared: await sessions.clearGoal(sessionOf(args).id),
    })),
  );
  offs.push(
    op(
      wire,
      "sessions",
      "resources",
      async (args) => ({
        resources: await sessions.resources(sessionOf(args).id),
      }),
      { unordered: true },
    ),
  );
  offs.push(
    op(
      wire,
      "sessions",
      "nativeFile",
      async (args) => ({
        path: await sessions.nativeFile(sessionOf(args).id),
      }),
      { unordered: true },
    ),
  );
  offs.push(
    op(wire, "sessions", "stopTask", async (args) => ({
      stopped: await sessions.stopTask(
        sessionOf(args).id,
        args.string("taskId"),
      ),
    })),
  );
  offs.push(
    op(
      wire,
      "sessions",
      "breakdown",
      async (args) =>
        sessions.breakdownReport(sessionOf(args).id, {
          includeRuntime: args.optionalBoolean("includeRuntime") ?? true,
        }),
      { unordered: true },
    ),
  );
  offs.push(
    op(wire, "sessions", "resync", (args) => {
      const record = sessionOf(args);
      wire.pushNow(`sessions.${record.id}`);
      return { session: record.id };
    }),
  );
  offs.push(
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
  );
  offs.push(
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
        if (image === undefined) {
          throw new Refusal(
            "not_found",
            "there is no such picture in that message",
          );
        }
        return image;
      },
      { unordered: true },
    ),
  );
  offs.push(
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
}

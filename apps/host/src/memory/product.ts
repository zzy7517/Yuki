import type { GlobalLeaderView } from "@yuki/client-contracts";
import type { Agents } from "../agents";
import type { Engine } from "../conversations/engine";
import { directRecipient } from "../conversations/scope";
import type { Wire } from "../pipe/wire-service";
import type { Projects } from "../projects";
import type { Sessions } from "../sessions";
import type { Settings } from "../settings";
import type { SshHosts } from "../ssh/hosts";
import { op, Refusal } from "../wire";
import { LeaderMemory, PERSONAL, preferenceText, projectScope } from "./index";

interface MemoryHost {
  engine: Pick<Engine, "timeline" | "conversations">;
  globalLeader: () => GlobalLeaderView | null;
  settings: Settings;
  projects: Pick<Projects, "get" | "requirePrimary">;
  agents: Pick<Agents, "get" | "require" | "ensureHome">;
  sessions: Pick<Sessions, "oneshot">;
  wire: Wire;
  ssh: Pick<SshHosts, "online">;
  primaryId: string;
  dataDir: string;
  warn: (line: string) => void;
}

/** Collection, prompt injection and the panel each have their own access rules. */
export function productMemory({
  engine,
  globalLeader,
  settings,
  projects,
  agents,
  sessions,
  wire,
  ssh,
  primaryId,
  dataDir,
  warn,
}: MemoryHost): {
  memory: LeaderMemory;
  memoryNote: Engine["memoryNote"];
  registerMemory: () => (() => void)[];
} {
  // This scope is for a human opening the panel. Project chats never expose
  // personal observations, even if the same agent answers both chats.
  const visibleMemoryScope = (id: string): string | undefined => {
    if (globalLeader()?.conversationId === id) {
      return PERSONAL;
    }
    const chat = engine.conversations.get(id);
    if (!chat?.main || chat.archived || chat.taskId !== undefined) {
      return;
    }
    const project = projects.get(chat.projectId);
    return project?.kind === "project" && !project.archived
      ? projectScope(project.id)
      : undefined;
  };

  const memory: LeaderMemory = new LeaderMemory({
    settings,
    dir: dataDir,
    changed: () => wire.pushNow("conversations"),
    warn,
    available: (id) => {
      const agent = agents.get(id);
      if (
        !agent ||
        agent.systemRole ||
        (agent.runtime !== "claude" && agent.runtime !== "codex")
      )
        return "missing";
      return agent.machineId &&
        agent.machineId !== primaryId &&
        !ssh.online(agent.machineId)
        ? "offline"
        : "ready";
    },
    generate: async (id, prompt, signal) => {
      const agent = agents.require(id);
      const cwd = projects.requirePrimary(agents.ensureHome(id)).path;
      const answer = await sessions.oneshot(agent, {
        cwd,
        conversationId: null,
        prompt,
        name: "Yuki memory",
        timeoutMs: 90000,
        restricted: true,
        signal,
      });
      if (
        answer.timedOut ||
        answer.end.status !== "completed" ||
        !answer.text.trim()
      )
        throw new Error("Memory model unavailable");
      return answer.text;
    },
    entry: (id) => {
      const row = engine.timeline.get(id);
      if (
        !row ||
        row.author !== "user" ||
        row.kind !== "message" ||
        row.status !== "done" ||
        row.data.channel ||
        !preferenceText(row.text)
      )
        return;
      const chat = engine.conversations.get(row.conversationId);
      if (!chat || chat.taskId || chat.workspaceTaskId || chat.archived) return;
      const entry = { id, text: row.text, at: row.createdAt };
      if (globalLeader()?.conversationId === chat.id)
        return { ...entry, scope: PERSONAL };
      const project = projects.get(chat.projectId);
      if (
        project?.kind === "project" &&
        !project.archived &&
        chat.main &&
        project.leaderAgentId &&
        directRecipient(chat) === project.leaderAgentId
      )
        return { ...entry, scope: projectScope(project.id) };
      return;
    },
  });

  async function memoryNote(
    conversationId: string,
    agentId: string,
    messageId?: string,
  ): Promise<string> {
    if (!memory.view().enabled) return "";
    const chat = engine.conversations.get(conversationId);
    if (!chat || chat.workspaceTaskId || chat.archived) return "";
    const project = projects.get(chat.projectId);
    if (!project || project.archived) return "";
    const row = messageId ? engine.timeline.get(messageId) : undefined;
    if (
      messageId &&
      (!row ||
        row.author !== "user" ||
        row.data.channel ||
        row.conversationId !== chat.id)
    )
      return "";
    // Workers never receive personal memory. Do not send a task brief or
    // private worker conversation to the cloud as a search string.
    if (
      project.kind === "project" &&
      (chat.taskId || directRecipient(chat) === agentId)
    ) {
      const scope = projectScope(project.id);
      if (!chat.taskId && chat.main && project.leaderAgentId === agentId) {
        return memory.note(
          [PERSONAL, scope],
          row?.text ?? "project preferences",
        );
      }
      return memory.note([scope], "Project decisions and working conventions");
    }
    const door = globalLeader();
    return door?.conversationId === chat.id && door.agentId === agentId
      ? memory.note([PERSONAL], row?.text ?? "preferences")
      : "";
  }

  const registerMemory = (): (() => void)[] => [
    op(
      wire,
      "conversations",
      "readMemory",
      async (args) => {
        const id = args.string("conversationId");
        const page = args.optionalInteger("page") ?? 1;
        if (page < 1 || !Number.isSafeInteger(page)) {
          throw new Refusal("invalid_page", "Choose a valid memory page.");
        }
        const scope = visibleMemoryScope(id);
        if (scope === undefined) {
          throw new Refusal("memory_scope", "Open a Leader chat.");
        }
        const result = await memory.inspect(scope, page).catch(() => {
          throw new Refusal(
            "memory_unavailable",
            "Could not read saved memories.",
          );
        });
        if (visibleMemoryScope(id) !== scope) {
          throw new Refusal("memory_scope", "Open a Leader chat.");
        }
        return result;
      },
      { unordered: true },
    ),
    op(wire, "conversations", "setMemory", (args) => {
      const enabled = args.optionalBoolean("enabled");
      const provider = args.optionalString("provider");
      if (
        provider !== undefined &&
        provider !== "mastra" &&
        provider !== "everos"
      )
        throw new Error("Unknown memory provider");
      const agentId = args.nullableString("agentId");
      const apiKey = args.optionalString("apiKey");
      return {
        memory: memory.configure({
          ...(enabled === undefined ? {} : { enabled }),
          ...(provider === undefined ? {} : { provider }),
          ...(agentId === undefined ? {} : { agentId }),
          ...(apiKey === undefined ? {} : { apiKey }),
        }),
      };
    }),
    op(
      wire,
      "conversations",
      "testMemory",
      async (args) => ({
        ok: await memory.test(
          args.string("provider"),
          args.optionalString("agentId"),
          args.optionalString("apiKey"),
        ),
      }),
      { unordered: true },
    ),
  ];
  return { memory, memoryNote, registerMemory };
}

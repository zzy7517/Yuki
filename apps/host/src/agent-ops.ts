import {
  type AgentFields,
  type GlobalLeaderView,
  type ThinkingLevel,
  isThinkingLevel,
  type RuntimeAdminResult,
} from "@yuki/client-contracts";
import { type HostSchedules } from "./schedules";
import { type Agents } from "./agents";
import { type Args, op, Refusal } from "@yuki/host-core/wire";
import { type Engine } from "./conversations/engine";
import { namingSettings } from "./conversations/title";
import { type MachineOf } from "./machine-work";
import { type MachineRecord } from "./machines";
import {
  agentOtherMachine,
  machineCheckoutMissing,
  type ProjectRecord,
  type Projects,
} from "./projects";
import { type Offering } from "@yuki/runtimes";
import { type Sessions } from "./sessions";
import { type RuntimeBindings } from "./runtime-bindings";
import { type Settings } from "./settings";
import { type LeaderMemory } from "./memory";
import { type SshHosts } from "./ssh/hosts";
import { newId } from "@yuki/host-core/store";
import { type Wire } from "@yuki/host-core/pipe/wire-service";
export interface AgentPlacementsHook {
  changed(agentId: string): void;
  projectDeleted?(project: ProjectRecord): Promise<void> | void;
}

interface AgentOpsDeps {
  agents: Agents;
  primary: MachineRecord;
  projects: Projects;
  ssh: SshHosts;
  offs: (() => void)[];
  wire: Wire;
  machineOf: MachineOf;
  listsMoved: () => void;
  bindings: RuntimeBindings;
  settings: Settings;
  globalLeader: () => GlobalLeaderView | null;
  engine: Engine;
  sessions: Sessions;
  deps: { placements: AgentPlacementsHook };
  defaultAgent: () => unknown;
  memory: LeaderMemory;
  schedules: HostSchedules;
  runtimes: Offering;
  manage: (
    runtimeId: string,
    machineId: string | undefined,
    raw: unknown,
    profileId?: string,
  ) => Promise<RuntimeAdminResult>;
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
  if (level !== undefined && level !== null && !isThinkingLevel(level)) {
    throw new Refusal("unknown_level", `${level} is not a thinking level`, {
      level,
    });
  }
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
export function registerAgentOps({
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
}: AgentOpsDeps) {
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
        if (agent === undefined) {
          continue;
        }
        const machineId = agent.machineId ?? primary.id;
        if (project.mode === "local") {
          if (machineId !== project.machineId) {
            throw agentOtherMachine(agent, machineId);
          }
        } else {
          if (projects.checkoutsOnMachine(project.id, machineId).length === 0) {
            throw machineCheckoutMissing(
              project,
              machineId,
              project.repos.map((one) => one.id),
            );
          }
        }
        machines.add(machineId);
      }
      if (project.machineId !== null) {
        machines.add(project.machineId);
      }
    }
    for (const machineId of machines) {
      if (machineId !== primary.id) ssh.requireRuntimes(machineId);
    }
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
  );
  offs.push(
    op(
      wire,
      "agents",
      "resolveRuntime",
      async (args) => ({
        agent: await bindings.resolve(agentFields(args, false)),
      }),
      { unordered: true },
    ),
  );
  offs.push(
    op(
      wire,
      "agents",
      "library",
      async (args) => {
        const machineId = args.string("machineId");
        const target = args.string("target");
        if (target !== "skills" && target !== "mcp") {
          throw new Error("Unknown library");
        }
        const action = args.optionalString("action");
        return ssh.requireRuntimes(machineId).rpc(
          "runtime.library",
          {
            machineId,
            target,
            ...(action !== undefined && action !== ""
              ? { action, input: args.raw("input") }
              : {}),
          },
          120_000,
        );
      },
      { unordered: true },
    ),
  );
  offs.push(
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
  );
  offs.push(
    op(wire, "agents", "setDefault", (args) => {
      const agentId =
        args.raw("agentId") === null ? null : args.string("agentId");
      if (agentId !== null) {
        agents.require(agentId);
      }
      settings.set("chat.defaultAgent", agentId);
      wire.pushNow("agents");
      return { agentId };
    }),
  );
  offs.push(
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
      if (answering && status !== "idle") {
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
      }
      const after = agents.update(agentId, fields, avatarSeed);
      // Where a skill is placed for the agent follows its runtime and its machine, so those are
      // looked at again (`skills/index.ts`).
      if (
        after.runtime !== before.runtime ||
        (after.machineId ?? primary.id) !== (before.machineId ?? primary.id)
      ) {
        deps.placements.changed(agentId);
      }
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
      ) {
        await sessions.releaseAgent(agentId);
      } else if (
        after.model !== before.model ||
        after.thinkingLevel !== before.thinkingLevel
      ) {
        await sessions.remodel(
          agentId,
          after.model === null
            ? null
            : after.model.slice(after.runtime.length + 1),
        );
      }
      listsMoved();
      return {
        agent: agents.view(
          agents.require(agentId),
          agents.statuses().get(agentId) ?? "idle",
        ),
      };
    }),
  );
  offs.push(
    op(wire, "agents", "delete", async (args) => {
      const agentId = args.string("agentId");
      const checkReferences = (): void => {
        bindings.checkEditable(agentId);
        const agent = agents.require(agentId);
        if (agent.systemRole) {
          throw new Refusal(
            "agent_in_use",
            "Built-in system agents cannot be deleted.",
            { reason: "system", agentId },
          );
        }
        const door = globalLeader();
        if (door?.agentId === agentId) {
          throw new Refusal(
            "global_leader_chat",
            "This agent is with the chat that is the global Leader's door. Choose another door, or end it, first.",
            { conversationId: door.conversationId },
          );
        }
        const usedIn = [
          defaultAgent() === agentId ? "default" : undefined,
          namingSettings(settings).agentId === agentId ? "naming" : undefined,
          memory.view().agentId === agentId ? "memory" : undefined,
        ].filter((one): one is string => one !== undefined);
        if (usedIn.length > 0) {
          throw new Refusal(
            "agent_in_use",
            "Choose another agent in settings first.",
            { reason: "settings", agentId, settings: usedIn.join(",") },
          );
        }
      };
      checkReferences();
      await schedules.deleteAgent(agentId, () => {
        checkReferences();
        agents.delete(agentId);
        projects.clearDeletedAgent(agentId);
      });
      // Release any idle live runtime processes without dropping the persisted session rows.
      await sessions.releaseAgent(agentId);
      wire.pushNow("channels");
      // It is not ticked for a skill any more: what was placed for it goes, where it was the last.
      deps.placements.changed(agentId);
      listsMoved();
      wire.pushNow("places");
      return { agentId };
    }),
  );
  offs.push(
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
        if (result.kind !== "account") {
          throw new Refusal(
            "account_unavailable",
            "Runtime account unavailable",
          );
        }
        return { account: result.account };
      },
      { unordered: true },
    ),
  );
  offs.push(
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
  );
  offs.push(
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
  return { membersOn };
}

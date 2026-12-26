/*
 * Agents: a configuration, never a container. An agent is a name, standing instructions, and what
 * answers for it (a runtime and, unless the runtime's default, a model); it owns no sessions and no
 * conversations. What answers for it is always a runtime reached through oar: Claude Code, Codex,
 * Pi... This host has no agent loop of its own.
 *
 * An agent also gets a directory of its own, where a chat with it alone lives (see `projects`).
 * The directory is on the machine the agent runs on: this one, or an SSH host's, made there by its
 * remote program (`ssh/hosts.ts`). An agent's machine never changes: its directory, its chats and
 * its sessions are there.
 */
import type {
  AgentFields,
  AgentRuntime,
  AgentStatus,
  AgentView,
  DeletedAgentView,
  ProjectView,
  ThinkingLevel,
} from "@yuki/client-contracts";
import { isAgentRuntime, isThinkingLevel } from "@yuki/client-contracts";
import type { RefusedSessionOptions } from "@botiverse/oar";
import { leaderRefusal } from "@yuki/runtimes";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { MachineRecord } from "./machines";
import type { ProjectRecord, Projects } from "./projects";
import type { Row, Store } from "./store";
import { newId } from "./store";
import { Refusal } from "./wire";

export interface AgentRecord {
  id: string;
  name: string;
  instructions: string;
  persona: string;
  runtime: string;
  /** `runtime:modelId` in the runtime's own names; null is the runtime's default. */
  model: string | null;
  thinkingLevel: string | null;
  machineId: string | null;
  profileId?: string | null;
  systemRole: "captain" | null;
  avatarSeed: string | null;
  avatarSeeds: string[];
  createdAt: number;
  updatedAt: number;
}

/** An agent as the run-taking modules read it: what a session opens with. */
export type AgentSnapshot = Readonly<AgentRecord & { modelOverride?: string }>;

/** What a validated create or update asks for, every field settled. */
interface AgentDraft {
  name: string;
  instructions: string;
  persona: string;
  runtime: string;
  model: string | null;
  thinkingLevel: string | null;
  machineId: string;
  profileId: string | null;
}

const COLUMNS =
  "id, name, instructions, persona, runtime, model, thinking_level, machine_id, profile_id, system_role, avatar_seed, avatar_seeds, created_at, updated_at";

/** A name a list can show in one line. */
const MAX_NAME = 80;

function recordOf(row: Row): AgentRecord {
  const seeds = JSON.parse((row.avatar_seeds as string) || "[]");
  return {
    id: row.id as string,
    name: row.name as string,
    instructions: row.instructions as string,
    persona: row.persona as string,
    runtime: row.runtime as string,
    model: (row.model as string | null) ?? null,
    thinkingLevel: (row.thinking_level as string | null) ?? null,
    machineId: (row.machine_id as string | null) ?? null,
    profileId: (row.profile_id as string | null) ?? null,
    systemRole: (row.system_role as "captain" | null) ?? null,
    avatarSeed: (row.avatar_seed as string | null) ?? null,
    avatarSeeds: Array.isArray(seeds) ? (seeds as string[]) : [],
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function scopedModel(
  agent: AgentSnapshot,
  value: string | null | undefined,
): string | undefined {
  if (value == null) return;
  if (!isModelOf(agent.runtime, value))
    throw new Refusal(
      "model_mismatch",
      "Choose a model from this agent's runtime.",
    );
  return value;
}

/** Whether a model is written as one of a runtime's: its id, a colon, the model's own name. */
function isModelOf(runtime: string, model: string): boolean {
  const cut = model.indexOf(":");
  return (
    cut > 0 &&
    model.slice(0, cut) === runtime &&
    model.slice(cut + 1).trim() !== ""
  );
}

export class Agents {
  readonly #store: Store;
  readonly #projects: Projects;
  readonly #primary: MachineRecord;
  readonly #home: string;
  readonly #installed: (runtime: string) => boolean;
  /**
   * What the runtime an agent runs on declares it refuses at open, on the agent's machine;
   * undefined when the machine has not said. Its CLI is not asked: the declaration alone says
   * whether the agent can be a Leader (`view`).
   */
  readonly #refused: (
    runtime: string,
    machineId: string,
  ) => RefusedSessionOptions | undefined;
  /** The SSH machines, as asked before an agent is made on one (`ssh/hosts.ts`). */
  readonly #ssh:
    | {
        /** Whether a machine is one of this host's SSH hosts. */
        isMachine(machineId: string): boolean;
        /** The machine's runtimes, `machine_offline` when it is not linked. */
        requireRuntimes(machineId: string): { get(id: string): unknown };
      }
    | undefined;
  readonly #hasBrokerRuntime: (runtime: string) => boolean;
  readonly #profileOf:
    | ((
        profileId: string,
      ) => { readonly machineId: string; readonly runtime: string } | undefined)
    | undefined;
  readonly #now: () => number;

  constructor(
    store: Store,
    projects: Projects,
    deps: {
      primary: MachineRecord;
      /** Where the agents' own directories are made. */
      home: string;
      /** Whether a runtime is one this machine has (through oar). */
      installed: (runtime: string) => boolean;
      /**
       * What a runtime declares it refuses at open, on the machine it runs on (this computer's,
       * or an SSH host's as that machine has said); undefined when nothing is known of it.
       */
      refused: (
        runtime: string,
        machineId: string,
      ) => RefusedSessionOptions | undefined;
      /** The SSH hosts: an agent can be made on one, and what it has is asked there. */
      ssh?:
        | {
            /** Whether a machine is one of this host's SSH hosts. */
            isMachine(machineId: string): boolean;
            /** The machine's runtimes, `machine_offline` when it is not linked. */
            requireRuntimes(machineId: string): { get(id: string): unknown };
          }
        | undefined;
      /** Whether a runtime is registered on the local SessionBroker (including custom/scripted runtimes). */
      hasBrokerRuntime?: ((runtime: string) => boolean) | undefined;
      /** Look up an active isolated account profile to validate `AgentFields.profileId`. */
      profileOf?:
        | ((
            profileId: string,
          ) =>
            | { readonly machineId: string; readonly runtime: string }
            | undefined)
        | undefined;
      now?: () => number;
    },
  ) {
    this.#store = store;
    this.#projects = projects;
    this.#primary = deps.primary;
    this.#home = deps.home;
    this.#installed = deps.installed;
    this.#refused = deps.refused;
    this.#ssh = deps.ssh;
    this.#hasBrokerRuntime = deps.hasBrokerRuntime ?? (() => false);
    this.#profileOf = deps.profileOf;
    this.#now = deps.now ?? Date.now;
  }

  get(id: string): AgentRecord | undefined {
    const row = this.#store.get<Row>(
      `SELECT ${COLUMNS} FROM agent WHERE id = ? AND deleted_at IS NULL`,
      id,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  /** An agent's name, including one that has been soft-deleted, for historical display. */
  nameOf(id: string): string | undefined {
    return this.#store.value<string>("SELECT name FROM agent WHERE id = ?", id);
  }

  /** An agent: a refusal names what was asked for. */
  require(id: string): AgentRecord {
    const record = this.get(id);
    if (record === undefined)
      throw new Refusal("unknown_agent", `no agent is ${id}`, { id });
    return record;
  }

  list(): AgentRecord[] {
    return this.#store
      .all<Row>(
        `SELECT ${COLUMNS} FROM agent WHERE deleted_at IS NULL ORDER BY created_at`,
      )
      .map(recordOf);
  }

  /** Soft-deleted agents' display metadata, for historical timelines, tasks, and usage. */
  deleted(): DeletedAgentView[] {
    return this.#store
      .all<Row>(
        "SELECT id, name, runtime, avatar_seed, deleted_at FROM agent WHERE deleted_at IS NOT NULL ORDER BY deleted_at",
      )
      .map((row) => ({
        id: row.id as string,
        name: row.name as string,
        runtime: row.runtime as AgentRuntime,
        avatarSeed: (row.avatar_seed as string | null) ?? null,
        deletedAt: Number(row.deleted_at),
      }));
  }

  /**
   * The agents with work in flight, and how it stands: a reply, or a run of a task that is theirs
   * (the executor's, or the turn of an agent a user mentioned on the task). A run is work too: the
   * list shows the agent working, and what would change how it answers waits for the run
   * (`agents.update`), since its session would have to be opened again under the run.
   */
  statuses(): Map<string, AgentStatus> {
    const statuses = this.#replies();
    for (const agentId of this.running()) {
      // A reply that waits for the user says so over a run.
      if (statuses.get(agentId) !== "waiting_for_input")
        statuses.set(agentId, "working");
    }
    return statuses;
  }

  /**
   * The agents a run of a task is starting or going for: the executor's (the assignee when one was
   * named, else the maker), or the turn of an agent a user mentioned on the task.
   */
  running(): Set<string> {
    return new Set(
      this.#store
        .all<Row>(
          `SELECT r.agent_id AS mentioned, COALESCE(t.assignee_agent, t.created_by_agent) AS executor
             FROM task_run r JOIN task t ON t.id = r.task_id
            WHERE r.status IN ('starting', 'running')`,
        )
        .map(
          (row) =>
            (row.mentioned as string | null) ?? (row.executor as string | null),
        )
        .filter((id): id is string => typeof id === "string"),
    );
  }

  /**
   * The agents with a reply in flight, and how it stands. A run of a task is not a reply: an
   * agent is deleted under its runs, which end with it. A turn answering a request of another
   * agent writes no reply row, and is work all the same (`agent_request`, `collab/`).
   */
  #replies(): Map<string, AgentStatus> {
    const statuses = new Map<string, AgentStatus>();
    for (const row of this.#store.all<Row>(
      "SELECT agent_id, status FROM message WHERE agent_id IS NOT NULL AND json_extract(data, '$.taskRunId') IS NULL AND status IN ('queued', 'working', 'waiting_for_input', 'stopping')",
    )) {
      const agentId = row.agent_id as string;
      const status: AgentStatus =
        row.status === "waiting_for_input" ? "waiting_for_input" : "working";
      if (statuses.get(agentId) !== "waiting_for_input")
        statuses.set(agentId, status);
    }
    for (const row of this.#store.all<Row>(
      "SELECT to_agent_id AS agent_id FROM agent_request WHERE status IN ('queued', 'working')",
    ))
      if (statuses.get(row.agent_id as string) !== "waiting_for_input")
        statuses.set(row.agent_id as string, "working");
    return statuses;
  }

  homeProject(agentId: string): ProjectRecord | undefined {
    return this.#projects.homeOf(agentId);
  }

  /**
   * The agent's own directory project (`agent_home`). Creates it on disk and in the database when
   * missing on this machine; on an SSH host its directory is created with the agent and cannot be
   * created synchronously here.
   */
  ensureHome(agentId: string): ProjectRecord {
    const existing = this.#projects.homeOf(agentId);
    if (existing !== undefined) return existing;
    const agent = this.require(agentId);
    const machineId = agent.machineId ?? this.#primary.id;
    if (machineId !== this.#primary.id)
      throw new Refusal(
        "unknown_project",
        `${agent.name} has no home directory on its machine`,
        { agentId },
      );
    const home = join(this.home, agent.id);
    mkdirSync(home, { recursive: true });
    return this.#projects.home({
      agentId: agent.id,
      path: home,
      name: agent.name,
      machineId,
    });
  }

  /**
   * Where this machine keeps an agent's own directory: the machine's to make, here or by an SSH
   * host's own program (`machine-work.ts`, `agentHome`).
   */
  get home(): string {
    return this.#home;
  }

  /**
   * Whether the agent may be a Leader: a Leader session on its runtime opens with every
   * restriction the host requires, by what the runtime declares on the agent's machine. What its
   * row says (`view`), and what the host asks before seating one as a Leader unasked.
   */
  canLead(record: Pick<AgentRecord, "runtime" | "machineId">): boolean {
    return (
      leaderRefusal(
        record.runtime,
        this.#refused(record.runtime, record.machineId ?? this.#primary.id),
      ) === undefined
    );
  }

  view(record: AgentRecord, status: AgentStatus = "idle"): AgentView {
    const home = this.#projects.homeOf(record.id);
    const homePath = home?.primary?.path ?? join(this.home, record.id);
    return {
      id: record.id,
      name: record.name,
      instructions: record.instructions,
      persona: record.persona,
      runtime: record.runtime as AgentRuntime,
      canLead: this.canLead(record),
      model: record.model,
      thinkingLevel: record.thinkingLevel as ThinkingLevel | null,
      machineId: record.machineId,
      ...(record.profileId === null ? {} : { profileId: record.profileId }),
      // Host plugins are managed globally. These legacy fields describe per-agent plugins.
      plugins: [],
      skippedPlugins: [],
      systemRole: record.systemRole,
      avatarSeed: record.avatarSeed,
      avatarSeeds: record.avatarSeeds,
      home: homePath,
      homeProjectId: home?.id ?? "",
      status,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  projectView(agentId: string): ProjectView | undefined {
    const home = this.#projects.homeOf(agentId);
    return home === undefined ? undefined : this.#projects.view(home);
  }

  /**
   * What a create asks for, with what cannot be had refused (`#draft`): asked of the page's call
   * before anything is made anywhere, so that a refusal leaves nothing behind.
   */
  draft(fields: AgentFields): AgentDraft {
    return this.#draft(fields, undefined);
  }

  /**
   * Make an agent, its own directory, and the project that directory is. On an SSH machine the
   * directory was made there first (`placed`: the agent's id, and the directory as the machine
   * writes it): nothing is made here.
   */
  create(
    fields: AgentFields,
    placed?: { id: string; home: string },
  ): AgentView {
    const draft = this.#draft(fields, undefined);
    const id = placed?.id ?? newId();
    const now = this.#now();
    const home = placed?.home ?? join(this.#home, id);
    const record: AgentRecord = {
      id,
      name: draft.name,
      instructions: draft.instructions,
      persona: draft.persona,
      runtime: draft.runtime,
      model: draft.model,
      thinkingLevel: draft.thinkingLevel,
      machineId: draft.machineId,
      profileId: draft.profileId,
      systemRole: null,
      avatarSeed: null,
      avatarSeeds: [],
      createdAt: now,
      updatedAt: now,
    };
    this.#store.transaction(() => {
      if (placed === undefined) mkdirSync(home, { recursive: true });
      this.#insert(record);
      // The home project is named for the agent: a chat with it alone is a conversation there,
      // and so takes the agent's name.
      this.#projects.home({
        agentId: id,
        path: home,
        name: draft.name,
        machineId: draft.machineId,
      });
    });
    return this.view(record);
  }

  /** Change an agent: `avatarSeed` goes to the front of the seeds it wore. */
  update(
    agentId: string,
    fields: Partial<AgentFields>,
    avatarSeed?: string,
  ): AgentView {
    const current = this.require(agentId);
    const draft = this.#draft(fields, current);
    const seeds =
      avatarSeed === undefined
        ? current.avatarSeeds
        : [
            avatarSeed,
            ...current.avatarSeeds.filter((seed) => seed !== avatarSeed),
          ].slice(0, 8);
    this.#store.run(
      "UPDATE agent SET name = ?, instructions = ?, persona = ?, runtime = ?, model = ?, thinking_level = ?, machine_id = ?, profile_id = ?, avatar_seed = ?, avatar_seeds = ?, updated_at = ? WHERE id = ?",
      draft.name,
      draft.instructions,
      draft.persona,
      draft.runtime,
      draft.model,
      draft.thinkingLevel,
      draft.machineId,
      draft.profileId,
      avatarSeed ?? current.avatarSeed,
      JSON.stringify(seeds),
      this.#now(),
      agentId,
    );
    // Its own directory is named for it in the list of projects.
    const home = this.#projects.homeOf(agentId);
    if (home !== undefined && home.name !== draft.name)
      this.#store.run(
        "UPDATE project SET name = ?, updated_at = ? WHERE id = ?",
        draft.name,
        this.#now(),
        home.id,
      );
    return this.view(
      this.require(agentId),
      this.statuses().get(agentId) ?? "idle",
    );
  }

  /**
   * Soft-delete an idle, unbound agent. Built-in roles, active channel bindings, and work in
   * flight refuse deletion; historical chats, sessions, tasks, and activities stay intact.
   */
  delete(agentId: string): void {
    const agent = this.require(agentId);
    if (agent.systemRole)
      throw new Refusal(
        "agent_in_use",
        "Built-in system agents cannot be deleted.",
        { reason: "system", agentId },
      );
    const channels = this.#store.all<{ id: string; name: string }>(
      "SELECT id, name FROM channel WHERE agent_id = ? ORDER BY created_at",
      agentId,
    );
    if (channels.length > 0)
      throw new Refusal(
        "agent_in_use",
        `${agent.name} is assigned to ${channels.map((one) => one.name).join(", ")}. Reassign or remove ${channels.length === 1 ? "the channel" : "those channels"} first.`,
        {
          reason: "channel",
          agentId,
          channels: channels.map((one) => one.name).join(","),
        },
      );
    const busy = this.#store.value<number>(
      `SELECT 1 FROM (SELECT ? AS target_id) WHERE
        EXISTS (
          SELECT 1 FROM message
           WHERE agent_id = target_id
             AND status IN ('queued', 'working', 'waiting_for_input', 'stopping')
        )
        OR EXISTS (
          SELECT 1 FROM task_run r JOIN task t ON t.id = r.task_id
           WHERE r.status IN ('queued', 'starting', 'running')
             AND (
               r.agent_id = target_id
               OR (r.agent_id IS NULL AND COALESCE(t.assignee_agent, t.created_by_agent) = target_id)
             )
        )
        OR EXISTS (
          SELECT 1 FROM agent_request
           WHERE status IN ('queued', 'working')
             AND (from_agent_id = target_id OR to_agent_id = target_id)
        )
        OR EXISTS (
          SELECT 1 FROM task_question
           WHERE agent_id = target_id AND status = 'pending'
        )
        OR EXISTS (
          SELECT 1 FROM schedule_run
           WHERE agent_id = target_id AND status = 'running'
        )
    `,
      agentId,
    );
    if (busy)
      throw new Refusal(
        "agent_in_use",
        `${agent.name} is currently working on a chat or task. Wait for it to finish or stop its work first.`,
        { reason: "busy", agentId },
      );
    const now = this.#now();
    this.#store.run(
      "UPDATE agent SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
      now,
      now,
      agentId,
    );
  }

  /**
   * What a create or update asks for, with what cannot be had refused: a runtime its machine
   * does not run, a model that is another runtime's, a machine that is neither this one nor an
   * SSH host of this host's, and a machine changed on an update.
   */
  #draft(
    fields: Partial<AgentFields>,
    current: AgentRecord | undefined,
  ): AgentDraft {
    const had = <T>(value: T | undefined, fallback: T): T =>
      value === undefined ? fallback : value;
    const name = had(fields.name, current?.name ?? "").trim();
    if (name === "")
      throw new Refusal("name_required", "an agent needs a name");
    if (name.length > MAX_NAME)
      throw new Refusal(
        "name_long",
        `a name is at most ${MAX_NAME} characters`,
      );
    // Names are how members address each other in a conversation (`@name`), so two agents do not
    // share one, whatever the case.
    const taken = this.#store.get<Row>(
      "SELECT id FROM agent WHERE lower(name) = lower(?) AND id <> ? AND deleted_at IS NULL",
      name,
      current?.id ?? "",
    );
    if (taken !== undefined)
      throw new Refusal(
        "name_taken",
        `another agent is already called ${name}`,
        { name },
      );
    const instructions = had(fields.instructions, current?.instructions ?? "");
    if (had(fields.persona, current?.persona ?? "") !== "")
      throw new Refusal(
        "no_persona",
        "an agent on an external runtime wears no persona card; give it instructions",
      );
    const plugins = had(fields.plugins, []);
    if (plugins.length > 0)
      throw new Refusal(
        "no_plugins",
        "this host has no plugins; an agent runs its runtime's tools",
        {
          plugins: plugins.length,
        },
      );
    // Where it runs: this machine, the primary, or an SSH host of this host's. The machine is
    // settled first (and has to be linked: `machine_offline`), then what it has.
    const machineId =
      had(fields.machineId, current?.machineId ?? this.#primary.id) ??
      this.#primary.id;
    // An agent's machine never changes: its directory and its chats are there.
    if (
      current !== undefined &&
      machineId !== (current.machineId ?? this.#primary.id)
    )
      throw new Refusal(
        "machine_fixed",
        "an agent's machine does not change: its directory, its chats and its sessions are there. Make another agent on that machine instead",
        {
          agentId: current.id,
          machineId: current.machineId ?? this.#primary.id,
        },
      );
    if (machineId !== this.#primary.id) {
      if (this.#ssh === undefined || !this.#ssh.isMachine(machineId))
        throw new Refusal(
          "unknown_machine",
          this.#ssh === undefined
            ? "runtimes run on this machine alone"
            : `no SSH host of this host's is the machine ${machineId}`,
          { machineId },
        );
      this.#ssh.requireRuntimes(machineId);
    }
    const runtime = had(fields.runtime, current?.runtime ?? "");
    if (machineId === this.#primary.id) {
      if (
        !this.#installed(runtime) ||
        (!isAgentRuntime(runtime) && !this.#hasBrokerRuntime(runtime))
      )
        throw new Refusal(
          "unknown_runtime",
          `this machine has no runtime ${runtime}`,
          { runtime },
        );
    } else if (
      // What a client may name is the clients' vocabulary here; there, it is what the machine has.
      this.#ssh?.requireRuntimes(machineId).get(runtime) === undefined
    )
      throw new Refusal(
        "unknown_runtime",
        `that SSH host has no runtime ${runtime}`,
        { runtime, machineId },
      );
    const switching = runtime !== current?.runtime;
    const asked = had(
      fields.model,
      switching ? null : (current?.model ?? null),
    );
    // An empty string clears it too, as a form that was emptied sends.
    const model = asked === null || asked === "" ? null : asked;
    if (model !== null && !isModelOf(runtime, model))
      throw new Refusal(
        "model_mismatch",
        "a model is written `runtime:modelId`, in that runtime's own names",
        { runtime },
      );
    const thinkingLevel = had(
      fields.thinkingLevel,
      switching ? null : (current?.thinkingLevel ?? null),
    );
    if (thinkingLevel !== null && !isThinkingLevel(thinkingLevel))
      throw new Refusal(
        "unknown_level",
        `${thinkingLevel} is not a thinking level`,
        {
          level: thinkingLevel,
        },
      );
    const askedProfile = had(
      fields.profileId,
      switching ? null : (current?.profileId ?? null),
    );
    const profileId =
      askedProfile === null || askedProfile === "" ? null : askedProfile;
    if (profileId !== null) {
      const profile = this.#profileOf?.(profileId);
      if (profile === undefined) {
        throw new Refusal(
          "unknown_profile",
          `No account profile ${profileId}`,
          {
            profileId,
          },
        );
      }
      if (profile.machineId !== machineId || profile.runtime !== runtime) {
        throw new Refusal(
          "profile_mismatch",
          "Account profile does not match this agent's machine and runtime.",
          { profileId, machineId, runtime },
        );
      }
    }
    return {
      name,
      instructions,
      persona: "",
      runtime,
      model,
      thinkingLevel,
      machineId,
      profileId,
    };
  }

  #insert(record: AgentRecord): void {
    this.#store.run(
      "INSERT INTO agent (id, name, instructions, persona, runtime, model, thinking_level, machine_id, profile_id, system_role, avatar_seed, avatar_seeds, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      record.id,
      record.name,
      record.instructions,
      record.persona,
      record.runtime,
      record.model,
      record.thinkingLevel,
      record.machineId,
      record.profileId ?? null,
      record.systemRole,
      record.avatarSeed,
      JSON.stringify(record.avatarSeeds),
      record.createdAt,
      record.updatedAt,
    );
  }
}

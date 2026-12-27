import type { AgentFields, AgentView } from "@yuki/client-contracts";
import type { Agents } from "./agents";
import type { MachineOf } from "./machine-work";
import type { Settings } from "./settings";
import { newId } from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";

const key = "runtime.bindings";

/** A stable foreign key for an immutable launch configuration. Sessions belong to chats/tasks. */
export class RuntimeBindings {
  readonly #ids: Set<string>;
  readonly #pending = new Map<string, Promise<AgentView>>();
  constructor(
    private readonly agents: Agents,
    private readonly settings: Settings,
    private readonly machine: MachineOf,
    private readonly moved: () => void,
    private readonly profileLabelOf?: (profileId: string) => string | undefined,
  ) {
    const ids = settings.get(key);
    this.#ids = new Set(
      Array.isArray(ids)
        ? ids.filter((id): id is string => typeof id === "string")
        : [],
    );
  }

  has(id: string): boolean {
    return this.#ids.has(id);
  }
  checkEditable(id: string): void {
    if (this.has(id)) {
      throw new Refusal(
        "runtime_fixed",
        "Choose another runtime configuration instead.",
      );
    }
  }

  async resolve(input: Partial<AgentFields>): Promise<AgentView> {
    const {
      runtime,
      machineId = null,
      model = null,
      thinkingLevel = null,
      profileId = null,
    } = input;
    if (runtime === undefined) {
      throw new Refusal("unknown_runtime", "Choose a runtime.");
    }
    const profileLabel =
      profileId !== null && profileId !== ""
        ? this.profileLabelOf?.(profileId)
        : undefined;
    const base = [
      runtime,
      profileLabel,
      model?.slice(runtime.length + 1),
      thinkingLevel,
    ]
      .filter(Boolean)
      .join(" · ")
      .slice(0, 60);
    const fields = (): AgentFields => {
      const taken = new Set(
        this.agents.list().map((one) => one.name.toLowerCase()),
      );
      let name = base;
      for (let n = 2; taken.has(name.toLowerCase()); n++) {
        name = base + " · " + n;
      }
      return { name, runtime, machineId, model, thinkingLevel, profileId };
    };
    // Revalidate installation and connectivity on reuse, too.
    const draft = this.agents.draft(fields());
    const tuple = JSON.stringify([
      draft.machineId,
      runtime,
      draft.profileId,
      draft.model,
      draft.thinkingLevel,
    ]);
    const pending = this.#pending.get(tuple);
    if (pending) {
      return pending;
    }
    for (const id of this.#ids) {
      const record = this.agents.get(id);
      if (
        record &&
        record.machineId === draft.machineId &&
        record.runtime === runtime &&
        (record.profileId ?? null) === draft.profileId &&
        record.model === draft.model &&
        record.thinkingLevel === draft.thinkingLevel
      ) {
        return { ...this.agents.view(record), runtimeOnly: true };
      }
    }
    const create = async () => {
      const placed = await this.machine(draft.machineId).agentHome(newId());
      const agent = this.settings.transaction(() => {
        const created = this.agents.create(fields(), placed);
        this.settings.set(key, [...this.#ids, created.id]);
        return created;
      });
      this.#ids.add(agent.id);
      this.moved();
      return { ...agent, runtimeOnly: true };
    };
    const result = create();
    this.#pending.set(tuple, result);
    try {
      return await result;
    } finally {
      this.#pending.delete(tuple);
    }
  }
}

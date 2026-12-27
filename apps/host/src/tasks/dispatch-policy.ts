import type { TasksDeps } from "./dependencies";
import {
  type TaskDispatchTiersConfig,
  type TaskDispatchTiersByHost,
  defaultBugReviewerForMachine,
  dispatchTiersForMachine,
  type TaskDispatchTier,
  configuredTiers,
  TASK_DISPATCH_TIERS,
} from "@yuki/client-contracts";
import { SessionToolServers } from "./session-tools";
import { WorkerMessageGuard } from "./worker-messages";
import {
  dispatchTiers,
  dispatchTiersByHost,
  dispatchPrompt,
  boardSettings,
  createTasksDirectly,
  type saveBoardSettings,
} from "./archiver";
import {
  reviewResolver,
  type WorkerRuntime,
  workerRuntime,
} from "./worker-runtime";

export class TaskDispatch {
  readonly #deps: TasksDeps;

  #dispatchTiers: TaskDispatchTiersConfig;

  #dispatchTiersByHost: TaskDispatchTiersByHost;

  #dispatchPrompt: string;

  readonly sessionTools = new SessionToolServers(() => ({
    tiers: this.#advertisedTiers(),
    prompt: this.#dispatchPrompt,
  }));

  readonly resolveReview;

  /** Host-level rate and ping-pong loop guardrails for Worker-to-Worker messages. */
  readonly messageGuard: WorkerMessageGuard;

  constructor(deps: TasksDeps) {
    this.#deps = deps;
    this.#dispatchTiers = dispatchTiers(deps.settings);
    this.#dispatchTiersByHost = dispatchTiersByHost(deps.settings);
    this.#dispatchPrompt = dispatchPrompt(deps.settings);

    this.messageGuard = new WorkerMessageGuard(deps.now);
    this.resolveReview = reviewResolver(
      deps.bindings,
      deps.agents,
      deps.primary.id,
      {
        read: (machineId) => this.#dispatchTiersFor(machineId),
        hostRuntimes: deps.hostRuntimes,
      },
      (machineId) =>
        defaultBugReviewerForMachine(
          boardSettings(deps.settings),
          machineId,
          (agentId) => {
            const agent = deps.agents.get(agentId);
            return agent && !agent.systemRole
              ? (agent.machineId ?? deps.primary.id)
              : undefined;
          },
        ),
    );
  }
  directly(): boolean {
    return createTasksDirectly(this.#deps.settings);
  }

  #dispatchTiersFor(machineId?: string): TaskDispatchTiersConfig {
    return dispatchTiersForMachine(
      {
        dispatchTiers: this.#dispatchTiers,
        dispatchTiersByHost: this.#dispatchTiersByHost,
      },
      machineId,
    );
  }

  #advertisedTiers(): TaskDispatchTier[] {
    const machines = new Set<string>([this.#deps.primary.id]);
    for (const host of this.#deps.ssh?.list() ?? []) {
      machines.add(host.machineId);
    }
    for (const machineId of Object.keys(this.#dispatchTiersByHost)) {
      machines.add(machineId);
    }
    const union = new Set<TaskDispatchTier>();
    for (const machineId of machines) {
      for (const tier of configuredTiers(this.#dispatchTiersFor(machineId))) {
        union.add(tier);
      }
    }
    return TASK_DISPATCH_TIERS.filter((tier) => union.has(tier));
  }

  workerRuntime(): WorkerRuntime {
    return workerRuntime(
      this.#deps.bindings,
      this.#deps.agents,
      this.#deps.projects,
      this.#deps.primary.id,
      {
        read: (machineId) => this.#dispatchTiersFor(machineId),
        hostRuntimes: this.#deps.hostRuntimes,
      },
    );
  }

  updateDispatch(settings: ReturnType<typeof saveBoardSettings>): void {
    const before = this.#advertisedTiers();
    const beforePrompt = this.#dispatchPrompt;
    this.#dispatchTiers = settings.dispatchTiers ?? {};
    this.#dispatchTiersByHost = settings.dispatchTiersByHost ?? {};
    this.#dispatchPrompt = settings.dispatchPrompt ?? "";
    const after = this.#advertisedTiers();
    // Candidate details never appear in the schema; tier visibility and custom guidance do.
    if (
      before.join(",") !== after.join(",") ||
      (after.length > 0 && beforePrompt !== this.#dispatchPrompt)
    ) {
      this.sessionTools.refresh();
    }
  }
}

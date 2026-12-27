import type {
  AgentResults,
  AgentRuntimeAccount,
  AgentRuntimeInfo,
  MachineView,
  RuntimeProfileView,
} from "@yuki/client-contracts";
import { effect, signal } from "nsh";
import { useFeatures } from "../../../services/features";
import { follow, useHost } from "../../../services/host";
import { problemText } from "../../../services/problem-text";
import { askRuntimes, isInstalledRuntime, RUNTIMES_TIMEOUT_MS } from "./status";

/** Include SSH runtimes alongside local ones. Keep the primary first. */
function runtimeMachines(machines: readonly MachineView[]): MachineView[] {
  return [...machines].sort(
    (a, b) =>
      Number(b.kind === "primary") - Number(a.kind === "primary") ||
      a.name.localeCompare(b.name),
  );
}

/** A machine that can be asked: the primary always, a daemon while it is online. */
export const reachable = (machine: MachineView): boolean =>
  machine.kind === "primary" || machine.status === "online";

/** What the host is asked for: the primary is the host itself, named by nothing. */
const askedId = (machine: MachineView): string | undefined =>
  machine.kind === "primary" ? undefined : machine.id;

type Account =
  | { state: "loading" }
  | { state: "ready"; account: AgentRuntimeAccount }
  | { state: "error"; message: string };

const messageOf = (host: ReturnType<typeof useHost>, error: unknown): string =>
  problemText(error, host.names);

/**
 * Every machine's runtimes, from the list the agent editor reads (`agents.runtimes`, one call per
 * machine). A machine is asked once it can be: when settings opens, or when it comes back online.
 */
export function createRuntimeListing() {
  const host = useHost();
  const features = useFeatures();
  follow(() => "machines");
  follow(() => (features.runtimeProfiles() ? "runtimeProfiles" : undefined));
  /** By machine: undefined while it answers, null when it could not be asked. */
  const lists = signal<Record<string, AgentRuntimeInfo[] | null>>({});
  const probing = signal<Record<string, boolean>>({});
  const errors = signal<Record<string, string | undefined>>({});
  const accounts = signal<Record<string, Account>>({});
  const pendingAccounts = new Map<string, symbol>();
  const asked = new Set<string>();
  const machines = (): MachineView[] =>
    runtimeMachines(host.list<MachineView>("machines") ?? []);

  function set<T>(
    store: { (): Record<string, T>; set: (next: Record<string, T>) => void },
    id: string,
    value: T,
  ): void {
    store.set({ ...store(), [id]: value });
  }
  async function ask(machine: MachineView, fresh: boolean): Promise<void> {
    try {
      set(lists, machine.id, await askRuntimes(host, askedId(machine), fresh));
      if (fresh) {
        set(errors, machine.id, undefined);
      }
    } catch (error) {
      if (fresh) {
        set(errors, machine.id, messageOf(host, error));
      } else {
        set(lists, machine.id, null);
      }
    }
  }
  effect(() => {
    if (!host.can("agents.runtimes")) {
      return;
    }
    for (const machine of machines()) {
      if (!reachable(machine)) {
        asked.delete(machine.id);
        continue;
      }
      if (asked.has(machine.id)) {
        continue;
      }
      asked.add(machine.id);
      void ask(machine, false);
    }
  });

  /** Ask a machine's runtimes again, past the host's cache. */
  async function refresh(machine: MachineView): Promise<void> {
    if (probing()[machine.id]) {
      return;
    }
    set(probing, machine.id, true);
    await ask(machine, true);
    set(probing, machine.id, false);
  }

  const accountKey = (
    machine: MachineView,
    runtime: string,
    profileId?: string,
  ): string =>
    profileId !== undefined && profileId !== ""
      ? `${machine.id}\n${runtime}\n${profileId}`
      : `${machine.id}\n${runtime}`;
  /**
   * A built-in runtime's sign-in and plan usage, asked when its row opens. Only a host
   * that offers the action is asked (`hello.ops`).
   */
  function loadAccount(
    machine: MachineView,
    runtime: string,
    fresh = false,
    profileId?: string,
  ): void {
    if (!host.can("agents.runtimeAccount")) {
      return;
    }
    const key = accountKey(machine, runtime, profileId);
    if (!fresh && pendingAccounts.has(key)) {
      return;
    }
    const token = Symbol();
    pendingAccounts.set(key, token);
    const finish = (value: Account): void => {
      if (pendingAccounts.get(key) !== token) {
        return;
      }
      pendingAccounts.delete(key);
      set<Account>(accounts, key, value);
    };
    if (accounts()[key]?.state !== "ready") {
      set<Account>(accounts, key, { state: "loading" });
    }
    const machineId = askedId(machine);
    void host
      .call<AgentResults["runtimeAccount"]>(
        "agents",
        "runtimeAccount",
        {
          runtime,
          ...(machineId === undefined ? {} : { machineId }),
          ...(profileId === undefined ? {} : { profileId }),
        },
        { timeoutMs: RUNTIMES_TIMEOUT_MS },
      )
      .then(
        (result) => {
          finish({
            state: "ready",
            account: result.account,
          });
        },
        (error: unknown) => {
          finish({
            state: "error",
            message: messageOf(host, error),
          });
        },
      );
  }

  const profiles = (
    machine: MachineView,
    runtime: string,
  ): RuntimeProfileView[] =>
    host
      .list<RuntimeProfileView>("runtimeProfiles")
      .filter(
        (profile) =>
          profile.machineId === machine.id && profile.runtime === runtime,
      );

  /** How many runtimes the machines asked so far can run an agent on. */
  const available = (selected?: MachineView): number =>
    (selected ? [selected] : machines())
      .filter(reachable)
      .flatMap((machine) => lists()[machine.id] ?? [])
      .filter((item) => item.status === "available").length;

  /**
   * A machine by the id an agent is pinned to (none: the primary), whatever its kind: an SSH
   * host's as well as this computer. Asked for its runtimes the first time it is asked for, as
   * the machines above are.
   */
  function machineOf(id: string | null | undefined): MachineView | undefined {
    const all = host.list<MachineView>("machines") ?? [];
    const machine =
      id === null || id === undefined
        ? all.find((item) => item.kind === "primary")
        : all.find((item) => item.id === id);
    if (!machine || !reachable(machine)) {
      return undefined;
    }
    if (
      host.can("agents.runtimes") &&
      !(machine.id in lists()) &&
      !asked.has(machine.id)
    ) {
      asked.add(machine.id);
      void ask(machine, false);
    }
    return machine;
  }

  const runtimes = (
    machine: MachineView,
  ): AgentRuntimeInfo[] | null | undefined =>
    machine.id in lists() ? lists()[machine.id] : undefined;

  return {
    machines,
    machineOf,
    runtimes,
    installed: (machine: MachineView) => {
      const list = runtimes(machine);
      return list ? list.filter(isInstalledRuntime) : list;
    },
    probing: (machine: MachineView) => probing()[machine.id] ?? false,
    error: (machine: MachineView) => errors()[machine.id],
    refresh,
    loadAccount,
    account: (machine: MachineView, runtime: string, profileId?: string) =>
      accounts()[accountKey(machine, runtime, profileId)],
    profiles,
    available,
  };
}

export type RuntimeListing = ReturnType<typeof createRuntimeListing>;

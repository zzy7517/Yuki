import type {
  AgentArgs,
  AgentResults,
  AgentRuntime,
  AgentRuntimeAccount,
  AgentRuntimeInfo,
  MachineView,
  RuntimeProfileView,
} from "@yuki/client-contracts";
import { cleanup, effect, signal, untracked } from "nsh";
import { useFeatures } from "../../../services/features";
import { follow, useHost } from "../../../services/host";
import { hostIdentity } from "../../../services/host-storage-key";
import { problemText } from "../../../services/problem-text";
import {
  askRuntime,
  askRuntimes,
  callConfigureRuntime,
  isInstalledRuntime,
  RUNTIMES_TIMEOUT_MS,
} from "./status";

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

export type AccountState =
  | { state: "loading" }
  | { state: "ready"; account: AgentRuntimeAccount }
  | { state: "error"; message: string };

const messageOf = (host: ReturnType<typeof useHost>, error: unknown): string =>
  problemText(error, host.names);

const runtimeKey = (machineId: string, runtimeId: string): string =>
  `${machineId}\n${runtimeId}`;

const accountKey = (
  machine: MachineView,
  runtime: string,
  profileId?: string,
): string =>
  profileId !== undefined && profileId !== ""
    ? `${machine.id}\n${runtime}\n${profileId}`
    : `${machine.id}\n${runtime}`;

function setEntry<T>(
  store: { (): Record<string, T>; set: (next: Record<string, T>) => void },
  id: string,
  value: T,
): void {
  store.set({ ...store(), [id]: value });
}

/**
 * Lazy per-machine runtime catalog. Machines are only probed when requested
 * (the active single-host tab in Settings -> Runtimes, or an agent's pinned
 * machine), and automatically re-probe if a requested machine reconnects.
 */
export function createRuntimeListing(): RuntimeListing {
  const host = useHost();
  const features = useFeatures();
  follow(() => "machines");
  follow(() => (features.runtimeProfiles() ? "runtimeProfiles" : undefined));
  /** By machine: undefined while it answers, null when it could not be asked. */
  const lists = signal<Record<string, AgentRuntimeInfo[] | null | undefined>>(
    {},
  );
  const probingMachine = signal<Record<string, symbol | undefined>>({});
  const probingRuntime = signal<
    Record<string, { token: symbol; fresh: boolean } | undefined>
  >({});
  const errors = signal<Record<string, string | undefined>>({});
  const accounts = signal<Record<string, AccountState | undefined>>({});
  const wanted = signal<Record<string, boolean | undefined>>({});
  const pendingAccounts = new Map<string, symbol>();
  const asked = new Set<string>();
  const machineGen = new Map<string, number>();
  let disposed = false;

  function clearMachineProbes(machineId: string): void {
    const prefix = `${machineId}\n`;
    const current = untracked(probingRuntime);
    let changed = false;
    const next: Record<string, { token: symbol; fresh: boolean } | undefined> =
      {};
    for (const [key, value] of Object.entries(current)) {
      if (key.startsWith(prefix)) {
        if (value !== undefined) {
          changed = true;
        }
      } else {
        next[key] = value;
      }
    }
    if (changed) {
      probingRuntime.set(next);
    }
  }

  function bumpMachine(machineId: string): number {
    const next = (machineGen.get(machineId) ?? 0) + 1;
    machineGen.set(machineId, next);
    clearMachineProbes(machineId);
    return next;
  }

  function clearRuntimeAccounts(prefixKey: string): void {
    const profilePrefix = `${prefixKey}\n`;
    for (const entryKey of pendingAccounts.keys()) {
      if (entryKey === prefixKey || entryKey.startsWith(profilePrefix)) {
        pendingAccounts.delete(entryKey);
      }
    }
    const currentAccounts = untracked(accounts);
    let changed = false;
    const nextAccounts: Record<string, AccountState | undefined> = {};
    for (const [entryKey, state] of Object.entries(currentAccounts)) {
      if (entryKey === prefixKey || entryKey.startsWith(profilePrefix)) {
        changed = true;
      } else {
        nextAccounts[entryKey] = state;
      }
    }
    if (changed) {
      accounts.set(nextAccounts);
    }
  }

  let currentOrigin = hostIdentity(untracked(host.address));
  effect(() => {
    const nextOrigin = hostIdentity(host.address());
    if (nextOrigin === currentOrigin) {
      return;
    }
    currentOrigin = nextOrigin;
    for (const machineId of machineGen.keys()) {
      bumpMachine(machineId);
    }
    asked.clear();
    pendingAccounts.clear();
    lists.set({});
    probingMachine.set({});
    probingRuntime.set({});
    errors.set({});
    accounts.set({});
  });

  cleanup(() => {
    disposed = true;
    for (const machineId of machineGen.keys()) {
      bumpMachine(machineId);
    }
    pendingAccounts.clear();
  });

  const machines = (): MachineView[] =>
    runtimeMachines(host.list<MachineView>("machines"));

  function upsertRuntime(machineId: string, info: AgentRuntimeInfo): void {
    const existing = lists()[machineId];
    if (existing === undefined || existing === null) {
      setEntry(lists, machineId, [info]);
      return;
    }
    const index = existing.findIndex((item) => item.id === info.id);
    if (index === -1) {
      setEntry(lists, machineId, [...existing, info]);
      return;
    }
    setEntry(
      lists,
      machineId,
      existing.map((item) => (item.id === info.id ? info : item)),
    );
  }

  function removeRuntime(machineId: string, runtimeId: AgentRuntime): void {
    const existing = lists()[machineId];
    if (existing === undefined || existing === null) {
      return;
    }
    setEntry(
      lists,
      machineId,
      existing.filter((item) => item.id !== runtimeId),
    );
  }

  async function ask(machine: MachineView, fresh: boolean): Promise<void> {
    const gen = bumpMachine(machine.id);
    const origin = hostIdentity(untracked(host.address));
    try {
      const rows = await askRuntimes(host, askedId(machine), fresh);
      if (
        disposed ||
        machineGen.get(machine.id) !== gen ||
        hostIdentity(untracked(host.address)) !== origin
      ) {
        return;
      }
      setEntry(lists, machine.id, rows);
      for (const row of rows) {
        if (row.modelsPending === true) {
          void refreshRuntime(machine, row.id, false);
        }
      }
      if (fresh) {
        setEntry(errors, machine.id, undefined);
      }
    } catch (error) {
      if (
        disposed ||
        machineGen.get(machine.id) !== gen ||
        hostIdentity(untracked(host.address)) !== origin
      ) {
        return;
      }
      if (fresh) {
        setEntry(errors, machine.id, messageOf(host, error));
      } else {
        setEntry(lists, machine.id, null);
      }
    }
  }

  /** Request a machine's runtime list if not yet loaded (lazy single-host probing). */
  function ensureLoaded(machine: MachineView): void {
    untracked(() => {
      if (wanted()[machine.id] === true) {
        return;
      }
      setEntry(wanted, machine.id, true);
    });
  }

  effect(() => {
    if (!host.can("agents.runtimes")) {
      return;
    }
    const requested = wanted();
    for (const machine of machines()) {
      if (requested[machine.id] !== true) {
        continue;
      }
      if (!reachable(machine)) {
        if (asked.delete(machine.id)) {
          bumpMachine(machine.id);
        }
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
    ensureLoaded(machine);
    if (untracked(() => probingMachine()[machine.id]) !== undefined) {
      return;
    }
    const token = Symbol("machine-probe");
    setEntry<symbol | undefined>(probingMachine, machine.id, token);
    try {
      await ask(machine, true);
    } finally {
      if (untracked(() => probingMachine()[machine.id]) === token) {
        setEntry<symbol | undefined>(probingMachine, machine.id, undefined);
      }
    }
  }

  /** Ask one runtime on a machine again without blanking the existing list. */
  async function refreshRuntime(
    machine: MachineView,
    runtimeId: AgentRuntime,
    fresh = true,
  ): Promise<AgentRuntimeInfo | undefined> {
    const key = runtimeKey(machine.id, runtimeId);
    const currentProbe = untracked(() => probingRuntime()[key]);
    // Deduplicate equal/weaker probes, but let an explicit fresh probe supersede a background modelsPending probe.
    if (currentProbe !== undefined && (!fresh || currentProbe.fresh)) {
      return undefined;
    }
    const token = Symbol("probe");
    const gen = machineGen.get(machine.id) ?? 0;
    const origin = hostIdentity(untracked(host.address));
    setEntry(probingRuntime, key, { token, fresh });
    try {
      const info = await askRuntime(host, askedId(machine), runtimeId, fresh);
      if (
        disposed ||
        (machineGen.get(machine.id) ?? 0) !== gen ||
        hostIdentity(untracked(host.address)) !== origin ||
        untracked(() => probingRuntime()[key]?.token) !== token
      ) {
        return undefined;
      }
      upsertRuntime(machine.id, info);
      setEntry(errors, machine.id, undefined);
      return info;
    } catch (error) {
      if (
        !disposed &&
        (machineGen.get(machine.id) ?? 0) === gen &&
        hostIdentity(untracked(host.address)) === origin &&
        untracked(() => probingRuntime()[key]?.token) === token
      ) {
        setEntry(errors, machine.id, messageOf(host, error));
      }
      return undefined;
    } finally {
      if (untracked(() => probingRuntime()[key]?.token) === token) {
        setEntry(probingRuntime, key, undefined);
      }
    }
  }

  /** Configure or live-test a runtime override or custom ACP entry on a machine. */
  async function configureRuntime(
    machine: MachineView,
    args: Omit<AgentArgs["configureRuntime"], "machineId">,
  ): Promise<AgentResults["configureRuntime"]> {
    const origin = hostIdentity(untracked(host.address));
    const machineId = askedId(machine);
    const result = await callConfigureRuntime(host, {
      ...args,
      ...(machineId === undefined ? {} : { machineId }),
    });
    if (
      args.testOnly !== true &&
      !disposed &&
      hostIdentity(untracked(host.address)) === origin
    ) {
      bumpMachine(machine.id);
      const key = runtimeKey(machine.id, args.runtime);
      setEntry(probingRuntime, key, undefined);
      clearRuntimeAccounts(key);
      if (result.removed === true) {
        removeRuntime(machine.id, args.runtime);
      } else {
        upsertRuntime(machine.id, result.runtime);
        if (
          result.runtime.modelsPending === true &&
          host.can("agents.runtimes")
        ) {
          void refreshRuntime(machine, args.runtime, false);
        }
        if (args.reuseLocalCli === true && result.runtime.status !== "error") {
          loadAccount(machine, args.runtime);
        }
      }
    }
    return result;
  }

  /**
   * A built-in runtime's sign-in and plan usage, asked when needed. Only a host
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
    const current = untracked(() => accounts()[key]);
    if (!fresh && (pendingAccounts.has(key) || current?.state === "ready")) {
      return;
    }
    const token = Symbol("account");
    const origin = hostIdentity(untracked(host.address));
    pendingAccounts.set(key, token);
    const finish = (value: AccountState): void => {
      if (
        disposed ||
        hostIdentity(untracked(host.address)) !== origin ||
        pendingAccounts.get(key) !== token
      ) {
        return;
      }
      pendingAccounts.delete(key);
      setEntry<AccountState | undefined>(accounts, key, value);
    };
    if (current?.state !== "ready") {
      untracked(() => {
        setEntry<AccountState | undefined>(accounts, key, { state: "loading" });
      });
    }
    const machineId = askedId(machine);
    async function fetchAccount(): Promise<void> {
      try {
        const result = await host.call<AgentResults["runtimeAccount"]>(
          "agents",
          "runtimeAccount",
          {
            runtime,
            ...(machineId === undefined ? {} : { machineId }),
            ...(profileId === undefined ? {} : { profileId }),
          },
          {
            timeoutMs: RUNTIMES_TIMEOUT_MS,
            blocksHeartbeat: Boolean(machineId),
          },
        );
        finish({ state: "ready", account: result.account });
      } catch (error) {
        finish({ state: "error", message: messageOf(host, error) });
      }
    }
    void fetchAccount();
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

  /** How many runtimes the machine(s) asked so far can run an agent on. */
  const available = (selected?: MachineView): number =>
    (selected !== undefined ? [selected] : machines())
      .filter((machine) => reachable(machine))
      .flatMap((machine) => lists()[machine.id] ?? [])
      .filter((item) => item.status === "available").length;

  /**
   * A machine by the id an agent is pinned to (none: the primary), whatever its kind.
   * Lazily probes the machine the first time it is referenced.
   */
  function machineOf(id: string | null | undefined): MachineView | undefined {
    const all = host.list<MachineView>("machines");
    const machine =
      id === null || id === undefined
        ? all.find((item) => item.kind === "primary")
        : all.find((item) => item.id === id);
    if (machine === undefined || !reachable(machine)) {
      return undefined;
    }
    ensureLoaded(machine);
    return machine;
  }

  const runtimes = (
    machine: MachineView,
  ): AgentRuntimeInfo[] | null | undefined =>
    machine.id in lists() ? lists()[machine.id] : undefined;

  const installed = (
    machine: MachineView,
  ): AgentRuntimeInfo[] | null | undefined => {
    const list = runtimes(machine);
    return list === undefined || list === null
      ? list
      : list.filter((item) => isInstalledRuntime(item));
  };

  const missing = (machine: MachineView): AgentRuntimeInfo[] => {
    const list = runtimes(machine);
    return list === undefined || list === null
      ? []
      : list.filter(
          (item) =>
            !isInstalledRuntime(item) &&
            item.errorCode !== "unsupported_runtime",
        );
  };

  const probing = (machine: MachineView, runtimeId?: string): boolean => {
    if (probingMachine()[machine.id] !== undefined) {
      return true;
    }
    return (
      runtimeId !== undefined &&
      probingRuntime()[runtimeKey(machine.id, runtimeId)] !== undefined
    );
  };

  return {
    machines,
    machineOf,
    ensureLoaded,
    runtimes,
    installed,
    missing,
    probing,
    error: (machine: MachineView): string | undefined => errors()[machine.id],
    refresh,
    refreshRuntime,
    configureRuntime,
    loadAccount,
    account: (
      machine: MachineView,
      runtime: string,
      profileId?: string,
    ): AccountState | undefined =>
      accounts()[accountKey(machine, runtime, profileId)],
    profiles,
    available,
  };
}

export interface RuntimeListing {
  machines: () => MachineView[];
  machineOf: (id: string | null | undefined) => MachineView | undefined;
  ensureLoaded: (machine: MachineView) => void;
  runtimes: (machine: MachineView) => AgentRuntimeInfo[] | null | undefined;
  installed: (machine: MachineView) => AgentRuntimeInfo[] | null | undefined;
  missing: (machine: MachineView) => AgentRuntimeInfo[];
  probing: (machine: MachineView, runtimeId?: string) => boolean;
  error: (machine: MachineView) => string | undefined;
  refresh: (machine: MachineView) => Promise<void>;
  refreshRuntime: (
    machine: MachineView,
    runtimeId: AgentRuntime,
  ) => Promise<AgentRuntimeInfo | undefined>;
  configureRuntime: (
    machine: MachineView,
    args: Omit<AgentArgs["configureRuntime"], "machineId">,
  ) => Promise<AgentResults["configureRuntime"]>;
  loadAccount: (
    machine: MachineView,
    runtime: string,
    fresh?: boolean,
    profileId?: string,
  ) => void;
  account: (
    machine: MachineView,
    runtime: string,
    profileId?: string,
  ) => AccountState | undefined;
  profiles: (machine: MachineView, runtime: string) => RuntimeProfileView[];
  available: (selected?: MachineView) => number;
}

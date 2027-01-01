import { colors, textFaces, space } from "../../../ui";
import {
  type AgentFields,
  type AgentResults,
  type AgentRuntime,
  type AgentRuntimeInfo,
  type AgentView,
  type MachineView,
  type RuntimeProfileView,
  type TaskTierRuntimeCandidate,
  type ThinkingLevel,
  AGENT_RUNTIMES,
  agentThinking,
  isAgentRuntime,
  keptLevel,
  type ModelThinking,
} from "@yuki/client-contracts";

import { cleanup, computed, effect, signal, untracked } from "nsh";

import { useFeatures } from "../../../services/features";
import { follow, useHost } from "../../../services/host";
import { runtimeName } from "../../../services/machine-refusal";
import { problemText } from "../../../services/problem-text";
import {
  askRuntime,
  askRuntimeIds,
  askRuntimes,
  callConfigureRuntime,
  isCustomAcpId,
  isInstalledRuntime,
  runtimeReason,
  type RuntimeReason,
} from "../runtimes/status";
import { createAvatarDraw } from "./avatar";

const AGENT_FIELD_EQUALS: {
  readonly [K in keyof Required<AgentFields>]: (
    next: AgentFields[K],
    prev: AgentFields[K],
  ) => boolean;
} = {
  name: Object.is,
  instructions: Object.is,
  persona: Object.is,
  runtime: Object.is,
  model: Object.is,
  thinkingLevel: Object.is,
  machineId: Object.is,
  profileId: (a, b) => (a ?? null) === (b ?? null),
  plugins: (a, b) => JSON.stringify(a) === JSON.stringify(b),
};

export function changedAgentFields(
  fields: AgentFields,
  saved: AgentFields,
): Partial<AgentFields> {
  const patch: Partial<AgentFields> = {};
  const set = <K extends keyof AgentFields>(
    key: K,
    next: AgentFields[K],
  ): void => {
    if (!AGENT_FIELD_EQUALS[key](next, saved[key])) {
      patch[key] = next;
    }
  };
  for (const key of Object.keys(AGENT_FIELD_EQUALS) as (keyof AgentFields)[]) {
    set(key, fields[key]);
  }
  return patch;
}

export interface AgentEditorProps {
  mode?: "named" | "runtime";

  id?: string;
  initial?: AgentView | undefined;
  initialRuntime?: AgentRuntime | undefined;
  /** Pre-fill a bare runtime candidate when editing a dispatch tier entry. */
  initialRuntimeSpec?: TaskTierRuntimeCandidate | undefined;
  fixedMachine?: boolean;
  memory?: boolean;
  /**
   * The configuration is to be a Leader's: a runtime that cannot be one (the host's `canLead`:
   * no Leader session can be opened confined to the host's tools on it) is left out here, its
   * row saying why. Nothing else of the form changes.
   */
  leader?: boolean;
  phone: boolean;
  tablet?: boolean;
  onClose: () => void;
  /** Leave for Settings › Runtimes, where a runtime's sign-in is shown; no link without it. */
  onRuntimes?: () => void;
  /** Start from a template instead (the template gallery); no button without it. */
  onTemplates?: () => void;
  /**
   * The machine a new agent is to run on, chosen before the form opened (where a group's first
   * project is); changed here as any other choice is. None: this computer.
   */
  machineId?: string | undefined;
  /** An agent once it is made, before the form closes: whoever opened the form for one takes it up. */
  onCreated?: (agent: AgentView) => void;
  /** Return the bare runtime specification directly instead of resolving a runtime binding. */
  onSelectRuntime?: (choice: TaskTierRuntimeCandidate) => void;
}

/**
 * One runtime's answer. `loading` is that runtime's own probe. `info` stays while
 * a retry is in flight, so a list already on screen is not cleared. `failed` is a
 * probe that threw and left no row.
 */
interface RuntimeSlot {
  loading: boolean;
  failed: boolean;
  info?: AgentRuntimeInfo;
}

export function createAgentForm(props: AgentEditorProps) {
  const host = useHost();
  const features = useFeatures();
  const saved =
    props.id !== undefined && props.id !== ""
      ? host.agent(props.id)
      : undefined;
  const initial = saved ?? props.initial;
  const runtimeOnly = props.mode === "runtime";
  const spec = props.initialRuntimeSpec;
  const specModel =
    spec?.model !== undefined &&
    spec.model !== null &&
    spec.model !== "" &&
    spec.model.trim()
      ? spec.model.includes(":")
        ? spec.model
        : `${spec.runtime}:${spec.model}`
      : "";
  const name = signal(saved?.name ?? "");
  const instructions = signal(saved?.instructions ?? "");
  const model = signal(spec ? specModel : (initial?.model ?? ""));
  const runtime = signal<AgentRuntime>(
    props.initialRuntime ??
      spec?.runtime ??
      initial?.runtime ??
      (props.memory === true ? "claude" : AGENT_RUNTIMES[0]),
  );
  const plugins = signal(saved?.plugins ?? []);
  const machineId = signal<string | null>(
    props.machineId ?? initial?.machineId ?? null,
  );
  const profileId = signal<string | null>(
    spec ? (spec.profileId ?? null) : (initial?.profileId ?? null),
  );
  const thinking = signal<ThinkingLevel | null>(
    spec ? (spec.thinkingLevel ?? null) : (initial?.thinkingLevel ?? null),
  );
  /** The level the last change of model or runtime cleared, because the new one does not take it. */
  const thinkingCleared = signal<ThinkingLevel | undefined>();
  const busy = signal(false);
  const approvingLocalCli = signal(false);
  /** Whether this machine has been asked. False until the first probe starts. */
  const asked = signal(false);
  const slots = signal<Record<string, RuntimeSlot>>({});
  const slotFor = (id: string): RuntimeSlot | undefined => slots()[id];
  /** Why the last retry of the runtime on screen failed. */
  const probeError = signal<string | undefined>();
  const creating = props.id === undefined || props.id === "";
  /** An agent's face is drawn and saved apart from the form: it needs no Save. */
  const avatar =
    props.id !== undefined && props.id !== ""
      ? createAvatarDraw(props.id)
      : undefined;
  const phoneEditor = (): boolean => props.phone && !creating;
  const stacked = (): boolean => creating || props.phone;
  const controlHeight = (): 24 | 32 | 28 => {
    if (phoneEditor()) {
      return 32;
    }
    return creating ? 28 : 24;
  };
  const c = colors();
  const type = textFaces();
  /** The editor's selects and fields: 24px with a strong border in the dialog. */
  const compact = (): boolean => !phoneEditor() && !creating;
  const selectStyle = () => ({
    height: controlHeight(),
    ...(compact()
      ? {
          paddingLeft: space[12],
          paddingRight: space[8],
          borderColor: c().strong,
        }
      : {}),
    ...(phoneEditor() ? { paddingHorizontal: space[12] } : {}),
    // The creator's selects take the input token's border, like its fields.
    ...(creating ? { borderColor: c().border } : {}),
  });
  const fieldStyle = () => ({
    height: controlHeight(),
    fontSize: type("small").size,
    ...(phoneEditor()
      ? { paddingHorizontal: space[12], borderColor: c().strong }
      : {}),
    ...(compact()
      ? {
          lineHeight: type("small").line,
          paddingHorizontal: space[12],
          paddingVertical: space[4],
          borderColor: c().strong,
        }
      : {}),
  });
  const canDelete = (): boolean =>
    !!saved &&
    saved.runtimeOnly !== true &&
    saved.systemRole !== "captain" &&
    // Older runtime hosts stop work and cascade to sessions on delete.
    (!host.can("agents.resolveRuntime") ||
      host.can("conversations.setModelOverride")) &&
    host.can("agents.delete");
  const canSave = (): boolean =>
    !busy() &&
    saved?.runtimeOnly !== true &&
    (runtimeOnly
      ? (!runtimeReasonOf(runtime()) ||
          (profileId() !== null &&
            runtimeReasonOf(runtime()) === "unauthenticated")) &&
        (props.memory !== true ||
          runtime() === "claude" ||
          runtime() === "codex") &&
        canLeadHere(runtime())
      : !!name().trim() && canLeadHere(runtime())) &&
    machineId() !== null &&
    (!creating ||
      runtimeOnly ||
      machines().some(
        (item) => item.id === machineId() && item.status === "online",
      ));
  follow(() => "machines");
  follow(() => (features.runtimeProfiles() ? "runtimeProfiles" : undefined));
  const profilesFor = (id: string): RuntimeProfileView[] => {
    const targetMachine = machineId() ?? host.primaryId();
    if (targetMachine === undefined || targetMachine === "") {
      return [];
    }
    return host
      .list<RuntimeProfileView>("runtimeProfiles")
      .filter(
        (one) =>
          !one.cleanupState &&
          one.machineId === targetMachine &&
          one.runtime === id,
      );
  };
  const availableProfiles = (): RuntimeProfileView[] => profilesFor(runtime());
  const hasProfilesFor = (id: string): boolean => profilesFor(id).length > 0;
  // An SSH host's machine is a choice whenever the host keeps connections (the third phase's
  // host keeps one and puts its program there), connected or not: the row says which it is, and
  // a machine not connected is connected from the form (after orca, whose picker keeps a host
  // that is not up, with its state and Connect). A host that reaches its hosts for a command at
  // a time offers this computer alone, and refuses any other without a word said here.
  follow(() => (host.can("sshHosts.connect") ? "sshHosts" : undefined));
  const machines = (): MachineView[] =>
    host
      .list<MachineView>("machines")
      .filter((item) => item.status !== "pending")
      .filter((item) =>
        item.kind === "ssh"
          ? host.can("sshHosts.connect")
          : item.id === machineId() ||
            item.status === "online" ||
            item.status === "offline",
      );
  // The machine list can arrive after the creator opens. Keep a machine supplied by
  // the caller or picked in the form, and leave legacy unpinned edits to the user.
  if (creating) {
    effect(() => {
      if (machineId() !== null) return;
      const available = machines();
      const preferred =
        available.find((item) => item.kind === "primary") ?? available[0];
      if (preferred) machineId.set(preferred.id);
    });
  }
  /**
   * The rows in hand. Undefined while this machine has not answered a usable runtime
   * and something is still being asked. Null when every ask failed. A runtime still
   * being asked is left out, so it is not treated as missing.
   */
  const installed = (): AgentRuntimeInfo[] | null | undefined => {
    if (!asked()) {
      return undefined;
    }
    const all = Object.values(slots());
    if (all.length === 0) {
      return undefined;
    }
    const infos = all.flatMap((slot) => (slot.info ? [slot.info] : []));
    const loading = all.some((slot) => slot.loading);
    const failed = all.some((slot) => slot.failed && slot.info === undefined);
    if (infos.length === 0 && failed && !loading) {
      return null;
    }
    if (infos.length === 0) {
      return undefined;
    }
    if (
      loading &&
      !infos.some((item) => isAgentRuntime(item.id) && !runtimeReason(item))
    ) {
      return undefined;
    }
    return infos;
  };
  /** True only while the runtime on screen is still being asked. */
  const probing = (): boolean => {
    if (!asked()) {
      return false;
    }
    const slot = slotFor(runtime());
    if (slot === undefined) {
      return true;
    }
    return slot.loading;
  };
  const modelsLoading = (): boolean =>
    (creating || runtime() !== saved?.runtime) && probing();
  /** Some runtime on this machine already has a model list to choose from. */
  const hasSelectableModels = (): boolean =>
    Object.values(slots()).some((slot) => (slot.info?.models.length ?? 0) > 0);
  /**
   * Why a runtime cannot run here, or undefined when it can (or this one has not
   * said yet). A runtime still being asked is not missing: its row has not arrived.
   * What a machine that has answered leaves out, it has not.
   */
  const runtimeReasonOf = (id: string): RuntimeReason | undefined => {
    const slot = slotFor(id);
    if (slot === undefined) {
      return undefined;
    }
    if (slot.info) {
      return runtimeReason(slot.info);
    }
    if (slot.loading || !slot.failed) {
      return undefined;
    }
    return "failed";
  };
  /**
   * Whether the runtime on screen can be a Leader's, for a form that configures one. False
   * only where the host said so of the machine's row; a runtime not answered yet, and a host
   * that says nothing of it, are not read as a refusal.
   */
  const canLeadHere = (id: AgentRuntime): boolean =>
    props.leader !== true || slotFor(id)?.info?.canLead !== false;
  /**
   * Installed runtimes to offer, the ones that can run here first and the rest after them: a
   * runtime confirmed as not installed (`missing`) is hidden unless it is the currently selected
   * runtime (so an existing agent left on a missing runtime stays readable). What the machine has
   * by an id this page cannot draw (an SSH machine's own names) is left out, as the contract says;
   * the agent's own runtime stays whatever its id.
   */
  const runtimeList = (): AgentRuntime[] => {
    const all = [
      ...new Set<AgentRuntime>([
        ...AGENT_RUNTIMES,
        ...(installed()
          ?.filter((item) => isAgentRuntime(item.id))
          .map((item) => item.id) ?? []),
        runtime(),
      ]),
    ];
    const scoped =
      props.memory === true
        ? all.filter((id) => id === "claude" || id === "codex")
        : all;
    const visible = scoped.filter(
      (id) => id === runtime() || runtimeReasonOf(id) !== "missing",
    );
    const leftOut = (id: AgentRuntime): boolean =>
      !!runtimeReasonOf(id) || !canLeadHere(id);
    return [
      ...visible.filter((id) => !leftOut(id)),
      ...visible.filter((id) => leftOut(id)),
    ];
  };
  /** The machine currently targeted by this editor, defaulting to primary. */
  const selectedMachine = (): MachineView | undefined => {
    const targetId = machineId();
    const all = machines();
    if (targetId !== null && targetId !== "") {
      return all.find((item) => item.id === targetId);
    }
    return all.find((item) => item.kind === "primary") ?? all[0];
  };
  const canSignInInPlace = (id: AgentRuntime): boolean =>
    !isCustomAcpId(id) && host.can("agents.runtimeAdmin");
  const canConfigureRuntime = (): boolean =>
    host.can("agents.configureRuntime");
  /** The SSH host the agent is to run on, by name; undefined for this computer. */
  const sshMachineName = (): string | undefined => {
    const chosen = machines().find((item) => item.id === machineId());
    return chosen?.kind === "ssh" ? chosen.name : undefined;
  };
  const nothingToRunOn = (): "here" | { name: string } | undefined => {
    const list = installed();
    if (
      list === undefined ||
      list === null ||
      list.some((item) => isAgentRuntime(item.id) && !runtimeReason(item))
    ) {
      return undefined;
    }
    const name = sshMachineName();
    return name === undefined ? "here" : { name };
  };
  const selectedRuntime = (): AgentRuntimeInfo | undefined =>
    slotFor(runtime())?.info;
  const runtimeLabel = (id: AgentRuntime): string =>
    slotFor(id)?.info?.label ?? runtimeName(id);
  const missingModel = (): boolean => {
    const selected = selectedRuntime();
    return (
      Boolean(model().trim()) &&
      (selected?.status === "missing" ||
        Boolean(
          selected?.models.length &&
            !selected.models.some(
              (entry) => `${runtime()}:${entry.id}` === model(),
            ),
        ))
    );
  };
  const probeAvailable = computed(
    () => host.state().status === "open" && host.can("agents.runtimes"),
  );
  let probeId = 0;
  let lastMachine = machineId();
  effect(() => {
    const machine = machineId();
    if (lastMachine !== null && lastMachine !== "" && machine !== lastMachine) {
      untracked(() => {
        profileId.set(null);
        if (runtimeOnly) {
          model.set("");
          thinking.set(null);
          thinkingCleared.set(undefined);
        }
      });
    }
    lastMachine = machine;
    const available = probeAvailable();
    // The asks write `slots` as each runtime answers. Reading or writing that
    // here would subscribe this effect and start the asks again on every reply.
    if (!available) {
      untracked(() => {
        const current = slots();
        if (Object.values(current).some((slot) => slot.loading)) {
          slots.set(
            Object.fromEntries(
              Object.entries(current).map(([id, slot]) => [
                id,
                { ...slot, loading: false },
              ]),
            ),
          );
        }
      });
      return;
    }
    untracked(() => {
      slots.set({});
      probeError.set(undefined);
      asked.set(true);
      void probe(machine, false);
    });
    cleanup(() => {
      // Invalidate retries too, even when the user switches away and back.
      probeId++;
    });
  });
  const still = (gen: number, machine: string | null): boolean =>
    gen === probeId && machineId() === machine;
  async function ask(
    gen: number,
    machine: string | null,
    ids: readonly AgentRuntime[],
    fresh: boolean,
  ): Promise<void> {
    const pending = { ...slots() };
    for (const id of ids) {
      pending[id] = { ...pending[id], loading: true, failed: false };
    }
    slots.set(pending);
    try {
      const rows =
        ids.length === 1
          ? [await askRuntime(host, machine, ids[0], fresh)]
          : await askRuntimes(host, machine, fresh);
      if (!still(gen, machine)) {
        return;
      }
      const next: Record<string, RuntimeSlot> =
        ids.length === 1 ? { ...slots() } : {};
      for (const id of ids) {
        next[id] = {
          loading: false,
          failed: false,
          info: { id, label: runtimeName(id), status: "missing", models: [] },
        };
      }
      for (const info of rows) {
        next[info.id] = { loading: false, failed: false, info };
      }
      slots.set(next);
    } catch (error) {
      if (!still(gen, machine)) {
        return;
      }
      const next = { ...slots() };
      for (const id of ids) {
        next[id] = { ...next[id], loading: false, failed: !next[id]?.info };
      }
      slots.set(next);
      if (fresh && ids.includes(runtime())) {
        probeError.set(problemText(error, host.names));
      }
    }
  }
  async function probe(machine: string | null, fresh: boolean): Promise<void> {
    const gen = ++probeId;
    if (fresh) {
      probeError.set(undefined);
    }
    const known = new Set<AgentRuntime>([runtime(), ...AGENT_RUNTIMES]);
    // Each filtered SSH call opens a separate connection. The batch also
    // includes custom runtimes. Local probes can still finish independently.
    if (machine !== null && machine !== "" && machine !== host.primaryId()) {
      return ask(gen, machine, [...known], fresh);
    }
    const jobs: Promise<unknown>[] = [...known].map((id) =>
      ask(gen, machine, [id], fresh),
    );
    jobs.push(
      askRuntimeIds(host, machine)
        .then((extra) => {
          if (!still(gen, machine)) {
            return;
          }
          for (const id of extra) {
            if (known.has(id)) {
              continue;
            }
            known.add(id);
            void ask(gen, machine, [id], fresh);
          }
        })
        .catch(() => undefined),
    );
    await Promise.allSettled(jobs);
  }
  /** Ask again past the host's cache, keeping the last answer visible. */
  function reprobe(): Promise<void> | undefined {
    return !probing() && probeAvailable()
      ? probe(machineId(), true)
      : undefined;
  }
  /** Approve reusing the detected local CLI for the selected runtime and refresh models in place. */
  async function approveLocalCli(): Promise<void> {
    if (approvingLocalCli() || !canConfigureRuntime()) {
      return;
    }
    const currentRuntime = runtime();
    const target = selectedMachine();
    const targetId =
      target === undefined || target.kind === "primary" ? undefined : target.id;
    approvingLocalCli.set(true);
    probeError.set(undefined);
    try {
      const result = await callConfigureRuntime(host, {
        runtime: currentRuntime,
        ...(targetId === undefined ? {} : { machineId: targetId }),
        reuseLocalCli: true,
      });
      if (
        selectedMachine()?.id !== target?.id ||
        currentRuntime !== runtime()
      ) {
        return;
      }
      slots.set({
        ...slots(),
        [currentRuntime]: {
          loading: false,
          failed: false,
          info: result.runtime,
        },
      });
      void reprobe();
    } catch (error) {
      if (
        selectedMachine()?.id === target?.id &&
        currentRuntime === runtime()
      ) {
        probeError.set(problemText(error, host.names));
      }
    } finally {
      approvingLocalCli.set(false);
    }
  }
  // Start with the first known runtime. Only move an automatic choice when the
  // machine has said another runtime can run.
  let automatic =
    creating && !initial && props.initialRuntime === undefined && !spec;
  // A Leader's form passes over what cannot be one as it does over what cannot run.
  // If no available runtime is found yet and the initial default is missing, step onto an
  // installed runtime (e.g. needs sign-in) so an uninstalled default does not leak into the field.
  effect(() => {
    if (!automatic || (!runtimeReasonOf(runtime()) && canLeadHere(runtime()))) {
      return;
    }
    const list = runtimeList();
    const ready = list.find((id) => {
      const info = slotFor(id)?.info;
      return info !== undefined && !runtimeReason(info) && canLeadHere(info.id);
    });
    if (ready !== undefined) {
      setRuntime(ready);
      return;
    }
    if (runtimeReasonOf(runtime()) === "missing") {
      const fallback = list.find((id) => {
        const info = slotFor(id)?.info;
        return (
          info !== undefined && isInstalledRuntime(info) && canLeadHere(info.id)
        );
      });
      if (fallback !== undefined) {
        setRuntime(fallback);
      }
    }
  });
  function close(): void {
    if (!busy()) {
      props.onClose();
    }
  }
  const levels = (): ModelThinking =>
    agentThinking(runtime(), model(), { runtimes: installed() });
  /** Keep the level where the new model takes it (or may); clear it, and say so, where not. */
  function settleThinking(): void {
    const level = thinking();
    const kept = keptLevel(levels(), level);
    thinkingCleared.set(kept === level ? undefined : (level ?? undefined));
    thinking.set(kept);
  }
  function chooseRuntime(next: AgentRuntime): void {
    automatic = false;
    setRuntime(next);
  }
  function setRuntime(next: AgentRuntime): void {
    if (runtime() === next) {
      return;
    }
    runtime.set(next);
    profileId.set(null);
    model.set("");
    thinking.set(null);
    settleThinking();
  }
  function chooseProfile(next: string | null): void {
    profileId.set(next);
  }
  function chooseModel(next: string): void {
    if (model() === next) {
      return;
    }
    model.set(next);
    settleThinking();
  }
  function chooseThinking(next: ThinkingLevel | null): void {
    thinkingCleared.set(undefined);
    thinking.set(next);
  }
  function runtimeModel(): string | null {
    const value = model().trim();
    if (!value) {
      return null;
    }
    return !value.includes(":") && value !== saved?.model
      ? `${runtime()}:${value}`
      : value;
  }

  async function save(): Promise<void> {
    if (!canSave()) {
      return;
    }
    if (runtimeOnly) {
      if (props.onSelectRuntime) {
        props.onSelectRuntime({
          runtime: runtime(),
          model: runtimeModel(),
          thinkingLevel: thinking(),
          ...(profileId() === null ? {} : { profileId: profileId() }),
        });
        close();
        return;
      }
      busy.set(true);
      const result = await host.action(() =>
        host.call<AgentResults["resolveRuntime"]>("agents", "resolveRuntime", {
          machineId: machineId(),
          runtime: runtime(),
          ...(profileId() === null ? {} : { profileId: profileId() }),
          model: runtimeModel(),
          thinkingLevel: thinking(),
        }),
      );
      busy.set(false);
      if (result) {
        props.onCreated?.(result.agent);
        close();
      }
      return;
    }
    const fields: AgentFields = {
      name: name().trim(),
      instructions: instructions(),
      model: runtimeModel(),
      runtime: runtime(),
      plugins: plugins(),
      persona: "",
      machineId: machineId(),
      profileId: profileId(),
      thinkingLevel: thinking(),
    };
    const patch = saved ? changedAgentFields(fields, saved) : fields;
    busy.set(true);
    let made: AgentView | undefined;
    const result = await host.action(() =>
      props.id !== undefined && props.id !== ""
        ? host.call<AgentResults["update"]>("agents", "update", {
            agentId: props.id,
            ...patch,
          })
        : host
            .call<AgentResults["create"]>("agents", "create", fields)
            .then((one) => {
              made = one.agent;
              return one;
            }),
    );
    busy.set(false);
    if (result) {
      // Said before the form goes, with the agent in it: what was made is its caller's to take up.
      if (made !== undefined) {
        props.onCreated?.(made);
      }
      close();
    }
  }
  async function remove(): Promise<boolean> {
    const agentId = props.id;
    if (!canDelete() || agentId === undefined || agentId === "" || busy()) {
      return false;
    }
    busy.set(true);
    const result = await host.action(() =>
      host.call<AgentResults["delete"]>(
        "agents",
        "delete",
        { agentId },
        { blocksHeartbeat: true },
      ),
    );
    busy.set(false);
    if (result) {
      close();
      return true;
    }
    return false;
  }

  return {
    runtimeOnly,
    fixedMachine: props.fixedMachine,
    name,
    instructions,
    model,
    runtime,
    profileId,
    availableProfiles,
    hasProfilesFor,
    chooseProfile,
    plugins,
    machineId,
    thinking,
    thinkingCleared,
    levels,
    chooseThinking,
    saved,
    avatar,
    creating,
    phoneEditor,
    stacked,
    controlHeight,
    selectStyle,
    fieldStyle,
    machines,
    selectedMachine,
    canSignInInPlace,
    canConfigureRuntime,
    approvingLocalCli,
    approveLocalCli,
    runtimeList,
    runtimeLabel,
    runtimeReasonOf,
    canLeadHere,
    sshMachineName,
    nothingToRunOn,
    selectedRuntime,
    installed,
    probing,
    probeError,
    reprobe,
    modelsLoading,
    hasSelectableModels,
    missingModel,
    chooseRuntime,
    chooseModel,
    canSave,
    canDelete,
    busy,
    close,
    save,
    remove,
  };
}

export type AgentForm = ReturnType<typeof createAgentForm>;

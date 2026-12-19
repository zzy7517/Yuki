import type {
  AgentFields,
  AgentResults,
  AgentRuntime,
  AgentRuntimeInfo,
  AgentView,
  MachineView,
  ThinkingLevel,
} from "@eta/client-contracts";
import {
  AGENT_RUNTIMES,
  agentThinking,
  isAgentRuntime,
  keptLevel,
} from "@eta/client-contracts";
import { cleanup, computed, effect, signal, untracked } from "nsh";
import { colors, textFaces } from "../../../components";
import { space } from "../../../components/tokens";
import { follow, useHost } from "../../../services/host";
import { runtimeName } from "../../../services/machine-refusal";
import { problemText } from "../../../services/problem-text";
import { askRuntime, askRuntimeIds, runtimeReason } from "../runtimes/status";
import { createAvatarDraw } from "./avatar";

export interface AgentEditorProps {
  id?: string;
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
  machineId?: string;
  /** An agent once it is made, before the form closes: whoever opened the form for one takes it up. */
  onCreated?: (agent: AgentView) => void;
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
  const saved = props.id ? host.agent(props.id) : undefined;
  const name = signal(saved?.name ?? "");
  const instructions = signal(saved?.instructions ?? "");
  const model = signal(saved?.model ?? "");
  const runtime = signal<AgentRuntime>(saved?.runtime ?? AGENT_RUNTIMES[0]);
  const plugins = signal(saved?.plugins ?? []);
  const machineId = signal<string | null>(
    props.machineId ?? saved?.machineId ?? null,
  );
  const thinking = signal<ThinkingLevel | null>(saved?.thinkingLevel ?? null);
  /** The level the last change of model or runtime cleared, because the new one does not take it. */
  const thinkingCleared = signal<ThinkingLevel | undefined>(undefined);
  const busy = signal(false);
  /** Whether this machine has been asked. False until the first probe starts. */
  const asked = signal(false);
  const slots = signal<Record<string, RuntimeSlot>>({});
  /** Why the last retry of the runtime on screen failed. */
  const probeError = signal<string | undefined>(undefined);
  const creating = !props.id;
  /** An agent's face is drawn and saved apart from the form: it needs no Save. */
  const avatar = props.id ? createAvatarDraw(props.id) : undefined;
  const phoneEditor = (): boolean => props.phone && !creating;
  const stacked = (): boolean => creating || props.phone;
  const controlHeight = (): 24 | 28 | 32 =>
    phoneEditor() ? 32 : creating ? 28 : 24;
  const c = colors();
  const type = textFaces();
  /** The editor's selects and fields: 24px with a strong border in the dialog. */
  const compact = (): boolean => !phoneEditor() && !creating;
  const selectStyle = (): {
    borderColor?: string | undefined;
    paddingHorizontal?: 12 | undefined;
    paddingLeft?: 12 | undefined;
    paddingRight?: 8 | undefined;
    height: number;
  } => ({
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
  const fieldStyle = (): {
    lineHeight?: number | undefined;
    paddingHorizontal?: 12 | undefined;
    paddingVertical?: 4 | undefined;
    borderColor?: string | undefined;
    height: number;
    fontSize: number;
  } => ({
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
    !!saved && saved.systemRole !== "captain" && host.can("agents.delete");
  const canSave = (): boolean =>
    !busy() && !!name().trim() && machineId() !== null;
  follow(() => "machines");
  // An SSH host's machine is a choice whenever the host keeps connections (the third phase's
  // host keeps one and puts its program there), connected or not: the row says which it is, and
  // a machine not connected is connected from the form (after orca, whose picker keeps a host
  // that is not up, with its state and Connect). A host that reaches its hosts for a command at
  // a time offers this computer alone, and refuses any other without a word said here.
  follow(() => (host.can("sshHosts.connect") ? "sshHosts" : undefined));
  const machines = (): MachineView[] =>
    host
      .list<MachineView>("machines")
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
    const slot = slots()[runtime()];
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
  const runtimeReasonOf = (
    id: string,
  ): ("failed" | "unauthenticated" | "missing" | "timeout") | undefined => {
    const slot = slots()[id];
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
   * Every runtime to offer, the ones that can run here first and the rest after them: a runtime
   * that cannot run stays in the list (the agent's own one is still readable there) but last.
   * What the machine has by an id this page cannot draw (an SSH machine's own names) is left
   * out, as the contract says; the agent's own runtime stays whatever its id.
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
    return [
      ...all.filter((id) => !runtimeReasonOf(id)),
      ...all.filter((id) => runtimeReasonOf(id)),
    ];
  };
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
    slots()[runtime()]?.info;
  const runtimeLabel = (id: AgentRuntime): string =>
    slots()[id]?.info?.label ?? runtimeName(id);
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
  // Each runtime is asked on its own. Unrelated host patches must not restart a
  // creator's probe or discard a retry while the user fills in the form.
  const canProbe = (): boolean => host.can("agents.runtimes");
  const probeAvailable = creating
    ? computed(() => host.state().status === "open" && canProbe())
    : canProbe;
  let probeId = 0;
  effect(() => {
    const machine = machineId();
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
  async function askOne(
    gen: number,
    machine: string | null,
    id: string,
    fresh: boolean,
  ): Promise<void> {
    const previous = slots()[id];
    slots.set({
      ...slots(),
      [id]: {
        loading: true,
        failed: false,
        ...(previous?.info ? { info: previous.info } : {}),
      },
    });
    try {
      const info = await askRuntime(host, machine, id, fresh);
      if (!still(gen, machine)) {
        return;
      }
      slots.set({
        ...slots(),
        [id]: { loading: false, failed: false, info },
      });
    } catch (error) {
      if (!still(gen, machine)) {
        return;
      }
      const kept = slots()[id]?.info;
      slots.set({
        ...slots(),
        [id]: {
          loading: false,
          failed: kept === undefined,
          ...(kept ? { info: kept } : {}),
        },
      });
      // A retry's failure is said for the runtime on screen. Another runtime's
      // failure, or a reply for a machine the user has left, is not.
      if (fresh && id === runtime()) {
        probeError.set(problemText(error, host.names));
      }
    }
  }
  async function probe(machine: string | null, fresh: boolean): Promise<void> {
    const gen = ++probeId;
    if (fresh) {
      probeError.set(undefined);
    }
    const known = new Set<string>([runtime(), ...AGENT_RUNTIMES]);
    const jobs: Promise<unknown>[] = [...known].map((id) =>
      askOne(gen, machine, id, fresh),
    );
    jobs.push(
      askRuntimeIds(host, machine)
        .then((extra) => {
          if (!still(gen, machine)) {
            return;
          }
          for (const id of extra) {
            if (!isAgentRuntime(id) || known.has(id)) {
              continue;
            }
            known.add(id);
            void askOne(gen, machine, id, fresh);
          }
        })
        .catch(() => undefined),
    );
    await Promise.allSettled(jobs);
  }
  /** Ask again past the host's cache, keeping the last answer visible. */
  function reprobe(): Promise<void> | undefined {
    if (!probing() && probeAvailable()) {
      return probe(machineId(), true);
    }
  }
  // Start with the first known runtime. Only move an automatic choice when the
  // machine has said another runtime can run.
  let automatic = creating;
  effect(() => {
    if (!automatic || !runtimeReasonOf(runtime())) {
      return;
    }
    const first = runtimeList().find((id) => {
      const info = slots()[id]?.info;
      return info !== undefined && !runtimeReason(info);
    });
    if (first) {
      setRuntime(first);
    }
  });
  function close(): void {
    if (!busy()) {
      props.onClose();
    }
  }
  const levels = () =>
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
    model.set("");
    thinking.set(null);
    settleThinking();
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
    const fields: AgentFields = {
      name: name().trim(),
      instructions: instructions(),
      model: runtimeModel(),
      runtime: runtime(),
      plugins: plugins(),
      persona: "",
      machineId: machineId(),
      thinkingLevel: thinking(),
    };
    const patch = saved
      ? {
          ...(fields.name !== saved.name && { name: fields.name }),
          ...(fields.instructions !== saved.instructions && {
            instructions: fields.instructions,
          }),
          ...(fields.model !== saved.model && { model: fields.model }),
          ...(fields.runtime !== saved.runtime && { runtime: fields.runtime }),
          ...(fields.persona !== saved.persona && { persona: fields.persona }),
          ...(fields.machineId !== saved.machineId && {
            machineId: fields.machineId,
          }),
          ...(fields.thinkingLevel !== saved.thinkingLevel && {
            thinkingLevel: fields.thinkingLevel,
          }),
          ...(JSON.stringify(fields.plugins) !==
            JSON.stringify(saved.plugins) && { plugins: fields.plugins }),
        }
      : fields;
    busy.set(true);
    let made: AgentView | undefined;
    const result = await host.action(() =>
      props.id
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
  async function remove(): Promise<void> {
    if (!canDelete() || !props.id || busy()) {
      return;
    }
    busy.set(true);
    const result = await host.action(() =>
      host.call<AgentResults["delete"]>("agents", "delete", {
        agentId: props.id!,
      }),
    );
    busy.set(false);
    if (result) {
      close();
    }
  }

  return {
    name,
    instructions,
    model,
    runtime,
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
    runtimeList,
    runtimeLabel,
    runtimeReasonOf,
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

import type {
  AgentFields,
  AgentResults,
  AgentRuntime,
  AgentRuntimeInfo,
  AgentView,
  MachineView,
  ModelThinking,
  ThinkingLevel,
} from "@eta/client-contracts";
import {
  AGENT_RUNTIMES,
  agentThinking,
  isAgentRuntime,
  isExternalRuntime,
  keptLevel,
} from "@eta/client-contracts";
import { cleanup, computed, effect, signal } from "nsh";
import { colors, textFaces } from "../../../components";
import { useModels } from "../../../components/model-select";
import { space } from "../../../components/tokens";
import { uiText } from "../../../i18n";
import { useFeatures } from "../../../services/features";
import { useSshHosts } from "../../../services/ssh-hosts";
import { follow, useHost } from "../../../services/host";
import { runtimeName } from "../../../services/machine-refusal";
import { problemText } from "../../../services/problem-text";
import { askRuntimes, runtimeReason } from "../runtimes/status";
import { createAvatarDraw } from "./avatar";

export interface AgentEditorProps {
  id?: string;
  phone: boolean;
  tablet?: boolean;
  onClose: () => void;
  onModelServices: () => void;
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
 * The levels an agent on this runtime and model can be set to: an eta model's from its
 * declaration, an external runtime's from its machine's list (`agentThinking`). The agent editor
 * and the agents list, which changes a model from its row, both settle a level by it.
 */
export function thinkingOn(
  runtime: AgentRuntime,
  model: string,
  models: ReturnType<typeof useModels>,
  runtimes: AgentRuntimeInfo[] | null | undefined,
): ModelThinking {
  if (runtime === "eta") {
    const found = models().find((entry) => entry.id === model.trim());
    if (found !== undefined) return found.thinking;
  }
  return agentThinking(runtime, model, { runtimes });
}

export function createAgentForm(props: AgentEditorProps) {
  const host = useHost();
  const saved = props.id ? host.agent(props.id) : undefined;
  const name = signal(saved?.name ?? "");
  const instructions = signal(saved?.instructions ?? "");
  const model = signal(saved?.model ?? "");
  const runtime = signal<AgentRuntime>(saved?.runtime ?? "eta");
  const persona = signal(
    saved && !isExternalRuntime(saved.runtime) ? saved.persona : "",
  );
  const plugins = signal(saved?.plugins ?? []);
  const machineId = signal<string | null>(
    props.machineId ?? saved?.machineId ?? null,
  );
  const thinking = signal<ThinkingLevel | null>(saved?.thinkingLevel ?? null);
  /** The level the last change of model or runtime cleared, because the new one does not take it. */
  const thinkingCleared = signal<ThinkingLevel | undefined>(undefined);
  const busy = signal(false);
  const customPersona = signal(false);
  /** The machine's runtimes: undefined while it answers, null when it could not be asked. */
  const installed = signal<AgentRuntimeInfo[] | null | undefined>(undefined);
  /** The current machine probe (including a retry), and why the last retry failed. */
  const probing = signal(false);
  const probeError = signal<string | undefined>(undefined);
  const models = useModels();
  const creating = !props.id;
  /** An agent's face is drawn and saved apart from the form: it needs no Save. */
  const avatar = props.id ? createAvatarDraw(props.id) : undefined;
  const phoneEditor = () => props.phone && !creating;
  const stacked = () => creating || props.phone;
  const controlHeight = () => (phoneEditor() ? 32 : creating ? 28 : 24);
  const c = colors();
  const type = textFaces();
  /** The editor's selects and fields: 24px with a strong border in the dialog. */
  const compact = () => !phoneEditor() && !creating;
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
  const canDelete = () =>
    !!saved && saved.systemRole !== "captain" && host.can("agents.delete");
  const canSave = () => {
    if (busy() || !name().trim()) return false;
    if (isExternalRuntime(runtime()) && machineId() === null) return false;
    return (
      runtime() !== "eta" ||
      Boolean(model().trim()) ||
      Boolean(saved?.runtime === "eta" && !saved.model)
    );
  };
  follow(() => "machines");
  // Asked for only where they are: plugins where the host has them, personas for eta's own runtime.
  const features = useFeatures();
  /** Whether eta's own runtime can be offered: it runs on the host's model services (`llm`, `providers`). */
  const builtIn = () => features.models();
  follow(() => (features.plugins() ? "plugins" : undefined));
  follow(() => (runtime() === "eta" ? "personas" : undefined));
  // An SSH host's machine is a choice whenever the host keeps connections (the third phase's
  // host keeps one and puts its program there), connected or not: the row says which it is, and
  // a machine not connected is connected from the form (after orca, whose picker keeps a host
  // that is not up, with its state and Connect). A host that reaches its hosts for a command at
  // a time offers this computer alone, and refuses any other without a word said here.
  const sshHosts = useSshHosts();
  follow(() => (host.can("sshHosts.connect") ? "sshHosts" : undefined));
  const machines = () =>
    host
      .list<MachineView>("machines")
      .filter((item) =>
        item.kind === "ssh"
          ? host.can("sshHosts.connect")
          : item.id === machineId() ||
            item.status === "online" ||
            item.status === "offline",
      );
  const showRunsOn = () =>
    isExternalRuntime(runtime()) ||
    creating ||
    runtime() === "eta" ||
    Boolean(machineId()) ||
    machines().length > 1;
  /**
   * Why a runtime cannot run here, or undefined when it can (or the machine has not said yet).
   * What a machine that has answered leaves out, it has not: an SSH machine says only what is
   * there, where this computer lists every runtime it knows, installed or not.
   */
  const runtimeReasonOf = (id: string) => {
    // eta's own is not the machine's to have: whether it runs is said by `builtIn`.
    if (id === "eta") return undefined;
    const list = installed();
    if (list === undefined || list === null) return undefined;
    const info = list.find((item) => item.id === id);
    return info ? runtimeReason(info) : "missing";
  };
  /**
   * Every runtime to offer, the ones that can run here first and the rest after them: a runtime
   * that cannot run stays in the list (the agent's own one is still readable there) but last.
   * What the machine has by an id this page cannot draw (an SSH machine's own names) is left
   * out, as the contract says; the agent's own runtime stays whatever its id.
   */
  const runtimeList = () => {
    // eta's own runs on the host's model services: a host with none does not offer it.
    const all = [
      ...new Set<AgentRuntime>(
        [
          ...AGENT_RUNTIMES,
          ...(installed()
            ?.filter((item) => isAgentRuntime(item.id))
            .map((item) => item.id) ?? []),
          runtime(),
        ].filter((id) => id !== "eta" || builtIn()),
      ),
    ];
    return [
      ...all.filter((id) => !runtimeReasonOf(id)),
      ...all.filter((id) => runtimeReasonOf(id)),
    ];
  };
  /**
   * The machine has said, and nothing it has can run an agent, as this page can draw one: which
   * machine, this computer or an SSH host by name.
   */
  /** The SSH host the agent is to run on, by name; undefined for this computer. */
  const sshMachineName = () => {
    const chosen = machines().find((item) => item.id === machineId());
    return chosen?.kind === "ssh" ? chosen.name : undefined;
  };
  const nothingToRunOn = (): "here" | { name: string } | undefined => {
    const list = installed();
    if (
      list === undefined ||
      list === null ||
      list.some((item) => isAgentRuntime(item.id) && !runtimeReason(item))
    )
      return undefined;
    const name = sshMachineName();
    return name === undefined ? "here" : { name };
  };
  const external = () => installed()?.find((item) => item.id === runtime());
  const runtimeLabel = (id: AgentRuntime) =>
    id === "eta"
      ? uiText("etaBuiltIn")
      : (installed()?.find((item) => item.id === id)?.label ?? runtimeName(id));
  const noModels = () => runtime() === "eta" && models().length === 0;
  const missingModel = () =>
    Boolean(model().trim()) &&
    (runtime() === "eta"
      ? !models().some((entry) => entry.id === model())
      : external()?.status === "missing" ||
        Boolean(
          external()?.models.length &&
            !external()?.models.some(
              (entry) => `${runtime()}:${entry.id}` === model(),
            ),
        ));
  // A machine returns all its runtimes at once. Unrelated host patches must not restart
  // a creator's probe or discard a retry while the user fills in the form.
  const canProbe = () => host.can("agents.runtimes");
  const probeAvailable = creating ? computed(canProbe) : canProbe;
  let probeId = 0;
  effect(() => {
    const machine = machineId();
    if (!probeAvailable()) {
      probing.set(false);
      return;
    }
    installed.set(undefined);
    void probe(machine, false);
    cleanup(() => {
      // Invalidate retries too, even when the user switches away and back.
      probeId++;
    });
  });
  async function probe(machine: string | null, fresh: boolean) {
    const id = ++probeId;
    probing.set(true);
    probeError.set(undefined);
    try {
      const runtimes = await askRuntimes(host, machine, fresh);
      if (id === probeId) installed.set(runtimes);
    } catch (error) {
      if (id !== probeId) return;
      if (fresh) probeError.set(problemText(error, host.names));
      else installed.set(null);
    } finally {
      if (id === probeId) probing.set(false);
    }
  }
  /** Ask again past the host's cache, keeping the last answer visible. */
  function reprobe() {
    if (!probing() && probeAvailable()) return probe(machineId(), true);
  }
  const modelsLoading = computed(() => {
    if (!creating) return false;
    if (runtime() !== "eta") return probing();
    // The workspace follows providers and (where offered) llm. An empty snapshot
    // or a missing target is an answer, and an external probe is unrelated.
    const { status, targets, missing } = host.state();
    if (status !== "open" || !host.subscriptionWire()) return false;
    return (
      (builtIn() && !targets.providers && !missing.providers) ||
      (host.can("llm.refresh") && !targets.llm && !missing.llm)
    );
  });
  /** The runtime a new agent was started on, where the user has chosen none: it is moved if it cannot run here. */
  let startedOn: AgentRuntime | undefined;
  effect(() => {
    // A host without model services of its own has no eta to run an agent on: a new agent starts
    // on the first runtime the client knows the name of, at once (the machine takes a moment to
    // say which it has), and moves to the first of those that can run when it has said.
    if (saved || !creating || builtIn()) return;
    const current = runtime();
    if (current !== "eta" && current !== startedOn) return;
    const list = installed();
    // The machine has said, and the one chosen can run: it stands.
    if (current !== "eta" && list !== undefined && !runtimeReasonOf(current))
      return;
    const first =
      list === undefined || list === null
        ? AGENT_RUNTIMES.find((id) => id !== "eta")
        : runtimeList().find((id) => id !== "eta" && !runtimeReasonOf(id));
    if (first === undefined || first === current) return;
    startedOn = first;
    chooseRuntime(first);
  });
  function close() {
    if (!busy()) props.onClose();
  }
  const thinkingOf = (on: AgentRuntime, chosen: string) =>
    thinkingOn(on, chosen, models, installed());
  const levels = () => thinkingOf(runtime(), model());
  /** Keep the level where the new model takes it (or may); clear it, and say so, where not. */
  function settleThinking() {
    const level = thinking();
    const kept = keptLevel(levels(), level);
    thinkingCleared.set(kept === level ? undefined : (level ?? undefined));
    thinking.set(kept);
  }
  function chooseRuntime(next: AgentRuntime) {
    if (runtime() === next) return;
    runtime.set(next);
    if (isExternalRuntime(next)) {
      persona.set("");
      if (machineId() === null) {
        const available = machines();
        const preferred =
          available.find((item) => item.kind === "primary") ?? available[0];
        if (preferred) machineId.set(preferred.id);
      }
    }
    model.set("");
    settleThinking();
  }
  function chooseModel(next: string) {
    if (model() === next) return;
    model.set(next);
    settleThinking();
  }
  function chooseThinking(next: ThinkingLevel | null) {
    thinkingCleared.set(undefined);
    thinking.set(next);
  }
  function runtimeModel() {
    const value = model().trim();
    if (!value) return null;
    return runtime() !== "eta" && !value.includes(":") && value !== saved?.model
      ? `${runtime()}:${value}`
      : value;
  }

  async function save() {
    if (!canSave()) return;
    const fields: AgentFields = {
      name: name().trim(),
      instructions: instructions(),
      model: runtimeModel(),
      runtime: runtime(),
      plugins: plugins(),
      persona: isExternalRuntime(runtime()) ? "" : persona(),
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
      if (made !== undefined) props.onCreated?.(made);
      close();
    }
  }
  async function remove() {
    if (!canDelete() || !props.id || busy()) return;
    busy.set(true);
    const result = await host.action(() =>
      host.call<AgentResults["delete"]>("agents", "delete", {
        agentId: props.id!,
      }),
    );
    busy.set(false);
    if (result) close();
  }

  return {
    name,
    instructions,
    model,
    runtime,
    persona,
    plugins,
    machineId,
    thinking,
    thinkingCleared,
    levels,
    chooseThinking,
    saved,
    avatar,
    customPersona,
    creating,
    phoneEditor,
    stacked,
    controlHeight,
    selectStyle,
    fieldStyle,
    machines,
    showRunsOn,
    runtimeList,
    runtimeLabel,
    runtimeReasonOf,
    sshMachineName,
    nothingToRunOn,
    external,
    installed,
    probing,
    probeError,
    reprobe,
    modelsLoading,
    noModels,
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

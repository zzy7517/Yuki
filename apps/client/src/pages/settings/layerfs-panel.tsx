import type {
  LayerAction,
  LayerGuide,
  LayerStatus,
  LayerTaskResult,
} from "@yuki/client-contracts";
import { cleanup, computed, effect, signal, View } from "nsh";
import { Button, colors, Label, row } from "../../components";
import { control, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { showToast } from "../../components/toast";
import { RuntimeButton } from "./agents/runtime";
import { useHost } from "../../services/host";
import { refusalCode } from "../../services/leader-refusal";
import { problemText } from "../../services/problem-text";
import { command, LayerChecklist, LayerHelp, nextStep } from "./layerfs-guide";

const descriptions = {
  automatic: "layerAutomatic",
  enabled: "layerEnabled",
  disabled: "layerDisabled",
  available: "layerAvailable",
  installable: "layerInstallable",
  installing: "layerInstalling",
  unsupported: "layerUnsupported",
  needsFuse: "layerNeedsFuse",
  noPackage: "layerNoPackage",
  locked: "layerLocked",
  verifyFailed: "layerVerifyFailed",
  checksumFailed: "layerChecksumFailed",
  downloadFailed: "layerDownloadFailed",
  offline: "layerOffline",
  upgrade: "layerUpgrade",
  failed: "layerFailed",
} as const satisfies Record<LayerStatus, Parameters<typeof uiText>[0]>;

export function LayerPanel(props: {
  machineId: string;
  online: boolean;
  machineName?: string;
  projectId?: string;
  phone?: boolean;
  onTask?: (id: string) => void;
}) {
  const host = useHost();
  const c = colors();
  const status = signal<LayerStatus>();
  const checks = signal<LayerGuide["checks"]>();
  const expanded = signal(false);
  const failure = signal<LayerStatus>();
  const busy = signal<LayerAction>();
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const asking = signal(false);
  const askFailure = signal("");
  const choices = signal<{ id: string; name: string }[]>([]);
  const workerFor = signal("");
  let askSeq = 0;
  function resetAsk() {
    askSeq++;
    asking.set(false);
    askFailure.set("");
    choices.set([]);
    workerFor.set("");
  }
  // Starting a task pushes a board update before the call returns. Only changes
  // to this panel's target or capabilities should invalidate its pending call.
  const shown = computed(() => host.can("layerfs.status"));
  const target = computed(() => props.machineId);
  const connected = computed(() => props.online);
  const owner = computed(() => props.projectId);
  const guide = computed(() => host.can("layerfs.guide"));
  const working = () => busy() !== undefined || status() === "installing";
  const active = () => status() === "enabled" || status() === "automatic";
  const enable = () =>
    status() === "available" ||
    status() === "disabled" ||
    status() === "automatic" ||
    status() === "installable";
  const machine = () => props.machineName ?? uiText("machinePrimary");
  const hasCommand = () => {
    const info = checks();
    return status() === "needsFuse" && info && command(info);
  };
  const retry = () => !!failure() && failure() !== "failed" && enable();
  async function inspect(machineId: string): Promise<LayerGuide> {
    const timeout = { timeoutMs: 20_000 };
    return guide()
      ? host.call<LayerGuide>("layerfs", "guide", { machineId }, timeout)
      : {
          status: await host.call<LayerStatus>(
            "layerfs",
            "status",
            { machineId },
            timeout,
          ),
        };
  }
  async function request(action: LayerAction, machineId: string) {
    const current = ++generation;
    busy.set(action);
    try {
      failure.set(undefined);
      if (action !== "status") {
        const result = await host.call<LayerStatus>(
          "layerfs",
          action,
          { machineId },
          { timeoutMs: action === "install" ? 31 * 60_000 : 20_000 },
        );
        if (current !== generation) return;
        if (
          [
            "downloadFailed",
            "checksumFailed",
            "verifyFailed",
            "failed",
          ].includes(result)
        )
          failure.set(result);
      }
      const response = await inspect(machineId);
      if (current !== generation) return;
      checks.set(response.checks);
      const result = response.status;
      status.set(result);
      if (result === "installing")
        timer = setTimeout(() => void request("status", machineId), 2000);
    } catch {
      if (current === generation) {
        checks.set(undefined);
        status.set("failed");
      }
    } finally {
      if (current === generation) busy.set(undefined);
    }
  }
  effect(() => {
    const machineId = target();
    const online = connected();
    owner(); // A same-machine project switch also retires the pending request.
    checks.set(undefined);
    expanded.set(false);
    failure.set(undefined);
    status.set(online ? undefined : "offline");
    busy.set(undefined);
    resetAsk();
    if (shown() && online) void request("status", machineId);
    cleanup(() => {
      generation++;
      askSeq++;
      clearTimeout(timer);
    });
  });
  const run = (action: LayerAction) => {
    if (!working() && props.online && host.can(`layerfs.${action}`)) {
      resetAsk();
      void request(action, props.machineId);
    }
  };
  const canAsk = () =>
    status() === "noPackage" &&
    props.online &&
    !!props.onTask &&
    host.primaryId() === props.machineId &&
    host.can("layerfs.installTask") &&
    host.can("tasks.create");
  async function ask(projectId = props.projectId, agentId?: string) {
    if (asking() || working() || !canAsk()) return;
    const seq = ++askSeq;
    asking.set(true);
    askFailure.set("");
    try {
      const result: LayerTaskResult = await host.call(
        "layerfs",
        "installTask",
        {
          machineId: props.machineId,
          ...(projectId ? { projectId } : {}),
          ...(agentId ? { agentId } : {}),
          title: uiText("layerTaskTitle"),
          description: uiText("layerInstallPrompt", { machine: machine() }),
        },
      );
      if (seq !== askSeq || !canAsk()) return;
      switch (result.kind) {
        case "project":
          workerFor.set("");
          choices.set(result.choices);
          if (!result.choices.length)
            askFailure.set(uiText("layerNeedProject"));
          break;
        case "worker":
          choices.set([]);
          workerFor.set(result.projectId);
          break;
        case "changed":
          run("status");
          break;
        case "task":
          choices.set([]);
          workerFor.set("");
          if (result.created)
            showToast({ title: uiText("layerTaskCreated"), tone: "green" });
          props.onTask?.(result.taskId);
          break;
      }
    } catch (problem) {
      if (seq !== askSeq) return;
      const code = refusalCode(problem);
      askFailure.set(
        code === "layer_project"
          ? uiText("layerNeedProject")
          : code === "layer_task_unavailable"
            ? uiText("layerCheckTask")
            : code
              ? problemText(problem, host.names)
              : uiText("layerAskAgentFailed"),
      );
    } finally {
      if (seq === askSeq) asking.set(false);
    }
  }
  const description = () => {
    if (busy() === "status") return uiText("layerChecking");
    if (busy() === "install") return uiText("layerInstalling");
    if (busy() === "disable") return uiText("layerDisabling");
    const value = status();
    const issue = failure();
    if (issue && (enable() || active())) return uiText(descriptions[issue]);
    if (value === "noPackage" && canAsk()) return uiText("layerNoPackageAgent");
    return value
      ? (nextStep(value, checks()) ?? uiText(descriptions[value]))
      : uiText("layerChecking");
  };
  const summary = () => {
    if (
      working() ||
      !status() ||
      ["failed", "upgrade", "offline"].includes(status() ?? "")
    )
      return machine();
    return uiText("layerTarget", {
      machine: machine(),
      engine: active() ? "LayerFS" : "Git worktree",
    });
  };
  const actionLabel = (): Parameters<typeof uiText>[0] => {
    if (retry()) return "layerRetry";
    if (status() === "installable") return "layerInstall";
    if (status() === "automatic") return "layerVerify";
    return "layerEnable";
  };
  return (
    <If when={shown()}>
      <View
        testID={`layerfs-${props.machineId}`}
        style={{
          padding: props.projectId ? 0 : space[16],
          gap: space[8],
          borderTopWidth: props.projectId ? 0 : 1,
          borderColor: c().border,
        }}
      >
        <If when={!props.projectId}>
          <Label weight={weight.strong}>{uiText("layerTitle")}</Label>
        </If>
        <Label variant="small" weight={weight.strong}>
          {summary()}
        </Label>
        <If when={status() !== "enabled" || working() || !!failure()}>
          <Label
            variant="small"
            tone={retry() || status() === "failed" ? "red" : "mutedInk"}
          >
            {description()}
          </Label>
        </If>
        <Label variant="small" tone="muted">
          {uiText("layerMachineScope")}
        </Label>
        <If when={canAsk() && choices().length > 0}>
          <Label variant="small">{uiText("layerPickProject")}</Label>
          <Each of={choices()} key={(p) => p.id}>
            {(p) => (
              <Button
                label={p().name}
                disabled={asking()}
                onPress={() => void ask(p().id)}
              />
            )}
          </Each>
        </If>
        <If when={canAsk() && !!workerFor()}>
          <Label variant="small">{uiText("layerNeedWorker")}</Label>
          <If when={host.can("agents.resolveRuntime")}>
            <RuntimeButton
              purpose="worker"
              phone={props.phone}
              machineId={props.machineId}
              disabled={asking()}
              onSelect={(id) => void ask(workerFor(), id)}
            />
          </If>
        </If>
        <If when={canAsk() && askFailure() !== ""}>
          <Label variant="small" tone="red">
            {askFailure()}
          </Label>
        </If>
        <If when={props.online && !!status()}>
          <View
            style={{
              ...row,
              gap: space[8],
              flexWrap: "wrap",
              alignItems: "center",
            }}
          >
            <If when={enable() && host.can("layerfs.install")}>
              <Button
                label={uiText(actionLabel())}
                tone="primary"
                size={control.md}
                disabled={working()}
                busy={busy() === "install"}
                onPress={() => run("install")}
              />
            </If>
            <If when={canAsk()}>
              <Button
                label={uiText("layerAskAgent")}
                tone="primary"
                size={control.md}
                disabled={working() || asking()}
                busy={asking()}
                onPress={() => void ask()}
              />
            </If>
            <If when={active() && host.can("layerfs.disable")}>
              <Button
                label={uiText("layerDisable")}
                tone="plain"
                size={control.md}
                disabled={working()}
                busy={busy() === "disable"}
                onPress={() => run("disable")}
              />
            </If>
            <If when={!working() && !enable() && !active()}>
              <Button
                label={uiText("layerRecheck")}
                size={control.md}
                onPress={() => run("status")}
              />
            </If>
            <If when={!working()}>
              <Button
                label={uiText(
                  expanded()
                    ? "hideDetails"
                    : hasCommand()
                      ? "layerShowCommand"
                      : "showDetails",
                )}
                tone={hasCommand() && !expanded() ? "primary" : "ghost"}
                size={control.md}
                onPress={() => expanded.set(!expanded())}
              />
            </If>
          </View>
        </If>
        <If when={expanded() && !working()}>
          <LayerHelp
            status={retry() ? failure() : status()}
            checks={checks()}
          />
          <If when={checks()}>
            {(info) => <LayerChecklist checks={info()} />}
          </If>
          <Label variant="small" tone="muted">
            {uiText("layerScope")}
          </Label>
        </If>
      </View>
    </If>
  );
}

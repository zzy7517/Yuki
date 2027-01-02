import { holdHostWhile } from "./host-switch";
import {
  LAYERFS_MAX_WORKSPACES,
  LAYERFS_MIN_WORKSPACES,
  type LayerAction,
  type LayerChatResult,
  type LayerGuide,
  type LayerMountSlots,
  type LayerStatus,
  type LayerUpdateLimitResult,
} from "@yuki/client-contracts";
import { cleanup, computed, effect, signal, View, type JSX } from "nsh";

import { formatLocale, uiText } from "../../i18n";
import { showToast } from "../../components/toast";
import {
  createFieldValidation,
  Field,
  settingFieldStyle,
  Button,
  colors,
  Label,
  row,
  StatusDot,
  control,
  space,
  weight,
} from "../../ui";
import { RuntimeButton } from "./agents/runtime";
import { useHost } from "../../services/host";
import { refusalCode } from "../../services/leader-refusal";
import { problemText } from "../../services/problem-text";
import {
  command,
  LayerChecklist,
  LayerHelp,
  LayerSlotsMeter,
  nextStep,
} from "./layerfs-guide";

const LIMIT_PRESETS = [16, 32, 64] as const;
/** Compact numeric input width for 1–256 workspace limits. */
const limitFieldWidth = 72;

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
  grouped?: boolean;
  phone?: boolean;
  onConversation?: (id: string) => void;
}): JSX.Element {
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
  const savingLimit = signal(false);
  const limitDraft = signal("");
  const limitMessage = signal("");
  let limitSeq = 0;
  holdHostWhile(
    () =>
      asking() || savingLimit() || busy() === "install" || busy() === "disable",
  );
  const slots = (): LayerMountSlots | undefined => {
    const value = checks()?.slots;
    if (
      !value ||
      !Number.isSafeInteger(value.mountedCount) ||
      value.mountedCount < 0 ||
      !Number.isSafeInteger(value.maxWorkspaces) ||
      value.maxWorkspaces < LAYERFS_MIN_WORKSPACES
    ) {
      return undefined;
    }
    return value;
  };
  const panelSlots = (): LayerMountSlots | undefined =>
    (props.projectId === undefined || props.projectId === "") &&
    props.online &&
    !working()
      ? slots()
      : undefined;
  const parsedLimit = (): number | undefined => {
    const trimmed = limitDraft().trim();
    if (!/^\d+$/u.test(trimmed)) {
      return undefined;
    }
    const value = Number.parseInt(trimmed, 10);
    if (
      !Number.isSafeInteger(value) ||
      value < LAYERFS_MIN_WORKSPACES ||
      value > LAYERFS_MAX_WORKSPACES
    ) {
      return undefined;
    }
    return value;
  };
  const limitValidation = createFieldValidation(() =>
    parsedLimit() === undefined ? uiText("layerLimitInvalid") : undefined,
  );
  const askFailure = signal("");
  const needAgent = signal(false);
  let askSeq = 0;
  function resetAsk(): void {
    askSeq++;
    asking.set(false);
    askFailure.set("");
    needAgent.set(false);
  }
  // Opening a chat can push a conversation update before the call returns. Only changes
  // to this panel's target or capabilities should invalidate its pending call.
  const shown = computed(() => host.can("layerfs.status"));
  const hostKey = computed(() => {
    const address = host.address();
    if (address === null) {
      return "";
    }
    const relayHostId = address.relay?.relayHostId.trim();
    if (relayHostId !== undefined && relayHostId !== "") {
      return `relay:${relayHostId}`;
    }
    return address.origin;
  });
  const target = computed(() => props.machineId);
  const connected = computed(() => props.online);
  const owner = computed(() => props.projectId);
  const guide = computed(() => host.can("layerfs.guide"));
  const working = (): boolean =>
    busy() !== undefined || status() === "installing";
  const active = (): boolean =>
    status() === "enabled" || status() === "automatic";
  const enable = (): boolean =>
    status() === "available" ||
    status() === "disabled" ||
    status() === "automatic" ||
    status() === "installable";
  const machine = (): string => props.machineName ?? uiText("machinePrimary");
  const hasCommand = (): boolean => {
    if (status() !== "needsFuse") {
      return false;
    }
    const info = checks();
    return info !== undefined && (command(info) ?? "") !== "";
  };
  const retry = (): boolean => {
    const reason = failure();
    return reason !== undefined && reason !== "failed" && enable();
  };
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
  async function request(
    action: LayerAction,
    machineId: string,
  ): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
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
        if (current !== generation) {
          return;
        }
        if (
          [
            "downloadFailed",
            "checksumFailed",
            "verifyFailed",
            "failed",
          ].includes(result)
        ) {
          failure.set(result);
        }
      }
      const response = await inspect(machineId);
      if (current !== generation) {
        return;
      }
      checks.set(response.checks);
      if (response.checks?.slots !== undefined && !savingLimit()) {
        limitDraft.set(String(response.checks.slots.maxWorkspaces));
        limitValidation.reset();
      }
      const result = response.status;
      status.set(result);
      if (result === "installing") {
        timer = setTimeout(() => {
          timer = undefined;
          if (current === generation) {
            void request("status", machineId);
          }
        }, 2000);
      }
    } catch {
      if (current === generation) {
        checks.set(undefined);
        status.set("failed");
      }
    } finally {
      if (current === generation) {
        busy.set(undefined);
      }
    }
  }
  effect(() => {
    const machineId = target();
    const online = connected();
    hostKey(); // Switching services must clear and re-probe even when machineId ("local") is unchanged.
    owner(); // A same-machine project switch also retires the pending request.
    checks.set(undefined);
    expanded.set(false);
    failure.set(undefined);
    status.set(online ? undefined : "offline");
    busy.set(undefined);
    limitSeq++;
    savingLimit.set(false);
    limitDraft.set("");
    limitMessage.set("");
    limitValidation.reset();
    resetAsk();
    if (shown() && online) {
      void request("status", machineId);
    }
    cleanup(() => {
      generation++;
      askSeq++;
      limitSeq++;
      clearTimeout(timer);
      timer = undefined;
    });
  });
  async function saveLimit(): Promise<void> {
    limitValidation.reveal();
    const next = parsedLimit();
    const currentSlots = slots();
    if (
      next === undefined ||
      !currentSlots ||
      savingLimit() ||
      working() ||
      !props.online ||
      !host.can("layerfs.setLimit")
    ) {
      return;
    }
    const seq = ++limitSeq;
    const machineId = props.machineId;
    savingLimit.set(true);
    limitMessage.set("");
    try {
      const result = await host.call<LayerUpdateLimitResult>(
        "layerfs",
        "setLimit",
        { machineId, maxWorkspaces: next },
        { timeoutMs: 20_000 },
      );
      if (seq !== limitSeq) {
        return;
      }
      if (result.slots) {
        const currentChecks = checks();
        if (currentChecks) {
          checks.set({ ...currentChecks, slots: result.slots });
        }
      }
      if (result.ok) {
        if (!result.slots) {
          const currentChecks = checks();
          if (currentChecks) {
            checks.set({
              ...currentChecks,
              slots: {
                ...currentSlots,
                maxWorkspaces: result.maxWorkspaces,
              },
            });
          }
        }
        limitDraft.set(String(result.maxWorkspaces));
        limitValidation.reset();
        showToast({
          title: uiText("layerLimitSaved", { max: result.maxWorkspaces }),
          tone: "green",
        });
        return;
      }
      if (result.reason === "inUse") {
        const mounted = result.slots?.mountedCount ?? currentSlots.mountedCount;
        limitMessage.set(
          mounted > 0
            ? uiText("layerLimitInUseMounted", { count: mounted })
            : uiText("layerLimitInUseIdle"),
        );
      } else if (result.reason === "invalid") {
        limitMessage.set(uiText("layerLimitInvalid"));
      } else if (result.reason === "upgrade") {
        limitMessage.set(uiText("layerUpgrade"));
      } else if (result.reason === "offline") {
        limitMessage.set(uiText("layerOffline"));
      } else {
        limitMessage.set(uiText("layerLimitSaveFailed"));
      }
    } catch {
      if (seq === limitSeq) {
        limitMessage.set(uiText("layerLimitSaveFailed"));
      }
    } finally {
      if (seq === limitSeq) {
        savingLimit.set(false);
      }
    }
  }
  const run = (action: LayerAction): void => {
    if (
      !working() &&
      !savingLimit() &&
      props.online &&
      host.can(`layerfs.${action}`)
    ) {
      resetAsk();
      void request(action, props.machineId);
    }
  };
  const canAskChat = (): boolean =>
    (status() === "noPackage" || status() === "needsFuse") &&
    props.online &&
    !!props.onConversation &&
    host.can("layerfs.installChat");
  async function askChat(agentId?: string): Promise<void> {
    if (asking() || working() || savingLimit() || !canAskChat()) {
      return;
    }
    const seq = ++askSeq;
    asking.set(true);
    askFailure.set("");
    try {
      const result: LayerChatResult = await host.call(
        "layerfs",
        "installChat",
        {
          machineId: props.machineId,
          ...(agentId !== undefined && agentId !== "" ? { agentId } : {}),
          title: uiText("layerChatTitle", { machine: machine() }),
          locale: formatLocale() === "zh-CN" ? "zh" : "en",
        },
      );
      if (seq !== askSeq || !canAskChat()) {
        return;
      }
      switch (result.kind) {
        case "agent":
          needAgent.set(true);
          break;
        case "changed":
          needAgent.set(false);
          run("status");
          break;
        case "chat":
          needAgent.set(false);
          if (result.created) {
            showToast({ title: uiText("layerChatCreated"), tone: "green" });
          }
          props.onConversation?.(result.conversationId);
          break;
      }
    } catch (problem) {
      if (seq !== askSeq) {
        return;
      }
      const code = refusalCode(problem);
      askFailure.set(
        code !== undefined && code !== ""
          ? problemText(problem, host.names)
          : uiText("layerAskChatFailed"),
      );
    } finally {
      if (seq === askSeq) {
        asking.set(false);
      }
    }
  }
  const description = (): string => {
    if (busy() === "status") {
      return uiText("layerChecking");
    }
    if (busy() === "install") {
      return uiText("layerInstalling");
    }
    if (busy() === "disable") {
      return uiText("layerDisabling");
    }
    const value = status();
    const issue = failure();
    if (issue && (enable() || active())) {
      return uiText(descriptions[issue]);
    }
    if (value === "noPackage" && canAskChat()) {
      return uiText("layerNoPackageChat");
    }
    if (value === "needsFuse" && canAskChat()) {
      return uiText("layerNeedsFuseChat");
    }
    return value
      ? (nextStep(value, checks()) ?? uiText(descriptions[value]))
      : uiText("layerChecking");
  };
  const dotColor = (): string => {
    if (working()) {
      return c().blue;
    }
    if (retry() || status() === "failed") {
      return c().red;
    }
    if (active()) {
      return c().green;
    }
    if (status() === "needsFuse" || status() === "noPackage") {
      return c().warning;
    }
    return c().muted;
  };
  const summary = (): string => {
    if (
      working() ||
      !status() ||
      ["failed", "upgrade", "offline"].includes(status() ?? "")
    ) {
      return machine();
    }
    return uiText("layerTarget", {
      machine: machine(),
      engine: active() ? "LayerFS" : "Git worktree",
    });
  };
  const actionLabel = (): Parameters<typeof uiText>[0] => {
    if (retry()) {
      return "layerRetry";
    }
    if (status() === "installable") {
      return "layerInstall";
    }
    if (status() === "automatic") {
      return "layerVerify";
    }
    return "layerEnable";
  };
  return (
    <If when={shown()}>
      <View
        testID={`layerfs-${props.machineId}`}
        style={{
          padding:
            props.projectId !== undefined && props.projectId !== ""
              ? 0
              : space[16],
          gap: space[8],
          borderTopWidth:
            (props.projectId !== undefined && props.projectId !== "") ||
            props.grouped === true
              ? 0
              : 1,
          borderColor: c().border,
        }}
      >
        <If
          when={
            (props.projectId === undefined || props.projectId === "") &&
            props.grouped !== true
          }
        >
          <Label weight={weight.strong}>{uiText("layerTitle")}</Label>
        </If>
        <View style={{ ...row, gap: space[8], alignItems: "center" }}>
          <StatusDot color={dotColor()} />
          <Label
            variant="small"
            weight={weight.strong}
            style={{ flexShrink: 1 }}
          >
            {summary()}
          </Label>
        </View>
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
        <If when={panelSlots()}>
          {(slotInfo) => {
            const ratio = (): string =>
              uiText("layerMountSlotsValue", {
                used: slotInfo().mountedCount,
                max: slotInfo().maxWorkspaces,
              });
            return (
              <View
                testID={`layerfs-slots-${props.machineId}`}
                style={{
                  gap: space[8],
                  paddingTop: space[8],
                  borderTopWidth: 1,
                  borderColor: c().border,
                }}
              >
                <LayerSlotsMeter
                  title={uiText("layerMountSlots")}
                  ratio={ratio()}
                  used={slotInfo().mountedCount}
                  max={slotInfo().maxWorkspaces}
                  progressLabel={`${uiText("layerMountSlots")} ${ratio()}`}
                />
                <If when={host.can("layerfs.setLimit")}>
                  <View
                    style={{
                      ...row,
                      gap: space[8],
                      alignItems: "center",
                      flexWrap: "wrap",
                    }}
                  >
                    <Label variant="small" tone="mutedInk">
                      {uiText("layerMountLimit")}
                    </Label>
                    <Each of={[...LIMIT_PRESETS]}>
                      {(preset) => (
                        <Button
                          label={String(preset())}
                          size={control.sm}
                          tone={parsedLimit() === preset() ? "plain" : "ghost"}
                          disabled={savingLimit() || working()}
                          onPress={() => {
                            limitDraft.set(String(preset()));
                            limitMessage.set("");
                            limitValidation.reset();
                          }}
                        />
                      )}
                    </Each>
                    <Field
                      label={uiText("layerMountLimit")}
                      value={limitDraft()}
                      maxLength={3}
                      invalid={(limitValidation.error() ?? "") !== ""}
                      style={settingFieldStyle(
                        limitFieldWidth,
                        (limitValidation.error() ?? "") !== "",
                      )}
                      onChange={(value) => {
                        limitDraft.set(value);
                        limitMessage.set("");
                      }}
                      onBlur={() => {
                        limitValidation.reveal();
                      }}
                      onSubmit={() => void saveLimit()}
                    />
                    <Button
                      label={
                        savingLimit()
                          ? uiText("layerLimitSaving")
                          : uiText("layerLimitSave")
                      }
                      size={control.sm}
                      tone="plain"
                      busy={savingLimit()}
                      disabled={
                        savingLimit() ||
                        working() ||
                        parsedLimit() === slotInfo().maxWorkspaces
                      }
                      onPress={() => void saveLimit()}
                    />
                  </View>
                  <If when={limitValidation.error()}>
                    {(err) => (
                      <Label variant="small" tone="red">
                        {err()}
                      </Label>
                    )}
                  </If>
                  <If when={limitMessage() !== ""}>
                    <Label variant="small" tone="warningInk">
                      {limitMessage()}
                    </Label>
                  </If>
                  <Label variant="small" tone="muted">
                    {uiText(
                      slotInfo().daemonRunning
                        ? "layerLimitDaemonHint"
                        : "layerLimitIdleHint",
                    )}
                  </Label>
                </If>
              </View>
            );
          }}
        </If>
        <If when={canAskChat() && needAgent()}>
          <Label variant="small">{uiText("layerNeedAgent")}</Label>
          <If when={host.can("agents.resolveRuntime")}>
            <RuntimeButton
              purpose="chat"
              phone={props.phone}
              machineId={props.machineId}
              disabled={asking()}
              onSelect={(id) => void askChat(id)}
            />
          </If>
        </If>
        <If when={canAskChat() && askFailure() !== ""}>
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
                disabled={working() || savingLimit()}
                busy={busy() === "install"}
                onPress={() => {
                  run("install");
                }}
              />
            </If>
            <If when={canAskChat()}>
              <Button
                label={uiText("layerAskAgent")}
                tone="primary"
                size={control.md}
                disabled={working() || asking() || savingLimit()}
                busy={asking()}
                onPress={() => void askChat()}
              />
            </If>
            <If when={active() && host.can("layerfs.disable")}>
              <Button
                label={uiText("layerDisable")}
                tone="plain"
                size={control.md}
                disabled={working() || savingLimit()}
                busy={busy() === "disable"}
                onPress={() => {
                  run("disable");
                }}
              />
            </If>
            <If when={!working() && !enable() && !active()}>
              <Button
                label={uiText("layerRecheck")}
                size={control.md}
                disabled={savingLimit()}
                onPress={() => {
                  run("status");
                }}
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
                tone={
                  hasCommand() && !expanded() && !canAskChat()
                    ? "primary"
                    : "ghost"
                }
                size={control.md}
                onPress={() => {
                  expanded.set(!expanded());
                }}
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

import {
  isIsolatedProfileRuntime,
  isMultiAccountRestrictedRuntime,
  type AgentArgs,
  type AgentRuntime,
  type AgentRuntimeAccount,
  type AgentRuntimeInfo,
  type MachineView,
} from "@yuki/client-contracts";
import { cleanup, effect, signal, View, type JSX } from "nsh";
import {
  Badge,
  Button,
  ConfirmDialog,
  Disclosure,
  Field,
  FormField,
  Label,
  Modal,
  Selectable,
  SettingCell,
  SettingGroup,
  SmoothScroll,
  StatusDot,
  ToggleSwitch,
  WarningLine,
  border,
  colors,
  control,
  dialogWidth,
  grow,
  row,
  space,
  weight,
} from "../../../ui";
import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import { problemText } from "../../../services/problem-text";
import { AccountParts } from "./account-parts";
import { RuntimeAuthFlow, type RuntimeListing } from "./auth-flow";
import { RuntimeProfilesSection } from "./profiles";
import {
  formatCommandArgs,
  isCustomAcpId,
  isFailedReason,
  parseCommandArgs,
  reasonText,
  reasonTone,
  runtimeReason,
} from "./status";

export {
  accountIdentitySummary,
  compactQuotaSummary,
} from "./account-parts";
export {
  formatCommandArgs,
  isCustomAcpRuntime,
  isFailedReason,
  reasonText,
  reasonTone,
  runtimeReason,
} from "./status";

export type RuntimeConnectionMode =
  | {
      kind: "builtin";
      runtime: AgentRuntimeInfo;
      autoStartSignIn?: boolean;
    }
  | {
      kind: "custom";
      existing?: AgentRuntimeInfo;
    };

export interface RuntimeConnectionDialogProps {
  mode: RuntimeConnectionMode;
  machine: MachineView;
  listing: RuntimeListing;
  weekUsage?: string;
  phone: boolean;
  onClose: () => void;
  /** Called after sign-in or configuration changes succeed. */
  onUpdated?: () => void;
}

function modelsSummaryText(count: number): string {
  if (count === 0) {
    return uiText("runtimeNoModels");
  }
  return count === 1
    ? uiText("runtimeOneModel")
    : uiText("runtimeModelCount", { count });
}

function testResultHeading(probed: AgentRuntimeInfo): string {
  const reason = runtimeReason(probed);
  if (reason !== undefined) {
    return uiText(reasonText[reason]);
  }
  return probed.models.length > 0
    ? uiText("runtimeTestPassed", {
        models: modelsSummaryText(probed.models.length),
      })
    : uiText("runtimeTestPassedNoModels");
}

/** A probe result belongs only to the draft that started it. */
function createConnectionTest(props: {
  machine: MachineView;
  listing: RuntimeListing;
}): {
  testing: () => boolean;
  testResult: () => AgentRuntimeInfo | undefined;
  errorMessage: ReturnType<typeof signal<string>>;
  resetTest: () => void;
  verify: (
    args: Omit<AgentArgs["configureRuntime"], "machineId">,
  ) => Promise<boolean>;
  testConnection: (
    args: Omit<AgentArgs["configureRuntime"], "machineId">,
  ) => Promise<void>;
} {
  const testing = signal(false);
  const testResult = signal<AgentRuntimeInfo | undefined>();
  const errorMessage = signal("");
  const host = useHost();
  let revision = 0;
  cleanup(() => {
    revision += 1;
  });

  function resetTest(): void {
    revision += 1;
    testResult.set(undefined);
    errorMessage.set("");
  }

  async function testConnection(
    args: Omit<AgentArgs["configureRuntime"], "machineId">,
  ): Promise<void> {
    resetTest();
    const current = revision;
    testing.set(true);
    try {
      const result = await props.listing.configureRuntime(props.machine, {
        ...args,
        testOnly: true,
      });
      if (current === revision) {
        if (args.createOnly === true && result.createOnly !== true) {
          errorMessage.set(uiText("runtimeCreateUnsupported"));
          return;
        }
        testResult.set(result.runtime);
      }
    } catch (error) {
      if (current === revision) {
        errorMessage.set(problemText(error, host.names));
      }
    } finally {
      testing.set(false);
    }
  }

  function passed(): boolean {
    const result = testResult();
    if (result === undefined) {
      return false;
    }
    const reason = runtimeReason(result);
    return reason === undefined || reason === "unauthenticated";
  }

  async function verify(
    args: Omit<AgentArgs["configureRuntime"], "machineId">,
  ): Promise<boolean> {
    if (!passed()) {
      await testConnection(args);
    }
    return passed();
  }

  return {
    testing,
    testResult,
    errorMessage,
    resetTest,
    testConnection,
    verify,
  };
}

function ConnectionTestResult(props: {
  result: AgentRuntimeInfo | undefined;
}): JSX.Element {
  const c = colors();
  return (
    <If when={props.result}>
      {(info) => (
        <View style={{ gap: space[4] }}>
          <View style={{ ...row, gap: space[8] }}>
            <StatusDot
              color={c()[reasonTone(runtimeReason(info()))]}
              failed={isFailedReason(runtimeReason(info()))}
            />
            <Label variant="small" weight={weight.medium}>
              {testResultHeading(info())}
            </Label>
          </View>
          <If when={info().status !== "available" && info().detail}>
            <Selectable>
              <Label variant="caption" tone="muted" mono>
                {info().detail}
              </Label>
            </Selectable>
          </If>
        </View>
      )}
    </If>
  );
}

function ModelsBlock(props: {
  runtime: AgentRuntimeInfo;
  machine: MachineView;
  listing: RuntimeListing;
  weekUsage?: string;
  canRefresh: boolean;
}): JSX.Element {
  const probing = (): boolean =>
    props.listing.probing(props.machine, props.runtime.id);
  return (
    <SettingGroup title={uiText("runtimeModels")}>
      <SettingCell style={{ padding: space[12], gap: space[8] }}>
        <View
          style={{ ...row, justifyContent: "space-between", gap: space[8] }}
        >
          <Label variant="small" tone="muted">
            {modelsSummaryText(props.runtime.models.length)}
          </Label>
          <If when={props.canRefresh}>
            <Button
              label={uiText("runtimeRefreshModels")}
              tone="ghost"
              size={control.sm}
              icon="refresh"
              spinIcon
              busy={probing()}
              onPress={() => {
                void props.listing.refreshRuntime(
                  props.machine,
                  props.runtime.id,
                );
              }}
            />
          </If>
        </View>
        <If when={props.runtime.models.length > 0}>
          <Selectable style={{ gap: space[4] }}>
            <Each of={props.runtime.models} key={(model) => model.id}>
              {(model) => (
                <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
                  <Label variant="small" weight={weight.medium}>
                    {model().name}
                  </Label>
                  <If when={model().default}>
                    <Badge label={uiText("runtimeDefaultModel")} />
                  </If>
                  <If when={model().name !== model().id}>
                    <Label variant="caption" tone="muted" mono>
                      {model().id}
                    </Label>
                  </If>
                  <If when={model().efforts.length > 0}>
                    <Label variant="caption" tone="muted">
                      {uiText("runtimeEfforts", {
                        levels: model().efforts.join(" / "),
                      })}
                    </Label>
                  </If>
                </View>
              )}
            </Each>
          </Selectable>
        </If>
        <If when={props.weekUsage !== undefined && props.weekUsage !== ""}>
          <Label variant="caption" tone="muted">
            {props.weekUsage}
          </Label>
        </If>
      </SettingCell>
    </SettingGroup>
  );
}

function BuiltinPathSection(props: {
  runtime: AgentRuntimeInfo;
  machine: MachineView;
  listing: RuntimeListing;
  onUpdated?: () => void;
}): JSX.Element {
  const host = useHost();
  const initialPath = props.runtime.config?.explicitCliPath ?? "";
  const initialReuse = props.runtime.config?.reuseLocalCli === true;
  const pathDraft = signal(initialPath);
  const reuseLocal = signal(initialReuse);
  let syncedPath = initialPath;
  let syncedReuse = initialReuse;
  const {
    testing,
    testResult,
    errorMessage,
    resetTest,
    testConnection,
    verify,
  } = createConnectionTest(props);
  const saving = signal(false);

  effect(() => {
    const nextPath = props.runtime.config?.explicitCliPath ?? "";
    const nextReuse = props.runtime.config?.reuseLocalCli === true;
    if (nextReuse !== syncedReuse || nextPath !== syncedPath) {
      resetTest();
    }
    if (nextReuse !== syncedReuse) {
      syncedReuse = nextReuse;
      reuseLocal.set(nextReuse);
    }
    if (nextPath !== syncedPath) {
      const prevSynced = syncedPath;
      syncedPath = nextPath;
      if (pathDraft() === prevSynced) {
        pathDraft.set(nextPath);
      }
    }
  });

  const showLocalToggle = (): boolean =>
    props.runtime.id === "claude" ||
    props.runtime.id === "codex" ||
    props.runtime.config?.reuseLocalCli === true;

  const buildPayload = (): {
    runtime: AgentRuntime;
    explicitCliPath: string | null;
    reuseLocalCli?: boolean;
  } => {
    const trimmed = pathDraft().trim();
    return {
      runtime: props.runtime.id,
      explicitCliPath: trimmed === "" ? null : trimmed,
      ...(showLocalToggle() ? { reuseLocalCli: reuseLocal() } : {}),
    };
  };

  async function runTest(): Promise<void> {
    if (!testing() && !saving()) {
      await testConnection(buildPayload());
    }
  }

  const canSavePath = (): boolean =>
    !saving() &&
    !testing() &&
    (props.runtime.status !== "missing" ||
      pathDraft().trim() !== "" ||
      syncedPath !== "" ||
      reuseLocal() !== syncedReuse);

  async function savePath(): Promise<void> {
    if (!canSavePath()) {
      return;
    }
    const payload = buildPayload();
    if (payload.explicitCliPath !== null && !(await verify(payload))) {
      return;
    }
    saving.set(true);
    resetTest();
    try {
      await props.listing.configureRuntime(props.machine, payload);
      props.onUpdated?.();
    } catch (error) {
      errorMessage.set(problemText(error, host.names));
    } finally {
      saving.set(false);
    }
  }

  const defaultOpen =
    props.runtime.errorCode === "invalid_cli_path" ||
    props.runtime.status === "missing";

  return (
    <SettingGroup>
      <SettingCell style={{ padding: space[12], gap: space[8] }}>
        <Disclosure.Root defaultOpen={defaultOpen}>
          <Disclosure.Trigger label={uiText("runtimeExecutablePath")} />
          <Disclosure.Content style={{ paddingTop: space[12], gap: space[12] }}>
            <If
              when={
                showLocalToggle() &&
                props.runtime.errorCode !== "local_cli_unapproved"
              }
            >
              <View style={{ ...row, gap: space[12] }}>
                <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                  <Label variant="small">
                    {uiText("runtimeUseDetectedLocalCli")}
                  </Label>
                  <Label variant="caption" tone="muted">
                    {props.runtime.config?.detectedLocalPath !== undefined &&
                    props.runtime.config.detectedLocalPath !== null &&
                    props.runtime.config.detectedLocalPath !== ""
                      ? uiText("runtimeLocalCliDetectedAt", {
                          path: props.runtime.config.detectedLocalPath,
                        })
                      : uiText("runtimeUseDetectedLocalCliHint")}
                  </Label>
                </View>
                <ToggleSwitch
                  label={uiText("runtimeUseDetectedLocalCli")}
                  checked={reuseLocal()}
                  disabled={saving() || testing()}
                  onChange={(next) => {
                    resetTest();
                    reuseLocal.set(next);
                  }}
                />
              </View>
            </If>

            <FormField
              label={uiText("runtimeExplicitPathLabel")}
              hint={uiText("runtimeExplicitPathHint")}
            >
              <Field
                label={uiText("runtimeExplicitPathLabel")}
                placeholder={uiText("runtimeExplicitPathPlaceholder")}
                value={pathDraft()}
                readonly={saving()}
                onChange={(next) => {
                  resetTest();
                  pathDraft.set(next);
                }}
                onSubmit={() => void savePath()}
              />
            </FormField>

            <ConnectionTestResult result={testResult()} />

            <If when={errorMessage() !== ""}>
              <Selectable>
                <Label variant="small" tone="red">
                  {errorMessage()}
                </Label>
              </Selectable>
            </If>

            <View style={{ ...row, justifyContent: "flex-end", gap: space[8] }}>
              <Button
                label={
                  testing()
                    ? uiText("runtimeTestingConnection")
                    : uiText("runtimeTestConnection")
                }
                tone="plain"
                size={control.sm}
                busy={testing()}
                disabled={saving()}
                onPress={() => void runTest()}
              />
              <Button
                label={uiText("runtimeSavePath")}
                tone="primary"
                size={control.sm}
                busy={saving()}
                disabled={!canSavePath()}
                onPress={() => void savePath()}
              />
            </View>
          </Disclosure.Content>
        </Disclosure.Root>
      </SettingCell>
    </SettingGroup>
  );
}

export function createLocalCliApproval(
  props: {
    listing: RuntimeListing;
    machine: MachineView;
    onUpdated?: () => void;
  },
  runtime: () => AgentRuntime,
): {
  approving: () => boolean;
  approvalError: () => string;
  approveLocal: () => Promise<void>;
} {
  const host = useHost();
  const approving = signal(false);
  const approvalError = signal("");

  async function approveLocal(): Promise<void> {
    if (approving()) {
      return;
    }
    approving.set(true);
    approvalError.set("");
    try {
      await props.listing.configureRuntime(props.machine, {
        runtime: runtime(),
        reuseLocalCli: true,
      });
      props.onUpdated?.();
    } catch (error) {
      approvalError.set(problemText(error, host.names));
    } finally {
      approving.set(false);
    }
  }

  return { approving, approvalError, approveLocal };
}

export function BuiltinDialogBody(props: {
  initial: AgentRuntimeInfo;
  autoStartSignIn?: boolean;
  machine: MachineView;
  listing: RuntimeListing;
  weekUsage?: string;
  phone: boolean;
  onUpdated?: () => void;
}): JSX.Element {
  const host = useHost();
  const { approving, approvalError, approveLocal } = createLocalCliApproval(
    props,
    () => props.initial.id,
  );

  const runtime = (): AgentRuntimeInfo =>
    props.listing
      .runtimes(props.machine)
      ?.find((item) => item.id === props.initial.id) ?? props.initial;

  const accountState = (): ReturnType<RuntimeListing["account"]> =>
    props.listing.account(props.machine, runtime().id);

  const readyAccount = (): AgentRuntimeAccount | undefined => {
    const state = accountState();
    return state?.state === "ready" ? state.account : undefined;
  };

  const accountError = (): string | undefined => {
    const state = accountState();
    return state?.state === "error" ? state.message : undefined;
  };

  const unsupported = (): boolean =>
    runtimeReason(runtime()) === "unsupported_runtime";
  const needsPath = (): boolean =>
    unsupported() ||
    runtime().errorCode === "local_cli_unapproved" ||
    runtime().errorCode === "invalid_cli_path" ||
    runtime().status === "missing";
  const missing = (): boolean => runtimeReason(runtime()) === "missing";
  async function recheck(): Promise<void> {
    const result = await props.listing.refreshRuntime(
      props.machine,
      props.initial.id,
    );
    if (result !== undefined && !needsPath()) {
      props.listing.loadAccount(props.machine, props.initial.id, true);
    }
  }
  const canReadAccount = (): boolean =>
    host.can("agents.runtimeAccount") &&
    (!needsPath() || (missing() && host.can("agents.runtimeAdmin")));

  effect(() => {
    if (canReadAccount()) {
      props.listing.loadAccount(props.machine, props.initial.id);
    }
  });

  const canConfigure = (): boolean => host.can("agents.configureRuntime");
  const showProfiles = (): boolean =>
    (Object.hasOwn(host.state().targets, "runtimeProfiles") ||
      host.can("runtimeProfiles.create")) &&
    (isIsolatedProfileRuntime(runtime().id) ||
      isMultiAccountRestrictedRuntime(runtime().id));

  return (
    <View style={{ padding: space[16], gap: space[16] }}>
      <If
        when={runtime().errorCode === "local_cli_unapproved" && canConfigure()}
      >
        <View style={{ gap: space[8] }}>
          <WarningLine
            outline
            text={
              runtime().config?.detectedLocalPath !== undefined &&
              runtime().config?.detectedLocalPath !== null &&
              runtime().config?.detectedLocalPath !== ""
                ? uiText("runtimeLocalCliDetectedAt", {
                    path: runtime().config?.detectedLocalPath ?? "",
                  })
                : uiText("runtimeLocalCliApprovalHint")
            }
          />
          <View style={{ ...row, gap: space[8] }}>
            <Button
              label={uiText("runtimeUseLocalCli")}
              tone="primary"
              size={control.sm}
              busy={approving()}
              onPress={() => void approveLocal()}
            />
          </View>
          <If when={approvalError() !== ""}>
            <Label variant="small" tone="red">
              {approvalError()}
            </Label>
          </If>
        </View>
      </If>

      <If when={unsupported()}>
        <Label variant="small" tone="mutedInk">
          {uiText("runtimeUnsupported")}
        </Label>
      </If>
      <If when={missing()}>
        <View style={{ gap: space[8], alignItems: "flex-start" }}>
          <Label variant="small" tone="mutedInk">
            {uiText("runtimeSetupMissing", {
              machine: props.machine.name,
              runtime: runtime().label,
            })}
          </Label>
          <If when={host.can("agents.runtimes")}>
            <Button
              label={uiText("runtimesCheckAgain")}
              size={control.sm}
              tone="plain"
              busy={props.listing.probing(props.machine, runtime().id)}
              onPress={() => void recheck()}
            />
          </If>
        </View>
      </If>
      <If
        when={
          canReadAccount() &&
          (!missing() ||
            readyAccount() === undefined ||
            readyAccount()?.actions?.some(
              (action) => action === "plan" || action === "install",
            ) === true)
        }
      >
        <SettingGroup
          title={missing() ? undefined : uiText("runtimeSignInTitle")}
        >
          <SettingCell style={{ padding: space[12], gap: space[8] }}>
            <If
              when={readyAccount()}
              else={
                <Selectable>
                  <Label variant="small" tone="muted">
                    {accountError() ?? uiText("modelReadLoading")}
                  </Label>
                </Selectable>
              }
            >
              {(account) => (
                <>
                  <If when={!missing()}>
                    <AccountParts
                      runtime={runtime()}
                      machine={props.machine}
                      account={account()}
                    />
                  </If>
                  <RuntimeAuthFlow
                    listing={props.listing}
                    machine={props.machine}
                    runtime={runtime().id}
                    runtimeLabel={runtime().label}
                    account={account()}
                    installOnly={missing()}
                    phone={props.phone}
                    autoStartSignIn={props.autoStartSignIn}
                    onCompleted={props.onUpdated}
                  />
                </>
              )}
            </If>
          </SettingCell>
        </SettingGroup>
      </If>

      <If when={!needsPath() && showProfiles()}>
        <SettingGroup>
          <SettingCell style={{ padding: space[12], gap: space[8] }}>
            <RuntimeProfilesSection
              listing={props.listing}
              machine={props.machine}
              runtime={runtime()}
              phone={props.phone}
            />
          </SettingCell>
        </SettingGroup>
      </If>

      <If when={!needsPath()}>
        <ModelsBlock
          runtime={runtime()}
          machine={props.machine}
          listing={props.listing}
          weekUsage={props.weekUsage}
          canRefresh={host.can("agents.runtimes")}
        />
      </If>

      <If when={canConfigure() && !unsupported()}>
        <BuiltinPathSection
          runtime={runtime()}
          machine={props.machine}
          listing={props.listing}
          onUpdated={props.onUpdated}
        />
      </If>

      <If
        when={
          runtime().status !== "available" &&
          runtime().detail !== undefined &&
          runtime().detail !== "" &&
          runtime().errorCode !== "local_cli_unapproved"
        }
      >
        <SettingGroup title={uiText("runtimeDiagnostics")}>
          <SettingCell style={{ padding: space[12] }}>
            <Selectable>
              <Label variant="small" tone="muted" mono>
                {runtime().detail}
              </Label>
            </Selectable>
          </SettingCell>
        </SettingGroup>
      </If>
    </View>
  );
}

export function CustomAcpDialogBody(props: {
  existing?: AgentRuntimeInfo;
  machine: MachineView;
  listing: RuntimeListing;
  phone: boolean;
  onClose: () => void;
  onUpdated?: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const editing = props.existing !== undefined;
  const canConfigure = (): boolean => host.can("agents.configureRuntime");
  const idDraft = signal(props.existing?.id ?? "");
  const labelDraft = signal(props.existing?.label ?? "");
  const initialProgram = props.existing?.config?.customAcpCommand ?? "";
  const commandDraft = signal(
    initialProgram === ""
      ? ""
      : formatCommandArgs([
          initialProgram,
          ...(props.existing?.config?.customAcpArgs ?? []),
        ]),
  );
  const command = (): string[] | undefined => parseCommandArgs(commandDraft());
  const suggestedId = (): string => {
    const source =
      labelDraft().trim() || (command()?.[0]?.split(/[\\/]/u).at(-1) ?? "");
    const slug = source
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/gu, "-")
      .replaceAll(/^-|-$/gu, "");
    return `acp.${slug || "custom"}`;
  };
  const draftId = (): string => idDraft().trim() || suggestedId();
  const touched = signal(false);
  const {
    testing,
    testResult,
    errorMessage,
    resetTest,
    testConnection,
    verify,
  } = createConnectionTest(props);
  const saving = signal(false);
  const removing = signal(false);
  const confirmRemove = signal(false);
  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  const idError = (): string | undefined => {
    const trimmed = draftId();
    if (!isCustomAcpId(trimmed)) {
      return uiText("runtimeCustomAcpIdInvalid");
    }
    if (
      !editing &&
      props.listing
        .runtimes(props.machine)
        ?.some((item) => item.id === trimmed) === true
    ) {
      return uiText("runtimeIdTaken");
    }
    return undefined;
  };

  const commandError = (): string | undefined => {
    const args = command();
    if (args === undefined) {
      return uiText("runtimeCommandIncomplete");
    }
    return (args[0]?.trim() ?? "") !== ""
      ? undefined
      : uiText("runtimeCustomAcpCommandRequired");
  };

  const valid = (): boolean =>
    idError() === undefined && commandError() === undefined;

  const parsedId = (): `acp.${string}` | undefined => {
    const trimmed = draftId();
    return isCustomAcpId(trimmed) ? trimmed : undefined;
  };

  const buildPayload = (
    runtimeId: `acp.${string}`,
  ): Omit<AgentArgs["configureRuntime"], "machineId"> => {
    const label = labelDraft().trim();
    const [program, ...args] = command() ?? [];
    return {
      runtime: runtimeId,
      label: label === "" ? null : label,
      ...(editing ? {} : { createOnly: true }),
      customAcpCommand: program,
      customAcpArgs: args,
    };
  };

  async function runTest(): Promise<void> {
    touched.set(true);
    const runtimeId = parsedId();
    if (runtimeId !== undefined && valid() && !testing() && !saving()) {
      await testConnection(buildPayload(runtimeId));
    }
  }

  async function saveCustom(): Promise<void> {
    touched.set(true);
    const runtimeId = parsedId();
    if (runtimeId === undefined || !valid() || saving() || testing()) {
      return;
    }
    const payload = buildPayload(runtimeId);
    if (!(await verify(payload)) || !valid()) {
      return;
    }
    saving.set(true);
    errorMessage.set("");
    try {
      await props.listing.configureRuntime(props.machine, payload);
      if (!disposed) {
        props.onUpdated?.();
        props.onClose();
      }
    } catch (error) {
      errorMessage.set(problemText(error, host.names));
    } finally {
      saving.set(false);
    }
  }

  async function removeCustom(): Promise<void> {
    const existing = props.existing;
    if (existing === undefined || removing()) {
      return;
    }
    removing.set(true);
    errorMessage.set("");
    try {
      await props.listing.configureRuntime(props.machine, {
        runtime: existing.id,
        remove: true,
      });
      confirmRemove.set(false);
      if (!disposed) {
        props.onUpdated?.();
        props.onClose();
      }
    } catch (error) {
      errorMessage.set(problemText(error, host.names));
    } finally {
      removing.set(false);
    }
  }

  const liveExisting = (): AgentRuntimeInfo | undefined => {
    const existing = props.existing;
    if (existing === undefined) {
      return undefined;
    }
    return (
      props.listing
        .runtimes(props.machine)
        ?.find((item) => item.id === existing.id) ?? existing
    );
  };

  const shownModels = (): AgentRuntimeInfo | undefined =>
    testResult() ?? liveExisting();

  return (
    <>
      <SmoothScroll
        style={props.phone ? grow : { flexShrink: 1 }}
        scrollbar={false}
      >
        <View style={{ padding: space[16], gap: space[16] }}>
          <If when={canConfigure()}>
            <View style={{ gap: space[12] }}>
              <FormField label={uiText("runtimeCustomAcpNameLabel")}>
                <Field
                  label={uiText("runtimeCustomAcpNameLabel")}
                  placeholder={uiText("runtimeCustomAcpNamePlaceholder")}
                  value={labelDraft()}
                  readonly={saving()}
                  onChange={(next) => {
                    resetTest();
                    labelDraft.set(next);
                  }}
                />
              </FormField>

              <FormField
                label={uiText("runtimeCustomAcpCommandLabel")}
                hint={uiText("runtimeCustomAcpCommandHint", {
                  machine: props.machine.name,
                })}
                error={touched() ? commandError() : undefined}
              >
                <Field
                  label={uiText("runtimeCustomAcpCommandLabel")}
                  placeholder={uiText("runtimeCustomAcpCommandPlaceholder")}
                  value={commandDraft()}
                  readonly={saving()}
                  onSubmit={() => void saveCustom()}
                  invalid={touched() && commandError() !== undefined}
                  onChange={(next) => {
                    resetTest();
                    commandDraft.set(next);
                  }}
                />
              </FormField>

              <FormField
                label={uiText("runtimeCustomAcpIdLabel")}
                hint={editing ? undefined : uiText("runtimeCustomAcpIdHint")}
                error={touched() ? idError() : undefined}
              >
                <Field
                  label={uiText("runtimeCustomAcpIdLabel")}
                  placeholder={suggestedId()}
                  value={idDraft()}
                  readonly={editing || saving()}
                  invalid={touched() && idError() !== undefined}
                  onChange={(next) => {
                    resetTest();
                    idDraft.set(next);
                  }}
                />
              </FormField>

              <View style={{ ...row, gap: space[8] }}>
                <Button
                  label={
                    testing()
                      ? uiText("runtimeTestingConnection")
                      : uiText("runtimeTestConnection")
                  }
                  tone="plain"
                  size={control.sm}
                  busy={testing()}
                  disabled={saving() || removing()}
                  onPress={() => void runTest()}
                />
              </View>

              <ConnectionTestResult result={testResult()} />

              <If when={errorMessage() !== "" && !confirmRemove()}>
                <Selectable>
                  <Label variant="small" tone="red">
                    {errorMessage()}
                  </Label>
                </Selectable>
              </If>
            </View>
          </If>

          <If when={shownModels()}>
            {(current) => (
              <ModelsBlock
                runtime={current()}
                machine={props.machine}
                listing={props.listing}
                canRefresh={editing && host.can("agents.runtimes")}
              />
            )}
          </If>

          <If
            when={
              testResult() === undefined &&
              liveExisting()?.status !== "available" &&
              liveExisting()?.detail !== undefined &&
              liveExisting()?.detail !== ""
            }
          >
            <SettingGroup title={uiText("runtimeDiagnostics")}>
              <SettingCell style={{ padding: space[12] }}>
                <Selectable>
                  <Label variant="small" tone="muted" mono>
                    {liveExisting()?.detail}
                  </Label>
                </Selectable>
              </SettingCell>
            </SettingGroup>
          </If>
        </View>
      </SmoothScroll>

      <View
        style={{
          ...row,
          paddingHorizontal: space[16],
          paddingVertical: space[12],
          gap: space[8],
          flexWrap: "wrap",
          borderTopWidth: border.hair,
          borderColor: c().border,
        }}
      >
        <If when={editing && canConfigure()}>
          <Button
            label={uiText("runtimeRemoveCustomAcp")}
            tone="ghost"
            labelTone="muted"
            size={props.phone ? control.lg : control.md}
            disabled={saving() || testing() || removing()}
            onPress={() => {
              errorMessage.set("");
              confirmRemove.set(true);
            }}
          />
        </If>
        <View style={{ flex: 1 }} />
        <Button
          label={uiText("cancel")}
          tone="ghost"
          exit
          size={props.phone ? control.lg : control.md}
          disabled={saving() || removing()}
          onPress={props.onClose}
        />
        <If when={canConfigure()}>
          <Button
            label={uiText("runtimeSaveCustomAcp")}
            tone="primary"
            size={props.phone ? control.lg : control.md}
            busy={saving()}
            disabled={testing() || removing()}
            onPress={() => void saveCustom()}
          />
        </If>
      </View>

      <If when={confirmRemove() && liveExisting() !== undefined}>
        <ConfirmDialog
          title={uiText("runtimeRemoveCustomAcpTitle", {
            name: liveExisting()?.label ?? liveExisting()?.id ?? "",
          })}
          description={uiText("runtimeRemoveCustomAcpDescription", {
            machine: props.machine.name,
          })}
          confirmLabel={uiText("runtimeRemoveCustomAcpConfirm")}
          tone="danger"
          phone={props.phone}
          busy={removing()}
          error={errorMessage() === "" ? undefined : errorMessage()}
          modalFocus
          onConfirm={() => void removeCustom()}
          onClose={() => {
            if (!removing()) {
              confirmRemove.set(false);
            }
          }}
        />
      </If>
    </>
  );
}

/**
 * Unified modal for configuring a built-in runtime (account/sign-in, isolated
 * accounts, discovered models, executable path override) or adding/editing a
 * custom `acp.<slug>` runtime on a single machine.
 */
export function RuntimeConnectionDialog(
  props: RuntimeConnectionDialogProps,
): JSX.Element {
  const c = colors();
  const currentRuntime = (): AgentRuntimeInfo | undefined => {
    if (props.mode.kind === "builtin") {
      const id = props.mode.runtime.id;
      return (
        props.listing.runtimes(props.machine)?.find((item) => item.id === id) ??
        props.mode.runtime
      );
    }
    const existing = props.mode.existing;
    if (existing === undefined) {
      return undefined;
    }
    return (
      props.listing
        .runtimes(props.machine)
        ?.find((item) => item.id === existing.id) ?? existing
    );
  };

  const title = (): string =>
    props.mode.kind === "builtin"
      ? (currentRuntime()?.label ?? props.mode.runtime.label)
      : (currentRuntime()?.label ?? uiText("runtimeAddCustomAcp"));

  const subtitle = (): string | undefined => {
    const info = currentRuntime();
    if (info === undefined) {
      return props.machine.name;
    }
    const reason = runtimeReason(info);
    const word =
      reason === undefined
        ? uiText("runtimeAvailable")
        : uiText(reasonText[reason]);
    return `${props.machine.name} · ${word}`;
  };

  const subtitleTone = (): "green" | "warning" | "muted" => {
    const info = currentRuntime();
    if (info === undefined) {
      return "muted";
    }
    const reason = runtimeReason(info);
    if (reason === undefined) {
      return "green";
    }
    return reason === "missing" || isFailedReason(reason) ? "muted" : "warning";
  };

  return (
    <Modal
      title={title()}
      subtitle={subtitle()}
      subtitleTone={subtitleTone()}
      width={dialogWidth.lg}
      height={props.phone ? "100%" : undefined}
      phone={props.phone}
      phonePage={props.phone}
      modalFocus
      overPhoneNavigation
      onClose={props.onClose}
    >
      {props.mode.kind === "builtin" ? (
        <>
          <SmoothScroll
            style={props.phone ? grow : { flexShrink: 1 }}
            scrollbar={false}
          >
            <BuiltinDialogBody
              initial={props.mode.runtime}
              autoStartSignIn={props.mode.autoStartSignIn}
              machine={props.machine}
              listing={props.listing}
              weekUsage={props.weekUsage}
              phone={props.phone}
              onUpdated={props.onUpdated}
            />
          </SmoothScroll>
          <View
            style={{
              ...row,
              justifyContent: "flex-end",
              paddingHorizontal: space[16],
              paddingVertical: space[12],
              borderTopWidth: border.hair,
              borderColor: c().border,
            }}
          >
            <Button
              label={uiText("close")}
              tone="ghost"
              exit
              size={props.phone ? control.lg : control.md}
              onPress={props.onClose}
            />
          </View>
        </>
      ) : (
        <CustomAcpDialogBody
          existing={props.mode.existing}
          machine={props.machine}
          listing={props.listing}
          phone={props.phone}
          onClose={props.onClose}
          onUpdated={props.onUpdated}
        />
      )}
    </Modal>
  );
}

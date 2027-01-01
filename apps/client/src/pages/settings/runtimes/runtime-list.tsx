import type { AgentRuntimeInfo, MachineView } from "@yuki/client-contracts";
import { effect, signal, View, type JSX } from "nsh";
import {
  Button,
  Disclosure,
  Label,
  SettingCell,
  SettingGroup,
  StatusDot,
  colors,
  control,
  focusRing,
  hoverFade,
  icon,
  row,
  space,
  weight,
} from "../../../ui";
import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import { runtimeLogo } from "../../../components/runtime-logos";
import { SettingsPageContainer } from "../layout";
import { LetterBox, leadingBoxWidth } from "../section";
import {
  accountIdentitySummary,
  compactQuotaSummary,
  createLocalCliApproval,
  formatCommandArgs,
  isCustomAcpRuntime,
  isFailedReason,
  reasonText,
  reasonTone,
  RuntimeConnectionDialog,
  runtimeReason,
  type RuntimeConnectionMode,
} from "./connection-dialog";
import { AddRuntimeDialog } from "./add-runtime-dialog";
import { reachable, type RuntimeListing } from "./listing";

/** The CLI's own `--version` line may carry its name (`codex-cli 0.167.2`): the number alone. */
function versionOf(runtime: AgentRuntimeInfo): string | undefined {
  const number = runtime.version?.match(/\d+\.\d[\w.+-]*/u)?.[0];
  return number === undefined ? runtime.version : `v${number}`;
}

function modelCountText(count: number): string | undefined {
  if (count <= 0) {
    return undefined;
  }
  return count === 1
    ? uiText("runtimeOneModel")
    : uiText("runtimeModelCount", { count });
}

function ProviderRow(props: {
  listing: RuntimeListing;
  machine: MachineView;
  runtime: AgentRuntimeInfo;
  phone: boolean;
  onOpen: (mode: RuntimeConnectionMode) => void;
}): JSX.Element {
  const c = colors();
  const host = useHost();
  const { approving, approvalError, approveLocal } = createLocalCliApproval(
    props,
    () => props.runtime.id,
  );

  const custom = (): boolean => isCustomAcpRuntime(props.runtime);
  const probing = (): boolean =>
    props.listing.probing(props.machine, props.runtime.id);
  const reason = (): ReturnType<typeof runtimeReason> =>
    runtimeReason(props.runtime);
  const installing = (): boolean => reason() === "installing";
  const inFlight = (): boolean => probing() || installing();

  const statusLabel = (): string => {
    if (probing()) {
      return uiText("runtimeChecking");
    }
    const current = reason();
    return current === undefined
      ? uiText("runtimeAvailable")
      : uiText(reasonText[current]);
  };

  const statusColor = (): string => {
    if (probing()) {
      return c().blue;
    }
    return c()[reasonTone(reason())];
  };

  const statusFailed = (): boolean => !probing() && isFailedReason(reason());

  const readyAccount = ():
    | Extract<
        NonNullable<ReturnType<RuntimeListing["account"]>>,
        { state: "ready" }
      >["account"]
    | undefined => {
    const state = props.listing.account(props.machine, props.runtime.id);
    return state?.state === "ready" ? state.account : undefined;
  };

  const metaLine = (): string => {
    const current = props.runtime;
    if (current.errorCode === "local_cli_unapproved") {
      const detected = current.config?.detectedLocalPath;
      return detected !== undefined && detected !== null && detected !== ""
        ? uiText("runtimeLocalCliDetectedAt", { path: detected })
        : uiText("runtimeLocalCliApprovalHint");
    }
    if (custom()) {
      const cmd = [
        current.config?.customAcpCommand,
        formatCommandArgs(current.config?.customAcpArgs),
      ]
        .filter((part): part is string => part !== undefined && part !== "")
        .join(" ");
      return [
        uiText("runtimeCustomAcp"),
        cmd === "" ? undefined : cmd,
        modelCountText(current.models.length),
      ]
        .filter((part): part is string => part !== undefined && part !== "")
        .join(" · ");
    }
    const profileCount = props.listing.profiles(
      props.machine,
      current.id,
    ).length;
    const account = readyAccount();
    const identity =
      current.status === "available"
        ? accountIdentitySummary(account)
        : undefined;
    return [
      identity,
      profileCount > 0
        ? uiText("runtimeAccountCount", { count: profileCount + 1 })
        : undefined,
      modelCountText(current.models.length),
      compactQuotaSummary(account),
    ]
      .filter((part): part is string => part !== undefined && part !== "")
      .join(" · ");
  };

  const openRow = (autoStartSignIn = false): void => {
    if (custom()) {
      props.onOpen({ kind: "custom", existing: props.runtime });
      return;
    }
    props.onOpen({
      kind: "builtin",
      runtime: props.runtime,
      ...(autoStartSignIn ? { autoStartSignIn: true } : {}),
    });
  };

  const version = (): string | undefined => versionOf(props.runtime);

  return (
    <SettingCell>
      <View
        hoverStyle={{ backgroundColor: c().selectedSoft }}
        style={{
          ...row,
          alignItems: "center",
          gap: space[8],
          paddingHorizontal: space[16],
          paddingVertical: space[12],
          ...hoverFade(),
        }}
      >
        <View
          role="button"
          accessibilityLabel={`${props.runtime.label}, ${statusLabel()}`}
          onPress={() => {
            openRow(false);
          }}
          focusVisibleStyle={focusRing(c(), "inset")}
          style={{
            ...row,
            flex: 1,
            minWidth: 0,
            gap: space[12],
            cursor: "pointer",
          }}
        >
          <LetterBox
            name={props.runtime.label}
            size={props.phone ? leadingBoxWidth : space[24]}
            logo={runtimeLogo(props.runtime.id, props.runtime.label)}
          />
          <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
            <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
              <Label weight={weight.medium} lines={1}>
                {props.runtime.label}
              </Label>
              <If when={version() !== undefined && version() !== ""}>
                <Label variant="caption" tone="muted" mono lines={1}>
                  {version()}
                </Label>
              </If>
            </View>
            <View style={{ ...row, gap: space[4], minWidth: 0 }}>
              <StatusDot
                color={statusColor()}
                running={inFlight()}
                failed={statusFailed()}
              />
              <Label variant="small" tone="mutedInk" lines={1}>
                {statusLabel()}
              </Label>
              <If when={metaLine() !== ""}>
                <Label
                  variant="small"
                  tone="muted"
                  lines={1}
                  style={{ flex: 1, minWidth: 0 }}
                >
                  {metaLine()}
                </Label>
              </If>
            </View>
            <If when={approvalError() !== ""}>
              <Label variant="small" tone="red">
                {approvalError()}
              </Label>
            </If>
          </View>
        </View>

        <View style={{ ...row, flexShrink: 0 }}>
          <If
            when={
              reason() === "local_cli_unapproved" &&
              host.can("agents.configureRuntime")
            }
          >
            <Button
              label={uiText("runtimeUseLocalCli")}
              tone="plain"
              size={control.sm}
              busy={approving()}
              onPress={() => void approveLocal()}
            />
          </If>

          <If
            when={
              reason() === "unauthenticated" &&
              host.can("agents.runtimeAdmin") &&
              !custom()
            }
          >
            <Button
              label={uiText("signIn")}
              tone="plain"
              size={control.sm}
              onPress={() => {
                openRow(true);
              }}
            />
          </If>

          <If when={isFailedReason(reason()) && host.can("agents.runtimes")}>
            <Button
              label={uiText("runtimeRetry")}
              tone="ghost"
              size={control.sm}
              busy={probing()}
              onPress={() => {
                void props.listing.refreshRuntime(
                  props.machine,
                  props.runtime.id,
                );
              }}
            />
          </If>

          <If
            when={
              !props.phone &&
              !inFlight() &&
              (reason() === undefined ||
                (custom() && reason() === "unauthenticated"))
            }
          >
            <Button
              label={uiText("runtimeConfigure")}
              tone="ghost"
              size={control.sm}
              onPress={() => {
                openRow(false);
              }}
            />
          </If>
        </View>
      </View>
    </SettingCell>
  );
}

/** Sits in the page header for the active machine in Settings -> Runtimes. */
export function RuntimeRefresh(props: {
  listing: RuntimeListing;
  machine: MachineView;
  online?: boolean;
  phone: boolean;
}): JSX.Element {
  const host = useHost();
  const isOnline = (): boolean => props.online ?? reachable(props.machine);
  return (
    <If when={host.can("agents.runtimes") && isOnline()}>
      <Button
        label={uiText("runtimesCheckAgain")}
        tone="ghost"
        size={props.phone ? control.md : control.sm}
        labelTone="mutedInk"
        icon="refresh"
        spinIcon
        iconSize={icon.sm}
        busy={props.listing.probing(props.machine)}
        style={{ paddingHorizontal: space[4] }}
        onPress={() => void props.listing.refresh(props.machine)}
      />
    </If>
  );
}

/**
 * Single-machine Settings -> Runtimes page (Lody-style): ruled card of
 * installed/configured ProviderRow items, collapsed Disclosure for missing
 * built-ins, and unified RuntimeConnectionDialog for sign-in, accounts,
 * executable path overrides, and custom ACP commands.
 */
export function RuntimeList(props: {
  machine: MachineView;
  online: boolean;
  listing: RuntimeListing;
  phone: boolean;
  header?: JSX.Element;
  addOpen?: { (): boolean; set: (next: boolean) => void };
}): JSX.Element {
  const c = colors();
  const host = useHost();
  const dialog = signal<RuntimeConnectionMode | undefined>();
  let machineId = props.machine.id;

  effect(() => {
    if (props.online) {
      props.listing.ensureLoaded(props.machine);
    }
  });

  effect(() => {
    // A draft belongs to the machine on which the dialog opened.
    const id = props.machine.id;
    if (id !== machineId || !props.online) {
      machineId = id;
      dialog.set(undefined);
      props.addOpen?.set(false);
    }
  });

  const installed = (): AgentRuntimeInfo[] | null | undefined =>
    props.listing.installed(props.machine);
  const missingList = (): AgentRuntimeInfo[] =>
    props.listing.missing(props.machine);

  const notice = (text: string, failed = false): JSX.Element => (
    <SettingCell
      style={{
        ...row,
        gap: space[8],
        paddingHorizontal: space[16],
        paddingVertical: space[12],
      }}
    >
      <StatusDot color={failed ? c().red : c().faint} failed={failed} />
      <Label variant="small" tone="muted" style={{ flex: 1, minWidth: 0 }}>
        {text}
      </Label>
    </SettingCell>
  );

  return (
    <SettingsPageContainer phone={props.phone}>
      {props.header}
      <SettingGroup>
        <If
          when={
            props.listing.error(props.machine) !== undefined &&
            props.listing.error(props.machine) !== ""
          }
        >
          {notice(props.listing.error(props.machine) ?? "", true)}
        </If>
        <If
          when={props.online}
          else={notice(uiText("runtimesOffline", { name: props.machine.name }))}
        >
          <If
            when={installed()}
            else={
              <If
                when={installed() === null || !host.can("agents.runtimes")}
                else={notice(uiText("modelReadLoading"))}
              >
                {notice(
                  host.can("agents.runtimes")
                    ? uiText("runtimesMachineUnreachable", {
                        name: props.machine.name,
                      })
                    : uiText("runtimesHostUnsupported"),
                  host.can("agents.runtimes"),
                )}
              </If>
            }
          >
            {(list) => (
              <>
                <If when={list().length === 0}>
                  {notice(
                    uiText("runtimesNoneFound", { name: props.machine.name }),
                  )}
                </If>
                <Each of={list()} key={(item) => item.id}>
                  {(item) => (
                    <ProviderRow
                      listing={props.listing}
                      machine={props.machine}
                      runtime={item()}
                      phone={props.phone}
                      onOpen={(mode) => {
                        dialog.set(mode);
                      }}
                    />
                  )}
                </Each>
              </>
            )}
          </If>
        </If>
      </SettingGroup>

      <If when={props.online && missingList().length > 0}>
        <View style={{ paddingHorizontal: space[16], paddingTop: space[12] }}>
          <Disclosure.Root defaultOpen={false}>
            <Disclosure.Trigger
              label={uiText("runtimeNotInstalledGroup", {
                count: missingList().length,
              })}
            />
            <Disclosure.Content style={{ paddingTop: space[8] }}>
              <SettingGroup>
                <Each of={missingList()} key={(item) => item.id}>
                  {(item) => (
                    <SettingCell>
                      <View
                        style={{
                          ...row,
                          gap: space[12],
                          paddingHorizontal: space[16],
                          paddingVertical: space[8],
                        }}
                      >
                        <LetterBox
                          name={item().label}
                          size={space[24]}
                          logo={runtimeLogo(item().id, item().label)}
                        />
                        <Label
                          variant="small"
                          tone="mutedInk"
                          lines={1}
                          style={{ flex: 1, minWidth: 0 }}
                        >
                          {item().label}
                        </Label>
                        <If
                          when={
                            host.can("agents.configureRuntime") ||
                            host.can("agents.runtimeAdmin")
                          }
                        >
                          <Button
                            label={
                              host.can("agents.configureRuntime")
                                ? uiText("runtimeConfigurePath")
                                : uiText("runtimeConfigure")
                            }
                            tone="ghost"
                            size={control.sm}
                            onPress={() => {
                              dialog.set({
                                kind: "builtin",
                                runtime: item(),
                              });
                            }}
                          />
                        </If>
                      </View>
                    </SettingCell>
                  )}
                </Each>
              </SettingGroup>
            </Disclosure.Content>
          </Disclosure.Root>
        </View>
      </If>

      <If
        when={
          props.addOpen?.() === true &&
          props.online &&
          host.can("agents.configureRuntime")
        }
      >
        <AddRuntimeDialog
          machine={props.machine}
          listing={props.listing}
          phone={props.phone}
          onClose={() => {
            props.addOpen?.set(false);
          }}
        />
      </If>
      <If when={dialog()}>
        {(mode) => (
          <RuntimeConnectionDialog
            mode={mode()}
            machine={props.machine}
            listing={props.listing}
            phone={props.phone}
            onClose={() => {
              dialog.set(undefined);
            }}
          />
        )}
      </If>
    </SettingsPageContainer>
  );
}

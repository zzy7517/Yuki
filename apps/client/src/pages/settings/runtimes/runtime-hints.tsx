import type { AgentRuntimeInfo } from "@yuki/client-contracts";
import { View, type JSX } from "nsh";
import {
  Button,
  Label,
  Selectable,
  WarningLine,
  control,
  row,
  space,
  ActionLink,
} from "../../../ui";
import { uiText } from "../../../i18n";
import { LOGIN_COMMANDS } from "./status";

/** A runtime's own words, as it said them: monospace, wrapped. */
export function RuntimeWords(props: { children: string }): JSX.Element {
  return (
    <Selectable>
      <Label variant="small" tone="muted" mono>
        {props.children}
      </Label>
    </Selectable>
  );
}

/**
 * What goes under the Runtime field in AgentEditor: the chosen runtime's own trouble,
 * with inline 1-click Sign in / Use local CLI actions when supported on the host,
 * plus Retry without leaving the editor or losing typed form state.
 */
export function RuntimeHints(props: {
  /** Undefined while the machine answers; null when it could not be asked. */
  runtimes: AgentRuntimeInfo[] | null | undefined;
  chosen: AgentRuntimeInfo | undefined;
  probing: boolean;
  approvingLocalCli?: boolean;
  error: string | undefined;
  /** The machine has said, and nothing it has can run an agent: which. */
  noneToRun?: "here" | { name: string };
  /** The SSH host the agent is to run on, by name; undefined for this computer. */
  onMachine?: string;
  onRetry: () => void;
  onRuntimes?: (() => void) | undefined;
  /** Opens RuntimeConnectionDialog in-place to sign in without closing AgentEditor. */
  onSignIn?: (() => void) | undefined;
  /** Approves `reuseLocalCli: true` in 1 click without closing AgentEditor. */
  onApproveLocalCli?: (() => void) | undefined;
}): JSX.Element {
  const isUnauthenticated = (): boolean =>
    props.chosen?.status === "unauthenticated";
  const isLocalUnapproved = (): boolean =>
    props.chosen?.errorCode === "local_cli_unapproved";
  const fallbackCommand = (): string | undefined =>
    isUnauthenticated() && props.onSignIn === undefined
      ? LOGIN_COMMANDS[props.chosen?.id ?? ""]
      : undefined;

  const reason = (): string | undefined => {
    if (props.runtimes === null) {
      return uiText("runtimeUnreachable");
    }
    const chosen = props.chosen;
    if (chosen === undefined || isLocalUnapproved()) {
      return undefined;
    }
    if (chosen.status === "missing") {
      return props.onMachine !== undefined && props.onMachine !== ""
        ? uiText("runtimeMissingHintThere", {
            runtime: chosen.label,
            machine: props.onMachine,
          })
        : uiText("runtimeMissingHint", { runtime: chosen.label });
    }
    if (chosen.status === "error") {
      return uiText("runtimeErrorHint", { runtime: chosen.label });
    }
    return undefined;
  };

  /** The runtime's own words for a failure: the real reason, kept in its monospace words. */
  const words = (): string | undefined =>
    props.chosen?.status === "error" && !isLocalUnapproved()
      ? props.chosen.detail
      : undefined;

  const shown = (): boolean =>
    props.runtimes === null ||
    props.noneToRun !== undefined ||
    isUnauthenticated() ||
    isLocalUnapproved() ||
    reason() !== undefined ||
    (props.error !== undefined && props.error !== "");

  const signInWarning = (): string => {
    const label = props.chosen?.label ?? "";
    const command = fallbackCommand();
    if (command !== undefined && command !== "") {
      return uiText("runtimeSignInHint", { runtime: label, command });
    }
    return props.onMachine !== undefined && props.onMachine !== ""
      ? uiText("runtimeSignInNeedsAction", {
          runtime: label,
          machine: props.onMachine,
        })
      : uiText("runtimeSignInNeedsActionHere", { runtime: label });
  };

  const localCliWarning = (): string => {
    const label = props.chosen?.label ?? "";
    return props.onMachine !== undefined && props.onMachine !== ""
      ? uiText("runtimeLocalCliNeedsApproval", {
          runtime: label,
          machine: props.onMachine,
        })
      : uiText("runtimeLocalCliNeedsApprovalHere", { runtime: label });
  };

  return (
    <If when={shown()}>
      <View style={{ alignSelf: "stretch", gap: space[4] }}>
        <If when={props.noneToRun !== undefined && props.runtimes !== null}>
          <Label variant="small" tone="mutedInk">
            {props.noneToRun === "here"
              ? uiText("runtimeNoneUsableHere")
              : uiText("runtimeNoneUsable", {
                  machine: props.noneToRun?.name ?? "",
                })}
          </Label>
        </If>

        <If when={isUnauthenticated()}>
          <View style={{ gap: space[4] }}>
            <WarningLine outline text={signInWarning()} />
            <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
              <If when={props.onSignIn}>
                {(onSignIn) => (
                  <Button
                    label={uiText("runtimeSignInEllipsis")}
                    tone="plain"
                    size={control.sm}
                    onPress={onSignIn()}
                  />
                )}
              </If>
              <If when={props.onRuntimes}>
                {(onRuntimes) => (
                  <ActionLink
                    openWith="app"
                    accessibilityLabel={uiText("runtimeSeeInSettings")}
                    onPress={onRuntimes()}
                    style={{ cursor: "pointer", paddingVertical: space[2] }}
                  >
                    <Label
                      variant="small"
                      tone="mutedInk"
                      style={{ textDecorationLine: "underline" }}
                    >
                      {uiText("runtimeSeeInSettings")}
                    </Label>
                  </ActionLink>
                )}
              </If>
            </View>
          </View>
        </If>

        <If when={isLocalUnapproved()}>
          <View style={{ gap: space[4] }}>
            <WarningLine outline text={localCliWarning()} />
            <If when={props.onApproveLocalCli}>
              {(approve) => (
                <View style={{ ...row, gap: space[8] }}>
                  <Button
                    label={uiText("runtimeUseLocalCli")}
                    tone="plain"
                    size={control.sm}
                    busy={props.approvingLocalCli === true}
                    onPress={approve()}
                  />
                </View>
              )}
            </If>
          </View>
        </If>

        <View style={{ ...row, gap: space[8], minHeight: space[20] }}>
          <If when={reason()}>
            {(text) => (
              <Label variant="small" tone="mutedInk" style={{ flex: 1 }}>
                {text()}
              </Label>
            )}
          </If>
          <If when={reason() === undefined}>
            <View style={{ flex: 1 }} />
          </If>
          <Button
            label={uiText("runtimeRetry")}
            tone="ghost"
            size={control.sm}
            labelTone="mutedInk"
            busy={props.probing}
            style={{ paddingHorizontal: 0 }}
            onPress={props.onRetry}
          />
        </View>
        <If when={words()}>
          {(detail) => <RuntimeWords>{detail()}</RuntimeWords>}
        </If>
        <If when={props.error !== undefined && props.error !== ""}>
          <Selectable>
            <Label variant="small" tone="mutedInk">
              {props.error}
            </Label>
          </Selectable>
        </If>
      </View>
    </If>
  );
}

import {
  type TextVariant,
  ActionItem,
  ActionMenu,
  Field,
  Label,
  row,
  icon,
  space,
  ActionLink,
} from "../../../ui";

import {
  type AgentRuntime,
  type AgentRuntimeInfo,
  levelSupport,
  type AgentRuntimeModel,
} from "@yuki/client-contracts";
import type { AgentForm } from "./form";

import { View, type JSX } from "nsh";

import { shownWhile } from "../../../ui/pending";
import { Spinner } from "../../../ui/spinner";

import { localizedText, uiText } from "../../../i18n";
import { RuntimeHints } from "../runtimes/runtime-hints";
import { reasonText } from "../runtimes/status";
import { WarningLine } from "../section";

import { AvatarRow } from "./avatar";
import { EditorRow, focusOnOpen } from "./editor-row";
import { MachineField } from "./machine-field";

/** The name field, and the runtime menu: wide enough for a name and its reason on one line. */
const nameWidth = 200;
const runtimeMenuWidth = 260;

const agentNameLimit = 100;
export function AgentGeneral(props: {
  form: AgentForm;
  onRuntimes?: (() => void) | undefined;
  onSignIn?: ((runtime: AgentRuntimeInfo) => void) | undefined;
}): JSX.Element {
  const {
    creating,
    stacked,
    phoneEditor,
    name,
    selectStyle,
    fieldStyle,
    runtimeLabel,
    runtimeList,
    runtimeReasonOf,
    canLeadHere,
    sshMachineName,
    nothingToRunOn,
    chooseRuntime,
    runtime,
    profileId,
    availableProfiles,
    hasProfilesFor,
    chooseProfile,
    selectedRuntime,
    installed,
    probing,
    approvingLocalCli,
    approveLocalCli,
    canSignInInPlace,
    canConfigureRuntime,
    probeError,
    reprobe,
    modelsLoading,
    hasSelectableModels,
    model,
    chooseModel,
    thinking,
    thinkingCleared,
    levels,
    chooseThinking,
    missingModel,
    avatar,
  } = props.form;
  const waiting = shownWhile(modelsLoading);
  // Use the shared reveal delay, but stop as soon as this runtime's ask settles.
  const showSpinner = (): boolean => modelsLoading() && waiting();
  /**
   * A menu when this runtime has models, or when it has not answered yet and another
   * runtime already has a list: switching to the one still being asked spins this
   * box and does not turn that list into the free-text field.
   */
  const arrived = (): AgentRuntimeModel[] | undefined =>
    selectedRuntime()?.models;
  const showMenu = (): boolean =>
    (arrived()?.length ?? 0) > 0 ||
    (modelsLoading() && arrived() === undefined && hasSelectableModels());
  const modelInset = ():
    | { paddingRight: number }
    | { paddingRight?: undefined } =>
    showSpinner() ? { paddingRight: space[8] + icon.sm + space[8] } : {};
  const modelWarningLink = (
    variant: TextVariant,
    tone: "ink" | "mutedInk",
  ): JSX.Element => (
    <If when={props.onRuntimes}>
      <ActionLink
        openWith="app"
        accessibilityLabel={uiText("runtimeSeeInSettings")}
        onPress={props.onRuntimes}
        style={{ cursor: "pointer" }}
      >
        <Label
          variant={variant}
          tone={tone}
          style={
            tone === "mutedInk"
              ? { textDecorationLine: "underline" }
              : undefined
          }
        >
          {uiText("runtimeSeeInSettings")}
        </Label>
      </ActionLink>
    </If>
  );
  function modelWarning(): JSX.Element {
    return (
      <If when={missingModel()}>
        <If
          when={!creating}
          else={
            // The creator's hint is one 10px line: the muted reason, then the link in ink.
            <View style={{ ...row, flexWrap: "wrap", columnGap: space[4] }}>
              <Label variant="caption" tone="muted">
                {localizedText(
                  "This model is no longer available. Choose another one.",
                  "该模型已不可用，请选择其他模型。",
                )}
              </Label>
              {modelWarningLink("caption", "ink")}
            </View>
          }
        >
          <View style={{ alignItems: "flex-start", gap: space[2] }}>
            <WarningLine
              outline
              text={localizedText(
                "This model is no longer available. Choose another one.",
                "该模型已不可用，请选择其他模型。",
              )}
            />
            {modelWarningLink("small", "mutedInk")}
          </View>
        </If>
      </If>
    );
  }
  /**
   * What the level picker has to say: a level the last model change cleared, a kept level the
   * model does not take (warnings), else why the model offers what it does.
   */
  function thinkingHint(): JSX.Element {
    const level = thinking();
    const warning = thinkingCleared()
      ? uiText("thinkingCleared", { level: thinkingCleared()! })
      : level && levelSupport(levels(), level) === "unsupported"
        ? uiText("thinkingUnsupported", { level })
        : undefined;
    const basis = levels().basis;
    const note =
      basis === "unknown"
        ? uiText("thinkingUnknown")
        : basis === "none"
          ? uiText("thinkingNone")
          : undefined;
    return (
      <If
        when={warning}
        else={
          <If when={note}>
            <Label variant={creating ? "caption" : "small"} tone="muted">
              {note}
            </Label>
          </If>
        }
      >
        <WarningLine outline text={warning!} />
      </If>
    );
  }
  /**
   * Why a runtime cannot be picked, in a few words; its own words are under Details. In a
   * Leader's form one that cannot be a Leader is said so beside the ones that cannot run.
   */
  const reasonOf = (id: string): string | undefined => {
    const reason = runtimeReasonOf(id);
    if (reason === "unauthenticated" && hasProfilesFor(id)) {
      return canLeadHere(id as AgentRuntime)
        ? undefined
        : uiText("leaderCantLead");
    }
    return reason
      ? uiText(reasonText[reason])
      : canLeadHere(id as AgentRuntime)
        ? undefined
        : uiText("leaderCantLead");
  };
  /** Whether an item can be chosen directly in the picker (including ones fixable in-place). */
  const selectableInMenu = (id: AgentRuntime): boolean => {
    if (runtime() === id) {
      return true;
    }
    if (!canLeadHere(id)) {
      return false;
    }
    const reason = runtimeReasonOf(id);
    if (reason === undefined) {
      return true;
    }
    if (reason === "unauthenticated") {
      return hasProfilesFor(id) || canSignInInPlace(id);
    }
    if (reason === "local_cli_unapproved") {
      return canConfigureRuntime();
    }
    return false;
  };
  /** Why the runtime on screen cannot be a Leader, said in full under the field. */
  function leaderWarning(): JSX.Element {
    return (
      <If when={!canLeadHere(runtime())}>
        <WarningLine outline text={uiText("leaderCantLeadReason")} />
      </If>
    );
  }
  return (
    <View
      style={
        creating
          ? {
              paddingVertical: space[16],
              paddingHorizontal: space[16],
              gap: space[16],
            }
          : undefined
      }
    >
      <If when={avatar}>
        <AvatarRow draw={avatar!} stacked={stacked()} phone={phoneEditor()} />
      </If>
      <If when={!props.form.runtimeOnly}>
        <EditorRow
          label={uiText("name")}
          stack={stacked()}
          phone={phoneEditor()}
          width={nameWidth}
        >
          <Field
            label={uiText("name")}
            value={name()}
            onChange={name.set}
            placeholder={
              creating
                ? localizedText("e.g. Code review", "例如：代码审查")
                : undefined
            }
            maxLength={agentNameLimit}
            inputRef={creating ? focusOnOpen : undefined}
            style={fieldStyle()}
          />
        </EditorRow>
      </If>
      <If
        when={props.form.fixedMachine !== true}
        else={
          <EditorRow label={uiText("runsOn")} stack={stacked()}>
            <Label>
              {props.form
                .machines()
                .find((item) => item.id === props.form.machineId())?.name ??
                props.form.machineId()}
            </Label>
          </EditorRow>
        }
      >
        <MachineField form={props.form} />
      </If>
      <If when={!creating && props.form.saved?.runtime !== runtime()}>
        <Label
          style={{ paddingHorizontal: space[16], paddingTop: space[8] }}
          tone="warning"
          variant="small"
        >
          {uiText("channelsSwitch")}
        </Label>
      </If>
      <EditorRow
        label={uiText("runtime")}
        stack={stacked()}
        phone={phoneEditor()}
        hint={
          <>
            <RuntimeHints
              runtimes={installed()}
              chosen={
                profileId() !== null &&
                selectedRuntime()?.status === "unauthenticated"
                  ? undefined
                  : selectedRuntime()
              }
              probing={probing()}
              approvingLocalCli={approvingLocalCli()}
              error={probeError()}
              onMachine={sshMachineName()}
              noneToRun={profileId() !== null ? undefined : nothingToRunOn()}
              onRetry={() => void reprobe()}
              onRuntimes={props.onRuntimes}
              onSignIn={
                canSignInInPlace(runtime()) &&
                props.onSignIn !== undefined &&
                selectedRuntime() !== undefined
                  ? (): void => {
                      const chosen = selectedRuntime();
                      if (chosen !== undefined) {
                        props.onSignIn?.(chosen);
                      }
                    }
                  : undefined
              }
              onApproveLocalCli={
                canConfigureRuntime()
                  ? (): void => {
                      void approveLocalCli();
                    }
                  : undefined
              }
            />
            {leaderWarning()}
          </>
        }
      >
        <ActionMenu
          label={uiText("runtime")}
          value={runtimeLabel(runtime())}
          triggerStyle={selectStyle()}
          // Wide enough for a name and its reason on one line ("OpenCode  Probe timed out (30s)").
          popupWidth={runtimeMenuWidth}
        >
          <Each of={runtimeList()}>
            {(item) => (
              <ActionItem
                label={runtimeLabel(item())}
                detail={reasonOf(item())}
                // Runtimes fixable in-place (sign-in / local CLI approval) stay selectable so the user can fix them without leaving the editor.
                disabled={!selectableInMenu(item())}
                checked={runtime() === item()}
                onSelect={() => {
                  chooseRuntime(item());
                }}
              />
            )}
          </Each>
        </ActionMenu>
      </EditorRow>
      <If when={availableProfiles().length > 0 || profileId() !== null}>
        <EditorRow
          label={localizedText("Account", "账号")}
          stack={stacked()}
          phone={phoneEditor()}
        >
          <ActionMenu
            label={localizedText("Account", "账号")}
            value={
              profileId() === null
                ? localizedText("Host default", "宿主默认账号")
                : (availableProfiles().find((p) => p.id === profileId())
                    ?.label ?? localizedText("Removed account", "已删除账号"))
            }
            triggerStyle={selectStyle()}
          >
            <ActionItem
              label={localizedText("Host default", "宿主默认账号")}
              checked={profileId() === null}
              onSelect={() => {
                chooseProfile(null);
              }}
            />
            <Each of={availableProfiles()} key={(item) => item.id}>
              {(item) => (
                <ActionItem
                  label={item().label}
                  detail={
                    item().sharedHostAssets
                      ? localizedText("Shared skills", "共享宿主技能")
                      : undefined
                  }
                  checked={profileId() === item().id}
                  onSelect={() => {
                    chooseProfile(item().id);
                  }}
                />
              )}
            </Each>
          </ActionMenu>
        </EditorRow>
      </If>
      <EditorRow
        label={uiText("model")}
        stack={stacked()}
        phone={phoneEditor()}
        hint={modelWarning()}
      >
        <If
          when={showMenu()}
          else={
            <Field
              label={uiText("model")}
              placeholder={uiText("runtimeDefault")}
              value={model()}
              onChange={chooseModel}
              style={{ ...fieldStyle(), ...modelInset() }}
            />
          }
        >
          <ActionMenu
            label={uiText("model")}
            noCaret={showSpinner()}
            truncateValue={creating}
            value={
              (selectedRuntime()?.models.find(
                (entry) => `${runtime()}:${entry.id}` === model(),
              )?.name ??
                "") ||
              model() ||
              uiText("runtimeDefault")
            }
            triggerStyle={{ ...selectStyle(), ...modelInset() }}
          >
            <ActionItem
              label={uiText("runtimeDefault")}
              checked={!model()}
              onSelect={() => {
                chooseModel("");
              }}
            />
            <Each
              of={selectedRuntime()?.models ?? []}
              key={(entry) => entry.id}
            >
              {(entry) => (
                <ActionItem
                  label={entry().name}
                  checked={`${runtime()}:${entry().id}` === model()}
                  onSelect={() => {
                    chooseModel(`${runtime()}:${entry().id}`);
                  }}
                />
              )}
            </Each>
          </ActionMenu>
        </If>
        <If when={showSpinner()}>
          <View
            role="progressbar"
            accessibilityLabel={localizedText(
              "Loading models…",
              "正在加载模型…",
            )}
            accessibilityState={{ busy: true }}
            style={{
              position: "absolute",
              right: space[8],
              top: 0,
              bottom: 0,
              justifyContent: "center",
              pointerEvents: "none",
            }}
          >
            <Spinner size={icon.sm} tone="mutedInk" />
          </View>
        </If>
      </EditorRow>
      {/* Thinking only where the model declares levels, or where they are not
          known yet. A runtime with no effort setting (basis `none`) hides the
          row — Cursor's levels hang on the model family in the list above. */}
      <If when={levels().basis !== "none" || thinking() !== null}>
        <EditorRow
          label={uiText("thinkingLevel")}
          stack={stacked()}
          phone={phoneEditor()}
          hint={thinkingHint()}
        >
          <ActionMenu
            label={uiText("thinkingLevel")}
            value={thinking() ?? uiText("modelDefault")}
            triggerStyle={selectStyle()}
          >
            <ActionItem
              label={uiText("modelDefault")}
              checked={!thinking()}
              onSelect={() => {
                chooseThinking(null);
              }}
            />
            <Each of={levels().levels}>
              {(option) => (
                <ActionItem
                  label={option()}
                  checked={thinking() === option()}
                  onSelect={() => {
                    chooseThinking(option());
                  }}
                />
              )}
            </Each>
          </ActionMenu>
        </EditorRow>
      </If>
    </View>
  );
}

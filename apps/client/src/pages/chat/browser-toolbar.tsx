/**
 * Unified top toolbar for `CenterBrowserTabView`: navigation, address bar, node/profile pills,
 * live status badges, HITL control switch, `secretTaint` toggle, and inline address error.
 */
import {
  BROWSER_DEFAULT_PROFILE,
  type BrowserBackendMode,
  type BrowserControlAction,
  type BrowserNavigateAction,
  type BrowserNodeKind,
  type BrowserNodeView,
  type BrowserProfileSpec,
  type BrowserProfileView,
  type BrowserTabState,
} from "@yuki/client-contracts";
import { openUrl, View, type InputRef, type JSX } from "nsh";

import { MenuFrame, MenuRow, MenuRule } from "../../ui/menu-frame";
import { canHover } from "../../ui/pointer";

import { uiText } from "../../i18n";
import {
  Badge,
  hint,
  ToggleSwitch,
  Button,
  colors,
  Field,
  focusRing,
  Icon,
  Label,
  row,
  StatusDot,
  control,
  icon,
  opacity,
  radius,
  space,
} from "../../ui";
import { browserProfileLabel, browserSavedProfiles } from "./browser-profiles";
import { browserNodeBadgeText, isExternalOpenableUrl } from "./browser-session";

const addressMinWidth = 120;
const optionMenuWidth = 200;

function BrowserPicker(props: {
  testID: string;
  label: string;
  text: string;
  iconName: "monitor" | "hardDrives" | "globe" | "lock" | "sliders";
  readOnly?: boolean;
  disabled: boolean;
  children: JSX.Element;
}): JSX.Element {
  const c = colors();
  const pillStyle = () => ({
    ...row,
    alignItems: "center" as const,
    gap: space[4],
    height: control.sm,
    paddingHorizontal: space[8],
    borderWidth: 1,
    borderColor: c().border,
    borderRadius: radius.pill,
    backgroundColor: c().canvas,
  });

  const content = (): JSX.Element => (
    <>
      <Icon name={props.iconName} size={icon.sm} tone="muted" />
      <Label
        variant="caption"
        tone="mutedInk"
        lines={1}
        style={{ flexShrink: 1 }}
      >
        {props.text}
      </Label>
    </>
  );
  return (
    <If
      when={props.readOnly !== true}
      else={
        <View testID={props.testID} style={pillStyle()}>
          {content()}
        </View>
      }
    >
      <MenuFrame
        align="start"
        offset={space[4]}
        margin={space[8]}
        disabled={props.disabled}
        popupStyle={{ width: optionMenuWidth, paddingVertical: space[4] }}
        trigger={
          <View
            testID={props.testID}
            role="button"
            accessibilityLabel={props.label}
            tooltip={hint(props.label, c)}
            focusVisibleStyle={focusRing(c())}
            hoverStyle={
              canHover ? { backgroundColor: c().selectedSoft } : undefined
            }
            style={{ ...pillStyle(), cursor: "pointer" }}
          >
            {content()}
            <Icon name="down" size={icon.sm} tone="muted" />
          </View>
        }
      >
        {props.children}
      </MenuFrame>
    </If>
  );
}

function BrowserOptionRow(props: {
  label: string;
  checked: boolean;
  iconName?: "lock" | "plus";
  onSelect: () => void;
}): JSX.Element {
  return (
    <MenuRow
      label={props.label}
      checked={props.checked}
      style={{
        ...row,
        gap: space[8],
        paddingHorizontal: space[12],
        minHeight: control.lg,
      }}
      onSelect={props.onSelect}
    >
      <If when={props.iconName}>
        {(name) => <Icon name={name()} size={icon.sm} tone="muted" />}
      </If>
      <Label variant="small" style={{ flex: 1 }} lines={1}>
        {props.label}
      </Label>
      <If when={props.checked}>
        <Icon name="check" size={icon.sm} tone="ink" />
      </If>
    </MenuRow>
  );
}

export function BrowserToolbar(props: {
  tabState: () => BrowserTabState;
  nodeId: string;
  nodes: () => readonly BrowserNodeView[];
  nodeKind: BrowserNodeKind;
  nodeLabel: string;
  mode: BrowserBackendMode;
  profile: BrowserProfileView;
  addressRef: (ref: InputRef) => void;
  canViewConsole: () => boolean;
  onViewConsole: () => void;
  addressDraft: () => string;
  addressError: () => string;
  canNavigate: () => boolean;
  canControl: () => boolean;
  canOpenBrowser: () => boolean;
  navigating: () => boolean;
  controlling: () => boolean;
  ended: () => boolean;
  onAddressChange: (value: string) => void;
  onAddressFocus: () => void;
  onAddressBlur: () => void;
  onAddressSubmit: () => void;
  onDismissAddressError: () => void;
  onNavigate: (action: BrowserNavigateAction) => void;
  onControl: (action: BrowserControlAction) => void;
  onSelectNode: (nodeId: string) => void;
  onSelectProfile: (profile: BrowserProfileSpec) => void;
  onNewProfile: () => void;
}): JSX.Element {
  const c = colors();
  const errorLabel = (): string =>
    props.tabState().consoleErrorCount === 1
      ? uiText("browserConsoleErrorSingle")
      : uiText("browserConsoleErrors", {
          count: props.tabState().consoleErrorCount,
        });
  const isHumanControlled = (): boolean => {
    const ctrl = props.tabState().control;
    return ctrl === "human" || ctrl === "secretTaint";
  };
  const nodeIcon = (): "monitor" | "globe" | "hardDrives" =>
    props.nodeKind === "client"
      ? "monitor"
      : props.nodeKind === "ssh"
        ? "hardDrives"
        : "globe";
  const nodeText = (): string => browserNodeBadgeText(props);

  return (
    <View
      style={{
        borderBottomWidth: 1,
        borderColor: c().border,
        backgroundColor: c().surface,
        flexShrink: 0,
      }}
    >
      <View
        testID="browser-nav-bar"
        style={{
          ...row,
          alignItems: "center",
          gap: space[4],
          paddingHorizontal: space[8],
          paddingTop: space[4],
          paddingBottom: space[2],
        }}
      >
        <Button
          testID="browser-back"
          label={uiText("browserBack")}
          tooltip={uiText("browserBack")}
          icon="arrowLeft"
          iconOnly
          tone="ghost"
          size={control.md}
          disabled={!props.canNavigate() || !props.tabState().canGoBack}
          onPress={() => {
            props.onNavigate({ kind: "back" });
          }}
        />
        <Button
          testID="browser-forward"
          label={uiText("browserForward")}
          tooltip={uiText("browserForward")}
          icon="arrowRight"
          iconOnly
          tone="ghost"
          size={control.md}
          disabled={!props.canNavigate() || !props.tabState().canGoForward}
          onPress={() => {
            props.onNavigate({ kind: "forward" });
          }}
        />
        <Button
          testID="browser-reload"
          label={uiText(
            props.tabState().loading ? "browserStop" : "browserReload",
          )}
          tooltip={uiText(
            props.tabState().loading ? "browserStop" : "browserReload",
          )}
          icon={props.tabState().loading ? "close" : "refresh"}
          iconOnly
          tone="ghost"
          size={control.md}
          disabled={!props.canNavigate()}
          busy={props.navigating() && !props.tabState().loading}
          spinIcon={!props.tabState().loading}
          onPress={() => {
            props.onNavigate(
              props.tabState().loading ? { kind: "stop" } : { kind: "reload" },
            );
          }}
        />
        <View
          testID="browser-address-wrap"
          style={{ flex: 1, minWidth: addressMinWidth }}
        >
          <Field
            inputRef={props.addressRef}
            compact
            label={uiText("browserAddressLabel")}
            placeholder={uiText("browserAddressPlaceholder")}
            value={props.addressDraft()}
            readonly={!props.canNavigate()}
            accessibilityState={{ disabled: !props.canNavigate() }}
            invalid={props.addressError() !== ""}
            style={props.ended() ? { opacity: opacity.disabled } : undefined}
            onChange={props.onAddressChange}
            onFocus={props.onAddressFocus}
            onBlur={props.onAddressBlur}
            onSubmit={props.onAddressSubmit}
          />
        </View>
        <Button
          testID="browser-open-external"
          label={uiText("browserOpenExternal")}
          tooltip={uiText("browserOpenExternal")}
          icon="external"
          iconOnly
          tone="ghost"
          size={control.md}
          disabled={!isExternalOpenableUrl(props.tabState().url)}
          onPress={() => {
            const url = props.tabState().url;
            if (isExternalOpenableUrl(url)) {
              void openUrl(url);
            }
          }}
        />
      </View>

      <View
        testID="browser-status-bar"
        style={{
          ...row,
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space[8],
          paddingHorizontal: space[8],
          paddingTop: space[2],
          paddingBottom: space[4],
        }}
      >
        <View
          style={{
            ...row,
            flexWrap: "wrap",
            alignItems: "center",
            gap: space[8],
            minWidth: 0,
          }}
        >
          <BrowserPicker
            testID="browser-node-badge"
            label={uiText("browserNodeSwitch")}
            iconName={nodeIcon()}
            text={nodeText()}
            disabled={!props.canOpenBrowser()}
            readOnly={props.nodes().length < 2}
          >
            <Each of={props.nodes()} key={(node) => node.nodeId}>
              {(node) => (
                <BrowserOptionRow
                  label={node().label}
                  checked={node().nodeId === props.nodeId}
                  onSelect={() => {
                    props.onSelectNode(node().nodeId);
                  }}
                />
              )}
            </Each>
          </BrowserPicker>

          <BrowserPicker
            testID="browser-profile-badge"
            label={uiText("browserProfileSwitch")}
            iconName={props.profile.kind === "incognito" ? "lock" : "sliders"}
            text={browserProfileLabel(props.profile)}
            disabled={!props.canOpenBrowser()}
          >
            <BrowserOptionRow
              label={uiText("browserProfileDefault")}
              checked={
                props.profile.kind === "named" &&
                props.profile.name === BROWSER_DEFAULT_PROFILE
              }
              onSelect={() => {
                props.onSelectProfile({
                  kind: "named",
                  name: BROWSER_DEFAULT_PROFILE,
                });
              }}
            />
            <Each of={browserSavedProfiles()} key={(name) => name}>
              {(name) => (
                <BrowserOptionRow
                  label={name()}
                  checked={
                    props.profile.kind === "named" &&
                    props.profile.name === name()
                  }
                  onSelect={() => {
                    props.onSelectProfile({ kind: "named", name: name() });
                  }}
                />
              )}
            </Each>
            <BrowserOptionRow
              label={uiText("browserProfileIncognito")}
              iconName="lock"
              checked={props.profile.kind === "incognito"}
              onSelect={() => {
                props.onSelectProfile({ kind: "incognito" });
              }}
            />
            <MenuRule
              style={{
                height: 1,
                marginVertical: space[4],
                backgroundColor: c().border,
              }}
            />
            <BrowserOptionRow
              label={uiText("browserProfileNew")}
              iconName="plus"
              checked={false}
              onSelect={props.onNewProfile}
            />
          </BrowserPicker>

          <If when={props.tabState().control === "agent"}>
            <Badge
              testID="browser-agent-status"
              tone="blue"
              size="caption"
              leading={<StatusDot running color={c().blue} />}
              label={
                (props.tabState().activeAgentLabel ?? "") !== ""
                  ? uiText("browserControlAgentNamed", {
                      name: props.tabState().activeAgentLabel ?? "",
                    })
                  : uiText("browserControlAgent")
              }
            />
          </If>
          <If when={props.tabState().secretTaint}>
            <Badge
              testID="browser-secret-status"
              tone="warning"
              icon="lock"
              size="caption"
              label={uiText("browserSecretTaintActive")}
            />
          </If>
          <If when={props.tabState().control === "human"}>
            <Badge
              testID="browser-human-status"
              tone="neutral"
              size="caption"
              label={uiText("browserControlHuman")}
            />
          </If>
          <If
            when={
              !props.tabState().secretTaint &&
              props.tabState().consoleErrorCount > 0
            }
          >
            <If
              when={props.canViewConsole()}
              else={
                <Badge tone="warning" size="caption" label={errorLabel()} />
              }
            >
              <View
                testID="browser-console-errors"
                role="button"
                accessibilityLabel={errorLabel()}
                tooltip={hint(uiText("browserConsoleView"), c)}
                focusVisibleStyle={focusRing(c())}
                onPress={props.onViewConsole}
                style={{ cursor: "pointer" }}
              >
                <Badge tone="warning" size="caption" label={errorLabel()} />
              </View>
            </If>
          </If>
        </View>

        <View
          style={{ ...row, alignItems: "center", gap: space[8], flexShrink: 0 }}
        >
          <Button
            testID="browser-control-toggle"
            label={uiText(
              isHumanControlled()
                ? "browserControlRelease"
                : "browserControlTakeover",
            )}
            tone="plain"
            selected={isHumanControlled()}
            size={control.sm}
            disabled={!props.canControl()}
            busy={props.controlling()}
            onPress={() => {
              props.onControl(
                isHumanControlled()
                  ? { kind: "release" }
                  : { kind: "takeover" },
              );
            }}
          />
          <View
            tooltip={hint(uiText("browserSecretTaintTooltip"), c)}
            style={{
              ...row,
              alignItems: "center",
              gap: space[4],
              flexShrink: 0,
            }}
          >
            <Icon
              name="lock"
              size={icon.sm}
              tone={props.tabState().secretTaint ? "warningInk" : "muted"}
            />
            <Label
              variant="caption"
              tone={props.tabState().secretTaint ? "warningInk" : "mutedInk"}
            >
              {uiText("browserSecretTaint")}
            </Label>
            <ToggleSwitch
              compact
              testID="browser-secret-toggle"
              label={uiText("browserSecretTaint")}
              checked={props.tabState().secretTaint}
              disabled={!props.canControl()}
              onChange={(enabled) => {
                props.onControl({ kind: "secretTaint", enabled });
              }}
            />
          </View>
        </View>
      </View>

      <If when={props.addressError() !== ""}>
        <View
          role="alert"
          testID="browser-address-error"
          style={{
            ...row,
            alignItems: "center",
            justifyContent: "space-between",
            gap: space[8],
            paddingHorizontal: space[12],
            paddingVertical: space[4],
            borderTopWidth: 1,
            borderColor: c().border,
          }}
        >
          <Label variant="caption" tone="red" style={{ flex: 1 }}>
            {props.addressError()}
          </Label>
          <Button
            label={uiText("dismiss")}
            icon="close"
            iconOnly
            tone="ghost"
            size={control.sm}
            onPress={props.onDismissAddressError}
          />
        </View>
      </If>
    </View>
  );
}

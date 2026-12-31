/**
 * Settings › Machines card for desktop Scenario B reverse registration (`browserHost.*`).
 *
 * Explicitly opt-in (default OFF). Shown only on desktop clients when the connected host
 * advertises `browserHost.register`, letting remote Host agents and other clients use this
 * desktop's managed Chromium or loopback Chrome `--remote-debugging-port` over `/ws` or Relay.
 */
import {
  isValidLoopbackPort,
  type BrowserBackendMode,
} from "@yuki/client-contracts";
import { effect, signal, View, type JSX } from "nsh";

import { uiText } from "../../../i18n";
import { useBrowserHostBridge } from "../../../services/browser-host-bridge";
import {
  Callout,
  Segmented,
  SettingCell,
  SettingGroup,
  SettingRow,
  settingFieldStyle,
  StatusDot,
  ToggleSwitch,
  Button,
  colors,
  Field,
  Label,
  row,
  control,
  space,
} from "../../../ui";

const labelFieldWidth = 220;
const portFieldWidth = 112;

export function DesktopBrowserNodeCard(props: { phone: boolean }): JSX.Element {
  const bridge = useBrowserHostBridge();
  if (!bridge) {
    return null;
  }

  const c = colors();
  const labelDraft = signal(bridge.label());
  const portDraft = signal(String(bridge.attachPort()));
  const portError = signal("");

  let lastLabel = bridge.label();
  let lastPort = bridge.attachPort();
  effect(() => {
    const nextLabel = bridge.label();
    if (nextLabel !== lastLabel) {
      lastLabel = nextLabel;
      labelDraft.set(nextLabel);
    }
    const nextPort = bridge.attachPort();
    if (nextPort !== lastPort) {
      lastPort = nextPort;
      portDraft.set(String(nextPort));
    }
  });

  const statusTone = (): "green" | "warning" | "red" | "faint" => {
    switch (bridge.status()) {
      case "registered":
        return "green";
      case "starting":
        return "warning";
      case "error":
        return "red";
      default:
        return "faint";
    }
  };

  const statusText = (): string => {
    switch (bridge.status()) {
      case "registered":
        return uiText("desktopBrowserStatusRegistered");
      case "starting":
        return uiText("desktopBrowserStatusStarting");
      case "error":
        return uiText("desktopBrowserStatusError");
      default:
        return uiText("desktopBrowserStatusOff");
    }
  };

  const statusHint = (): string => {
    const version = bridge.browserVersion();
    const id = bridge.nodeId();
    if (bridge.status() === "registered") {
      return (
        [version, id].filter(Boolean).join(" · ") ||
        uiText("desktopBrowserEnabledHint")
      );
    }
    return uiText("desktopBrowserToggleHint");
  };

  function commitLabel(): void {
    const trimmed = labelDraft().trim();
    if (trimmed !== bridge!.label()) {
      bridge!.updateConfig({ label: trimmed });
    }
  }

  function commitPort(): void {
    const parsed = Number(portDraft().trim());
    if (!isValidLoopbackPort(parsed)) {
      portError.set(uiText("desktopBrowserPortInvalid"));
      return;
    }
    portError.set("");
    if (parsed !== bridge!.attachPort()) {
      bridge!.updateConfig({ attachPort: parsed });
    }
  }

  return (
    <If when={bridge.canEnable()}>
      <SettingGroup
        title={uiText("desktopBrowserGroup")}
        testID="desktop-browser-node-group"
      >
        <SettingRow
          testID="desktop-browser-toggle-row"
          name={uiText("desktopBrowserToggleLabel")}
          hint={statusHint()}
        >
          <View style={{ ...row, gap: space[8], alignItems: "center" }}>
            <View style={{ ...row, gap: space[4], alignItems: "center" }}>
              <StatusDot
                color={c()[statusTone()]}
                running={bridge.status() === "starting"}
                failed={bridge.status() === "error"}
              />
              <Label variant="small" tone="mutedInk" lines={1}>
                {statusText()}
              </Label>
            </View>
            <ToggleSwitch
              testID="desktop-browser-toggle"
              label={uiText("desktopBrowserToggleLabel")}
              checked={bridge.enabled()}
              onChange={(checked) => {
                bridge.setEnabled(checked);
              }}
            />
          </View>
        </SettingRow>

        <SettingRow
          wide
          name={uiText("desktopBrowserModeLabel")}
          hint={uiText("desktopBrowserModeHint")}
        >
          <Segmented<BrowserBackendMode>
            choice
            value={bridge.mode()}
            options={[
              { value: "managed", label: uiText("desktopBrowserModeManaged") },
              { value: "attach", label: uiText("desktopBrowserModeAttach") },
            ]}
            onChange={(mode) => {
              bridge.updateConfig({ mode });
            }}
          />
        </SettingRow>

        <If when={bridge.mode() === "attach"}>
          <SettingRow
            wide
            name={uiText("desktopBrowserAttachPortLabel")}
            hint={uiText("desktopBrowserAttachPortHint")}
          >
            <View testID="desktop-browser-attach-port">
              <Field
                label={uiText("desktopBrowserAttachPortLabel")}
                placeholder="9222"
                value={portDraft()}
                invalid={portError() !== ""}
                onChange={(value) => {
                  portDraft.set(value);
                  if (portError()) {
                    portError.set("");
                  }
                }}
                onBlur={commitPort}
                onSubmit={commitPort}
                style={settingFieldStyle(portFieldWidth)}
              />
            </View>
          </SettingRow>
          <If when={portError() !== ""}>
            <SettingCell
              style={{
                paddingHorizontal: space[16],
                paddingVertical: space[8],
              }}
            >
              <Label variant="caption" tone="red">
                {portError()}
              </Label>
            </SettingCell>
          </If>
        </If>

        <SettingRow
          wide
          name={uiText("desktopBrowserNameLabel")}
          hint={uiText("desktopBrowserNameHint")}
        >
          <View testID="desktop-browser-name">
            <Field
              label={uiText("desktopBrowserNameLabel")}
              placeholder={uiText("desktopBrowserNamePlaceholder")}
              value={labelDraft()}
              onChange={labelDraft.set}
              onBlur={commitLabel}
              onSubmit={commitLabel}
              style={settingFieldStyle(labelFieldWidth)}
            />
          </View>
        </SettingRow>

        <If when={bridge.error() !== ""}>
          <SettingCell
            testID="desktop-browser-error"
            style={{
              paddingHorizontal: space[16],
              paddingVertical: space[12],
              gap: space[8],
            }}
          >
            <Callout tone="danger" title={bridge.error()} />
            <If when={bridge.enabled()}>
              <View style={{ ...row, justifyContent: "flex-end" }}>
                <Button
                  label={uiText("retry")}
                  tone="plain"
                  size={props.phone ? control.md : undefined}
                  onPress={() => {
                    bridge.restart();
                  }}
                />
              </View>
            </If>
          </SettingCell>
        </If>

        <If when={bridge.diagnostics().length > 0}>
          <SettingCell
            testID="desktop-browser-diagnostics"
            style={{
              paddingHorizontal: space[16],
              paddingVertical: space[8],
              gap: space[4],
            }}
          >
            <Each
              of={bridge.diagnostics()}
              key={(item) => `${item.code}:${item.message}`}
            >
              {(item) => (
                <Label
                  variant="caption"
                  tone={item().severity === "error" ? "red" : "warningInk"}
                >
                  {item().message}
                </Label>
              )}
            </Each>
          </SettingCell>
        </If>
      </SettingGroup>
    </If>
  );
}

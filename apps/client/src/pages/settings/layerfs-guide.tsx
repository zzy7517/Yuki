import type { LayerGuide, LayerStatus } from "@yuki/client-contracts";
import { openUrl, View } from "nsh";
import { Button, Label, row } from "../../components";
import { control, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { CopyButton } from "../../ui";

type Checks = NonNullable<LayerGuide["checks"]>;

// Only these literal commands may go to the clipboard, even for an SSH host.
export function command(checks: Checks): string | undefined {
  if (checks.helper !== "missing") return undefined;
  if (checks.manager === "dnf") return "sudo dnf install fuse3";
  if (checks.manager === "apt") return "sudo apt install fuse3";
  return undefined;
}

export function nextStep(
  status: LayerStatus,
  checks?: Checks,
): string | undefined {
  if (status === "unsupported") {
    if (checks?.block === "user") return uiText("layerUser");
    if (checks?.block === "disk") return uiText("layerDisk");
    if (checks?.block === "platform") return uiText("layerPlatform");
  }
  if (status === "needsFuse" && checks) {
    if (checks.helper === "missing")
      return uiText(command(checks) ? "layerRunCommand" : "layerAdminFuse");
    if (checks.helper === "permissions") return uiText("layerHelperAccess");
    if (checks.device === false) return uiText("layerDeviceAccess");
  }
  return undefined;
}

function Check(props: { name: string; value: string; issue?: boolean }) {
  return (
    <View style={{ ...row, gap: space[8], alignItems: "center" }}>
      <Label variant="small" tone="mutedInk" style={{ flex: 1 }}>
        {props.name}
      </Label>
      <Label
        variant="small"
        tone={props.issue ? "warningInk" : "ink"}
        style={{ flexShrink: 1 }}
      >
        {props.value}
      </Label>
    </View>
  );
}

export function LayerChecklist(props: { checks: Checks }) {
  const data = () => props.checks;
  return (
    <View style={{ gap: space[4] }}>
      <Check
        name={uiText("machineSystem")}
        value={data().system}
        issue={data().block === "platform"}
      />
      <If when={data().device !== undefined}>
        <Check
          name={uiText("layerDevice")}
          value={uiText(data().device ? "layerReady" : "layerUnavailable")}
          issue={!data().device}
        />
      </If>
      <If when={data().helper !== undefined}>
        <Check
          name={uiText("layerHelper")}
          value={uiText(
            data().helper === "ready"
              ? "layerReady"
              : data().helper === "missing"
                ? "layerMissing"
                : "layerPermission",
          )}
          issue={data().helper !== "ready"}
        />
      </If>
      <Check
        name={uiText("layerProgram")}
        value={uiText(data().installed ? "layerDetected" : "layerMissing")}
      />
    </View>
  );
}

export function LayerHelp(props: {
  checks: Checks | undefined;
  status: LayerStatus | undefined;
}) {
  const install = () =>
    props.status === "needsFuse" && props.checks
      ? command(props.checks)
      : undefined;
  const docs = () =>
    [
      "noPackage",
      "verifyFailed",
      "downloadFailed",
      "checksumFailed",
      "unsupported",
      "failed",
      "locked",
    ].includes(props.status ?? "") ||
    (props.status === "needsFuse" && !install());
  return (
    <>
      <If when={install()}>
        {(value) => (
          <View style={{ gap: space[8], alignItems: "flex-start" }}>
            <Label mono variant="small">
              {value()}
            </Label>
            <CopyButton
              value={value}
              label={uiText("layerCopyCommand")}
              size={control.md}
              tone="plain"
            />
          </View>
        )}
      </If>
      <If when={docs()}>
        <View style={{ alignItems: "flex-start" }}>
          <Button
            label={uiText("layerReadGuide")}
            tone="plain"
            size={control.md}
            onPress={() =>
              void openUrl(
                "https://github.com/zzy7517/Yuki/blob/main/docs/layerfs-install.md",
              )
            }
          />
        </View>
      </If>
    </>
  );
}

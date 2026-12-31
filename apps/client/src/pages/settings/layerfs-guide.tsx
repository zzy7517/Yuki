import type {
  LayerGuide,
  LayerStatus,
  LayerStorage,
  LayerChecks,
  LayerMountSlots,
} from "@yuki/client-contracts";
import { fileSize } from "@yuki/client-contracts/composer-draft";
import { openUrl, View, type JSX } from "nsh";

import {
  layerSlotPercent,
  layerSlotSeverity,
} from "../../components/workspace-text";

import { uiText } from "../../i18n";
import {
  CopyButton,
  Meter,
  Button,
  Label,
  row,
  control,
  space,
  weight,
} from "../../ui";

/** Shared compact LayerFS mount-slot header and progress bar for Settings → Workspaces and Beta. */
export function LayerSlotsMeter(props: {
  title: string;
  ratio: string;
  used: number;
  max: number;
  progressLabel?: string;
  normalTone?: "ink" | "mutedInk";
}): JSX.Element {
  const severity = (): "full" | "normal" | "warning" =>
    layerSlotSeverity(props.used, props.max);
  const percent = (): number => layerSlotPercent(props.used, props.max);
  const tones = { full: "red", warning: "warning", normal: "blue" } as const;
  return (
    <>
      <View
        style={{
          ...row,
          gap: space[8],
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
        }}
      >
        <Label variant="small" weight={weight.medium}>
          {props.title}
        </Label>
        <Label
          variant="small"
          mono
          tone={
            severity() === "full"
              ? "red"
              : severity() === "warning"
                ? "warningInk"
                : (props.normalTone ?? "ink")
          }
        >
          {props.ratio}
        </Label>
      </View>
      <View
        role="progressbar"
        accessibilityLabel={props.progressLabel ?? props.ratio}
        accessibilityValue={{
          min: 0,
          max: 100,
          now: percent(),
        }}
      >
        <Meter value={percent()} max={100} linear tone={tones[severity()]} />
      </View>
    </>
  );
}

type Checks = NonNullable<LayerGuide["checks"]>;

// Only these literal commands may go to the clipboard, even for an SSH host.
export function command(checks: Checks): string | undefined {
  if (checks.helper !== "missing") {
    return undefined;
  }
  if (checks.manager === "dnf") {
    return "sudo dnf install fuse3";
  }
  if (checks.manager === "apt") {
    return "sudo apt install fuse3";
  }
  return undefined;
}

export function nextStep(
  status: LayerStatus,
  checks?: Checks,
): string | undefined {
  if (status === "unsupported") {
    if (checks?.block === "user") {
      return uiText("layerUser");
    }
    if (checks?.block === "disk") {
      return uiText("layerDisk");
    }
    if (checks?.block === "platform") {
      return uiText("layerPlatform");
    }
  }
  if (status === "needsFuse" && checks) {
    if (checks.helper === "missing") {
      return uiText(
        (command(checks) ?? "") !== "" ? "layerRunCommand" : "layerAdminFuse",
      );
    }
    if (checks.helper === "permissions") {
      return uiText("layerHelperAccess");
    }
    if (checks.device === false) {
      return uiText("layerDeviceAccess");
    }
  }
  return undefined;
}

function Check(props: {
  name: string;
  value: string;
  issue?: boolean;
}): JSX.Element {
  return (
    <View style={{ ...row, gap: space[8], alignItems: "center" }}>
      <Label variant="small" tone="mutedInk" style={{ flex: 1 }}>
        {props.name}
      </Label>
      <Label
        variant="small"
        tone={props.issue === true ? "warningInk" : "ink"}
        style={{ flexShrink: 1 }}
      >
        {props.value}
      </Label>
    </View>
  );
}

const validSize = (bytes: number): boolean =>
  Number.isSafeInteger(bytes) && bytes >= 0;

export function LayerChecklist(props: { checks: Checks }): JSX.Element {
  const data = (): LayerChecks & {
    installed: boolean;
    storage?: LayerStorage;
    slots?: LayerMountSlots;
  } => props.checks;
  const slots = (): LayerMountSlots | undefined => {
    const value = data().slots;
    return value &&
      Number.isSafeInteger(value.mountedCount) &&
      value.mountedCount >= 0 &&
      Number.isSafeInteger(value.maxWorkspaces) &&
      value.maxWorkspaces >= 1
      ? value
      : undefined;
  };
  const storage = (): LayerStorage | undefined => {
    const usage = data().storage;
    return usage && validSize(usage.sharedBytes) ? usage : undefined;
  };
  const overlays = (): LayerStorage["overlays"] => {
    const value = storage()?.overlays;
    return value && validSize(value.bytes) && validSize(value.count)
      ? value
      : undefined;
  };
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
          value={uiText(
            data().device === true ? "layerReady" : "layerUnavailable",
          )}
          issue={data().device !== true}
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
      <If when={slots()}>
        {(value) => (
          <Check
            name={uiText("layerMountSlots")}
            value={uiText("layerMountSlotsValue", {
              used: value().mountedCount,
              max: value().maxWorkspaces,
            })}
            issue={
              layerSlotSeverity(value().mountedCount, value().maxWorkspaces) !==
              "normal"
            }
          />
        )}
      </If>
      <If when={storage()}>
        {(usage) => (
          <>
            <Check
              name={uiText("layerSharedStorage")}
              value={fileSize(usage().sharedBytes)}
            />
            <If when={overlays()}>
              {(layers) => (
                <>
                  <Check
                    name={uiText("layerWritableStorage", {
                      count: layers().count,
                    })}
                    value={fileSize(layers().bytes)}
                  />
                  <Check
                    name={uiText("layerDatabaseTotal")}
                    value={fileSize(usage().sharedBytes + layers().bytes)}
                  />
                </>
              )}
            </If>
            <Label variant="small" tone="muted">
              {uiText("layerStorageNote")}
            </Label>
          </>
        )}
      </If>
    </View>
  );
}

export function LayerHelp(props: {
  checks: Checks | undefined;
  status: LayerStatus | undefined;
}): JSX.Element {
  const install = (): string | undefined =>
    props.status === "needsFuse" && props.checks
      ? command(props.checks)
      : undefined;
  const docs = (): boolean =>
    [
      "noPackage",
      "verifyFailed",
      "downloadFailed",
      "checksumFailed",
      "unsupported",
      "failed",
      "locked",
    ].includes(props.status ?? "") ||
    (props.status === "needsFuse" && (install() ?? "") === "");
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

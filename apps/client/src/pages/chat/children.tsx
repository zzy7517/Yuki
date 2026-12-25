import type { NativeChildView } from "@yuki/client-contracts";
import { View } from "nsh";
import {
  colors,
  focusRing,
  Icon,
  Label,
  row,
  Selectable,
} from "../../components";
import { canHover, touchScreen } from "../../components/menu";
import {
  LinearStatusIcon,
  type LinearStatusKind,
} from "../../components/status-dot";
import {
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { CopyButton } from "../../ui/copy-button";
import { Disclosure } from "../../ui/disclosure";

const STATUS_KEYS = {
  running: "centerSubagentStatusRunning",
  pending: "centerSubagentStatusPending",
  paused: "centerSubagentStatusPaused",
  completed: "centerSubagentStatusCompleted",
  failed: "centerSubagentStatusFailed",
  stopped: "centerSubagentStatusStopped",
} as const;

export function effectiveNativeChildStatus(
  child: Pick<NativeChildView, "status" | "noTerminalEvent">,
  parentRunning?: boolean,
  fallbackTerminal: "completed" | "stopped" = "completed",
): NativeChildView["status"] {
  if (
    child.status === "running" &&
    child.noTerminalEvent === true &&
    parentRunning === false
  ) {
    return fallbackTerminal;
  }
  return child.status;
}

export function nativeChildStatusLabel(
  status: NativeChildView["status"],
): string {
  return uiText(STATUS_KEYS[status]);
}

export function nativeChildStatusKind(
  status: NativeChildView["status"],
): LinearStatusKind {
  switch (status) {
    case "running":
      return "running";
    case "completed":
      return "done";
    case "failed":
      return "failed";
    case "stopped":
      return "stopped";
    case "paused":
      return "paused";
    case "pending":
      return "queued";
  }
}

export function nativeChildStatusTone(
  status: NativeChildView["status"],
): "blue" | "green" | "red" | "muted" {
  if (status === "failed") return "red";
  if (status === "running") return "blue";
  if (status === "completed") return "green";
  return "muted";
}

function childMeta(child: NativeChildView) {
  return [
    nativeChildStatusLabel(child.status),
    child.background ? uiText("centerSubagentBackground") : "",
    child.model,
    (child.rounds ?? 1) > 1
      ? uiText("centerSubagentRounds", { count: child.rounds ?? 1 })
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

function indentForDepth(depth: number | undefined): number {
  const level = Math.min(Math.max(0, depth ?? 0), 4);
  if (level === 0) return 0;
  if (level === 1) return space[16];
  if (level === 2) return space[32];
  if (level === 3) return space[48];
  return space[64];
}

/** Displays native subagents with nesting preserved; opens read-only detail tabs when host supports it. */
export function AgentTree(props: {
  nodes: NativeChildView[];
  onOpen?: ((child: NativeChildView) => void) | undefined;
}) {
  const host = useHost();
  const c = colors();
  const canOpen = () =>
    Boolean(props.onOpen) && host.can("sessions.nativeChildDetail");

  return (
    <Each of={props.nodes} key={(node) => node.id}>
      {(node, index) => {
        const failed = () => node().status === "failed";
        const last = () => index() === props.nodes.length - 1;
        return (
          <View
            style={{
              ...row,
              alignItems: "stretch",
              gap: space[8],
              paddingLeft: indentForDepth(node().depth),
            }}
          >
            <View
              accessibilityElementsHidden
              style={{
                alignItems: "center",
                paddingTop: space[4],
                gap: space[4],
              }}
            >
              <LinearStatusIcon
                kind={nativeChildStatusKind(node().status)}
                color={c()[nativeChildStatusTone(node().status)]}
                size={icon.sm}
              />
              <If when={!last()}>
                <View
                  style={{
                    width: border.hair,
                    flex: 1,
                    backgroundColor: c().border,
                  }}
                />
              </If>
            </View>
            <View
              style={{
                flex: 1,
                minWidth: 0,
                gap: space[2],
                paddingBottom: last() ? 0 : space[12],
              }}
            >
              <If
                when={canOpen()}
                else={
                  <View
                    style={{ ...row, flexWrap: "wrap", columnGap: space[8] }}
                  >
                    <Label variant="small" weight={weight.medium}>
                      {node().name}
                    </Label>
                    <Label variant="caption" tone={failed() ? "red" : "muted"}>
                      {childMeta(node())}
                    </Label>
                  </View>
                }
              >
                <View
                  testID={`native-child-open-${node().id}`}
                  role="button"
                  accessibilityLabel={uiText("centerSubagentOpen", {
                    name: node().name,
                  })}
                  onPress={() => props.onOpen?.(node())}
                  hoverStyle={
                    canHover ? { backgroundColor: c().selectedSoft } : undefined
                  }
                  focusVisibleStyle={focusRing(c(), "inset")}
                  style={{
                    ...row,
                    alignItems: "center",
                    gap: space[8],
                    minHeight: touchScreen ? control.touch : control.sm,
                    paddingHorizontal: space[4],
                    borderRadius: radius.md,
                    cursor: "pointer",
                  }}
                >
                  <View
                    style={{
                      ...row,
                      flex: 1,
                      minWidth: 0,
                      flexWrap: "wrap",
                      columnGap: space[8],
                      alignItems: "center",
                    }}
                  >
                    <Label variant="small" weight={weight.medium} lines={1}>
                      {node().name}
                    </Label>
                    <Label
                      variant="caption"
                      tone={failed() ? "red" : "muted"}
                      lines={1}
                    >
                      {childMeta(node())}
                    </Label>
                  </View>
                  <View style={{ ...row, alignItems: "center", gap: space[2] }}>
                    <Label variant="caption" tone="muted">
                      {uiText("centerSubagentOpenHint")}
                    </Label>
                    <Icon name="right" size={icon.sm} tone="muted" />
                  </View>
                </View>
              </If>
              <If when={node().summary}>
                {(summary) => (
                  <Selectable>
                    <Label variant="small" tone="muted">
                      {summary()}
                    </Label>
                  </Selectable>
                )}
              </If>
              <If when={!canOpen() ? node().output : undefined}>
                {(output) => (
                  <Disclosure.Root
                    defaultOpen={props.nodes.length === 1 || failed()}
                  >
                    <View style={{ ...row, gap: space[8] }}>
                      <Disclosure.Trigger
                        label={uiText("runOutput")}
                        accessibilityLabel={
                          node().name + " · " + uiText("runOutput")
                        }
                        style={{
                          flex: 1,
                          minHeight: touchScreen ? control.touch : control.sm,
                        }}
                      />
                      <CopyButton
                        value={output}
                        label={uiText("copyBlock", { name: node().name })}
                        iconOnly
                        size={control.sm}
                        tone="ghost"
                        labelTone="muted"
                      />
                    </View>
                    <Disclosure.Content>
                      <Selectable>
                        <Label variant="small">{output()}</Label>
                      </Selectable>
                    </Disclosure.Content>
                  </Disclosure.Root>
                )}
              </If>
            </View>
          </View>
        );
      }}
    </Each>
  );
}

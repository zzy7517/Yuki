import {
  Badge,
  Button,
  Modal,
  dialogWidth,
  SmoothScroll,
  Icon,
  Label,
  colors,
  row,
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../ui";
import type {
  CodeReviewReport,
  PluginActionContext,
  PluginActionResult,
  PluginActionSlotId,
  PluginActionView,
} from "@yuki/client-contracts";
import { type JSX, signal, View } from "nsh";
import { uiText } from "../i18n";
import { follow, useHost } from "../services/host";
import {
  activePluginReport,
  invokePluginAction,
  isCodeReviewReport,
  pluginActionsOf,
} from "./triggers";

import { iconPaths, type IconName } from "../ui/icons";

function isIcon(name: string): name is IconName {
  return Object.hasOwn(iconPaths, name);
}

export function pluginActionIcon(name: string | undefined): IconName {
  return name !== undefined && isIcon(name) ? name : "plugins";
}

export function pluginActionLabel(action: PluginActionView): string {
  switch (action.labelKey) {
    case "pluginActionCodeReview":
      return uiText("pluginActionCodeReview");
    default:
      return action.label;
  }
}

/**
 * Declarative slot that renders triggers for enabled host plugins whose actions target `slot`.
 * Strictly gated by `hello.ops` (`plugins.invokeAction`); renders nothing on old hosts or when
 * no matching plugin is enabled.
 */
export function PluginActionSlot(props: {
  slot: PluginActionSlotId;
  context: () => PluginActionContext;
  /** Render compact pills on narrow/phone layouts. */
  compact?: boolean;
  tone?: "plain" | "ghost";
  /** Optional allowlist of action IDs to show in this slot instance. */
  onlyActionIds?: readonly string[];
  excludeActionId?: string | undefined;
  /** A containing view can handle an action inline instead of opening a report. */
  handleAction?: (action: PluginActionView) => boolean;
  /** Optional slot-specific label override for rendered actions. */
  labelFor?: (action: PluginActionView) => string | undefined;
  /** Custom handler; when omitted, opens the shared read-only `PluginReportModal`. */
  onResult?: (result: PluginActionResult, action: PluginActionView) => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  follow(() => (host.can("plugins.invokeAction") ? "plugins" : undefined));
  const runningId = signal<string | null>(null);

  const actions = (): PluginActionView[] =>
    pluginActionsOf(host).filter(
      (action) =>
        action.slots.includes(props.slot) &&
        action.id !== props.excludeActionId &&
        (props.onlyActionIds === undefined ||
          props.onlyActionIds.includes(action.id)),
    );

  async function trigger(action: PluginActionView): Promise<void> {
    if (runningId() !== null || props.handleAction?.(action) === true) {
      return;
    }
    runningId.set(action.id);
    try {
      const result = await invokePluginAction(
        host,
        action.id,
        props.context(),
        {
          openReport: props.onResult === undefined,
        },
      );
      if (result && props.onResult) {
        props.onResult(result, action);
      }
    } finally {
      runningId.set(null);
    }
  }

  return (
    <If when={actions().length > 0}>
      <View
        testID={`plugin-slot-${props.slot}`}
        style={{
          ...row,
          alignItems: "center",
          gap: space[4],
          flexWrap: "wrap",
          flexShrink: 0,
        }}
      >
        <Each of={actions()} key={(item) => item.id}>
          {(item) => {
            const busy = (): boolean => runningId() === item().id;
            const pill = (): boolean =>
              props.compact === true && item().compact === true;
            const label = (): string =>
              props.labelFor?.(item()) ?? pluginActionLabel(item());
            return (
              <View
                testID={`plugin-action-${item().id}`}
                style={
                  pill()
                    ? {
                        borderRadius: radius.pill,
                        borderWidth: border.hair,
                        borderColor: c().border,
                        backgroundColor: c().surface,
                        overflow: "hidden",
                      }
                    : undefined
                }
              >
                <Button
                  label={label()}
                  tooltip={item().description ?? label()}
                  icon={pluginActionIcon(item().icon)}
                  tone={props.tone ?? (pill() ? "ghost" : "plain")}
                  size={props.compact === true ? control.sm : control.md}
                  iconSize={icon.sm}
                  labelVariant="caption"
                  busy={busy()}
                  disabled={runningId() !== null && !busy()}
                  onPress={() => void trigger(item())}
                />
              </View>
            );
          }}
        </Each>
      </View>
    </If>
  );
}

function CodeReviewReportBody(props: {
  report: CodeReviewReport;
}): JSX.Element {
  const c = colors();
  return (
    <View testID="plugin-review-report" style={{ gap: space[12] }}>
      <Label variant="small" tone="mutedInk">
        {props.report.summary}
      </Label>
      <Label variant="caption" tone="muted" mono>
        {`${props.report.reviewerLabel}${props.report.reviewerModel !== null && props.report.reviewerModel !== "" ? ` · ${props.report.reviewerModel}` : ""} · ${props.report.baseRef}..${props.report.headSha.slice(0, 12)}`}
      </Label>
      <If when={props.report.findings.length > 0}>
        <View style={{ gap: space[8] }}>
          <Each of={props.report.findings} key={(item) => item.id}>
            {(item) => (
              <View
                style={{
                  borderWidth: border.hair,
                  borderColor: c().border,
                  borderRadius: radius.md,
                  backgroundColor: c().surface,
                  padding: space[12],
                  gap: space[4],
                }}
              >
                <View style={{ ...row, alignItems: "center", gap: space[8] }}>
                  <Badge
                    label={uiText(
                      item().severity === "high"
                        ? "reviewFindingHigh"
                        : item().severity === "medium"
                          ? "reviewFindingMedium"
                          : item().severity === "low"
                            ? "reviewFindingLow"
                            : "reviewFindingInfo",
                    )}
                    tone={
                      item().severity === "high"
                        ? "red"
                        : item().severity === "medium"
                          ? "warning"
                          : "blue"
                    }
                  />
                  <Label
                    variant="small"
                    weight={weight.medium}
                    style={{ flex: 1, minWidth: 0 }}
                  >
                    {item().title}
                  </Label>
                </View>
                <Label variant="caption" mono tone="muted">
                  {`${item().filePath}:${String(item().lineStart)}`}
                </Label>
                <Label variant="small" tone="mutedInk">
                  {item().body}
                </Label>
                <If when={item().suggestion}>
                  {(suggestion) => (
                    <Label variant="caption" tone="muted">
                      {suggestion()}
                    </Label>
                  )}
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

const reportModalMaxHeight = 560;

function closePluginReport(): void {
  activePluginReport.set(null);
}

/** Shared read-only modal presenting structured results from plugin actions and slash commands. */
export function PluginReportModal(props: { phone: boolean }): JSX.Element {
  return (
    <If when={activePluginReport()}>
      {(active) => (
        <Modal
          title={active().title}
          width={dialogWidth.lg}
          phone={props.phone}
          sheet={props.phone}
          onClose={closePluginReport}
        >
          <View
            testID="plugin-report-modal"
            style={{
              padding: space[16],
              gap: space[12],
              maxHeight: reportModalMaxHeight,
            }}
          >
            <View style={{ ...row, alignItems: "center", gap: space[4] }}>
              <Icon name="info" size={icon.sm} tone="muted" />
              <Label variant="caption" tone="muted">
                {uiText("pluginReportReadOnlyNotice")}
              </Label>
            </View>
            <SmoothScroll style={{ flexShrink: 1 }} scrollbar={false}>
              <View style={{ gap: space[8] }}>
                <If when={isCodeReviewReport(active().result.data)}>
                  <CodeReviewReportBody
                    report={active().result.data as CodeReviewReport}
                  />
                </If>
                <If
                  when={
                    !isCodeReviewReport(active().result.data) &&
                    active().summary !== undefined &&
                    active().summary !== ""
                  }
                >
                  <Label variant="small" tone="mutedInk">
                    {active().summary ?? ""}
                  </Label>
                </If>
              </View>
            </SmoothScroll>
            <View style={{ ...row, justifyContent: "flex-end" }}>
              <Button
                label={uiText("close")}
                tone="plain"
                size={control.md}
                onPress={closePluginReport}
              />
            </View>
          </View>
        </Modal>
      )}
    </If>
  );
}

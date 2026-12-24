import type {
  CodeReviewReport,
  DiffExplainReport,
  PluginActionContext,
  PluginActionResult,
  PluginActionSlotId,
  PluginActionView,
  TriageCandidateKind,
  TriageReport,
} from "@yuki/client-contracts";
import { signal, View } from "nsh";
import { uiText } from "../i18n";
import { follow, useHost } from "../services/host";
import {
  activePluginReport,
  invokePluginAction,
  isCodeReviewReport,
  isDiffExplainReport,
  isLocalExplainResult,
  isTriageReport,
  pluginActionsOf,
} from "./triggers";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Modal, dialogWidth } from "../ui/dialog";
import { iconPaths, type IconName } from "../components/icons";
import { SmoothScroll } from "../components/smooth-scroll";
import { Icon, Label } from "../components/text";
import { colors, row } from "../components/theme";
import {
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../components/tokens";

function safeIcon(name: string | undefined): IconName {
  if (name && Object.hasOwn(iconPaths, name)) return name as IconName;
  return "plugins";
}

export function pluginActionLabel(action: PluginActionView): string {
  switch (action.labelKey) {
    case "pluginActionCodeReview":
      return uiText("pluginActionCodeReview");
    case "pluginActionDiffExplain":
      return uiText("pluginActionDiffExplain");
    case "pluginActionTriage":
      return uiText("pluginActionTriage");
    case "pluginActionExplainSelection":
      return uiText("pluginActionExplainSelection");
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
  /** Optional slot-specific label override for rendered actions. */
  labelFor?: (action: PluginActionView) => string | undefined;
  /** Custom handler; when omitted, opens the shared read-only `PluginReportModal`. */
  onResult?: (result: PluginActionResult, action: PluginActionView) => void;
}) {
  const host = useHost();
  const c = colors();
  follow(() => (host.can("plugins.invokeAction") ? "plugins" : undefined));
  const runningId = signal<string | null>(null);

  const actions = () =>
    pluginActionsOf(host).filter(
      (action) =>
        action.slots.includes(props.slot) &&
        (props.onlyActionIds === undefined ||
          props.onlyActionIds.includes(action.id)),
    );

  async function trigger(action: PluginActionView) {
    if (runningId() !== null) return;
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
            const busy = () => runningId() === item().id;
            const pill = () => Boolean(props.compact && item().compact);
            const label = () =>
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
                  icon={safeIcon(item().icon)}
                  tone={props.tone ?? (pill() ? "ghost" : "plain")}
                  size={props.compact ? control.sm : control.md}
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

function triageBadgeTone(
  kind: TriageCandidateKind,
): "warning" | "blue" | "red" {
  switch (kind) {
    case "duplicate":
      return "blue";
    case "superseded":
      return "warning";
    case "drifted":
      return "red";
  }
}

function triageBadgeLabel(kind: TriageCandidateKind): string {
  switch (kind) {
    case "duplicate":
      return uiText("pluginTriageDuplicate");
    case "superseded":
      return uiText("pluginTriageSuperseded");
    case "drifted":
      return uiText("pluginTriageDrifted");
  }
}

function TriageReportBody(props: {
  report: TriageReport;
  onOpenTask?: (taskId: string) => void;
}) {
  const c = colors();
  return (
    <View testID="plugin-triage-report" style={{ gap: space[12] }}>
      <Label variant="small" tone="muted">
        {props.report.summary}
      </Label>
      <If
        when={props.report.candidates.length > 0}
        else={
          <Label variant="small" tone="muted">
            {uiText("pluginReportNoCandidates")}
          </Label>
        }
      >
        <View style={{ gap: space[8] }}>
          <Each of={props.report.candidates} key={(item) => item.id}>
            {(item) => (
              <View
                testID={`triage-candidate-${item().id}`}
                style={{
                  borderWidth: border.hair,
                  borderColor: c().border,
                  borderRadius: radius.md,
                  backgroundColor: c().surface,
                  padding: space[12],
                  gap: space[4],
                }}
              >
                <View
                  style={{
                    ...row,
                    alignItems: "center",
                    gap: space[8],
                    flexWrap: "wrap",
                  }}
                >
                  <Badge
                    label={triageBadgeLabel(item().kind)}
                    tone={triageBadgeTone(item().kind)}
                  />
                  <Label
                    variant="small"
                    weight={weight.medium}
                    lines={1}
                    style={{ flex: 1, minWidth: 0 }}
                  >
                    {`#${String(item().taskNumber)} ${item().taskTitle}`}
                  </Label>
                  <If when={props.onOpenTask !== undefined}>
                    <Button
                      label={uiText("pluginReportOpenTask", {
                        number: item().taskNumber,
                      })}
                      tone="plain"
                      size={control.sm}
                      onPress={() => {
                        activePluginReport.set(null);
                        props.onOpenTask?.(item().taskId);
                      }}
                    />
                  </If>
                </View>
                <Label variant="small" tone="mutedInk">
                  {item().reason}
                </Label>
                <Label variant="caption" tone="muted">
                  {item().suggestion}
                </Label>
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

function CodeReviewReportBody(props: { report: CodeReviewReport }) {
  const c = colors();
  return (
    <View testID="plugin-review-report" style={{ gap: space[12] }}>
      <Label variant="small" tone="mutedInk">
        {props.report.summary}
      </Label>
      <Label variant="caption" tone="muted" mono>
        {`${props.report.reviewerLabel}${props.report.reviewerModel ? ` · ${props.report.reviewerModel}` : ""} · ${props.report.baseRef}..${props.report.headSha.slice(0, 12)}`}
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

function DiffExplainReportBody(props: { report: DiffExplainReport }) {
  const c = colors();
  return (
    <View testID="plugin-explain-report" style={{ gap: space[12] }}>
      <Label variant="small" tone="mutedInk">
        {props.report.overview}
      </Label>
      <View style={{ gap: space[8] }}>
        <Each of={props.report.layers} key={(item) => item.id}>
          {(layer) => (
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
              <Label variant="small" weight={weight.strong}>
                {layer().title}
              </Label>
              <Label variant="caption" tone="muted">
                {layer().summary}
              </Label>
              <Each of={layer().files} key={(f) => f.path}>
                {(file) => (
                  <Label variant="caption" mono tone="mutedInk">
                    {`${file().path} · ${file().role}`}
                  </Label>
                )}
              </Each>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}

const reportModalMaxHeight = 560;

/** Shared read-only modal presenting structured results from plugin actions and slash commands. */
export function PluginReportModal(props: {
  phone: boolean;
  onOpenTask?: (taskId: string) => void;
}) {
  const c = colors();
  const report = () => activePluginReport();
  const close = () => activePluginReport.set(null);
  return (
    <If when={report()}>
      {(active) => (
        <Modal
          title={active().title}
          width={dialogWidth.lg}
          phone={props.phone}
          sheet={props.phone}
          onClose={close}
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
                <If when={isTriageReport(active().result.data)}>
                  <TriageReportBody
                    report={active().result.data as TriageReport}
                    onOpenTask={props.onOpenTask}
                  />
                </If>
                <If when={isCodeReviewReport(active().result.data)}>
                  <CodeReviewReportBody
                    report={active().result.data as CodeReviewReport}
                  />
                </If>
                <If when={isDiffExplainReport(active().result.data)}>
                  <DiffExplainReportBody
                    report={active().result.data as DiffExplainReport}
                  />
                </If>
                <If when={isLocalExplainResult(active().result.data)}>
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
                    <Label variant="small" tone="mutedInk">
                      {
                        (active().result.data as { explanation: string })
                          .explanation
                      }
                    </Label>
                  </View>
                </If>
                <If
                  when={
                    !isTriageReport(active().result.data) &&
                    !isCodeReviewReport(active().result.data) &&
                    !isDiffExplainReport(active().result.data) &&
                    !isLocalExplainResult(active().result.data) &&
                    Boolean(active().summary)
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
                onPress={close}
              />
            </View>
          </View>
        </Modal>
      )}
    </If>
  );
}

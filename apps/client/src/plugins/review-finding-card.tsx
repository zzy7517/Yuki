import {
  Button,
  colors,
  Label,
  row,
  border,
  control,
  icon,
  radius,
  space,
  weight,
  Badge,
  CheckControl,
} from "../ui";
import type { CodeReviewFinding } from "@yuki/client-contracts";
import { View, type JSX } from "nsh";

import { uiText } from "../i18n";

function severityTone(
  severity: CodeReviewFinding["severity"],
): "red" | "warning" | "blue" | "neutral" {
  switch (severity) {
    case "high":
      return "red";
    case "medium":
      return "warning";
    case "low":
      return "blue";
    case "info":
      return "neutral";
  }
}

function severityLabel(severity: CodeReviewFinding["severity"]): string {
  switch (severity) {
    case "high":
      return uiText("reviewFindingHigh");
    case "medium":
      return uiText("reviewFindingMedium");
    case "low":
      return uiText("reviewFindingLow");
    case "info":
      return uiText("reviewFindingInfo");
  }
}

/**
 * Inline read-only review suggestion card rendered inside `WorkspaceDiff`.
 * Supports checking for batch Worker fix delivery and dismissing without mutating code.
 */
export function ReviewFindingCard(props: {
  finding: CodeReviewFinding;
  fileLevel?: boolean;
  selected: boolean;
  onToggle?: (() => void) | undefined;
  onDismiss?: (() => void) | undefined;
}): JSX.Element {
  const c = colors();
  const isApplied = (): boolean => props.finding.status === "applied";
  return (
    <View
      testID={`review-finding-card-${props.finding.id}`}
      style={{
        marginHorizontal: space[8],
        marginVertical: space[4],
        padding: space[8],
        gap: space[4],
        borderRadius: radius.md,
        borderWidth: border.hair,
        borderColor: props.selected ? c().ink : c().border,
        backgroundColor: c().surface,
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
        <If when={isApplied()}>
          <Badge label={uiText("reviewFindingApplied")} tone="green" />
        </If>
        <If when={!isApplied() && props.onToggle}>
          <CheckControl
            label={uiText("reviewFindingSelect")}
            checked={props.selected}
            size={icon.md}
            onChange={() => {
              props.onToggle?.();
            }}
          />
        </If>
        <Badge
          label={severityLabel(props.finding.severity)}
          tone={severityTone(props.finding.severity)}
        />
        <Label
          variant="small"
          weight={weight.medium}
          style={{ flex: 1, minWidth: 0 }}
        >
          {props.finding.title}
        </Label>
        <If when={props.fileLevel !== true}>
          <Label variant="caption" mono tone="muted" style={{ flexShrink: 0 }}>
            {props.finding.lineEnd > props.finding.lineStart
              ? `L${String(props.finding.lineStart)}-L${String(props.finding.lineEnd)}`
              : `L${String(props.finding.lineStart)}`}
          </Label>
        </If>
        <If when={!isApplied() && props.onDismiss}>
          <Button
            label={uiText("reviewFindingDismiss")}
            tone="ghost"
            size={control.sm}
            onPress={() => props.onDismiss?.()}
          />
        </If>
      </View>
      <Label variant="small" tone="mutedInk">
        {props.finding.body}
      </Label>
      <If when={props.finding.suggestion}>
        {(suggestion) => (
          <Label variant="caption" tone="muted">
            {suggestion()}
          </Label>
        )}
      </If>
      <If when={props.finding.ruleRef}>
        {(ruleRef) => (
          <Label variant="caption" mono tone="faint">
            {ruleRef()}
          </Label>
        )}
      </If>
    </View>
  );
}

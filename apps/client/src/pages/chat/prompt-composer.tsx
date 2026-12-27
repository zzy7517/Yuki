import type { EditorHandle } from "../../components/editor/plugin";
import { colors, Label, row, hint, space } from "../../ui";
import { type GenerationRate, MAX_ATTACHMENTS } from "@yuki/client-contracts";

import { signal, View, type JSX } from "nsh";

import { RollingNumber } from "../../ui/rolling-number";

import { uiText } from "../../i18n";
import { followSession, useHost } from "../../services/host";
import {
  ComposerSessionPills,
  ComposerUsageCard,
} from "./composer-session-details";
import type { SessionPillKind, SessionDetails } from "./session-details";
import { QuickSubtask, type SubtaskTarget } from "./quick-subtask";

/** Individual files keep their retry and remove controls in the editor. */
export function AttachmentSummary(props: {
  state: { files: number; uploading: number; failed: number };
}): JSX.Element {
  return (
    <If when={props.state.files > 0}>
      <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
        <Label variant="caption" tone="muted">
          {uiText("composerFiles", {
            count: props.state.files,
            limit: MAX_ATTACHMENTS,
          })}
        </Label>
        <If when={props.state.uploading > 0}>
          <Label variant="caption" tone="mutedInk">
            {uiText("composerUploading", { count: props.state.uploading })}
          </Label>
        </If>
        <If when={props.state.failed > 0}>
          <View role="alert" style={{ flexShrink: 1 }}>
            <Label variant="caption" tone="red">
              {uiText("composerFailed", { count: props.state.failed })}
            </Label>
          </View>
        </If>
      </View>
    </If>
  );
}

/** Secondary telemetry and controls for the current session. */
export function ComposerStatusBar(props: {
  subtask?: SubtaskTarget | undefined;
  details: SessionDetails;
  editor?: EditorHandle;
  rateSessionId?: string | undefined;
  narrow: boolean;
  expandedDetail: SessionPillKind | null;
  onToggleDetail: (kind: SessionPillKind) => void;
}): JSX.Element {
  const details = props.details;
  const host = useHost();
  const c = colors();
  const actionWidth = signal(0);
  // Avoid issuing a second `sessions.resync` when rate and context share the same session.
  followSession(() =>
    props.rateSessionId !== undefined &&
    props.rateSessionId !== "" &&
    props.rateSessionId !== details.session()
      ? props.rateSessionId
      : undefined,
  );
  const validRate = (): GenerationRate | undefined => {
    const id = props.rateSessionId;
    if (id === undefined || id === "") {
      return undefined;
    }
    const current = host.section<GenerationRate | null>(
      `sessions.${id}`,
      "rate",
    );
    if (
      !current ||
      !Number.isFinite(current.tokensPerSec) ||
      current.tokensPerSec <= 0
    ) {
      return undefined;
    }
    return current;
  };

  const visible = (): boolean | GenerationRate =>
    props.subtask !== undefined ||
    validRate() ||
    details.available("usage") ||
    details.available("steps") ||
    details.available("subagents") ||
    details.available("goal");
  const [rateBefore, rateAfter] = uiText("memberRate", {
    rate: "\u0000",
  }).split("\u0000");

  return (
    <If when={visible()}>
      <View
        testID="composer-status-bar"
        accessibilityLabel={uiText("composerStatusBarLabel")}
        style={{
          ...row,
          paddingTop: space[2],
          paddingHorizontal: space[8],
          minWidth: 0,
        }}
      >
        <View
          style={{
            ...row,
            flex: 1,
            minWidth: 0,
            flexWrap: "wrap",
            justifyContent: "center",
            gap: space[4],
            marginLeft: props.subtask && !props.narrow ? actionWidth() : 0,
          }}
        >
          <If when={validRate()}>
            {(current) => {
              const estimate = (): boolean => current().basis === "estimate";
              const value = (): number =>
                Math.max(1, Math.round(current().tokensPerSec));
              return (
                <View
                  testID="composer-metric-rate"
                  role="text"
                  accessible
                  accessibilityLabel={uiText(
                    estimate() ? "memberRateAbout" : "memberRate",
                    { rate: String(value()) },
                  )}
                  tooltip={hint(
                    uiText(
                      estimate() ? "memberRateEstimate" : "memberRateMeasured",
                    ),
                    c,
                  )}
                  style={{ ...row, gap: space[4], flexShrink: 0 }}
                >
                  <View
                    accessibilityElementsHidden
                    style={{ ...row, flexShrink: 0 }}
                  >
                    <If when={estimate()}>
                      <Label variant="caption" tone="muted" mono>
                        ≈
                      </Label>
                    </If>
                    <If when={rateBefore}>
                      <Label variant="caption" tone="muted" mono>
                        {rateBefore}
                      </Label>
                    </If>
                    <RollingNumber
                      value={value()}
                      variant="caption"
                      tone="muted"
                    />
                    <Label variant="caption" tone="muted" mono>
                      {rateAfter}
                    </Label>
                  </View>
                </View>
              );
            }}
          </If>
          <If when={details.available("usage")}>
            <ComposerUsageCard
              details={details}
              editor={props.editor}
              narrow={props.narrow}
            />
          </If>
          <ComposerSessionPills
            details={details}
            active={props.expandedDetail}
            narrow={props.narrow}
            onToggle={props.onToggleDetail}
          />
        </View>
        <If when={props.subtask}>
          {(target) => (
            <View
              onLayout={(event) => {
                actionWidth.set(event.bounds.size.width);
              }}
            >
              <QuickSubtask target={target()} />
            </View>
          )}
        </If>
      </View>
    </If>
  );
}

import {
  Button,
  colors,
  Label,
  row,
  border,
  control,
  space,
  weight,
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  ThinkingShimmer,
} from "../../ui";
import type { RunBlock } from "@yuki/client-contracts";
import { computed, View, type JSX } from "nsh";

import { uiText } from "../../i18n";

import { processRowHeight } from "./process-segments";
import { ProcessStep, ProcessWindow } from "./process-step";
import { processFailureCount, processSummary } from "./run/tool-line";

/** Reserving the process window keeps the answer still as steps arrive. */
const processWindowHeight = 176;

/**
 * Each process starts closed as a quiet semantic summary line. Expanded, its steps sit along a
 * hairline left rail instead of a boxed card. The latest live segment keeps Stop even when closed.
 */
export function ReasoningPanel(props: {
  steps: () => RunBlock[];
  open: () => boolean;
  onOpenChange: (open: boolean) => void;
  live: () => boolean;
  /** What the header says before the first step, on the process still at work. */
  status: () => string;
  stopBusy: () => boolean;
  stopDisabled: () => boolean;
  onStop?: () => void;
  /** A one-seat chat can deliver this queued input now. Absent on any other reply. */
  onSendNow?: () => void;
  sendNowBusy?: () => boolean;
}): JSX.Element {
  const c = colors();
  const failures = computed(() => processFailureCount(props.steps()));
  const title = computed(() =>
    processSummary(props.steps(), {
      live: props.live(),
      status: props.status(),
    }),
  );
  return (
    <Trace
      testID={props.live() ? "process-window" : "process-earlier"}
      style={{ alignSelf: "stretch" }}
    >
      <TraceCollapsible
        reveal={false}
        open={props.open()}
        onOpenChange={props.onOpenChange}
      >
        <View
          style={{
            ...row,
            alignItems: "stretch",
            height: processRowHeight,
            justifyContent: "space-between",
          }}
        >
          <TraceCollapsibleTrigger
            accessibilityLabel={uiText("thinkingProcess")}
            hoverStyle={{ backgroundColor: c().overlay }}
            style={{
              alignSelf: "stretch",
              paddingLeft: space[2],
              paddingRight: space[8],
              flex: 1,
              minWidth: 0,
            }}
          >
            <If
              when={props.live()}
              else={
                <Label
                  variant="small"
                  tone="mutedInk"
                  lines={1}
                  style={{ flexShrink: 1 }}
                >
                  {title()}
                </Label>
              }
            >
              <ThinkingShimmer
                variant="small"
                text={title()}
                active={props.live()}
                lines={1}
                style={{ flexShrink: 1 }}
              />
            </If>
            <If when={failures() > 0}>
              <Label variant="caption" tone="red" style={{ flexShrink: 0 }}>
                {uiText("processFailures", { count: failures() })}
              </Label>
            </If>
          </TraceCollapsibleTrigger>
          <If when={props.live() && props.onSendNow}>
            <Button
              label={uiText("sendNow")}
              tone="ghost"
              size={control.sm}
              labelVariant="caption"
              labelTone="mutedInk"
              hoverTone="ink"
              labelWeight={weight.medium}
              focusRingKind="inset"
              style={{
                alignSelf: "stretch",
                height: "auto",
                paddingHorizontal: space[8],
                borderWidth: 0,
              }}
              busy={props.sendNowBusy?.()}
              onPress={() => props.onSendNow?.()}
            />
          </If>
          <If when={props.live() && props.onStop}>
            <Button
              label={uiText("stop")}
              tone="ghost"
              size={control.sm}
              labelVariant="caption"
              labelTone="mutedInk"
              hoverTone="ink"
              labelWeight={weight.medium}
              focusRingKind="inset"
              style={{
                alignSelf: "stretch",
                height: "auto",
                paddingHorizontal: space[12],
                borderWidth: 0,
              }}
              disabled={props.stopDisabled()}
              busy={props.stopBusy()}
              onPress={() => props.onStop?.()}
            />
          </If>
        </View>
        <TraceCollapsibleContent
          style={{
            marginLeft: space[8],
            paddingLeft: space[12],
            paddingTop: space[4],
            borderLeftWidth: border.hair,
            borderColor: c().border,
          }}
        >
          <ProcessWindow height={processWindowHeight}>
            <View style={{ gap: space[2] }}>
              <Each of={props.steps()} key={(step) => step.id}>
                {(step) => <ProcessStep value={step()} />}
              </Each>
            </View>
          </ProcessWindow>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}

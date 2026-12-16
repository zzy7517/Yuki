import type { RunBlock } from "@eta/client-contracts";
import { computed, View } from "nsh";
import { Button, colors, Label, row } from "../../components";
import { control, space, weight } from "../../components/tokens";
import { corner, Skin } from "../../components/window-style";
import { uiText } from "../../i18n";
import { Disclosure } from "../../ui/disclosure";
import { ProcessStep, ProcessWindow } from "./process-step";

/** Reserving the process window keeps the answer still as steps arrive. */
const processWindowHeight = 176;

/**
 * One thinking process of a reply at work. The latest keeps Stop and reserves its window; one an
 * insert left behind starts closed, and opens to the steps it already took.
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
  onStop: () => void;
  /** A one-seat chat can deliver this queued input now. Absent on any other reply. */
  onSendNow?: () => void;
  sendNowBusy?: () => boolean;
}) {
  const c = colors();
  const skin = Skin();
  const count = () => props.steps().length;
  const failures = computed(
    () =>
      props
        .steps()
        .filter((step) => step.type === "tool" && step.status === "failed")
        .length,
  );
  const title = () =>
    count() === 1
      ? uiText("processOneStep")
      : count()
        ? uiText("processSteps", { length: count() })
        : props.status();
  return (
    <View
      testID={props.live() ? "process-window" : "process-earlier"}
      style={{
        borderWidth: 1,
        borderColor: c().border,
        borderRadius: corner(skin(), "lg"),
        backgroundColor: c().surface,
        overflow: "hidden",
      }}
    >
      <Disclosure.Root open={props.open} onOpenChange={props.onOpenChange}>
        <View
          style={{
            ...row,
            alignItems: "stretch",
            height: control.sm,
            paddingLeft: space[12],
            justifyContent: "space-between",
            borderBottomWidth: props.open() ? 1 : 0,
            borderColor: c().border,
          }}
        >
          <Disclosure.Trigger
            label={uiText("thinkingProcess")}
            style={{ paddingRight: space[8], flex: 1, minWidth: 0 }}
          >
            <Label
              variant="caption"
              tone="muted"
              lines={1}
              style={{ flexShrink: 1 }}
            >
              {title()}
            </Label>
            <If when={failures() > 0}>
              <Label variant="caption" tone="red">
                {uiText("processFailures", { count: failures() })}
              </Label>
            </If>
          </Disclosure.Trigger>
          <If when={props.live() && props.onSendNow}>
            <Button
              label={uiText("sendNow")}
              tone="ghost"
              size={control.sm}
              labelVariant="caption"
              labelWeight={weight.strong}
              focusRingKind="inset"
              style={{
                alignSelf: "stretch",
                height: "auto",
                paddingHorizontal: space[8],
                borderWidth: 0,
                borderLeftWidth: 1,
                borderColor: c().border,
              }}
              busy={props.sendNowBusy?.()}
              onPress={() => props.onSendNow?.()}
            />
          </If>
          <If when={props.live()}>
            <Button
              label={uiText("stop")}
              tone="ghost"
              size={control.sm}
              labelVariant="caption"
              labelWeight={weight.strong}
              focusRingKind="inset"
              style={{
                alignSelf: "stretch",
                height: "auto",
                paddingHorizontal: space[8],
                borderWidth: 0,
                borderLeftWidth: 1,
                borderColor: c().border,
              }}
              disabled={props.stopDisabled()}
              busy={props.stopBusy()}
              onPress={props.onStop}
            />
          </If>
        </View>
        <Disclosure.Content>
          <ProcessWindow height={processWindowHeight}>
            <Each of={props.steps()} key={(step) => step.id}>
              {(step) => <ProcessStep value={step()} />}
            </Each>
          </ProcessWindow>
        </Disclosure.Content>
      </Disclosure.Root>
    </View>
  );
}

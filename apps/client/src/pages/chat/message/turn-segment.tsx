import type { createTaskProcess } from "../task-process";
import type { RunBlock } from "@yuki/client-contracts";
import { type JSX, computed, effect, untracked, View } from "nsh";
import {
  colors,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  space,
  Label,
  border,
  grow,
  focusRing,
  row,
  control,
  Button,
} from "../../../ui";
import { processSummary, processFailureCount } from "../run/tool-line";
import { uiText } from "../../../i18n";
import { processRowHeight } from "../process-segments";
import { ProcessStep } from "../process-step";

export function TurnSegment(props: {
  detail: ReturnType<typeof createTaskProcess>;
  steps: () => RunBlock[];
  open: () => boolean;
  onOpenChange: (open: boolean) => void;
  onViewMore?: (() => void) | undefined;
}): JSX.Element {
  const c = colors();
  const summary = computed(() =>
    processSummary(props.steps(), { live: false }),
  );
  const failures = computed(() => processFailureCount(props.steps()));
  const isOpen = computed(() => props.open());
  effect(() => {
    // Load deferred process once when this segment opens (including when mounted already open
    // after a live-to-settled transition) without tracking detail.state, so a stale or failed
    // response settles to Retry instead of looping.
    if (isOpen()) {
      untracked(() => {
        if (props.detail.deferred()) {
          void props.detail.load();
        }
      });
    }
  });
  return (
    <TraceCollapsible
      reveal={false}
      open={isOpen()}
      onOpenChange={(open) => {
        props.onOpenChange(open);
        if (open) {
          void props.detail.load();
        }
      }}
    >
      <TraceCollapsibleTrigger
        accessibilityLabel={uiText("turnSteps")}
        hoverStyle={{ backgroundColor: c().overlay }}
        style={{
          alignSelf: "flex-start",
          minHeight: processRowHeight,
          paddingHorizontal: space[2],
        }}
      >
        <Label
          variant="small"
          tone="mutedInk"
          lines={1}
          style={{ flexShrink: 1 }}
        >
          {summary()}
        </Label>
        <If when={failures() > 0}>
          <Label variant="caption" tone="red" style={{ flexShrink: 0 }}>
            {uiText("processFailures", { count: failures() })}
          </Label>
        </If>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent
        style={{
          marginLeft: space[8],
          paddingLeft: space[12],
          marginTop: space[4],
          borderLeftWidth: border.hair,
          borderColor: c().border,
          gap: space[2],
          paddingVertical: space[2],
          ...grow,
        }}
      >
        <If
          when={props.detail.deferred()}
          else={
            <>
              <Each of={props.steps()} key={(step) => step.id}>
                {(step) => <ProcessStep value={step()} />}
              </Each>
              <If when={props.onViewMore}>
                {(viewMore) => (
                  <View
                    role="button"
                    accessibilityLabel={uiText("processViewMore")}
                    onPress={viewMore()}
                    hoverStyle={{ backgroundColor: c().selected }}
                    focusVisibleStyle={focusRing(c())}
                    style={{
                      ...row,
                      alignSelf: "flex-start",
                      minHeight: control.md,
                      paddingHorizontal: space[12],
                      cursor: "pointer",
                    }}
                  >
                    <Label variant="caption" tone="muted">
                      {uiText("processViewMore")}
                    </Label>
                  </View>
                )}
              </If>
            </>
          }
        >
          <If
            when={props.detail.loading()}
            else={
              <Button
                label={uiText("retry")}
                onPress={() => void props.detail.load()}
              />
            }
          >
            <Label variant="small" tone="muted">
              {uiText("stepLoading")}
            </Label>
          </If>
        </If>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

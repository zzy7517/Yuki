import type { RunBlock } from "@yuki/client-contracts";
import { type JSX, type ScrollRef, signal, View } from "nsh";

import { Markdown } from "../../components";

import { uiText } from "../../i18n";
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  Selectable,
  Caption,
  colors,
  Label,
  SmoothScroll,
  border,
  space,
} from "../../ui";
import { ToolCallCard } from "./run/tool-trace-step";

export function ProcessStep(props: { value: RunBlock }): JSX.Element {
  const tool = () => (props.value.type === "tool" ? props.value : undefined);
  // A list recycles a step's view for another step: what was opened is kept
  // for the step it was opened on.
  const opened = signal<string | undefined>();
  const expanded = (): boolean => opened() === props.value.id;
  const toggle = (): void => {
    opened.set(expanded() ? undefined : props.value.id);
  };
  return (
    <If
      when={tool()}
      else={
        <>
          <If when={props.value.type === "text" ? props.value : undefined}>
            {(step) => (
              <Markdown value={step().text} variant="reading" compactHeadings />
            )}
          </If>
          <If when={props.value.type === "thinking" ? props.value : undefined}>
            {(step) => <Thought id={step().id} text={step().text} />}
          </If>
        </>
      }
    >
      {(step) => (
        <ToolCallCard
          compact
          tool={step()}
          expanded={expanded()}
          onToggle={toggle}
        />
      )}
    </If>
  );
}

const label = (): string => uiText("runThinking");

/** Private reasoning stays folded even when the reader opens the work log. */
function Thought(props: { id: string; text: string }): JSX.Element {
  const c = colors();
  const opened = signal<string | undefined>();
  const open = (): boolean => opened() === props.id;
  const setOpen = (next: boolean): void => {
    opened.set(next ? props.id : undefined);
  };
  return (
    <TraceCollapsible reveal={false} open={open()} onOpenChange={setOpen}>
      <TraceCollapsibleTrigger
        accessibilityLabel={label()}
        style={{ paddingVertical: space[4], paddingHorizontal: space[4] }}
      >
        <Caption text={label()} style={{ color: c().faint }} />
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent
        style={{
          marginLeft: space[8],
          paddingLeft: space[12],
          paddingVertical: space[4],
          borderLeftWidth: border.hair,
          borderColor: c().border,
        }}
      >
        <Selectable>
          <Label variant="small" tone="muted">
            {props.text}
          </Label>
        </Selectable>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

/**
 * The steps of a reply at work, in a frame of a fixed height that scrolls
 * inside itself: glued to its newest step as they come, unless the reader
 * scrolled up, and glued again once they are back at the bottom.
 */
export function ProcessWindow(props: {
  height: number;
  children: JSX.Element;
}): JSX.Element {
  let scroll: ScrollRef | undefined;
  let pinned = true;
  let lastOffset = 0;
  let lastContentHeight = 0;
  return (
    <SmoothScroll
      ref={(node) => {
        scroll = node;
      }}
      style={{ height: props.height, flexShrink: 0 }}
      scrollEventThrottle={16}
      onScroll={(event) => {
        const distance =
          event.contentSize.height - event.offset.y - event.size.height;
        if (distance < 16) {
          pinned = true;
        } else if (
          event.offset.y < lastOffset ||
          event.contentSize.height <= lastContentHeight
        ) {
          pinned = false;
        }
        lastOffset = event.offset.y;
        lastContentHeight = event.contentSize.height;
      }}
    >
      <View
        onLayout={(event) => {
          if (pinned) {
            scroll?.scrollTo({ y: event.bounds.size.height, animated: false });
          }
        }}
      >
        {props.children}
      </View>
    </SmoothScroll>
  );
}

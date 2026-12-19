import type { RunBlock } from "@eta/client-contracts";
import type { JSX, ScrollRef } from "nsh";
import { signal, View } from "nsh";
import {
  Caption,
  colors,
  Label,
  Markdown,
  SmoothScroll,
} from "../../components";
import { border, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { Disclosure } from "../../ui";
import { ToolOutput } from "./run/tool-code";
import { ToolTraceStep } from "./run/tool-trace-step";

export function ProcessStep(props: { value: RunBlock }): JSX.Element {
  const c = colors();
  const tool = () => (props.value.type === "tool" ? props.value : undefined);
  // A list recycles a step's view for another step: what was opened is kept
  // for the step it was opened on.
  const opened = signal<string | undefined>(undefined);
  const expanded = (): boolean => opened() === props.value.id;
  const toggle = (): void =>
    opened.set(expanded() ? undefined : props.value.id);
  return (
    <If
      when={tool()}
      else={
        // An insert starts the next thinking process; it is not a step of this one.
        <If when={props.value.type !== "steer"}>
          <TextStep
            id={props.value.id}
            kind={props.value.type === "thinking" ? "thinking" : "note"}
            text={
              props.value.type === "thinking" || props.value.type === "text"
                ? props.value.text
                : ""
            }
          />
        </If>
      }
    >
      {(step) => (
        <View>
          <ToolTraceStep
            compact
            tool={step()}
            expanded={expanded()}
            onToggle={step().output ? toggle : undefined}
          />
          <If when={expanded() && step().output}>
            <View
              style={{
                marginLeft: space[12],
                marginBottom: space[8],
                paddingLeft: space[8],
                paddingRight: space[12],
                paddingVertical: space[4],
                borderLeftWidth: border.thick,
                borderColor: c().border,
              }}
            >
              <ToolOutput text={step().output ?? ""} tone="muted" />
            </View>
          </If>
        </View>
      )}
    </If>
  );
}

/**
 * A thought or something the agent said on the way: a small title that opens
 * to it. A thought starts folded, words start open, in small type.
 */
function TextStep(props: {
  id: string;
  kind: "thinking" | "note";
  text: string;
}): JSX.Element {
  const c = colors();
  // Toggled away from how it starts, for the step it was toggled on.
  const toggled = signal<string | undefined>(undefined);
  const open = (): boolean =>
    (props.kind === "note") !== (toggled() === props.id);
  const setOpen = (next: boolean): void =>
    toggled.set(next === (props.kind === "note") ? undefined : props.id);
  const label = (): string =>
    uiText(props.kind === "thinking" ? "runThinking" : "processNote");
  return (
    <View style={{ borderBottomWidth: 1, borderColor: c().border }}>
      <Disclosure.Root open={open} onOpenChange={setOpen}>
        <Disclosure.Trigger
          label={label()}
          style={{ paddingVertical: space[4], paddingHorizontal: space[12] }}
        >
          <Caption text={label()} style={{ color: c().faint }} />
        </Disclosure.Trigger>
        <Disclosure.Content
          style={{ paddingHorizontal: space[12], paddingBottom: space[8] }}
        >
          <If
            when={props.kind === "note"}
            else={
              <Label variant="small" tone="muted">
                {props.text}
              </Label>
            }
          >
            <Markdown
              value={props.text}
              dense
              heading={{
                variant: "small",
                weight: weight.strong,
                space: 4,
                after: 2,
              }}
              streaming
            />
          </If>
        </Disclosure.Content>
      </Disclosure.Root>
    </View>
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
  return (
    <SmoothScroll
      ref={(node) => {
        scroll = node;
      }}
      style={{ height: props.height, flexShrink: 0 }}
      scrollEventThrottle={16}
      onScroll={(event) => {
        pinned =
          event.contentSize.height - event.offset.y - event.size.height < 16;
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

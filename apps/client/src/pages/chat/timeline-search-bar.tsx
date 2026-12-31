import {
  Button,
  colors,
  Icon,
  Label,
  row,
  border,
  control,
  icon,
  layer,
  radius,
  shadow,
  space,
  Field,
} from "../../ui";
import { floatingGlass } from "../../ui/glass";
import {
  type InputRef,
  type KeyEvent,
  effect,
  signal,
  untracked,
  View,
  type JSX,
} from "nsh";

import { uiText } from "../../i18n";
import { createDismissable } from "../../ui/behaviors/dismissable";

/** Compact width for the floating in-timeline search bar on desktop and tablet. */
const searchBarWidth = 320;

/**
 * Lightweight floating find bar anchored over the top-right of the conversation timeline.
 *
 * - Never crowds the conversation header.
 * - Joins the centralized Escape stack (`createDismissable`) so Esc closes it cleanly and
 *   restores focus.
 * - Enter / Shift+Enter step through hits while respecting IME composition.
 */
export function TimelineSearchBar(props: {
  phone: boolean;
  query: string;
  activeIndex: number;
  total: number;
  /** Incrementing token asking the bar to re-focus its field when Cmd/Ctrl+F is pressed again. */
  focusSignal: number;
  onChange: (value: string) => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
}): JSX.Element {
  const c = colors();
  const composing = signal(false);
  let fieldRef: InputRef | undefined;

  createDismissable({
    onDismiss: () => {
      props.onClose();
    },
  });

  effect(() => {
    const _signal = props.focusSignal;
    untracked(() => {
      fieldRef?.focus();
      if (props.query) {
        fieldRef?.setSelection(0, props.query.length);
      }
    });
  });

  const counterText = (): string => {
    if (!props.query.trim()) {
      return "";
    }
    if (props.total <= 0) {
      return "0 / 0";
    }
    return `${props.activeIndex + 1} / ${props.total}`;
  };

  let handledShiftEnter = false;
  function handleKeyDown(event: KeyEvent): void {
    if (composing()) {
      return;
    }
    if (event.key === "Enter" && event.modifiers.shift) {
      handledShiftEnter = true;
      props.onPrev();
    }
  }
  function handleSubmit(): void {
    if (handledShiftEnter) {
      handledShiftEnter = false;
      return;
    }
    props.onNext();
  }

  const buttonSize = (): 24 | 44 => (props.phone ? control.touch : control.sm);

  return (
    <View
      testID="timeline-search-bar"
      role="search"
      accessibilityLabel={uiText("timelineSearchLabel")}
      style={{
        position: "absolute",
        top: space[8],
        right: props.phone ? space[12] : space[16],
        left: props.phone ? space[12] : undefined,
        width: props.phone ? undefined : searchBarWidth,
        zIndex: layer.sticky,
        ...row,
        gap: space[4],
        paddingLeft: space[8],
        paddingRight: space[4],
        paddingVertical: space[4],
        borderWidth: border.hair,
        borderColor: c().border,
        borderRadius: radius.lg,
        boxShadow: shadow().float,
        ...floatingGlass(c(), c().canvas, "bar"),
      }}
    >
      <Icon name="search" size={icon.sm} tone="muted" />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Field
          inputRef={(ref) => {
            fieldRef = ref;
          }}
          label={uiText("timelineSearchLabel")}
          placeholder={uiText("timelineSearchPlaceholder")}
          value={props.query}
          compact
          autoFocus
          onChange={props.onChange}
          onSubmit={handleSubmit}
          onCompositionChange={(event) => {
            composing.set(event.composing);
          }}
          onBlur={() => {
            composing.set(false);
          }}
          onKeyDown={handleKeyDown}
          style={{
            borderWidth: 0,
            backgroundColor: "transparent",
            paddingHorizontal: space[4],
          }}
        />
      </View>
      <If when={counterText()}>
        {(count) => (
          <View
            testID="timeline-search-count"
            style={{ flexShrink: 0, paddingHorizontal: space[4] }}
          >
            <Label
              variant="caption"
              tone={props.total > 0 ? "muted" : "warningInk"}
              mono
            >
              {count()}
            </Label>
          </View>
        )}
      </If>
      <Button
        testID="timeline-search-prev"
        label={uiText("timelineSearchPrev")}
        tooltip={uiText("timelineSearchPrev")}
        icon="arrowUp"
        iconOnly
        iconSize={icon.sm}
        tone="ghost"
        labelTone="muted"
        hoverTone="ink"
        size={buttonSize()}
        disabled={props.total <= 0}
        onPress={props.onPrev}
      />
      <Button
        testID="timeline-search-next"
        label={uiText("timelineSearchNext")}
        tooltip={uiText("timelineSearchNext")}
        icon="down"
        iconOnly
        iconSize={icon.sm}
        tone="ghost"
        labelTone="muted"
        hoverTone="ink"
        size={buttonSize()}
        disabled={props.total <= 0}
        onPress={props.onNext}
      />
      <Button
        testID="timeline-search-close"
        label={uiText("close")}
        tooltip={uiText("close")}
        exit
        icon="close"
        iconOnly
        iconSize={icon.sm}
        tone="ghost"
        labelTone="muted"
        hoverTone="ink"
        size={buttonSize()}
        onPress={props.onClose}
      />
    </View>
  );
}

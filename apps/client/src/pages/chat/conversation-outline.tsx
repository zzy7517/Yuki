import {
  colors,
  focusRing,
  Label,
  SmoothScroll,
  hoverFade,
  border,
  radius,
  shadow,
  space,
  weight,
} from "../../ui";
import type { MessageView } from "@yuki/client-contracts";
import {
  type ScrollRef,
  cleanup,
  computed,
  effect,
  signal,
  View,
  type JSX,
} from "nsh";

import { uiText } from "../../i18n";
import { indexTurns, tickWidth, turnExcerpt, type Turn } from "./turn-index";

interface Transcript {
  rows: () => readonly MessageView[];
  reading: () => string | undefined;
  jump: (id: string) => void;
}

/** The pane owns the index, the virtual list owns its current rows and scroll
 * position. Neither scrolling nor enlarging the composer moves the index. */
export function createConversationOutline() {
  const source = signal<Transcript>();
  const index = computed(() => indexTurns(source()?.rows() ?? []));
  const visible = computed(() => index().visible);
  const active = computed(() => {
    const id = source()?.reading();
    return id !== undefined && id !== ""
      ? (index().byRow.get(id) ?? 0)
      : index().turns.length - 1;
  });
  return {
    connect(transcript: Transcript): void {
      source.set(transcript);
      cleanup(() => {
        source.set(undefined);
      });
    },
    visible,
    turns: () => index().turns,
    active,
    jump: (id: string) => source()?.jump(id),
  };
}

const pitch = space[8];
// Even in Full, the track must end before the first selectable character.
const track = space[32] + space[4];
const previewWidth = 288;
const previewDelay = 200;
const previewLimit = "75%";
const previewHeight = 152;
const tickOpacity = { current: 0.76, resting: 0.32 } as const;

function turnLabel(turn: Turn): string {
  return turn.number
    ? uiText("timelineJumpPrompt", { n: turn.number })
    : uiText("timelineJumpReply", { n: 1 });
}

export function ConversationOutline(props: {
  outline: ReturnType<typeof createConversationOutline>;
}): JSX.Element {
  const c = colors();
  const { active, turns, jump } = props.outline;
  const height = signal(0);
  const offset = signal(0);
  const hovered = signal<string>();
  const preview = signal(false);
  const point = computed(() => {
    const id = hovered();
    return id !== undefined && id !== ""
      ? turns().findIndex((turn) => turn.id === id)
      : -1;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  function inspect(id: string): void {
    hovered.set(id);
    if (timer !== undefined || preview()) {
      return;
    }
    timer = setTimeout(() => {
      preview.set(true);
    }, previewDelay);
  }
  function dismiss(): void {
    clearTimeout(timer);
    timer = undefined;
    hovered.set(undefined);
    preview.set(false);
  }
  cleanup(() => {
    clearTimeout(timer);
  });

  let scroll: ScrollRef | undefined;
  const content = computed(() => turns().length * pitch);
  const size = computed(() => Math.min(content(), Math.floor(height() / 2)));
  const top = (): number => (height() - size()) / 2;
  // The strip scrolls independently. Moving the pointer or scrolling the
  // strip itself must not recenter it under the reader.
  effect(() => {
    const y = active() * pitch;
    const viewport = size();
    if (!viewport || y < 0) {
      return;
    }
    const target = Math.max(
      0,
      Math.min(content() - viewport, y - (viewport - pitch) / 2),
    );
    queueMicrotask(() => scroll?.scrollTo({ y: target, animated: false }));
  });
  return (
    <View
      onLayout={({ bounds }) => {
        height.set(bounds.size.height);
      }}
      style={{
        position: "absolute",
        top: 0,
        bottom: 0,
        left: space[4],
        right: 0,
        pointerEvents: "box-none",
      }}
    >
      <View
        testID="conversation-outline"
        onMouseLeave={dismiss}
        style={{
          position: "absolute",
          top: top(),
          left: 0,
          height: size(),
          width: track,
        }}
      >
        <SmoothScroll
          ref={(node) => {
            scroll = node;
          }}
          scrollbar={false}
          onScroll={({ offset: next }) => {
            offset.set(next.y);
          }}
          style={{ flex: 1 }}
        >
          <Each of={turns()} key={(turn) => turn.id}>
            {(turn, at) => {
              const selected = (): boolean => active() === at();
              const distance = (): number =>
                point() < 0 ? -1 : Math.abs(point() - at());
              return (
                <View
                  role="button"
                  accessibilityLabel={turnLabel(turn())}
                  accessibilityState={{ selected: selected() }}
                  focusVisibleStyle={focusRing(c())}
                  onMouseEnter={() => {
                    inspect(turn().id);
                  }}
                  onFocusIn={() => {
                    inspect(turn().id);
                  }}
                  onFocusOut={dismiss}
                  onPress={() => {
                    dismiss();
                    jump(turn().id);
                  }}
                  style={{
                    height: pitch,
                    justifyContent: "center",
                    cursor: "pointer",
                    flexShrink: 0,
                  }}
                >
                  <View
                    testID={`turn-tick-${turn().id}`}
                    style={{
                      ...hoverFade(),
                      width: tickWidth(turn().length, selected(), distance()),
                      height: space[2],
                      borderRadius: radius.pill,
                      backgroundColor:
                        selected() || distance() === 0 ? c().ink : c().muted,
                      opacity:
                        distance() === 0
                          ? 1
                          : selected()
                            ? tickOpacity.current
                            : tickOpacity.resting,
                      pointerEvents: "none",
                    }}
                  />
                </View>
              );
            }}
          </Each>
        </SmoothScroll>
      </View>
      <If when={preview() ? turns()[point()] : undefined}>
        {(turn) => (
          <View
            testID="turn-preview"
            style={{
              position: "absolute",
              pointerEvents: "none",
              left: track + space[8],
              top: Math.max(
                space[8],
                Math.min(
                  height() - previewHeight,
                  top() + point() * pitch - offset() - space[24],
                ),
              ),
              width: previewWidth,
              maxWidth: previewLimit,
              padding: space[12],
              gap: space[8],
              backgroundColor: c().surface,
              borderRadius: radius.md,
              borderColor: c().border,
              borderWidth: border.hair,
              boxShadow: shadow().popover,
            }}
          >
            <Label
              variant="small"
              lines={2}
              style={{ fontWeight: weight.medium }}
            >
              {turnExcerpt(turn().prompt) || turnLabel(turn())}
            </Label>
            <If when={turn().reply}>
              <Label variant="small" tone="mutedInk" lines={4}>
                {turnExcerpt(turn().reply)}
              </Label>
            </If>
          </View>
        )}
      </If>
    </View>
  );
}

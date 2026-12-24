import type { JSX } from "nsh";
import { Image, keymap, Scroll, signal, View, windowSize } from "nsh";
import { uiText } from "../i18n";
import { NativeDialog, Tooltip } from "../ui";
import { createDismissable } from "../ui/behaviors";
import { Button, CloseButton } from "../ui/button";
import { noWindowChrome, WindowChrome } from "../ui/desktop-frame";
import { Regular } from "./density";
import { screenInsets } from "./safe-area";
import { Label } from "./text";
import { colors, fill, Fonts, monoFontFamily, row, Screen } from "./theme";
import { border, control, icon, radius, shadow, space } from "./tokens";

/** The viewer's top bar. */
const headerHeight = { desktop: 40, phone: 44 } as const;

/** Safe outer margin around the viewer frame so the scrim stays visible and clickable. */
const frameInset = { desktop: 40, tablet: 32, phone: 16 } as const;

/** Minimum top clearance on desktop to stay below hidden title bars and macOS traffic lights. */
const desktopTopClearance = 48;

/** Minimum viewer frame size when computing viewport-inset dimensions. */
const minFrameSize = 200;

/** Default box before an image's natural dimensions are known. */
const fallbackWidth = 240;
const fallbackHeight = 160;

/** Minimum placeholder box while the image bytes are loading or failed. */
const placeholderMinWidth = 160;
const placeholderMinHeight = 96;

/** One picture as the preview and the lightbox show it: where it is, and its caption. */
export interface ViewedPicture {
  key: string;
  /** A workspace snapshot knows its size and never uses the attachment cache. */
  size?: PixelSize;
  /** "image.png · 24.6 KB", or "PNG · 84 KB" for a picture with no name. */
  caption: string;
  /** What `<Image>` shows, once it has it. */
  src: () => string | undefined;
  failed: () => boolean;
}

interface PixelSize {
  width: number;
  height: number;
}

// A picture's own size, learnt from the first `<Image>` that loaded it, so the preview and the
// lightbox size it at once the next time.
const sizes = new Map<string, PixelSize>();

/** `size` scaled down, never up, to fit strictly within `width` × `height`. */
function fit(size: PixelSize, width: number, height: number): PixelSize {
  const boundWidth = Math.max(1, Math.floor(width));
  const boundHeight = Math.max(1, Math.floor(height));
  const scale = Math.min(1, boundWidth / size.width, boundHeight / size.height);
  return {
    width: Math.max(1, Math.min(boundWidth, Math.round(size.width * scale))),
    height: Math.max(1, Math.min(boundHeight, Math.round(size.height * scale))),
  };
}

/**
 * The picture, at its own size within `maxWidth` × `maxHeight` (or at its own size, `actual`);
 * until it is here, its caption (or that it failed) in a box of the size a picture would take.
 */
function PictureImage(props: {
  picture: ViewedPicture;
  maxWidth: number;
  maxHeight: number;
  actual?: boolean;
}) {
  const size = signal(props.picture.size ?? sizes.get(props.picture.key));
  const maxW = () => Math.max(1, Math.floor(props.maxWidth));
  const maxH = () => Math.max(1, Math.floor(props.maxHeight));
  const box = () => {
    const known = size();
    if (!known)
      return {
        width: Math.min(fallbackWidth, maxW()),
        height: Math.min(fallbackHeight, maxH()),
      };
    return props.actual ? known : fit(known, maxW(), maxH());
  };
  return (
    <If
      when={props.picture.src()}
      else={
        <View
          style={{
            minWidth: Math.min(placeholderMinWidth, maxW()),
            minHeight: Math.min(placeholderMinHeight, maxH()),
            padding: space[8],
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Label variant="caption" tone="faint">
            {props.picture.failed()
              ? uiText("pictureFailed")
              : props.picture.caption}
          </Label>
        </View>
      }
    >
      {(src) => (
        <Image
          testID="picture-image"
          src={src()}
          fadeDuration={0}
          accessibilityLabel={props.picture.caption}
          style={{
            ...box(),
            ...(props.actual ? {} : { maxWidth: maxW(), maxHeight: maxH() }),
            objectFit: "contain",
          }}
          onLoad={(event) => {
            if (event.size.width <= 0 || event.size.height <= 0) return;
            if (!props.picture.size) sizes.set(props.picture.key, event.size);
            size.set(event.size);
          }}
        />
      )}
    </If>
  );
}

function PictureCaption(props: { children: string }) {
  const fonts = Fonts();
  return (
    <Label
      variant="caption"
      tone="muted"
      lines={1}
      style={{
        fontFamily: monoFontFamily(fonts()),
        minWidth: 0,
        flexShrink: 1,
      }}
    >
      {props.children}
    </Label>
  );
}

/**
 * The `tooltip` of a picture's chip or thumbnail: the picture beside it, at most
 * `min(90vw, 720px)` × `70vh`, with its caption under it. NSH shows it once the mouse has rested
 * on the trigger for 200ms or the keyboard has focused it, and hides it as either leaves; never
 * on a touch screen, where a tap opens the lightbox instead. It takes no pointer, so it cannot
 * hold itself open. `size` caps it (an editor's chip previews at 248).
 */
export function picturePreview(
  picture: ViewedPicture,
  size?: number,
  /** How long the pointer rests before it shows (shown text waits 300ms). */
  delay = 200,
): JSX.Element {
  const outer = () => Math.min(windowSize().width * 0.9, size ?? 720);
  const width = () => outer() - 10;
  const height = () => (size ? size * 0.75 : windowSize().height * 0.7);
  return (
    <Tooltip
      delay={delay}
      placement="top"
      align="start"
      offset={6}
      margin={8}
      style={{
        gap: space[4],
        padding: space[4],
        maxWidth: outer(),
      }}
    >
      <PictureImage picture={picture} maxWidth={width()} maxHeight={height()} />
      <PictureCaption>{picture.caption}</PictureCaption>
    </Tooltip>
  );
}

/**
 * Pictures over the whole window: the one at `index` fitted to the screen, at its own size once
 * pressed (pressed again, fitted again); the arrow keys, a swipe or the bar's buttons walk through
 * the rest; Escape, the back button or the close button close it.
 */
export function Lightbox(props: {
  pictures: () => readonly ViewedPicture[];
  index: () => number | undefined;
  onIndex: (index: number | undefined) => void;
}) {
  return (
    <If when={props.index() !== undefined && props.pictures().length > 0}>
      <LightboxDialog
        pictures={props.pictures}
        index={() =>
          Math.min(props.index() ?? 0, Math.max(0, props.pictures().length - 1))
        }
        onIndex={props.onIndex}
      />
    </If>
  );
}

/**
 * Inline interactive picture stage: fits the picture into its available container or displays it
 * at 1:1 with two-axis pan/scroll when zoomed. Reused by both `LightboxDialog` and inline viewers
 * such as `CenterArtifactTabView`.
 */
export function PictureStage(props: {
  picture: () => ViewedPicture;
  actual?: () => boolean;
  onToggleActual?: () => void;
  onSwipe?: (delta: -1 | 1) => void;
  inset?: number;
  fallbackWidth?: () => number;
  fallbackHeight?: () => number;
  testID?: string;
}) {
  const localActual = signal(false);
  const actual = () => (props.actual ? props.actual() : localActual());
  const toggleActual = () => {
    if (props.onToggleActual) props.onToggleActual();
    else localActual.update((was) => !was);
  };
  const stage = signal({ width: 0, height: 0 });
  const pad = () => props.inset ?? 0;
  const availWidth = () => {
    const raw =
      stage().width > 0 ? stage().width : (props.fallbackWidth?.() ?? 0);
    return Math.max(1, raw - pad() * 2);
  };
  const availHeight = () => {
    const raw =
      stage().height > 0 ? stage().height : (props.fallbackHeight?.() ?? 0);
    return Math.max(1, raw - pad() * 2);
  };
  return (
    <View
      role="button"
      testID={props.testID ?? "picture-stage"}
      desktop={{ windowDrag: false }}
      accessibilityLabel={props.picture().caption}
      accessibilityState={{ selected: actual() }}
      focusable={false}
      onLayout={(event) =>
        stage.set({
          width: event.bounds.size.width,
          height: event.bounds.size.height,
        })
      }
      onPress={toggleActual}
      onPanEnd={(event) => {
        if (!props.onSwipe || actual() || event.cancelled) return;
        const { x, y } = event.translation;
        if (Math.abs(x) < 48 || Math.abs(x) < Math.abs(y)) return;
        props.onSwipe(x < 0 ? 1 : -1);
      }}
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        padding: actual() ? 0 : pad(),
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
        cursor: actual() ? "zoom-out" : "zoom-in",
      }}
    >
      <Each of={[`${props.picture().key}:${actual()}`]}>
        {() => (
          <If
            when={actual()}
            else={
              <PictureImage
                picture={props.picture()}
                maxWidth={availWidth()}
                maxHeight={availHeight()}
              />
            }
          >
            {/* At its own size the picture scrolls, from its top-left corner. */}
            {/* eslint-disable-next-line no-restricted-syntax -- a pan area: it scrolls both ways, with the horizontal Scroll inside */}
            <Scroll style={{ ...fill }} contentStyle={{ flexGrow: 1 }}>
              <Scroll horizontal contentStyle={{ flexGrow: 1 }}>
                <PictureImage
                  picture={props.picture()}
                  maxWidth={availWidth()}
                  maxHeight={availHeight()}
                  actual
                />
              </Scroll>
            </Scroll>
          </If>
        )}
      </Each>
    </View>
  );
}

function LightboxDialog(props: {
  pictures: () => readonly ViewedPicture[];
  index: () => number;
  onIndex: (index: number | undefined) => void;
}) {
  const c = colors();
  const layout = Screen();
  const insets = screenInsets();
  const actual = signal(false);
  const count = () => props.pictures().length;
  const picture = () => props.pictures()[props.index()]!;
  const close = () => props.onIndex(undefined);
  const step = (by: number) => {
    const next = props.index() + by;
    if (next < 0 || next >= count()) return;
    actual.set(false);
    props.onIndex(next);
  };
  createDismissable({ onDismiss: close });
  keymap.bind(
    { left: () => step(-1), right: () => step(1) },
    { when: "always" },
  );
  const phone = () => layout() === "phone" || windowSize().width < 600;
  const tablet = () => !phone() && windowSize().width < 1200;
  const inset = () =>
    phone()
      ? frameInset.phone
      : tablet()
        ? frameInset.tablet
        : frameInset.desktop;
  const marginTop = () =>
    phone()
      ? insets().top + frameInset.phone
      : Math.max(insets().top + inset(), desktopTopClearance);
  const marginBottom = () => Math.max(insets().bottom + inset(), inset());
  const marginLeft = () => Math.max(insets().left + inset(), inset());
  const marginRight = () => Math.max(insets().right + inset(), inset());
  const bar = () => (phone() ? headerHeight.phone : headerHeight.desktop);
  const frameWidth = () =>
    Math.max(minFrameSize, windowSize().width - marginLeft() - marginRight());
  const frameHeight = () =>
    Math.max(minFrameSize, windowSize().height - marginTop() - marginBottom());
  const title = () =>
    uiText("pictureTitle", {
      index: props.index() + 1,
      count: count(),
    });
  return (
    <NativeDialog
      animation="fade"
      closeOnEscape={false}
      closeOnBackdropPress={false}
      phone={phone()}
      accessibilityLabel={title()}
      accessibilityDescription={uiText("pictureHint")}
      style={{ ...fill }}
      onOpenChange={({ open }) => {
        if (!open) close();
      }}
    >
      <WindowChrome.Provider value={() => noWindowChrome}>
        <Regular>
          <View
            testID="lightbox-backdrop"
            desktop={{ windowDrag: false }}
            focusable={false}
            accessibilityElementsHidden
            style={{
              ...fill,
              backgroundColor: c().sheetScrim,
            }}
            onPress={close}
          />
          <View
            style={{
              ...fill,
              paddingTop: marginTop(),
              paddingBottom: marginBottom(),
              paddingLeft: marginLeft(),
              paddingRight: marginRight(),
              alignItems: "center",
              justifyContent: "center",
              pointerEvents: "box-none",
            }}
          >
            <View
              role="dialog"
              testID="lightbox-dialog"
              desktop={{ windowDrag: false }}
              accessibilityLabel={title()}
              style={{
                width: frameWidth(),
                height: frameHeight(),
                maxWidth: "100%",
                maxHeight: "100%",
                backgroundColor: c().canvas,
                borderWidth: border.hair,
                borderColor: c().border,
                borderRadius: radius.xl,
                overflow: "hidden",
                boxShadow: shadow().modal,
              }}
            >
              <View
                testID="lightbox-header"
                desktop={{ windowDrag: false }}
                style={{
                  ...row,
                  gap: space[12],
                  height: bar(),
                  flexShrink: 0,
                  paddingLeft: space[16],
                  paddingRight: space[8],
                  borderBottomWidth: border.hair,
                  borderColor: c().border,
                  backgroundColor: c().canvas,
                }}
              >
                <View style={{ flex: 1, minWidth: 0 }}>
                  <PictureCaption>
                    {`${count() > 1 ? `${props.index() + 1} / ${count()} · ` : ""}${picture().caption}`}
                  </PictureCaption>
                </View>
                <If when={count() > 1}>
                  <Button
                    label={uiText("previous")}
                    tone="ghost"
                    labelVariant="caption"
                    disabled={props.index() === 0}
                    onPress={() => step(-1)}
                  />
                  <Button
                    label={uiText("next")}
                    tone="ghost"
                    labelVariant="caption"
                    disabled={props.index() === count() - 1}
                    onPress={() => step(1)}
                  />
                </If>
                <CloseButton
                  onPress={close}
                  size={phone() ? control.lg : control.md}
                  iconSize={icon.md}
                />
              </View>
              <View
                desktop={{ windowDrag: false }}
                style={{
                  flex: 1,
                  minWidth: 0,
                  minHeight: 0,
                  overflow: "hidden",
                  backgroundColor: c().surface,
                }}
              >
                <PictureStage
                  picture={picture}
                  actual={actual}
                  inset={phone() ? space[8] : space[16]}
                  fallbackWidth={frameWidth}
                  fallbackHeight={() => Math.max(1, frameHeight() - bar())}
                  onToggleActual={() => actual.update((was) => !was)}
                  onSwipe={(delta) => step(delta)}
                />
              </View>
            </View>
          </View>
        </Regular>
      </WindowChrome.Provider>
    </NativeDialog>
  );
}

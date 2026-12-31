import {
  Dialog as FormDialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "shadcn-nsh/dialog";
import { trackPopup } from "./behaviors/dismissable";
import {
  type JSX,
  type ViewStyle,
  cleanup,
  computed,
  context,
  Overlay,
  signal,
  View,
  windowSize,
} from "nsh";
import { type DialogProps, Dialog } from "nsh/base";

import { Regular } from "./density";
import { fade, fadeIn, fadeOut, motion, passing } from "./motion";
import { screenInsets } from "./safe-area";
import { colors, fill, row } from "./theme";
import { control, icon, layer, radius, shadow, space, weight } from "./tokens";
import { createDismissable } from "./behaviors";
import { CloseButton } from "./navigation-button";
import { noWindowChrome, WindowChrome } from "./desktop-frame";
import { Header } from "./header";
import { Label } from "./text";

/** A centred dialog's width: `sm` a confirmation, `md` a short form (the default), `lg` a form
 * with rows, `xl` a dialog with its own layout. Not tokens: only a dialog takes them. */
export const dialogWidth = { sm: 360, md: 448, lg: 560, xl: 640 } as const;

/** The grabber atop a phone sheet. */
const grabberWidth = 36;

/** The header bar: a phone sheet's (44 with no divider under it), a stepped dialog's. */
const headerHeight = { sheet: 40, plainSheet: 44, step: 48 } as const;

/** An app can supply a surface for notices above the active native dialog or overlay. */
const useDialogOverlay = context<
  (props: { depth: number; active: boolean; phone?: boolean }) => JSX.Element
>(() => null);
export { useDialogOverlay as DialogOverlay };
const useDialogDepth = context<() => number>(() => 0);

function useDialogLayer(): {
  Notices: ReturnType<typeof useDialogOverlay>;
  depth: () => number;
} {
  const Notices = useDialogOverlay();
  const parentDepth = useDialogDepth();
  const depth = (): number => parentDepth() + 1;
  return { Notices, depth };
}

export function NativeDialog(
  props: DialogProps & { leaving?: boolean; phone?: boolean },
): JSX.Element {
  trackPopup(() => props.open !== false);
  const { Notices, depth } = useDialogLayer();
  // Overlay updates must not remount the dialog body.
  const content = computed(() => props.children);
  return (
    <Dialog
      testID={props.testID}
      open={props.open}
      animation={props.animation}
      presentation={props.presentation}
      closeOnEscape={props.closeOnEscape}
      closeOnBackdropPress={props.closeOnBackdropPress}
      closeOnSwipe={props.closeOnSwipe}
      detents={props.detents}
      detent={props.detent}
      defaultDetent={props.defaultDetent}
      grabber={props.grabber}
      largestUndimmedDetent={props.largestUndimmedDetent}
      onDetentChange={props.onDetentChange}
      transitionShader={props.transitionShader}
      statusBar={props.statusBar}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityDescription={props.accessibilityDescription}
      role={props.role}
      onOpen={props.onOpen}
      onClose={props.onClose}
      onCancel={props.onCancel}
      onOpenChange={props.onOpenChange}
      style={props.style}
      class={props.class}
      backdropStyle={props.backdropStyle}
      backdropClass={props.backdropClass}
      backdropTestID={props.backdropTestID}
      ios={props.ios}
      android={props.android}
    >
      <useDialogDepth.Provider value={depth}>
        {content()}
      </useDialogDepth.Provider>
      <Notices
        active={props.open !== false && props.leaving !== true}
        phone={props.phone}
        depth={depth()}
      />
    </Dialog>
  );
}

/** A short desktop form. Keep the notification host at the new dialog depth. */
export function CompactFormDialog(props: {
  title: string;
  busy: boolean;
  onClose: () => void;
  children: JSX.Element;
}): JSX.Element {
  trackPopup(() => true);
  const c = colors();
  const { Notices, depth } = useDialogLayer();
  const close = (): void => {
    if (!props.busy) {
      props.onClose();
    }
  };
  // Match Modal: a busy form also blocks Escape from reaching its parent.
  createDismissable({ onDismiss: close, enabled: () => !props.busy });
  return (
    <FormDialog
      open
      onOpenChange={(open) => {
        if (!open) {
          close();
        }
      }}
    >
      <DialogContent
        width={dialogWidth.md}
        scroll={false}
        autoFocus={false}
        accessibilityLabel={props.title}
        closeOnEscape={false}
        closeOnBackdropPress={!props.busy}
        backdropStyle={{ backgroundColor: c().scrim }}
        style={{
          padding: space[16],
          gap: 0,
          borderRadius: radius.lg,
          backgroundColor: c().canvas,
          borderColor: c().border,
          boxShadow: shadow().modal,
        }}
      >
        <DialogHeader
          action={
            <If when={!props.busy}>
              <CloseButton
                onPress={close}
                iconSize={icon.md}
                style={{ marginVertical: -space[4], marginRight: -space[4] }}
              />
            </If>
          }
        >
          <DialogTitle>{props.title}</DialogTitle>
        </DialogHeader>
        <WindowChrome.Provider value={() => noWindowChrome}>
          <Regular>
            <useDialogDepth.Provider value={depth}>
              {props.children}
            </useDialogDepth.Provider>
          </Regular>
        </WindowChrome.Provider>
        <Notices active depth={depth()} />
      </DialogContent>
    </FormDialog>
  );
}

export function Modal(props: {
  title: string;
  subtitle?: string;
  subtitleTone?: "green" | "warning" | "muted";
  width?: number;
  height?: ViewStyle["height"];
  phone?: boolean;
  dismissible?: boolean;
  side?: boolean;
  sheet?: boolean;
  phonePage?: boolean;
  hideHeader?: boolean;
  /** A title row inside the dialog's 14pt padding instead of a header bar. */
  compact?: boolean;
  /** The compact title's weight (600 by default). */
  titleWeight?: number;
  /** A sheet's 44pt header with no divider under it, and a 16pt grabber. */
  plainSheetHeader?: boolean;
  /** The design's stepped-dialog header off phones: 48pt tall, 20pt insets,
   * a 14/18 semibold title and a 16pt close glyph. */
  stepHeader?: boolean;
  headerActions?: JSX.Element;
  modalFocus?: boolean;
  panelStyle?: ViewStyle;
  overPhoneNavigation?: boolean;
  children?: JSX.Element;
  /** Runs before the exit motion; returning `false` handles the dismissal in place without leaving. */
  beforeClose?: () => boolean;
  onClose: () => void;
}): JSX.Element {
  const color = colors();
  trackPopup(() => true);
  const from =
    props.phonePage === true || (props.side === true && props.phone !== true)
      ? "end"
      : "below";
  const pace = props.phone === true ? "phone" : "window";
  const shade = passing();
  const lift = passing();
  void shade.play(fade(1, motion.dialogIn[pace]));
  void lift.play(fadeIn(from, motion.dialogIn[pace]));
  const leaving = signal(false);
  let gone = false;
  const isGone = (): boolean => gone;
  cleanup(() => {
    gone = true;
  });
  const close = (): void => {
    if (props.dismissible === false || leaving()) {
      return;
    }
    if (props.beforeClose?.() === false) {
      return;
    }
    leaving.set(true);
    void Promise.all([
      shade.play(fade(0, motion.dialogOut[pace])),
      lift.play(fadeOut(from, motion.dialogOut[pace])),
    ]).then(() => {
      if (gone) {
        return;
      }
      props.onClose();
      if (!isGone()) {
        leaving.set(false);
      }
    });
  };
  createDismissable({
    onDismiss: close,
    enabled: () => props.dismissible !== false && !leaving(),
  });
  const insets = screenInsets();
  const focused = props.modalFocus === true && props.phone !== true;
  const tablet = (): boolean =>
    props.phone !== true && windowSize().width < 1200;
  const sheetChrome = (): boolean =>
    Boolean(props.phone) && props.phonePage !== true;
  const sideDrawer = (): boolean => Boolean(props.side) && props.phone !== true;
  const centred = (): boolean => props.phone !== true && props.side !== true;
  const stepHeader = (): boolean => Boolean(props.stepHeader) && centred();
  const titleHeight = (): number | undefined => {
    if (sheetChrome()) {
      return props.plainSheetHeader === true
        ? headerHeight.plainSheet
        : headerHeight.sheet;
    }
    return stepHeader() ? headerHeight.step : undefined;
  };
  const popupStyle = (): ViewStyle => ({
    width: props.phone === true ? "100%" : (props.width ?? dialogWidth.md),
    maxWidth: "100%",
    maxHeight: "100%",
    height: props.height,
    backgroundColor: color().canvas,
    borderWidth: props.phonePage === true || sideDrawer() ? 0 : 1,
    borderLeftWidth: props.phonePage === true ? 0 : 1,
    borderColor: centred() ? color().border : color().strong,
    borderRadius: centred() ? radius.lg : undefined,
    overflow: "hidden",
    boxShadow: centred() ? shadow().modal : undefined,
    ...(props.compact === true ? { padding: space[16] } : {}),
    ...props.panelStyle,
    ...lift.style(),
    pointerEvents: leaving() ? "none" : "auto",
  });
  // A single scrim keeps the surrounding workspace still, including under a nested dialog.
  const backdropColor = (): string => {
    if (props.phonePage === true) {
      return color().canvas;
    }
    return props.phone === true || props.side === true || tablet()
      ? color().sheetScrim
      : color().scrim;
  };
  const panel = (): JSX.Element => (
    <WindowChrome.Provider value={() => noWindowChrome}>
      <Regular>
        <View
          testID="modal-backdrop"
          style={{
            ...fill,
            backgroundColor: backdropColor(),
            ...shade.style(),
            pointerEvents: leaving() ? "none" : "auto",
          }}
          onPress={props.dismissible === false ? undefined : close}
        />
        <View
          role="dialog"
          accessibilityLabel={props.title}
          style={popupStyle()}
        >
          <If when={props.sheet}>
            <View
              style={{
                height: props.plainSheetHeader === true ? space[16] : space[20],
                paddingTop: props.plainSheetHeader === true ? space[8] : 0,
                alignItems: "center",
                justifyContent:
                  props.plainSheetHeader === true ? "flex-start" : "center",
                flexShrink: 0,
              }}
            >
              <View
                style={{
                  width: grabberWidth,
                  height: space[4],
                  backgroundColor: color().strong,
                  borderRadius: radius.pill,
                }}
              />
            </View>
          </If>
          <If when={props.hideHeader !== true && props.compact}>
            <View style={{ ...row, gap: space[12], flexShrink: 0 }}>
              <Label
                weight={props.titleWeight ?? weight.strong}
                style={{ flex: 1 }}
              >
                {props.title}
              </Label>
              {props.headerActions}
              <If when={props.dismissible !== false}>
                <CloseButton
                  onPress={close}
                  iconSize={icon.md}
                  style={{ marginVertical: -space[4], marginRight: -space[4] }}
                />
              </If>
            </View>
          </If>
          <If when={props.hideHeader !== true && props.compact !== true}>
            <Header
              title={props.title}
              subtitle={props.subtitle}
              subtitleTone={props.subtitleTone}
              layout={props.phone === true ? "phone" : "desktop"}
              inset={
                sheetChrome()
                  ? space[16]
                  : sideDrawer()
                    ? space[12]
                    : stepHeader()
                      ? space[20]
                      : space[16]
              }
              end={
                sheetChrome() || sideDrawer() || props.phonePage === true
                  ? space[8]
                  : stepHeader()
                    ? space[16]
                    : space[8]
              }
              height={titleHeight()}
              divider={!(sheetChrome() && props.plainSheetHeader === true)}
              background={sideDrawer() ? "surface" : undefined}
              titleVariant={
                sheetChrome() || sideDrawer() || stepHeader()
                  ? "body"
                  : undefined
              }
              titleWeight={
                sheetChrome() || sideDrawer() || stepHeader()
                  ? weight.strong
                  : undefined
              }
              dialog={props.phonePage !== true}
              onBack={props.phonePage === true ? close : undefined}
            >
              <View style={{ flex: 1 }} />
              {props.headerActions}
              <If
                when={props.dismissible !== false && props.phonePage !== true}
              >
                <CloseButton
                  onPress={close}
                  size={sheetChrome() ? control.lg : undefined}
                  iconSize={icon.md}
                />
              </If>
            </Header>
          </If>
          {props.children}
        </View>
      </Regular>
    </WindowChrome.Provider>
  );
  if (focused) {
    return (
      <NativeDialog
        accessibilityLabel={props.title}
        style={{ ...fill, alignItems: "center", justifyContent: "center" }}
        animation="none"
        closeOnEscape={false}
        closeOnBackdropPress={false}
        leaving={leaving()}
        phone={props.phone}
        onOpenChange={({ open }) => {
          if (!open) {
            close();
          }
        }}
      >
        {panel()}
      </NativeDialog>
    );
  }
  const dialog = (overlay: boolean): JSX.Element => (
    <View
      style={{
        ...fill,
        paddingTop: overlay ? insets().top : 0,
        paddingBottom: overlay ? insets().bottom : 0,
        paddingLeft: overlay ? insets().left : 0,
        paddingRight: overlay ? insets().right : 0,
        zIndex: layer.modal,
        alignItems: props.side === true ? "flex-end" : "center",
        justifyContent: props.phone === true ? "flex-end" : "center",
      }}
    >
      {panel()}
    </View>
  );
  const { Notices, depth: modalDepth } = useDialogLayer();
  return (
    <Each of={[Boolean(props.overPhoneNavigation) || props.phone !== true]}>
      {(overlay) =>
        overlay() ? (
          <>
            <Overlay style={fill}>
              <useDialogDepth.Provider value={modalDepth}>
                {dialog(true)}
              </useDialogDepth.Provider>
            </Overlay>
            <Notices
              active={!leaving()}
              phone={props.phone}
              depth={modalDepth()}
            />
          </>
        ) : (
          dialog(false)
        )
      }
    </Each>
  );
}

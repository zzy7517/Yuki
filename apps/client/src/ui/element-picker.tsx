import {
  type ViewRef,
  appInfo,
  cleanup,
  Clipboard,
  context,
  effect,
  keymap,
  Overlay,
  platform,
  signal,
  Storage,
  Text,
  View,
  windowSize,
  type JSX,
} from "nsh";

import { useText } from "../i18n";
import { colors, textFaces } from "./theme";
import { border, radius, space } from "./tokens";
import { readStored } from "../services/stored";

const storageKey = "yuki.appearance.element-picker";

interface Target {
  component: string;
  source: string;
  measure: () => ReturnType<ViewRef["measure"]> | undefined;
}

export const ElementPicking = context<
  ReturnType<typeof createElementPicker> | undefined
>(undefined);

export function createElementPicker() {
  const enabled = signal(platform.os === "web" && appInfo().development);
  const hovered = signal<Target | undefined>();
  const bounds = signal<Awaited<ReturnType<ViewRef["measure"]>>>(null);
  const notice = signal<"pickerCopied" | "pickerCopyFailed" | undefined>();
  let timeout: number | undefined;
  let changed = false;
  let copyGeneration = 0;
  const invalidateCopy = (): void => {
    ++copyGeneration;
    clearTimeout(timeout);
  };

  void readStored(storageKey)
    .then((value) => {
      if (!changed && value !== null) {
        enabled.set(value === "true");
      }
    })
    .catch(() => {});

  async function copy(target: Target): Promise<void> {
    if (!enabled()) {
      return;
    }
    const generation = ++copyGeneration;
    let result: "pickerCopied" | "pickerCopyFailed" = "pickerCopied";
    try {
      await Clipboard.writeText(
        `<${target.component}>\n${target.source}#${target.component}`,
      );
    } catch {
      result = "pickerCopyFailed";
    }
    if (generation !== copyGeneration) {
      return;
    }
    notice.set(result);
    clearTimeout(timeout);
    timeout = setTimeout(() => {
      notice.set(undefined);
    }, 1400);
  }

  effect(() => {
    const target = enabled() ? hovered() : undefined;
    bounds.set(null);
    if (!target) {
      return;
    }
    let stale = false;
    void target
      .measure()
      ?.then((value) => {
        if (!stale) {
          bounds.set(value);
        }
      })
      .catch(() => {});
    const unbind = keymap.bind("mod+c", () => void copy(target));
    cleanup((): void => {
      stale = true;
      unbind();
    });
  });
  cleanup(() => {
    changed = true;
    invalidateCopy();
  });

  return {
    enabled,
    hovered,
    bounds,
    notice,
    copy,
    set(value: boolean): void {
      changed = true;
      invalidateCopy();
      enabled.set(value);
      hovered.set(undefined);
      notice.set(undefined);
      void Storage.setItem(storageKey, String(value)).catch(() => {});
    },
  };
}

/** Names the TSX definition so copied source stays valid after formatting. */
export function pickerTarget(component: string, source: string, touch = true) {
  const picker = ElementPicking();
  let view: ViewRef | undefined;
  const target = { component, source, measure: () => view?.measure() };
  const clear = (): void => {
    if (picker?.hovered() === target) {
      picker.hovered.set(undefined);
    }
  };
  if (picker) {
    cleanup(clear);
  }
  return {
    ref: (ref: ViewRef) => {
      view = ref;
    },
    onMouseEnter: () => {
      if (picker?.enabled() === true) {
        picker.hovered.set(target);
      }
    },
    onMouseLeave: clear,
    get onLongPress() {
      if (touch && picker?.enabled() === true && windowSize().width < 600) {
        return () => void picker.copy(target);
      }
      return undefined;
    },
  };
}

export function ElementPickerOverlay(): JSX.Element {
  const picker = ElementPicking();
  const type = textFaces();
  const color = colors();
  const text = useText();
  if (!picker) {
    return null;
  }
  return (
    <If when={picker.enabled() && (picker.bounds() || picker.notice())}>
      <Overlay
        style={{
          position: "absolute",
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          pointerEvents: "none",
        }}
      >
        <If when={picker.bounds()}>
          {(target) => (
            <View
              style={{
                position: "absolute",
                pointerEvents: "none",
                top: target().pagePosition.y,
                left: target().pagePosition.x,
                width: target().bounds.size.width,
                height: target().bounds.size.height,
                borderWidth: border.hair,
                borderColor: color().blue,
              }}
            />
          )}
        </If>
        <If when={picker.notice()}>
          {(message) => (
            <View
              role="alert"
              style={{
                position: "absolute",
                pointerEvents: "none",
                bottom: 76,
                right: space[16],
                padding: space[8],
                backgroundColor: color().button,
                borderRadius: radius.md,
              }}
            >
              <Text
                style={{
                  color: color().buttonInk,
                  fontSize: type("small").size,
                }}
              >
                {text(message())}
              </Text>
            </View>
          )}
        </If>
      </Overlay>
    </If>
  );
}

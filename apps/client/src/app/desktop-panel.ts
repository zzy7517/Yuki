import { signal, Storage } from "nsh";
import { classic, Skin } from "../components/window-style";

function preference(
  key: string,
  initial: boolean,
): { open(): boolean; set(value: boolean): void } {
  const open = signal(initial);
  let loaded = false;
  let edited = false;
  return {
    open(): boolean {
      if (!loaded) {
        loaded = true;
        void Storage.getItem(key)
          .then((value) => {
            if (!edited && value !== null) {
              open.set(value === "true");
            }
          })
          .catch(() => {});
      }
      return open();
    },
    set(value: boolean): void {
      edited = true;
      open.set(value);
      void Storage.setItem(key, String(value)).catch(() => {});
    },
  };
}

// Explorer starts with two panes. Opening a task there must not change the
// choice the reader made in the regular workspace, or vice versa.
const regular = preference("eta.panel.open", true);
const explorer = preference("eta.panel.explorer.open", false);

export function useDesktopPanel(): {
  open: () => boolean;
  set: (value: boolean) => void;
} {
  const skin = Skin();
  const current = (): { open(): boolean; set(value: boolean): void } =>
    classic(skin()) ? explorer : regular;
  return {
    open: (): boolean => current().open(),
    set: (value: boolean): void => current().set(value),
  };
}

import { signal, Storage } from "nsh";
import { readStored } from "../services/stored";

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
        void readStored(key)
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

const panel = preference("yuki.panel.open", true);
const sidebarCollapsed = preference("yuki.sidebar.collapsed", false);

export function useDesktopPanel(): {
  open(): boolean;
  set(value: boolean): void;
} {
  return panel;
}

export function useDesktopSidebarCollapsed(): {
  open(): boolean;
  set(value: boolean): void;
} {
  return sidebarCollapsed;
}

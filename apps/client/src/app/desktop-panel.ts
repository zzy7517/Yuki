import { signal, Storage } from "nsh";

function preference(key: string, initial: boolean) {
  const open = signal(initial);
  let loaded = false;
  let edited = false;
  return {
    open() {
      if (!loaded) {
        loaded = true;
        void Storage.getItem(key)
          .then((value) => {
            if (!edited && value !== null) open.set(value === "true");
          })
          .catch(() => {});
      }
      return open();
    },
    set(value: boolean) {
      edited = true;
      open.set(value);
      void Storage.setItem(key, String(value)).catch(() => {});
    },
  };
}

const panel = preference("eta.panel.open", true);

export function useDesktopPanel() {
  return panel;
}

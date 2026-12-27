import { cleanup, signal, untracked } from "nsh";

/** One read at a time for this selection. Retiring its effect invalidates late replies. */
export function marketRead() {
  const state = signal<"idle" | "loading" | "failed">("idle");
  let current: (() => Promise<void>) | undefined;

  function start<T>(
    request: () => Promise<T>,
    accept: (result: T) => void,
  ): void {
    const load = async (): Promise<void> => {
      if (untracked(state) === "loading") {
        return;
      }
      state.set("loading");
      try {
        const result = await request();
        if (current !== load) {
          return;
        }
        state.set("idle");
        accept(result);
      } catch {
        if (current === load) {
          state.set("failed");
        }
      }
    };
    current = load;
    cleanup(() => {
      current = undefined;
      state.set("idle");
    });
    void load();
  }
  return {
    start,
    refresh: () => void current?.(),
    busy: () => state() === "loading",
    failed: () => state() === "failed",
  };
}

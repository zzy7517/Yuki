import type { AsyncTestBody } from "./nsh-async";
import { type App, type Clock, test as registerTest } from "nsh/test";

// nsh awaits async tests, though its generated signature declares a void callback.
export const test: (name: string, body: AsyncTestBody) => void = registerTest;

export function manualClock(app: App): Clock {
  const { clock } = app;
  if (clock === null) {
    throw new Error("Expected a manual clock");
  }
  return clock;
}

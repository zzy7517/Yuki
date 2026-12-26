/*
 * `@yuki/remote`: the program bundled by `scripts/remote.mjs` and run over SSH.
 * Retain the existing protocol exports for older consumers.
 */
export * from "@yuki/remote-protocol";
export type { DaemonEnd, DaemonOptions } from "./daemon/daemon";

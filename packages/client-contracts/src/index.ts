/** Client business vocabulary. No server, kernel, harness or SDK dependencies. */
import type {
  HelloFrame as WireHelloFrame,
  ServerFrame as WireServerFrame,
} from "@yuki/client-wire-proto";
import type { MountedPlugin, ViewDiagnostics } from "./types";

export * from "./artifacts";
export * from "./ask";
export * from "./browser";
export * from "./browser-parse";
export * from "./captain";
export * from "./channels";
export * from "./collaboration";
export * from "./context-usage";
export type * from "./data";
export * from "./host-launcher";
export * from "./host-plugins";
export * from "./inbox";
export * from "./link";
export * from "./mcp";
export * from "./memory";
export * from "./openui-lang";
export * from "./operations";
export * from "./operation-catalog";
export type * from "./library";
export * from "./layerfs";
export * from "./places";
export * from "./product";
export type * from "./memory-settings";
export * from "./agent-runtime";
export type * from "./agent-requests";
export type * from "./machine-requests";
export * from "./upgrade";
export type * from "./relay";
export * from "./attachments";
export type * from "./project-requests";
export type * from "./conversation-requests";
export * from "./prompt-shortcuts";
export * from "./providers";
export * from "./resources";
export * from "./routines";
export * from "./run";
export * from "./runtime-inventory";
export * from "./runtime-profiles";
export * from "./rust-acceleration";
export * from "./schedules";
export * from "./skill-files";
export * from "./skill-library";
export * from "./state-targets";
export * from "./provider-brands";
export * from "./subscription-usage";
export * from "./swarms";
export * from "./system-notice";
export * from "./task-order";
export * from "./task-workspace";
export * from "./workspace-search";
export * from "./tasks";
export * from "./task-activity";
export * from "./task-requests";
export type * from "./task-usage";
export * from "./dispatch-tiers";
export * from "./thinking";
export * from "./workspaces";
export type * from "./types";
export * from "./usage";

/** The existing hello payload, specialized without coupling the pipe to business types. */
export type HelloFrame = WireHelloFrame<MountedPlugin, ViewDiagnostics>;
export type ServerFrame = Exclude<WireServerFrame, WireHelloFrame> | HelloFrame;

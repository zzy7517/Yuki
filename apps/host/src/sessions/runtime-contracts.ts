/*
 * Host-local runtime & session contract types and lightweight capability/error
 * guards decoupled from legacy runtime adapter packages.
 *
 * Core types derive directly from `@yuki/runtimes` (`Seat["runtime"]`, contracts)
 * so `@yuki/host` stays structurally aligned with `@yuki/runtimes` and
 * `@yuki/remote-protocol`.
 */
import type {
  AvailableInstallation,
  RefusedSessionOptions,
  Seat,
} from "@yuki/runtimes";

export type {
  AvailableInstallation,
  CommandEntry,
  ContextBreakdown,
  ContextUsage,
  CredentialProblem,
  FailureClass,
  GoalSetOptions,
  InputImage,
  InputOrigin,
  ListModelsResult,
  McpServer,
  RefusedSessionOptions,
  TokenTotals,
  ToolOutputPart,
} from "@yuki/runtimes";

export type Runtime = Seat["runtime"];
export type InstallationProbeOptions = NonNullable<
  Parameters<NonNullable<Runtime["installation"]>>[0]
>;
export type InstallationSnapshot = Awaited<
  ReturnType<NonNullable<Runtime["installation"]>>
>;
export type Session = Awaited<ReturnType<Runtime["session"]>>;
export type SessionOptions = Parameters<Runtime["session"]>[1];

export type RawEvent = ReturnType<Session["records"]>[number];
export type Frame = Extract<RawEvent, { readonly kind: "frame" }>;
export type RequestRecord = Extract<RawEvent, { readonly kind: "request" }>;
export type ResponseRecord = Extract<RawEvent, { readonly kind: "response" }>;
export type RequestDirection = RequestRecord["direction"];
export type RequestBody = RequestRecord["body"];
export type ResponseBody = ResponseRecord["body"];
export type FrameBody = Frame["body"];
export type RuntimeEventBody = FrameBody["events"][number];

export type EventObserver = Parameters<Session["events"]>[0];
export type Event = Parameters<EventObserver>[0];
export type EventsOptions = NonNullable<Parameters<Session["events"]>[1]>;
export type RawEventObserver = Parameters<Session["rawEvents"]>[0];
export type Cursor = NonNullable<Parameters<Session["rawEvents"]>[1]>;
export type Unsubscribe = ReturnType<Session["rawEvents"]>;
export type SessionGraph = ReturnType<Session["graph"]>;
export type SessionNode = SessionGraph["nodes"][number];
export type SessionEdge = SessionGraph["edges"][number];
export type SessionPlacement = NonNullable<Session["placement"]>;
export type SessionCapabilities = Session["capabilities"];
export type AgentStatus = ReturnType<Session["status"]>["value"];
export interface QueryResult<T> {
  readonly value: T;
  readonly seq: number;
}

export type ControlOutcome = Awaited<ReturnType<Session["abort"]>>;
export type ControlResult = Pick<ControlOutcome, "request" | "response">;
export type RejectionCode = Extract<
  ControlOutcome,
  { readonly kind: "rejected" }
>["code"];
export type ControlAction = Extract<
  Event,
  { readonly kind: "control_rejected" }
>["action"];
export type PromptOptions = NonNullable<Parameters<Session["prompt"]>[1]>;
export type InputOptions = NonNullable<Parameters<Session["queue"]>[1]>;
export type DeliverOptions = NonNullable<Parameters<Session["deliver"]>[1]>;
export type DeliverResult = Awaited<ReturnType<Session["deliver"]>>;
export type SteerOrQueueResult = Awaited<ReturnType<Session["steerOrQueue"]>>;
export type SessionUsage = ReturnType<Session["usage"]>["value"];
export type TurnOutcome = Extract<
  Event,
  { readonly kind: "turn_ended" }
>["outcome"];
export type CompactionOutcome = Awaited<
  ReturnType<NonNullable<Session["compact"]>>
>;
export type SessionResources = NonNullable<
  Awaited<ReturnType<NonNullable<Session["resources"]>>>
>;
export type GoalControl = NonNullable<Session["goal"]>;

export type RuntimeBrand = Runtime["brand"];
export type RuntimePlatform = NonNullable<Runtime["verifiedPlatforms"]>[number];
export type PlacementRequest = Runtime["placement"];
export type ResumedSessionOptions = NonNullable<
  Runtime["resumedSessionOptions"]
>;
export type McpToolsListChanged = NonNullable<Runtime["mcpToolsListChanged"]>;
export type ManualCompaction = NonNullable<Runtime["manualCompaction"]>;
export type SessionCapabilityDeclaration = ReturnType<
  NonNullable<Runtime["sessionCapabilities"]>
>;

export type AuthStatus = Awaited<
  ReturnType<NonNullable<Runtime["authStatus"]>>
>;
export type AuthStatusOptions = NonNullable<
  Parameters<NonNullable<Runtime["authStatus"]>>[1]
>;
export type ModelLister = NonNullable<Runtime["listModels"]>;
export type ListModelsOptions = NonNullable<Parameters<ModelLister>[1]>;

export type InventoryOptions = NonNullable<Parameters<Runtime["skills"]>[1]>;
export type SkillInventoryResult = Awaited<ReturnType<Runtime["skills"]>>;
export type SkillEntry = Extract<
  SkillInventoryResult,
  { readonly kind: "ok" }
>["items"][number];
export type ToolEntry = Extract<
  Awaited<ReturnType<Runtime["tools"]>>,
  { readonly kind: "ok" }
>["items"][number];
export type McpServerEntry = Extract<
  Awaited<ReturnType<Runtime["mcpServers"]>>,
  { readonly kind: "ok" }
>["items"][number];

export type InventoryResult<T> =
  | {
      readonly kind: "ok";
      readonly scope: Extract<
        SkillInventoryResult,
        { readonly kind: "ok" }
      >["scope"];
      readonly observedAt: string;
      readonly view: Extract<
        SkillInventoryResult,
        { readonly kind: "ok" }
      >["view"];
      readonly items: readonly T[];
      readonly partial: boolean;
    }
  | Exclude<SkillInventoryResult, { readonly kind: "ok" }>;

export type InventoryReader<T> = (
  installation: AvailableInstallation,
  options?: InventoryOptions,
) => Promise<InventoryResult<T>>;

/**
 * Merge a runtime's static `refusedSessionOptions` and `manualCompaction`
 * declarations with installation-specific `sessionCapabilities(installation)`.
 */
export function installedSessionCapabilities(
  runtime: Pick<
    Runtime,
    "refusedSessionOptions" | "manualCompaction" | "sessionCapabilities"
  >,
  installation: AvailableInstallation,
): SessionCapabilityDeclaration {
  const declared = runtime.sessionCapabilities?.(installation) ?? {};
  const refused: RefusedSessionOptions = {
    ...runtime.refusedSessionOptions,
    ...declared.refusedSessionOptions,
  };
  const manualCompaction =
    declared.manualCompaction ?? runtime.manualCompaction;
  return {
    ...declared,
    ...(Object.keys(refused).length === 0
      ? {}
      : { refusedSessionOptions: refused }),
    ...(manualCompaction === undefined ? {} : { manualCompaction }),
  };
}

/** Structural check matching both local and upstream `UnsupportedOptionError` instances. */
export function isUnsupportedOptionError(
  error: unknown,
): error is Error & { readonly option: string } {
  return (
    error instanceof Error &&
    error.name === "UnsupportedOptionError" &&
    "option" in error &&
    typeof error.option === "string"
  );
}

/** Structural check matching both local and upstream `SessionNotFoundError` instances. */
export function isSessionNotFoundError(
  error: unknown,
): error is Error & { readonly sessionId: string } {
  return (
    error instanceof Error &&
    error.name === "SessionNotFoundError" &&
    "sessionId" in error &&
    typeof error.sessionId === "string"
  );
}

/** Structural check matching both local and upstream `SessionUnavailableError` instances. */
export function isSessionUnavailableError(
  error: unknown,
): error is Error & { readonly sessionId: string; readonly reason: string } {
  return (
    error instanceof Error &&
    error.name === "SessionUnavailableError" &&
    "sessionId" in error &&
    typeof error.sessionId === "string" &&
    "reason" in error &&
    typeof error.reason === "string"
  );
}

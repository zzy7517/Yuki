import { isOneOf } from "@yuki/json";
import { ErrorCode, type SessionOpening } from "@yuki/remote-protocol";
import type {
  AvailableInstallation,
  RefusedSessionOptions,
  Seat,
} from "@yuki/runtimes";
import type { DaemonRuntime } from "./daemon-lifecycle";
import { badRequest, Refused } from "./errors";
import { availableInstallation } from "./rpc";

type Runtime = Seat["runtime"];
type SessionCapabilityDeclaration = ReturnType<
  NonNullable<Runtime["sessionCapabilities"]>
>;

function installedSessionCapabilities(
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

export type Refusals = NonNullable<Runtime["refusedSessionOptions"]>;
export interface SessionPreparation {
  instance: Pick<DaemonRuntime["instance"], "at" | "options" | "log">;
  machine: Pick<DaemonRuntime["machine"], "services" | "library" | "login">;
  params: SessionOpening;
}

export interface Capabilities {
  runtime: Runtime;
  installation: AvailableInstallation;
  refused: Refusals;
  supportsStdio: boolean;
}

export function runtimeCapabilities({
  machine: { services },
  params,
}: SessionPreparation): Capabilities {
  const { runtimeId, placement } = params;
  const found = services.registry.get(runtimeId);
  if (found === undefined) {
    throw new Refused(
      ErrorCode.unknown_runtime,
      `no runtime ${runtimeId} on this machine`,
      { runtimes: services.registry.list().map((each) => each.id) },
    );
  }

  if (
    placement !== undefined &&
    !isOneOf(placement, ["auto", "shared", "isolated"])
  ) {
    throw badRequest("Unknown session placement");
  }
  const runtime =
    placement === undefined || placement === "auto"
      ? found
      : found.withPlacement(placement);
  const installation = availableInstallation(
    params.installation,
    "session.start",
  );
  const caps = installedSessionCapabilities(runtime, installation);
  const { mcpTransports } = caps;
  return {
    runtime,
    installation,
    refused: caps.refusedSessionOptions ?? {},
    supportsStdio:
      mcpTransports === undefined || mcpTransports.includes("stdio"),
  };
}

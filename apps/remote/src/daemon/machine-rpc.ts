import { isRecord } from "@yuki/json";
import type { DictationInput } from "@yuki/client-contracts";
import type { MethodName } from "@yuki/remote-protocol";
import type { SessionResourceMonitor } from "../monitor";
import { badRequest } from "./errors";
import type { machineLibrary } from "@yuki/machine-library";
import {
  parseRemoteProfileRef,
  rpcGroup,
  text,
  type Handling,
  type Transport,
} from "./rpc";
import type { Services } from "./services";

type MachineMethod = Extract<
  MethodName,
  `machine.${string}` | `runtime.${string}`
>;

const dictationInput = (raw: unknown): DictationInput => {
  if (!isRecord(raw)) {
    throw badRequest("input must be an object");
  }
  const input = raw;
  if (input.kind === "sources") {
    return { kind: "sources" };
  }
  if (input.kind !== "transcribe") {
    throw badRequest("input.kind must be sources or transcribe");
  }
  const location = input.location;
  if (
    location !== "cloud" &&
    location !== "host-local" &&
    location !== "unknown"
  ) {
    throw badRequest("input.location must be cloud, host-local or unknown");
  }
  return {
    kind: "transcribe",
    id: text(input, "id"),
    location,
    data: text(input, "data"),
  };
};

export function machineHandlers(
  transport: Transport,
  services: Services,
  library: ReturnType<typeof machineLibrary>,
  resourceMonitor: SessionResourceMonitor,
): Record<MachineMethod, Handling> {
  return rpcGroup<MachineMethod>(transport, {
    "machine.resources": async ({ reply }) => {
      reply(await resourceMonitor.sample());
    },
    "runtime.inventory": async ({ params, reply }) => {
      reply(await services.inventory(text(params, "runtimeId")));
    },
    "runtime.commands": async ({ params, reply }) => {
      reply(
        await services.commands(
          text(params, "runtimeId"),
          params.installation,
          params.cwd,
        ),
      );
    },
    "runtime.skills": async ({ params, reply }) => {
      reply(
        await services.skills(
          text(params, "runtimeId"),
          params.installation,
          params.cwd,
        ),
      );
    },
    "runtime.mcpServers": async ({ params, reply }) => {
      reply(
        await services.mcpServers(
          text(params, "runtimeId"),
          params.installation,
          params.cwd,
        ),
      );
    },
    "runtime.dictation": async ({ params, reply }) => {
      const runtime = services.registry.get(text(params, "runtimeId"));
      if (!runtime) {
        throw badRequest("Unknown runtime");
      }
      const cwd = text(params, "cwd");
      const input = dictationInput(params.input);
      const { dictate } = await import("@yuki/runtimes");
      reply(await dictate(runtime, cwd, input));
    },
    "runtime.tools": async ({ params, reply }) => {
      reply(
        await services.tools(
          text(params, "runtimeId"),
          params.installation,
          params.cwd,
        ),
      );
    },
    "runtime.models": async ({ params, reply }) => {
      reply(
        await services.models(text(params, "runtimeId"), params.installation),
      );
    },
    "runtime.library": async ({ params, reply }) => {
      reply(await library.request(params));
    },
    "runtime.admin": async ({ params, reply }) => {
      reply(
        await services.admin(
          text(params, "runtimeId"),
          params.request,
          parseRemoteProfileRef(params.profile),
        ),
      );
    },
    "runtime.profilePrepare": async ({ params, reply }) => {
      reply(
        await services.profilePrepare(
          text(params, "runtimeId"),
          text(params, "profileId"),
          params.sharedHostAssets === true,
        ),
      );
    },
    "runtime.profileRemove": async ({ params, reply }) => {
      reply(
        await services.profileRemove(
          text(params, "runtimeId"),
          text(params, "profileId"),
          params.force === true,
        ),
      );
    },
    "runtime.magpieCards": async ({ params, reply }) => {
      reply(
        await services.magpieCards(
          typeof params.enabled === "boolean" && params.enabled,
          process.env,
          typeof params.refreshId === "string" ? params.refreshId : undefined,
        ),
      );
    },
    "runtime.accountUsage": async ({ params, reply }) => {
      reply(
        await services.accountUsage(
          text(params, "runtimeId"),
          params.timeoutMs,
          parseRemoteProfileRef(params.profile),
        ),
      );
    },
    "runtime.authStatus": async ({ params, reply }) => {
      reply(
        await services.authStatus(
          text(params, "runtimeId"),
          params.installation,
        ),
      );
    },
  });
}

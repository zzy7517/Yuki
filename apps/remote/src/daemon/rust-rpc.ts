import type { MethodName } from "@yuki/remote-protocol";
import { rpcGroup, type Handling, type Transport } from "./rpc";
import type { Services } from "./services";

type RustMethod = Extract<MethodName, `rust.${string}`>;

export function rustHandlers(
  transport: Transport,
  services: Services,
): Record<RustMethod, Handling> {
  return rpcGroup<RustMethod>(transport, {
    "rust.status": async ({ reply, params }) => {
      reply(await services.rustStatus(params.checkLatest === true));
    },
    "rust.install": async ({ reply, params }) => {
      reply(
        await services.rustInstall(
          typeof params.version === "string" ? params.version : undefined,
        ),
      );
    },
    "rust.update": async ({ reply, params }) => {
      reply(
        await services.rustUpdate(
          typeof params.version === "string" ? params.version : undefined,
        ),
      );
    },
    "rust.rollback": async ({ reply, params }) => {
      reply(
        await services.rustRollback(
          typeof params.version === "string" ? params.version : undefined,
        ),
      );
    },
    "rust.uninstall": async ({ reply, params }) => {
      reply(await services.rustUninstall(params.removeCache === true));
    },
  });
}

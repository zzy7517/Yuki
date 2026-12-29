/**
 * Wire RPC & eager state-target registration for Swarm mode (`swarms.*`).
 *
 * Security invariant: all mutating Wire RPCs (`swarms.post`, `swarms.kill`,
 * `swarms.end`) construct `actor = { kind: "you" }` server-side; clients can
 * never impersonate a swarm member or pass `as`.
 *
 * AST parity: every `publish(wire, "swarms", ...)` and `op(wire, "swarms", ...)`
 * call uses literal target and action names matching `@yuki/client-contracts`.
 */
import type { SwarmChangedEvent } from "@yuki/client-contracts";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import { op, publish } from "@yuki/host-core/wire";
import type { SwarmService } from "./service";
import type { SwarmActor } from "./types";

const YOU_ACTOR: SwarmActor = { kind: "you" };

/** Register the eager `swarms` state target, all 5 `swarms.*` ops, and `swarm_changed` events. */
export function registerSwarmWire(
  wire: Wire,
  service: SwarmService,
): () => void {
  const offs: (() => void)[] = [
    publish(
      wire,
      "swarms",
      { list: () => service.summaries() },
      { eager: true },
    ),
    op(wire, "swarms", "list", (args) => ({
      swarms: service.list(args.optionalInteger("limit")),
    })),
    op(wire, "swarms", "get", (args) =>
      service.snapshot({
        conversationId: args.optionalString("conversationId"),
        swarmId: args.optionalString("swarmId"),
        etag: args.optionalString("etag"),
      }),
    ),
    op(wire, "swarms", "post", (args) =>
      service.post(YOU_ACTOR, {
        swarmId: args.string("swarmId"),
        text: args.string("text"),
        channel: args.optionalString("channel"),
      }),
    ),
    op(wire, "swarms", "kill", async (args) => {
      const result = await service.kill(YOU_ACTOR, {
        swarmId: args.string("swarmId"),
        name: args.string("name"),
      });
      return result;
    }),
    op(wire, "swarms", "end", async (args) => {
      const result = await service.end(YOU_ACTOR, {
        swarmId: args.string("swarmId"),
        summary: args.optionalString("summary"),
      });
      return result;
    }),
    service.onChange((event: SwarmChangedEvent) => {
      wire.pushNow("swarms");
      wire.event("swarms", "swarm_changed", event, false);
    }),
  ];

  return (): void => {
    for (const off of offs) {
      off();
    }
  };
}

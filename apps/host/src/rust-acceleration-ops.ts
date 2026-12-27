import { type RustAccelerationService } from "./rust-acceleration";
import { op, Refusal } from "@yuki/host-core/wire";
import { type Wire } from "@yuki/host-core/pipe/wire-service";

interface RustAccelerationOpsDeps {
  offs: (() => void)[];
  deps: { rustAcceleration: RustAccelerationService };
  wire: Wire;
}

export function registerRustAccelerationOps({
  offs,
  deps,
  wire,
}: RustAccelerationOpsDeps): void {
  offs.push(deps.rustAcceleration.register());
  offs.push(
    op(
      wire,
      "rustAcceleration",
      "status",
      async (args) => ({
        host: await deps.rustAcceleration.status(
          args.nullableString("machineId"),
          { checkLatest: args.optionalBoolean("checkLatest") === true },
        ),
      }),
      { unordered: true },
    ),
  );
  offs.push(
    op(
      wire,
      "rustAcceleration",
      "setEnabled",
      async (args) => {
        const enabled = args.optionalBoolean("enabled");
        if (enabled === undefined) {
          throw new Refusal(
            "invalid_args",
            "rustAcceleration.setEnabled needs enabled (true or false)",
          );
        }
        return {
          host: await deps.rustAcceleration.setEnabled(
            args.nullableString("machineId"),
            enabled,
          ),
        };
      },
      { unordered: true },
    ),
  );
  offs.push(
    op(
      wire,
      "rustAcceleration",
      "install",
      async (args) => ({
        host: await deps.rustAcceleration.install(
          args.nullableString("machineId"),
          args.optionalString("version"),
        ),
      }),
      { unordered: true },
    ),
  );
  offs.push(
    op(
      wire,
      "rustAcceleration",
      "update",
      async (args) =>
        deps.rustAcceleration.update(
          args.nullableString("machineId"),
          args.optionalString("version"),
        ),
      { unordered: true },
    ),
  );
  offs.push(
    op(
      wire,
      "rustAcceleration",
      "rollback",
      async (args) => ({
        host: await deps.rustAcceleration.rollback(
          args.nullableString("machineId"),
          args.optionalString("version"),
        ),
      }),
      { unordered: true },
    ),
  );
  offs.push(
    op(
      wire,
      "rustAcceleration",
      "uninstall",
      async (args) => ({
        host: await deps.rustAcceleration.uninstall(
          args.nullableString("machineId"),
          args.optionalBoolean("removeCache") === true,
        ),
      }),
      { unordered: true },
    ),
  );
}

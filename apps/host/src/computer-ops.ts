/**
 * The `computerUse.*` operations (`@yuki/client-contracts`, `computer-use.ts`): what the settings
 * page and its switches read and do. `status` is declared wherever the host is a Mac's. The six
 * that need the helper are declared wherever one is to be had, before anything is started: the
 * helper is started by what needs it, and asking for the status is one such thing. A call that
 * reaches a helper that will not come, or speaks another protocol, is refused with its code.
 * The state is published under the same target, as `status` and `apps`.
 *
 * What each answers is the status again, so a page is never a call behind what it just did. The
 * answers carry codes, never words for a person: the client words them. The proof code in every
 * answer is the one code the settings page shows for as long as the host runs, the same one the
 * state pushes: a client holding it is never retired by another's refresh.
 */
import type { ComputerUseStatus } from "@yuki/client-contracts";
import { op, publish, Refusal } from "@yuki/host-core/wire";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import type { ComputerUse } from "./computer";

interface ComputerUseOpsDeps {
  /** The disposers of the product, which the operations join. */
  offs: (() => void)[];
  wire: Wire;
  computer: ComputerUse;
}

/** Register `computerUse.status` and the target's state; the six that need a helper when this install has one. */
export function registerComputerUseOps({
  offs,
  wire,
  computer,
}: ComputerUseOpsDeps): () => void {
  const own: (() => void)[] = [
    publish(wire, "computerUse", {
      status: () => computer.status(),
      apps: () => computer.apps(),
    }),
    // A helper not started yet, or one that failed to start, is started in the background when a
    // person asks: what it says of the permissions is what the page's buttons wait for. The code
    // it answers is the page's own, the same one the state holds.
    op(
      wire,
      "computerUse",
      "status",
      (): ComputerUseStatus => {
        computer.wake();
        return computer.status();
      },
      { unordered: true },
    ),
  ];
  if (computer.hasHelper()) {
    own.push(
      op(
        wire,
        "computerUse",
        "requestPermission",
        async (args): Promise<ComputerUseStatus> => {
          const kind = args.string("kind");
          if (kind !== "accessibility" && kind !== "screenRecording") {
            throw new Refusal(
              "invalid_args",
              "computerUse.requestPermission needs kind accessibility or screenRecording",
            );
          }
          const status = await computer.requestPermission({ kind });
          return status;
        },
        { unordered: true },
      ),
      op(
        wire,
        "computerUse",
        "setEnabled",
        (args): ComputerUseStatus => {
          const enabled = args.optionalBoolean("enabled");
          if (enabled === undefined) {
            throw new Refusal(
              "invalid_args",
              "computerUse.setEnabled needs enabled (true or false)",
            );
          }
          return computer.setEnabled({
            enabled,
            proof: args.optionalString("proof"),
          });
        },
        { unordered: true },
      ),
      op(
        wire,
        "computerUse",
        "setApproval",
        (args): ComputerUseStatus => {
          const approval = args.optionalString("approval");
          if (approval !== "ask" && approval !== "auto") {
            throw new Refusal(
              "invalid_args",
              "computerUse.setApproval needs approval ask or auto",
            );
          }
          return computer.setApproval({
            approval,
            proof: args.optionalString("proof"),
          });
        },
        { unordered: true },
      ),
      op(
        wire,
        "computerUse",
        "revokeApp",
        (args): ComputerUseStatus => {
          computer.revokeApp(args.string("bundleId"));
          return computer.status();
        },
        { unordered: true },
      ),
      op(
        wire,
        "computerUse",
        "pause",
        async (args): Promise<ComputerUseStatus> => {
          // Only a person pauses: a session's reason is refused, not read as theirs.
          const reason = pauseReason(args.optionalString("reason"));
          const status = await computer.pause({ reason });
          return status;
        },
        { unordered: true },
      ),
      op(
        wire,
        "computerUse",
        "resume",
        async (args): Promise<ComputerUseStatus> => {
          const proof = args.optionalString("proof");
          const status = await computer.resume({ proof });
          return status;
        },
        { unordered: true },
      ),
    );
  }
  const off = (): void => {
    for (const one of own.splice(0)) {
      one();
    }
  };
  offs.push(off);
  return off;
}

/**
 * The reason a pause is sent with: nothing (the person's), or `user`. A session's is refused:
 * the host never pauses on a session's behalf, and a client that sends it is told so, whatever
 * an older contract let it say.
 */
function pauseReason(reason: string | undefined): "user" | undefined {
  if (reason !== undefined && reason !== "user") {
    throw new Refusal(
      "invalid_args",
      "computerUse.pause takes reason user; nothing pauses for a session",
    );
  }
  return reason;
}

import type { ErrorProblem } from "@yuki/client-wire-proto";

type WireErrorCode =
  /** The host answered with an error; the message is its own. */
  | "server"
  /** There was no connection to ask on, or it dropped before the reply. */
  | "disconnected"
  /** No reply in time. */
  | "timeout";

export class WireError extends Error {
  readonly code: WireErrorCode;
  /** For a failure the host explains with a code (see `ErrorProblem`): what to translate. */
  readonly problem: ErrorProblem | undefined;
  constructor(code: WireErrorCode, message: string, problem?: ErrorProblem) {
    super(message);
    this.name = "WireError";
    this.code = code;
    this.problem = problem;
  }
}

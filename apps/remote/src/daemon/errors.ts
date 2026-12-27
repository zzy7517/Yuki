import { errorMessage, ErrorCode } from "@yuki/remote-protocol";
import { runtimeErrorData } from "@yuki/remote-protocol/runtime-errors";

export interface RefusalShape {
  readonly code: number;
  readonly message: string;
  readonly data?: Record<string, unknown>;
}

/** Thrown by a handler in place of answering. */
export class Refused extends Error {
  readonly shape: RefusalShape;
  constructor(code: number, message: string, data?: Record<string, unknown>) {
    super(message);
    this.shape = { code, message, ...(data === undefined ? {} : { data }) };
  }
}

export const badRequest = (
  message: string,
  data?: Record<string, unknown>,
): Refused => new Refused(ErrorCode.bad_request, message, data);

/** Any error, as the host is told of it. */
export function shapeOf(error: unknown): RefusalShape {
  if (error instanceof Refused) {
    return error.shape;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    "message" in error
  ) {
    return error as RefusalShape;
  }
  return { code: ErrorCode.runtime_error, message: errorMessage(error) };
}

/** Session errors carry the fields the host needs to reconstruct the OAR error. */
export function remoteError(error: unknown): RefusalShape {
  return {
    code: ErrorCode.runtime_error,
    message: errorMessage(error),
    data: runtimeErrorData(error),
  };
}

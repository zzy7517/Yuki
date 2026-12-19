/*
 * How the daemon refuses: a JSON-RPC error with one of this protocol's codes (`protocol.ts`)
 * and, where it helps, data for the host to act on. What oar throws on a session is shaped
 * here too, by the class it is, so that the host can rebuild it there as the same class
 * (the host's thin client runtime, the fourth step's): the words are oar's own, and the data
 * carries what the class knows (`option`, `sessionId`, ...).
 */
import {
  ModelConfirmationError,
  ResumeCwdError,
  RuntimeFailureError,
  SessionNotFoundError,
  SessionUnavailableError,
  UnsupportedOptionError,
} from "@botiverse/oar";
import { errorMessage } from "../protocol";
import { ErrorCode } from "../protocol";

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

/** What oar threw on a session, as the host rebuilds it there as the same class. */
export function remoteError(error: unknown): RefusalShape {
  if (error instanceof UnsupportedOptionError) {
    const data: Record<string, unknown> = {
      kind: "unsupported_option",
      option: error.option,
    };
    if (error instanceof ResumeCwdError) {
      Object.assign(data, {
        resumeCwd: {
          sessionId: error.sessionId,
          requestedCwd: error.requestedCwd,
          reason: error.reason,
        },
      });
    }
    return { code: ErrorCode.runtime_error, message: error.message, data };
  }
  if (error instanceof SessionNotFoundError) {
    return {
      code: ErrorCode.runtime_error,
      message: error.message,
      data: { kind: "session_not_found", sessionId: error.sessionId },
    };
  }
  if (error instanceof SessionUnavailableError) {
    return {
      code: ErrorCode.runtime_error,
      message: error.message,
      data: {
        kind: "session_unavailable",
        sessionId: error.sessionId,
        reason: error.reason,
      },
    };
  }
  if (error instanceof RuntimeFailureError) {
    return {
      code: ErrorCode.runtime_error,
      message: error.message,
      data: {
        kind: "runtime_failure",
        failure: error.failure,
        status: error.status,
      },
    };
  }
  if (error instanceof ModelConfirmationError) {
    return {
      code: ErrorCode.runtime_error,
      message: error.message,
      data: {
        kind: "model_confirmation",
        requested: error.requested,
        reported: error.reported,
      },
    };
  }
  return {
    code: ErrorCode.runtime_error,
    message: errorMessage(error),
    data: {
      kind: "error",
      name: error instanceof Error ? error.name : typeof error,
      ...(error instanceof Error && error.stack !== undefined
        ? { stack: error.stack.split("\n").slice(0, 6).join("\n") }
        : {}),
    },
  };
}

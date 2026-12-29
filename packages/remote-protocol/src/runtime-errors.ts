/* oxlint-disable eslint/max-classes-per-file -- Six cohesive runtime error subclasses share one wire codec module. */
// Zero-OAR runtime error classes and wire codecs kept out of the lightweight SSH relay entry point.
import type { CredentialProblem, FailureClass } from "@yuki/runtimes";

export type ResumeCwdReason =
  | "other_cwd"
  | "not_listed"
  | "cwd_unreported"
  | "listing_unavailable";

export type ResumeCwdDetails =
  | {
      readonly sessionId: string;
      readonly requestedCwd: string;
      readonly reason: "other_cwd";
      readonly savedCwd?: string;
    }
  | {
      readonly sessionId: string;
      readonly requestedCwd: string;
      readonly reason: Exclude<ResumeCwdReason, "other_cwd">;
    };

export type SessionUnavailableReason = "archived" | "in_use";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorField(error: Error, key: string): unknown {
  const raw: unknown = error;
  return isRecord(raw) ? raw[key] : undefined;
}

const failureClasses = {
  auth: true,
  quota: true,
  rate_limited: true,
  billing: true,
  model_unavailable: true,
  input_too_large: true,
  model_refused: true,
  invalid_request: true,
  overloaded: true,
  provider: true,
  runtime_exited: true,
  limit_reached: true,
  output_schema: true,
  unknown: true,
} satisfies Record<FailureClass, true>;

function isFailureClass(value: unknown): value is FailureClass {
  return typeof value === "string" && Object.hasOwn(failureClasses, value);
}

function isResumeCwdReason(value: unknown): value is ResumeCwdReason {
  return (
    value === "other_cwd" ||
    value === "not_listed" ||
    value === "cwd_unreported" ||
    value === "listing_unavailable"
  );
}

function isSessionUnavailableReason(
  value: unknown,
): value is SessionUnavailableReason {
  return value === "archived" || value === "in_use";
}

function isResumeCwdLike(error: Error): boolean {
  return (
    error.name === "UnsupportedOptionError" &&
    errorField(error, "option") === "cwd" &&
    typeof errorField(error, "sessionId") === "string" &&
    typeof errorField(error, "requestedCwd") === "string" &&
    isResumeCwdReason(errorField(error, "reason"))
  );
}

export class UnsupportedOptionError extends Error {
  override readonly name: string = "UnsupportedOptionError";
  readonly option: string;

  constructor(option: string, message: string) {
    super(message);
    this.option = option;
  }

  static override [Symbol.hasInstance](value: unknown): boolean {
    if (!(value instanceof Error)) {
      return false;
    }
    if (
      Object.prototype.isPrototypeOf.call(
        UnsupportedOptionError.prototype,
        value,
      )
    ) {
      return true;
    }
    return (
      value.name === "UnsupportedOptionError" &&
      typeof errorField(value, "option") === "string"
    );
  }
}

export class ResumeCwdError extends UnsupportedOptionError {
  readonly sessionId: string;
  readonly requestedCwd: string;
  readonly reason: ResumeCwdReason;
  readonly savedCwd?: string;

  // oxlint-disable-next-line unicorn/custom-error-definition -- Keeps base name so serialized refusals remain UnsupportedOptionError.
  constructor(message: string, details: ResumeCwdDetails) {
    super("cwd", message);
    this.sessionId = details.sessionId;
    this.requestedCwd = details.requestedCwd;
    this.reason = details.reason;
    if (details.reason === "other_cwd" && details.savedCwd !== undefined) {
      this.savedCwd = details.savedCwd;
    }
  }

  static override [Symbol.hasInstance](value: unknown): boolean {
    if (!(value instanceof Error)) {
      return false;
    }
    return (
      Object.prototype.isPrototypeOf.call(ResumeCwdError.prototype, value) ||
      isResumeCwdLike(value)
    );
  }
}

export class SessionNotFoundError extends Error {
  override readonly name = "SessionNotFoundError";
  readonly sessionId: string;

  constructor(sessionId: string, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.sessionId = sessionId;
  }

  static override [Symbol.hasInstance](value: unknown): boolean {
    if (!(value instanceof Error)) {
      return false;
    }
    return (
      Object.prototype.isPrototypeOf.call(
        SessionNotFoundError.prototype,
        value,
      ) ||
      (value.name === "SessionNotFoundError" &&
        typeof errorField(value, "sessionId") === "string")
    );
  }
}

export class SessionUnavailableError extends Error {
  override readonly name = "SessionUnavailableError";
  readonly sessionId: string;
  readonly reason: SessionUnavailableReason;

  constructor(
    sessionId: string,
    message: string,
    details: {
      readonly reason: SessionUnavailableReason;
      readonly method?: string;
      readonly native?: unknown;
    },
  ) {
    super(message, {
      cause: { method: details.method, native: details.native },
    });
    this.sessionId = sessionId;
    this.reason = details.reason;
  }

  static override [Symbol.hasInstance](value: unknown): boolean {
    if (!(value instanceof Error)) {
      return false;
    }
    return (
      Object.prototype.isPrototypeOf.call(
        SessionUnavailableError.prototype,
        value,
      ) ||
      (value.name === "SessionUnavailableError" &&
        typeof errorField(value, "sessionId") === "string" &&
        isSessionUnavailableReason(errorField(value, "reason")))
    );
  }
}

export class RuntimeFailureError extends Error {
  override readonly name = "RuntimeFailureError";
  readonly failure: FailureClass;
  readonly code?: string;
  readonly credential?: CredentialProblem;
  readonly status?: number;

  constructor(
    failure: FailureClass,
    reason: string,
    details: {
      readonly cause?: unknown;
      readonly code?: string;
      readonly credential?: CredentialProblem;
      readonly status?: number;
    } = {},
  ) {
    super(
      reason,
      details.cause === undefined ? undefined : { cause: details.cause },
    );
    this.failure = failure;
    if (details.code !== undefined) {
      this.code = details.code;
    }
    if (details.credential !== undefined) {
      this.credential = details.credential;
    }
    if (details.status !== undefined) {
      this.status = details.status;
    }
  }

  get reason(): string {
    return this.message;
  }

  static override [Symbol.hasInstance](value: unknown): boolean {
    if (!(value instanceof Error)) {
      return false;
    }
    return (
      Object.prototype.isPrototypeOf.call(
        RuntimeFailureError.prototype,
        value,
      ) ||
      (value.name === "RuntimeFailureError" &&
        isFailureClass(errorField(value, "failure")))
    );
  }
}

export class ModelConfirmationError extends Error {
  override readonly name = "ModelConfirmationError";
  readonly requested: string;
  readonly reported: string | null;
  readonly catalogSelectorIds?: readonly string[];

  constructor(
    message: string,
    details: {
      readonly requested: string;
      readonly reported: string | null;
      readonly cause?: unknown;
      readonly catalogSelectorIds?: readonly string[];
    },
  ) {
    super(
      message,
      details.cause === undefined ? undefined : { cause: details.cause },
    );
    this.requested = details.requested;
    this.reported = details.reported;
    if (details.catalogSelectorIds !== undefined) {
      this.catalogSelectorIds = [...details.catalogSelectorIds];
    }
  }

  static override [Symbol.hasInstance](value: unknown): boolean {
    if (!(value instanceof Error)) {
      return false;
    }
    return (
      Object.prototype.isPrototypeOf.call(
        ModelConfirmationError.prototype,
        value,
      ) ||
      (value.name === "ModelConfirmationError" &&
        typeof errorField(value, "requested") === "string")
    );
  }
}

export type RuntimeErrorData =
  | {
      readonly kind: "unsupported_option";
      readonly option: string;
      readonly resumeCwd?: {
        readonly sessionId: string;
        readonly requestedCwd: string;
        readonly reason: ResumeCwdReason;
      };
    }
  | {
      readonly kind: "session_not_found";
      readonly sessionId: string;
    }
  | {
      readonly kind: "session_unavailable";
      readonly sessionId: string;
      readonly reason: SessionUnavailableReason;
    }
  | {
      readonly kind: "runtime_failure";
      readonly failure: FailureClass;
      readonly status?: number;
    }
  | {
      readonly kind: "model_confirmation";
      readonly requested: string;
      readonly reported: string | null;
    }
  | {
      readonly kind: "error";
      readonly name: string;
      readonly stack?: string;
    };

export function runtimeErrorData(error: unknown): RuntimeErrorData {
  if (error instanceof UnsupportedOptionError) {
    const { option } = error;
    if (error instanceof ResumeCwdError) {
      return {
        kind: "unsupported_option",
        option,
        resumeCwd: {
          sessionId: error.sessionId,
          requestedCwd: error.requestedCwd,
          reason: error.reason,
        },
      };
    }
    return { kind: "unsupported_option", option };
  }
  if (error instanceof SessionNotFoundError) {
    return { kind: "session_not_found", sessionId: error.sessionId };
  }
  if (error instanceof SessionUnavailableError) {
    return {
      kind: "session_unavailable",
      sessionId: error.sessionId,
      reason: error.reason,
    };
  }
  if (error instanceof RuntimeFailureError) {
    return {
      kind: "runtime_failure",
      failure: error.failure,
      ...(error.status === undefined ? {} : { status: error.status }),
    };
  }
  if (error instanceof ModelConfirmationError) {
    return {
      kind: "model_confirmation",
      requested: error.requested,
      reported: error.reported,
    };
  }
  return {
    kind: "error",
    name: error instanceof Error ? error.name : typeof error,
    ...(error instanceof Error && error.stack !== undefined
      ? { stack: error.stack.split("\n").slice(0, 6).join("\n") }
      : {}),
  };
}

function decodeUnsupportedOption(
  message: string,
  fields: Record<string, unknown>,
): Error | undefined {
  const { option, resumeCwd } = fields;
  if (resumeCwd === undefined) {
    return typeof option === "string"
      ? new UnsupportedOptionError(option, message)
      : undefined;
  }
  if (
    !isRecord(resumeCwd) ||
    typeof resumeCwd.sessionId !== "string" ||
    typeof resumeCwd.requestedCwd !== "string" ||
    !isResumeCwdReason(resumeCwd.reason) ||
    (resumeCwd.savedCwd !== undefined && typeof resumeCwd.savedCwd !== "string")
  ) {
    return undefined;
  }
  const { sessionId, requestedCwd, reason, savedCwd } = resumeCwd;
  if (reason !== "other_cwd") {
    return new ResumeCwdError(message, { sessionId, requestedCwd, reason });
  }
  return new ResumeCwdError(message, {
    sessionId,
    requestedCwd,
    reason,
    ...(savedCwd === undefined ? {} : { savedCwd }),
  });
}

function decodeRuntimeError(
  message: string,
  fields: Record<string, unknown>,
): Error | undefined {
  switch (fields.kind) {
    case "unsupported_option":
      return decodeUnsupportedOption(message, fields);
    case "session_not_found":
      return typeof fields.sessionId === "string"
        ? new SessionNotFoundError(fields.sessionId, message, {
            method: "remote/open",
            native: {},
          })
        : undefined;
    case "session_unavailable":
      return typeof fields.sessionId === "string" &&
        isSessionUnavailableReason(fields.reason)
        ? new SessionUnavailableError(fields.sessionId, message, {
            reason: fields.reason,
            method: "remote/open",
            native: {},
          })
        : undefined;
    case "runtime_failure":
      return isFailureClass(fields.failure)
        ? new RuntimeFailureError(
            fields.failure,
            message,
            typeof fields.status === "number" ? { status: fields.status } : {},
          )
        : undefined;
    case "model_confirmation":
      if (
        typeof fields.requested !== "string" ||
        (fields.reported !== undefined &&
          fields.reported !== null &&
          typeof fields.reported !== "string")
      ) {
        return undefined;
      }
      return new ModelConfirmationError(message, {
        requested: fields.requested,
        reported: fields.reported ?? null,
      });
    default:
      return undefined;
  }
}

/** Incomplete or unknown data cannot justify a recovery action such as replacing a missing session. */
export function rebuildRemoteError(message: string, data: unknown): Error {
  const fields = isRecord(data) ? data : {};
  const restored = decodeRuntimeError(message, fields);
  if (restored !== undefined) {
    return restored;
  }
  const error = new Error(message);
  if (typeof fields.name === "string") {
    error.name = fields.name;
  }
  return error;
}

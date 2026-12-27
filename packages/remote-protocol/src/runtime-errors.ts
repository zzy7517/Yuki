// Keep the OAR constructors out of the framing entry point used by the lightweight SSH relay.
import {
  ModelConfirmationError,
  ResumeCwdError,
  RuntimeFailureError,
  SessionNotFoundError,
  SessionUnavailableError,
  UnsupportedOptionError,
} from "@botiverse/oar";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Only field names are shared. Values received from a peer still need validation. */
function codec<Kind extends string, E extends Error, Fields extends object>(
  kind: Kind,
  ErrorType: new (...args: never[]) => E,
  fields: (error: E) => Fields,
  decode: (
    message: string,
    data: Partial<Record<keyof Fields, unknown>>,
  ) => E | undefined,
) {
  return {
    kind,
    encode(error: unknown): ({ kind: Kind } & Fields) | undefined {
      return error instanceof ErrorType
        ? { kind, ...fields(error) }
        : undefined;
    },
    decode,
  };
}

// Check the wire against the values understood by this OAR version. New
// failure classes must be handled explicitly when the dependency is upgraded.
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
} satisfies Record<RuntimeFailureError["failure"], true>;

function isFailureClass(
  value: unknown,
): value is RuntimeFailureError["failure"] {
  return typeof value === "string" && Object.hasOwn(failureClasses, value);
}

const codecs = [
  codec(
    "unsupported_option",
    UnsupportedOptionError,
    (error) => {
      const { option } = error;
      if (!(error instanceof ResumeCwdError)) {
        return { option };
      }
      const { sessionId, requestedCwd, reason } = error;
      return { option, resumeCwd: { sessionId, requestedCwd, reason } };
    },
    (message, { option, resumeCwd }) => {
      if (resumeCwd === undefined) {
        if (typeof option !== "string") {
          return undefined;
        }
        // A newer peer can name options unknown to this version of OAR.
        return new UnsupportedOptionError(
          option as UnsupportedOptionError["option"],
          message,
        );
      }
      if (
        !isRecord(resumeCwd) ||
        typeof resumeCwd.sessionId !== "string" ||
        typeof resumeCwd.requestedCwd !== "string" ||
        (resumeCwd.reason !== "other_cwd" &&
          resumeCwd.reason !== "not_listed" &&
          resumeCwd.reason !== "cwd_unreported" &&
          resumeCwd.reason !== "listing_unavailable") ||
        (resumeCwd.savedCwd !== undefined &&
          typeof resumeCwd.savedCwd !== "string")
      ) {
        return undefined;
      }
      const { sessionId, requestedCwd, reason, savedCwd } = resumeCwd;
      if (reason !== "other_cwd") {
        return new ResumeCwdError(message, { sessionId, requestedCwd, reason });
      }
      if (savedCwd !== undefined) {
        return new ResumeCwdError(message, {
          sessionId,
          requestedCwd,
          reason,
          savedCwd,
        });
      }
      // Protocol v1 omits savedCwd for other_cwd. OAR reads it as undefined.
      return new ResumeCwdError(message, {
        sessionId,
        requestedCwd,
        reason,
      } as ConstructorParameters<typeof ResumeCwdError>[1]);
    },
  ),
  codec(
    "session_not_found",
    SessionNotFoundError,
    ({ sessionId }) => ({ sessionId }),
    (message, { sessionId }) => {
      if (typeof sessionId !== "string") {
        return undefined;
      }
      return new SessionNotFoundError(sessionId, message, {
        method: "oar/open",
        native: {},
      });
    },
  ),
  codec(
    "session_unavailable",
    SessionUnavailableError,
    ({ sessionId, reason }) => ({ sessionId, reason }),
    (message, { sessionId, reason }) => {
      if (
        typeof sessionId !== "string" ||
        (reason !== "archived" && reason !== "in_use")
      ) {
        return undefined;
      }
      return new SessionUnavailableError(sessionId, message, {
        reason,
        method: "oar/open",
        native: {},
      });
    },
  ),
  codec(
    "runtime_failure",
    RuntimeFailureError,
    ({ failure, status }) => ({ failure, status }),
    (message, { failure, status }) => {
      if (!isFailureClass(failure)) {
        return undefined;
      }
      return new RuntimeFailureError(
        failure,
        message,
        typeof status === "number" ? { status } : {},
      );
    },
  ),
  codec(
    "model_confirmation",
    ModelConfirmationError,
    ({ requested, reported }) => ({ requested, reported }),
    (message, { requested, reported }) => {
      if (
        typeof requested !== "string" ||
        (reported !== undefined &&
          reported !== null &&
          typeof reported !== "string")
      ) {
        return undefined;
      }
      return new ModelConfirmationError(message, {
        requested,
        reported: reported ?? null,
      });
    },
  ),
];

export type RuntimeErrorData =
  | NonNullable<ReturnType<(typeof codecs)[number]["encode"]>>
  | { kind: "error"; name: string; stack?: string };

export function runtimeErrorData(error: unknown): RuntimeErrorData {
  for (const entry of codecs) {
    const data = entry.encode(error);
    if (data !== undefined) {
      return data;
    }
  }
  return {
    kind: "error",
    name: error instanceof Error ? error.name : typeof error,
    ...(error instanceof Error && error.stack !== undefined
      ? { stack: error.stack.split("\n").slice(0, 6).join("\n") }
      : {}),
  };
}

/** Incomplete or unknown data cannot justify a recovery action such as replacing a missing session. */
export function rebuildRemoteError(message: string, data: unknown): Error {
  const fields = isRecord(data) ? data : {};
  const entry = codecs.find(({ kind }) => kind === fields.kind);
  const restored = entry?.decode(message, fields);
  if (restored !== undefined) {
    return restored;
  }
  const error = new Error(message);
  if (typeof fields.name === "string") {
    error.name = fields.name;
  }
  return error;
}

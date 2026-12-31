/**
 * Typed error taxonomy for `@yuki/browser-engine`.
 * Every failure boundary emits a closed `BrowserEngineErrorCode` so callers
 * (`apps/host`, `yuki-server remote-daemon`, desktop client) can map errors deterministically.
 */

export type BrowserEngineErrorCode =
  | "BROWSER_NOT_FOUND"
  | "BROWSER_LAUNCH_FAILED"
  | "ATTACH_INVALID_TARGET"
  | "ATTACH_FAILED"
  | "CDP_DISCONNECTED"
  | "CDP_PROTOCOL_ERROR"
  | "CDP_TIMEOUT"
  | "TAB_NOT_FOUND"
  | "TAB_LIMIT_EXCEEDED"
  | "URL_BLOCKED"
  | "UPLOAD_PATH_BLOCKED"
  | "SECRET_TAINT_BLOCKED"
  | "HUMAN_IN_CONTROL"
  | "REF_NOT_FOUND"
  | "ACTION_FAILED"
  | "EVALUATE_TOO_LARGE"
  | "WAIT_TIMEOUT"
  | "ENGINE_CLOSED";

export class BrowserEngineError extends Error {
  public readonly code: BrowserEngineErrorCode;
  public readonly details?: Readonly<Record<string, unknown>>;

  public constructor(
    code: BrowserEngineErrorCode,
    message: string,
    options?: {
      readonly cause?: unknown;
      readonly details?: Readonly<Record<string, unknown>>;
    },
  ) {
    super(
      message,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "BrowserEngineError";
    this.code = code;
    if (options?.details !== undefined) {
      this.details = options.details;
    }
  }
}

export function isBrowserEngineError(
  error: unknown,
  code?: BrowserEngineErrorCode,
): error is BrowserEngineError {
  if (!(error instanceof BrowserEngineError)) {
    return false;
  }
  return code === undefined || error.code === code;
}

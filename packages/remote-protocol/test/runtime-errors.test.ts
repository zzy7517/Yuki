import { describe, expect, it } from "vitest";
import { UnsupportedOptionError as RuntimesUnsupportedOptionError } from "@yuki/runtimes";
import {
  ModelConfirmationError,
  rebuildRemoteError,
  ResumeCwdError,
  runtimeErrorData,
  RuntimeFailureError,
  SessionNotFoundError,
  SessionUnavailableError,
  UnsupportedOptionError,
} from "../src/runtime-errors";

describe("runtime-errors", () => {
  it("unifies UnsupportedOptionError with @yuki/runtimes", () => {
    expect(UnsupportedOptionError).toBe(RuntimesUnsupportedOptionError);
    const resume = new ResumeCwdError("moved", {
      sessionId: "s1",
      requestedCwd: "/new",
      reason: "other_cwd",
      savedCwd: "/old",
    });
    expect(resume instanceof RuntimesUnsupportedOptionError).toBe(true);
  });

  it("round-trips all 6 runtime error classes through runtimeErrorData and rebuildRemoteError", () => {
    const cases = [
      new UnsupportedOptionError("placement", "unsupported"),
      new ResumeCwdError("moved", {
        sessionId: "s1",
        requestedCwd: "/new",
        reason: "other_cwd",
        savedCwd: "/old",
      }),
      new ResumeCwdError("missing", {
        sessionId: "s2",
        requestedCwd: "/dir",
        reason: "not_listed",
      }),
      new SessionNotFoundError("s3", "missing"),
      new SessionUnavailableError("s4", "busy", { reason: "in_use" }),
      new RuntimeFailureError("auth", "expired", { status: 401 }),
      new RuntimeFailureError("provider", "down"),
      new ModelConfirmationError("mismatch", {
        requested: "m1",
        reported: null,
      }),
    ];

    for (const original of cases) {
      const encoded = JSON.stringify(runtimeErrorData(original));
      const wire: unknown = JSON.parse(encoded);
      const rebuilt = rebuildRemoteError(original.message, wire);
      expect(rebuilt).toBeInstanceOf(original.constructor);
      expect(rebuilt.message).toBe(original.message);
    }
  });

  it("matches structurally equivalent foreign Error instances via Symbol.hasInstance and runtimeErrorData", () => {
    const foreignOpt = Object.assign(new Error("no mcp"), {
      name: "UnsupportedOptionError",
      option: "mcpServers",
    });
    expect(foreignOpt instanceof UnsupportedOptionError).toBe(true);
    expect(foreignOpt instanceof ResumeCwdError).toBe(false);
    expect(runtimeErrorData(foreignOpt)).toEqual({
      kind: "unsupported_option",
      option: "mcpServers",
    });

    const foreignMissing = Object.assign(new Error("gone"), {
      name: "SessionNotFoundError",
      sessionId: "sess-99",
    });
    expect(foreignMissing instanceof SessionNotFoundError).toBe(true);
    expect(runtimeErrorData(foreignMissing)).toEqual({
      kind: "session_not_found",
      sessionId: "sess-99",
    });
  });

  it("falls back to plain Error on unknown or malformed wire payloads", () => {
    const unknown = rebuildRemoteError("boom", {
      kind: "future_kind",
      name: "FutureError",
    });
    expect(unknown).toBeInstanceOf(Error);
    expect(unknown.name).toBe("FutureError");
    expect(unknown.message).toBe("boom");

    const malformed = rebuildRemoteError("bad", {
      kind: "runtime_failure",
      failure: "not_a_class",
    });
    expect(malformed.name).toBe("Error");
    expect(malformed.message).toBe("bad");
  });
});

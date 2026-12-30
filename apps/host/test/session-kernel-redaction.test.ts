import { describe, expect, it } from "vitest";
import { redactRecord } from "../src/sessions/oar-helpers";
import { createSessionKernel } from "../src/sessions/session-kernel";

describe("Session kernel & redaction regression guards", () => {
  it("createSessionKernel returns the retained redacted/seq-shifted record", () => {
    const redactedKernel = createSessionKernel("sess-redact", redactRecord);
    const frame = redactedKernel.frame({
      type: "_x.ai/mcp/servers_updated",
      native: { bearerToken: "super-secret-token" },
      events: [],
    });
    expect(frame.kind).toBe("frame");
    expect(frame.kind === "frame" ? frame.body.native : null).toEqual({
      bearerToken: "[redacted]",
    });
    expect(frame).toBe(redactedKernel.records()[0]);

    const shiftedKernel = createSessionKernel("sess-shift", (rec) => ({
      ...rec,
      seq: rec.seq + 100,
    }));
    const shiftedFrame = shiftedKernel.frame({
      type: "test",
      native: {},
      events: [],
    });
    const shiftedReq = shiftedKernel.request("toRuntime", { kind: "abort" });
    const shiftedRes = shiftedKernel.respond(shiftedReq.id, {
      kind: "accepted",
    });
    expect(shiftedFrame.seq).toBe(100);
    expect(shiftedReq.seq).toBe(101);
    expect(shiftedRes.seq).toBe(102);
  });

  it("redactRecord handles circular native objects without stack overflow", () => {
    const cyclic: Record<string, unknown> = {
      bearerToken: "top-secret",
      env: { API_KEY: "secret-val" },
    };
    cyclic.self = cyclic;
    const result = redactRecord({
      kind: "frame",
      sessionId: "sess-cycle",
      agentPath: [],
      seq: 0,
      receivedAt: 1,
      body: {
        type: "_x.ai/mcp/servers_updated",
        native: cyclic,
        events: [],
      },
    });
    expect(result.kind).toBe("frame");
    expect(result.kind === "frame" ? result.body.native : null).toEqual({
      bearerToken: "[redacted]",
      env: { API_KEY: "[redacted]" },
      self: "[circular]",
    });
  });
});

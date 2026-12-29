import { describe, expect, it } from "vitest";
import { transport } from "@yuki/native/transport";
import { RELAY_LIMITS } from "@yuki/relay-contract";
import { relayRoute } from "../src/worker";

const hostId = "x7YSja_DgqVk1-Uf";
const connId = `${hostId}.0123456789abcdef`;

describe("Worker host affinity", () => {
  it("routes control, client and host data to the same Durable Object", () => {
    const routes = [
      [`/v1/host/control?hostId=${hostId}`, "control"],
      [`/v1/connect/${hostId}`, "client"],
      [`/v1/host/data/${connId}?hostId=0123456789abcdef`, "data"],
    ] as const;
    for (const [path, kind] of routes) {
      expect(relayRoute(new URL(path, "https://relay.invalid"))).toMatchObject({
        kind,
        hostId,
      });
    }
  });

  it.each([
    "/v1/host/control",
    "/v1/host/control?hostId=wrong",
    "/v1/connect/invalid",
    `/v1/host/data/${hostId}`,
    `/v1/host/data/${connId}.extra`,
  ])("rejects ambiguous or incomplete path %s", (path) => {
    expect(relayRoute(new URL(path, "https://relay.invalid"))).toBeUndefined();
  });

  it("admits a maximum-size ciphertext frame and bounds bursts", () => {
    const limit = RELAY_LIMITS.spliceMaxQueueBytes;
    const credit = transport.yuki_relay_credit(
      limit,
      0,
      limit,
      RELAY_LIMITS.maxDataFrameBytes,
    );
    expect(credit).toBeGreaterThanOrEqual(0);
    expect(transport.yuki_relay_credit(credit, 0, limit, credit + 1)).toBe(-1);
    expect(transport.yuki_relay_credit(credit, 2000, limit, limit)).toBe(0);
  });
});

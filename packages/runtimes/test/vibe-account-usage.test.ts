import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { accountUsageOf, offered } from "../src";
import { projectVibeBudget, vibeUsageReader } from "../src/vibe-account-usage";

const installed = {
  kind: "available",
  via: "executable",
  command: "vibe-acp",
} as const;
const reset = "2027-01-10T00:00:00.000Z";
const budget = {
  vibe_budget: { usage_percentage: 12.5, initial_budget: 200, reset_at: reset },
  email: "redacted@example.invalid",
  other_budget: { usage_percentage: 90 },
};
const good = { status: 200, body: JSON.stringify(budget) };
const env = {
  MISTRAL_API_KEY: "fake-key",
  VIBE_AUTH_MECHANISM: "api_key",
  VIBE_CUSTOM_CONSOLE_URL: null,
};

describe("Mistral Vibe plan allowance", () => {
  it("uses only the Vibe budget and its reset, preserving zero and capping overage", () => {
    expect(projectVibeBudget(budget)).toEqual({
      kind: "available",
      rateLimited: false,
      windows: [
        {
          id: "vibe-budget",
          label: "Vibe Code",
          scope: { kind: "account" },
          usedRatio: 0.125,
          resetsAt: reset,
        },
      ],
    });
    for (const percent of [0, 100, 120]) {
      expect(
        projectVibeBudget({
          vibe_budget: {
            usage_percentage: percent,
            initial_budget: 1,
            payg_enabled: true,
          },
        }),
      ).toMatchObject({
        rateLimited: false,
        windows: [{ usedRatio: percent === 0 ? 0 : 1 }],
      });
    }
    expect(projectVibeBudget({ vibe_budget: null }).kind).toBe("unsupported");
    expect(projectVibeBudget({ vibe_budget: { initial_budget: 0 } }).kind).toBe(
      "unsupported",
    );
    expect(() =>
      projectVibeBudget({ vibe_budget: { initial_budget: 1 } }),
    ).toThrow("unreadable");
  });

  it("distinguishes a rejected key and missing scope from temporary failures", async () => {
    const ask = vi
      .fn()
      .mockResolvedValueOnce({ status: 401 })
      .mockResolvedValueOnce({ status: 403 })
      .mockResolvedValueOnce({ status: 429 })
      .mockResolvedValueOnce({ status: 200, body: "bad JSON" })
      .mockRejectedValueOnce(
        Object.assign(new Error("aborted"), { name: "AbortError" }),
      );
    const read = vibeUsageReader(ask);
    await expect(read(installed, { env })).resolves.toMatchObject({
      reason: "credentials_rejected",
    });
    await expect(read(installed, { env })).resolves.toMatchObject({
      reason: "scope_missing",
    });
    await expect(read(installed, { env })).rejects.toThrow("rate_limited");
    await expect(read(installed, { env })).rejects.toThrow("unreadable");
    await expect(read(installed, { env })).rejects.toThrow("timeout");
  });

  it("reads the machine's own key, discards late results and never reuses a key after sign-out", async () => {
    const home = mkdtempSync(join(tmpdir(), "vibe-budget-"));
    const file = join(home, ".env");
    const options = {
      env: {
        ...env,
        VIBE_HOME: home,
        VIBE_AUTH_MECHANISM: null,
        MISTRAL_API_KEY: null,
      },
    };
    try {
      const ask = vi.fn(async (key: string) => {
        if (key === "switch") {
          writeFileSync(file, "MISTRAL_API_KEY=other");
        }
        return good;
      });
      const read = vibeUsageReader(ask);
      await expect(read(installed, options)).resolves.toMatchObject({
        kind: "reauth_required",
      });
      expect(ask).not.toHaveBeenCalled();
      writeFileSync(file, 'MISTRAL_API_KEY="switch"');
      await expect(read(installed, options)).resolves.toMatchObject({
        kind: "reauth_required",
      });
      await expect(read(installed, options)).resolves.toMatchObject({
        kind: "available",
      });
      writeFileSync(
        join(home, "auth_mechanism.json"),
        JSON.stringify({ mechanism: "oidc" }),
      );
      await expect(read(installed, options)).resolves.toMatchObject({
        kind: "reauth_required",
      });
      expect(ask).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps same-key failures but signals a cache discard on key rotation across the daemon boundary", async () => {
    const runtime = offered({ build: "remote" }).registry.get("vibe");
    if (!runtime?.accountUsage) {
      throw new Error("Missing Vibe reader");
    }
    const ask = vi
      .fn()
      .mockResolvedValueOnce(good)
      .mockResolvedValue({ status: 503 });
    const read = vibeUsageReader(ask);
    const usage = (key = env.MISTRAL_API_KEY) =>
      accountUsageOf(
        {
          ...runtime,
          installation: async () => installed,
          accountUsage: (found) =>
            read(found, { env: { ...env, MISTRAL_API_KEY: key } }),
        },
        { timeoutMs: 10_000 },
      );
    expect(JSON.stringify(await usage())).not.toContain("example.invalid");
    expect(await usage()).toEqual({ kind: "failed", reason: "provider_error" });
    expect(await usage("another-key")).toEqual({
      kind: "failed",
      reason: "provider_error",
      discardPrevious: true,
    });
  });
});

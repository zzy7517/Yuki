import { describe, expect, it, vi } from "vitest";
import { RuntimeAdmin } from "../src/admin";
import type { Registry } from "../src/offer";

type Runtime = ReturnType<Registry["list"]>[number];

const calls = vi.hoisted(() => ({
  close: vi.fn(),
  logout: vi.fn(),
  connect: vi.fn(),
  login: vi.fn(),
}));
vi.mock("@botiverse/oar", () => ({
  createOpencodeProviderAuth: async () => ({
    loginProviders: () => [
      {
        providerId: "sample",
        name: "Sample",
        methods: [
          { method: "oauth", name: "Browser" },
          { method: "api_key", name: "Outside the CLI", ambient: true },
        ],
      },
    ],
    listProviders: async () => [{ providerId: "sample", configured: true }],
    status: async () => ({ configured: true }),
    close: calls.close,
    logout: calls.logout,
    login: calls.login,
  }),
  createQwenProviderAuth: async () => ({
    listProviders: async () => [
      {
        id: "example",
        label: "Example",
        existingConfig: { apiKey: "private" },
      },
    ],
    connect: calls.connect,
  }),
}));
const adminRuntime = (id: string) =>
  ({
    id,
    installation: async () => ({
      kind: "available",
      via: "executable",
      command: "stub",
    }),
  }) as unknown as Runtime;
const nextTurn = async () =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });
describe("provider facades", () => {
  it("offers only native interactive methods and closes the provider facade after each call", async () => {
    const admin = new RuntimeAdmin();
    const runtime = adminRuntime("opencode");
    expect(await admin.run(runtime, { action: "providers" })).toEqual({
      kind: "providers",
      providers: [
        {
          id: "sample",
          name: "Sample",
          configured: true,
          canLogout: true,
          methods: ["oauth"],
        },
      ],
    });
    calls.login.mockResolvedValue({ configured: true });
    const result = await admin.run(runtime, {
      action: "login",
      provider: "sample",
      method: "oauth",
      confirmed: true,
    });
    if (result.kind !== "pending") {
      throw new Error("login not started");
    }
    await nextTurn();
    expect(
      await admin.run(runtime, { action: "poll", ticket: result.ticket }),
    ).toEqual({ kind: "done", status: "logged_in" });
    expect(calls.login).toHaveBeenCalledWith(
      "sample",
      "oauth",
      expect.any(Object),
    );
    expect(
      await admin.run(runtime, {
        action: "logout",
        provider: "sample",
        confirmed: true,
      }),
    ).toEqual({ kind: "done", status: "logged_out" });
    expect(calls.logout).toHaveBeenCalledWith("sample");
    expect(calls.close).toHaveBeenCalledTimes(3);
    admin.dispose();
  });
  it("keeps stored Qwen fields off the wire and connects only after the secret prompt", async () => {
    const admin = new RuntimeAdmin();
    const runtime = adminRuntime("qwen");
    const entries = await admin.run(runtime, { action: "providers" });
    expect(JSON.stringify(entries)).not.toContain("private");
    const req = await admin.run(runtime, {
      action: "login",
      provider: "example",
      method: "api_key",
      confirmed: true,
    });
    if (req.kind !== "pending") {
      throw new Error("login not started");
    }
    const { ticket } = req;
    await nextTurn();
    const login = await admin.run(runtime, { action: "poll", ticket });
    if (login.kind !== "pending" || login.prompt?.kind !== "secret") {
      throw new Error("expected secret prompt");
    }
    expect(calls.connect).not.toHaveBeenCalled();
    await admin.run(runtime, {
      action: "answer",
      ticket,
      promptId: login.prompt.id,
      answer: "replacement",
    });
    await nextTurn();
    expect(await admin.run(runtime, { action: "poll", ticket })).toEqual({
      kind: "done",
      status: "logged_in",
    });
    expect(calls.connect).toHaveBeenCalledWith({
      providerId: "example",
      scope: "user",
      apiKey: "replacement",
    });
    admin.dispose();
  });

  it("advertises providers action only for runtimes with provider auth", async () => {
    const admin = new RuntimeAdmin();
    const opencodeAccount = await admin.run(adminRuntime("opencode"), {
      action: "account",
    });
    expect(opencodeAccount.kind).toBe("account");
    if (opencodeAccount.kind === "account") {
      expect(opencodeAccount.account.actions).toContain("providers");
    }
    const claudeAccount = await admin.run(adminRuntime("claude"), {
      action: "account",
    });
    expect(claudeAccount.kind).toBe("account");
    if (claudeAccount.kind === "account") {
      expect(claudeAccount.account.actions).not.toContain("providers");
    }
    admin.dispose();
  });
});

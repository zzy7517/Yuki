/*
 * What a process offers, and how the two builds differ: one rule (pi), one vocabulary (the client's
 * ids), and a sentence for everything that is not on the list.
 */
import { expectPresent } from "../../../test/expect-present";
import { describe, expect, it } from "vitest";
import { ExternalRuntimeSessionError } from "../src/builtin-runtimes";
import { RUNTIME_UNNAMED, offered, type Registry } from "../src/offer";

type Runtime = ReturnType<Registry["list"]>[number];

/** A runtime of a test's: a brand a page knows, and a probe that says whether it is installed. */
function runtime(
  id: string,
  options: { brand?: string; installed?: boolean } = {},
): Runtime {
  return {
    id,
    brand: { name: options.brand ?? id, icon: null },
    execution: "process",
    installation: async () =>
      options.installed === false
        ? { kind: "not_found" as const }
        : {
            kind: "available" as const,
            via: "executable" as const,
            command: id,
          },
  } as unknown as Runtime;
}

/** A runtime whose model list can be held open, so one seat can finish first. */
function listedRuntime(
  id: string,
  models: readonly string[],
  wait?: Promise<void>,
): Runtime {
  return {
    id,
    brand: { name: id, icon: null },
    execution: "process",
    installation: async () => ({
      kind: "available" as const,
      via: "executable" as const,
      command: id,
    }),
    listModels: async () => {
      if (wait !== undefined) {
        await wait;
      }
      return {
        kind: "ok" as const,
        models: models.map((model) => ({
          id: model,
          displayName: model,
          default: true,
        })),
      };
    },
  } as unknown as Runtime;
}

describe("what a process offers", () => {
  it("offers built-in runtimes, Cursor CLI and Mistral Vibe, in the order a page draws them", () => {
    const host = offered();
    expect([...host.seats.keys()]).toEqual([
      "claude",
      "codex",
      "opencode",
      "pi",
      "antigravity",
      "grok",
      "qwen",
      "cursor",
      "vibe",
      "bottega",
      "codebuddy",
      "devin",
      "dsh",
      "factory",
      "kimi",
      "muse",
      "qoder",
    ]);
    expect(host.seats.get("cursor")?.label).toBe("Cursor CLI");
    expect(host.seats.get("vibe")?.label).toBe("Mistral Vibe");
    // Mistral Vibe runs via vibe-acp only, so a session cannot mid-turn steer.
    expect(
      host.seats.get("vibe")?.runtime.sessionCapabilities?.({
        kind: "available",
        via: "executable",
        command: "vibe-acp",
      }).steer,
    ).toBe(false);
    expect(
      host.seats.get("vibe")?.runtime.sessionCapabilities?.({
        kind: "available",
        via: "executable",
        command: "vibe-acp",
      }).taskEventTypes,
    ).toEqual(["agent"]);
    expect(
      host.seats.get("antigravity")?.runtime.sessionCapabilities?.({
        kind: "available",
        via: "executable",
        command: "agy",
      }).taskEventTypes,
    ).toEqual(["agent"]);
  });

  // The one rule the two builds differ by, and the sentence a refusal gives for it.
  it("withholds pi from the remote build, and isolates host pi in subprocess mode", async () => {
    const host = offered();
    expect(host.seats.has("pi")).toBe(true);
    expect(host.withheld.has("pi")).toBe(false);
    const hostPi = expectPresent(host.registry.get("pi"));
    expect(hostPi.refusedSessionOptions?.userConfiguration).toContain("Pi RPC");
    expect(hostPi.refusedSessionOptions?.launchArgs).toContain("Pi's RPC");
    expect(await hostPi.installation?.()).toEqual({
      kind: "available",
      via: "bundled",
    });

    const remote = offered({ build: "remote" });
    expect(remote.seats.has("pi")).toBe(false);
    expect(remote.withheld.get("pi")).toEqual({
      why: "not in this build",
      say: "pi is not in this build of the remote program",
    });
    expect(remote.registry.get("pi")).toBeUndefined();
  });

  // Runtimes no page can draw are not offered, and are not silently gone either.
  it("withholds the runtimes no client can draw, and says so", () => {
    const host = offered({ extra: [runtime("unknown")] });
    expect(host.seats.has("unknown")).toBe(false);
    expect(host.registry.get("unknown")).toBeDefined();
    expect(host.withheld.get("unknown")).toEqual({
      why: "no client can draw it",
      say: "unknown is on this machine, but no client can draw it",
    });
  });

  it("answers for a registry handed in, as a test's scripted one", () => {
    const mine = runtime("claude");
    const scripted = offered({
      registry: {
        get: (id) => (id === "claude" ? mine : undefined),
        list: () => [mine],
      },
    });
    expect([...scripted.seats.keys()]).toEqual(["claude"]);
    expect(scripted.seats.get("claude")?.runtime).toBe(mine);
    // A brand that only repeats the id names nothing, so the row falls back to "its runtime".
    expect(scripted.seats.get("claude")?.label).toBe(RUNTIME_UNNAMED);
  });

  it("offers a user's own agent under the name it was given, after the built ones", () => {
    const withAgent = offered({
      extra: [runtime("acp.mine", { brand: "My Agent" })],
    });
    expect([...withAgent.seats.keys()].at(-1)).toBe("acp.mine");
    expect(withAgent.seats.get("acp.mine")?.label).toBe("My Agent");
  });

  it("refuses two runtimes under one id at start, not at the first session", () => {
    expect(() => offered({ extra: [runtime("cursor")] })).toThrow(
      /duplicate runtime id: cursor/u,
    );
  });

  // A page draws every id it knows, so a registry holding one runtime still fills the list: the
  // rest are rows it shows as not installed, not rows that vanish.
  it("draws a row for every id a page knows, and keeps them until asked again", async () => {
    let asked = 0;
    const counted = runtime("claude");
    const countedProbe = counted as unknown as {
      installation: () => Promise<unknown>;
    };
    const probe = countedProbe.installation;
    countedProbe.installation = () => {
      asked += 1;
      return probe();
    };
    let clock = 1000;
    const host = offered({
      registry: {
        get: (id) => (id === "claude" ? counted : undefined),
        list: () => [counted],
      },
      now: () => clock,
    });
    const first = await host.rows();
    expect(first.map((row) => [row.id, row.status])).toEqual([
      ["claude", "available"],
      ["codex", "missing"],
      ["opencode", "missing"],
      ["pi", "missing"],
      ["antigravity", "missing"],
      ["grok", "missing"],
      ["qwen", "missing"],
      ["cursor", "missing"],
      ["vibe", "missing"],
      ["bottega", "missing"],
      ["codebuddy", "missing"],
      ["devin", "missing"],
      ["dsh", "missing"],
      ["factory", "missing"],
      ["kimi", "missing"],
      ["muse", "missing"],
      ["qoder", "missing"],
    ]);
    expect(first.at(0)).toEqual({
      id: "claude",
      label: "claude",
      status: "available",
      canLead: true,
      models: [],
    });
    clock += 1000;
    await host.rows();
    expect(asked).toBe(1);
    await host.rows(true);
    expect(asked).toBe(2);
  });

  // A page choosing a Leader leaves out what no Leader session can be opened on, before anything
  // opens: the row says it from what the runtime declares, as the host's refusal does.
  it("says of a row whether a session on it can be a Leader's", async () => {
    const declaring = (
      id: string,
      refusedSessionOptions?: Record<string, string>,
    ): Runtime =>
      ({ ...runtime(id), refusedSessionOptions }) as unknown as Runtime;
    const claude = declaring("claude");
    const codex = declaring("codex");
    const antigravity = declaring("antigravity", {
      disallowedTools: "no deny channel",
      userConfiguration: "no exclusion",
      mcpServerCredentials: "no headers",
    });
    const vibe = declaring("vibe", {
      launchArgs: "vibe-acp takes no launch arguments",
    });
    const pi = declaring("pi");
    const old = declaring("opencode", { disallowedTools: "no deny channel" });
    const rows = offered({
      registry: {
        get: (id) =>
          (
            ({ claude, codex, antigravity, vibe, pi, opencode: old }) as Record<
              string,
              Runtime
            >
          )[id],
        list: () => [claude, codex, antigravity, vibe, pi, old],
      },
    });
    const said = new Map(
      (await rows.rows()).map((row) => [row.id, row.canLead]),
    );
    expect(said.get("claude")).toBe(true);
    expect(said.get("codex")).toBe(true);
    expect(said.get("antigravity")).toBe(true);
    // Mistral Vibe declares it takes nothing that would confine it to the host's tools.
    expect(said.get("vibe")).toBe(false);
    // A runtime that refuses nothing is still no Leader: only Claude Code, Codex, and Antigravity open as one.
    expect(said.get("pi")).toBe(false);
    expect(said.get("opencode")).toBe(false);
    // A row that cannot run says nothing of it: it cannot be picked as anything.
    expect(said.get("grok")).toBeUndefined();
    expect(said.has("grok")).toBe(true);
  });

  it("answers one runtime while another's listModels is still going", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const claude = listedRuntime("claude", ["opus"]);
    const codex = listedRuntime("codex", ["gpt"], gate);
    const host = offered({
      registry: {
        get: (id) =>
          id === "claude" ? claude : id === "codex" ? codex : undefined,
        list: () => [claude, codex],
      },
    });
    let rowsDone = false;
    const all = host.rows().then(() => {
      rowsDone = true;
    });
    const fast = await host.row("claude");
    expect(fast.models.map((model) => model.id)).toEqual(["opus"]);
    await Promise.resolve();
    expect(rowsDone).toBe(false);
    let slowDone = false;
    void host.row("codex").then(() => {
      slowDone = true;
    });
    await Promise.resolve();
    expect(slowDone).toBe(false);
    release();
    await all;
    expect(rowsDone).toBe(true);
    expect(slowDone).toBe(true);
  });

  it("fails closed with ExternalRuntimeSessionError when legacy JS session() is called on external built-in runtimes", async () => {
    const host = offered();
    for (const id of ["claude", "vibe", "pi"] as const) {
      const rt = expectPresent(host.registry.get(id));
      let caught: unknown = undefined;
      try {
        await rt.session(
          id === "pi"
            ? { kind: "available", via: "bundled" }
            : { kind: "available", via: "executable", command: id },
          { cwd: "/tmp" },
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ExternalRuntimeSessionError);
      expect(caught).toMatchObject({
        code: "external_runtime_required",
        runtimeId: id,
      });
      if (caught instanceof Error) {
        expect(caught.message).toMatch(/Blood ACP|external adapter/u);
      }
    }
  });
});

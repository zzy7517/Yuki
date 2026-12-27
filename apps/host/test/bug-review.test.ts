import { it, expect } from "vitest";
import { AGENT_RUNTIMES } from "@yuki/client-contracts";
import { bugReviewRuntimeOptions } from "@yuki/runtimes";
import {
  bugReviewSpec,
  heterogeneousCandidates,
} from "../src/tasks/worker-runtime";
import { reviewResult } from "../src/tasks/bug-review";
it("accepts every built-in reviewer runtime and restricts native writes where supported", () => {
  for (const runtime of AGENT_RUNTIMES) {
    expect(bugReviewSpec({ enabled: true, runtime })).toMatchObject({
      runtime,
    });
    const options = bugReviewRuntimeOptions(runtime);
    if (runtime === "claude") {
      expect(options.disallowedTools).toEqual([
        "Write",
        "Edit",
        "NotebookEdit",
        "Agent",
        "Task",
        "AskUserQuestion",
      ]);
    } else if (runtime === "codex") {
      expect(options.env).toMatchObject({ OAR_CODEX_SANDBOX: "read-only" });
    } else {
      expect(options).toEqual({});
    }
  }
});
it("rejects ambiguous routing, unknown tiers and excess rounds", () => {
  for (const options of [
    { assignee: "Ada", runtime: "codex" },
    { tier: "none" },
    { tier: "simple", runtime: "codex" },
    { tier: "simple", assignee: "Ada" },
    { max_rounds: 3 },
    { maxRounds: null },
    { max_rounds: 1, maxRounds: 2 },
    { model: "m" },
    { runtime: "codex", model: "claude:m" },
  ]) {
    expect(() => bugReviewSpec({ enabled: true, ...options })).toThrow();
  }
  const main = { runtime: "claude", model: "a" };
  const model = { runtime: "claude", model: "b" };
  const runtime = { runtime: "codex", model: "a" };
  expect(heterogeneousCandidates([main, model, runtime], main)).toEqual([
    runtime,
  ]);
  expect(
    heterogeneousCandidates([{ ...main, model: "claude:a" }, model], main),
  ).toEqual([model]);
  expect(heterogeneousCandidates([main, model], main)).toEqual([model]);
  expect(heterogeneousCandidates([main], main)).toEqual([main]);
});
it("requires evidence and accepts nits only as clean notes", () => {
  const nit = {
    file: "a",
    title: "Typo",
    severity: "nit",
    evidence: "output has two spaces",
  };
  expect(
    reviewResult({ verdict: "clean", summary: "ok", findings: [nit] }).verdict,
  ).toBe("clean");
  expect(() =>
    reviewResult({
      verdict: "needs_fix",
      summary: "wrong",
      findings: [{ ...nit, severity: "blocker", evidence: " " }],
    }),
  ).toThrow(/evidence/u);
});

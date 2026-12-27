import { expectPresent } from "../../../test/expect-present";
import { describe, expect, it } from "vitest";
import {
  hasDistinctPromptName,
  isValidPromptSlug,
  parseLeadingSlashTrigger,
  PROMPT_SHORTCUT_LIMITS,
  promptShortcutByteLength,
  rankPromptShortcutMatch,
  resolvePromptShortcutAvailability,
  selectPromptShortcutCandidates,
  slugifyPromptName,
  type PromptShortcutScope,
  type PromptShortcutView,
} from "../src/index";

const make = (
  slug: string,
  extra: Partial<PromptShortcutView> = {},
): PromptShortcutView => ({
  id: `id-${slug}`,
  name: slug,
  slug,
  description: null,
  prompt: `Body for ${slug}`,
  projectId: null,
  machineId: null,
  runtime: null,
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

const ctx: PromptShortcutScope = {
  projectId: "proj-a",
  machineId: "mach-1",
  runtime: "claude",
};

describe("prompt shortcut helpers", () => {
  it("slugifies, validates, measures UTF-8 bytes, and detects distinct display names", () => {
    expect(slugifyPromptName("Code Review Checklist")).toBe(
      "code-review-checklist",
    );
    expect(slugifyPromptName("  Fix_Bug / PR #12  ")).toBe("fix-bug-pr-12");
    expect(slugifyPromptName("中文提示词")).toBe("");
    expect(slugifyPromptName("a".repeat(60)).length).toBe(
      PROMPT_SHORTCUT_LIMITS.slug,
    );

    for (const ok of ["a", "9-lives", "code-review-2", "a".repeat(40)]) {
      expect(isValidPromptSlug(ok)).toBe(true);
    }
    for (const bad of [
      "",
      "-a",
      "Upper",
      "a b",
      "a_b",
      "a/b",
      "a".repeat(41),
    ]) {
      expect(isValidPromptSlug(bad)).toBe(false);
    }

    expect(hasDistinctPromptName("Code Review", "code-review")).toBe(false);
    expect(hasDistinctPromptName("   ", "code-review")).toBe(false);
    expect(hasDistinctPromptName("代码审查", "code-review")).toBe(true);
    expect(hasDistinctPromptName("PR Checklist", "review")).toBe(true);
    expect(promptShortcutByteLength("你好")).toBe(6);
  });

  it("evaluates 3-axis scope in deterministic Project -> Machine -> Runtime order", () => {
    expect(
      resolvePromptShortcutAvailability(
        { projectId: null, machineId: null, runtime: null },
        { projectId: null, machineId: null, runtime: null },
      ),
    ).toEqual({ kind: "available" });
    expect(
      resolvePromptShortcutAvailability(
        { projectId: "proj-b", machineId: "mach-2", runtime: "codex" },
        ctx,
      ),
    ).toEqual({ kind: "unavailable", axis: "project", expected: "proj-b" });
    expect(
      resolvePromptShortcutAvailability(
        { projectId: "proj-a", machineId: "mach-2", runtime: "codex" },
        ctx,
      ),
    ).toEqual({ kind: "unavailable", axis: "machine", expected: "mach-2" });
    expect(
      resolvePromptShortcutAvailability(
        { projectId: "proj-a", machineId: "mach-1", runtime: "codex" },
        ctx,
      ),
    ).toEqual({ kind: "unavailable", axis: "runtime", expected: "codex" });
    expect(resolvePromptShortcutAvailability(ctx, ctx)).toEqual({
      kind: "available",
    });
  });

  it("filters, ranks, and surfaces incompatible entries only on exact /slug", () => {
    const list = [
      make("review", { name: "Review", description: "General checklist" }),
      make("review-diff", { name: "Diff Review", projectId: "proj-a" }),
      make("triage-bug", { name: "Bug Triage", description: "Bug review" }),
      make("deploy-prod", { name: "Deploy Prod", projectId: "proj-b" }),
      make("codex-plan", { name: "Codex Plan", runtime: "codex" }),
    ];

    expect(
      selectPromptShortcutCandidates(list, ctx, "").map((c) => c.shortcut.slug),
    ).toEqual(["review", "review-diff", "triage-bug"]);
    expect(
      selectPromptShortcutCandidates(list, ctx, "review").map(
        (c) => c.shortcut.slug,
      ),
    ).toEqual(["review", "review-diff", "triage-bug"]);
    expect(rankPromptShortcutMatch(expectPresent(list[0]), "review")).toBe(0);
    expect(rankPromptShortcutMatch(expectPresent(list[2]), "review")).toBe(6);

    expect(selectPromptShortcutCandidates(list, ctx, "deploy")).toEqual([]);
    expect(
      selectPromptShortcutCandidates(list, ctx, "deploy-prod")[0]?.availability,
    ).toEqual({ kind: "unavailable", axis: "project", expected: "proj-b" });
    expect(
      selectPromptShortcutCandidates(list, ctx, "codex-plan")[0]?.availability,
    ).toEqual({ kind: "unavailable", axis: "runtime", expected: "codex" });
  });

  it("parses leading / and Chinese 、 only on single-line inputs", () => {
    expect(parseLeadingSlashTrigger("/")).toEqual({
      trigger: "/",
      rawQuery: "",
      query: "",
      hasArgs: false,
    });
    expect(parseLeadingSlashTrigger("、Bug")).toEqual({
      trigger: "、",
      rawQuery: "Bug",
      query: "bug",
      hasArgs: false,
    });
    expect(parseLeadingSlashTrigger("/goal pause")).toEqual({
      trigger: "/",
      rawQuery: "goal",
      query: "goal",
      hasArgs: true,
    });
    expect(parseLeadingSlashTrigger("line 1\n/review")).toBeNull();
    expect(parseLeadingSlashTrigger("苹果、香蕉")).toBeNull();
    expect(parseLeadingSlashTrigger("check /etc/hosts")).toBeNull();
  });
});

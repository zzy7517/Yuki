import { describe, expect, it } from "vitest";
import {
  collapseCursorModels,
  projectCursorModels,
  resolveCursorModelId,
  splitCursorId,
  type CursorListedModel,
} from "../src/cursor-models";

/** Some of `cursor-agent models`, as magpie's collapse test uses it. */
const listed = `Available models

auto - Auto (default)
gpt-5.3-codex-low - Codex 5.3 Low
gpt-5.3-codex - Codex 5.3
gpt-5.3-codex-high - Codex 5.3 High
gpt-5.3-codex-high-fast - Codex 5.3 High Fast
grok-4.7-low - Grok 4.7  Low
grok-4.7-low-fast - Grok 4.7  Low Fast\u200b\u200b
grok-4.7-medium - Grok 4.7  Medium
grok-4.7-medium-fast - Grok 4.7  Medium Fast\u200b\u200b
grok-4.7-xhigh - Grok 4.7  Extra High
grok-4.7-xhigh-fast - Grok 4.7  Extra High Fast\u200b\u200b
claude-opus-4-7-low - Claude Opus 4.7 1M Low
claude-opus-4-7-xhigh - Claude Opus 4.7 1M
claude-opus-4-7-max - Claude Opus 4.7 1M Max
claude-opus-4-7-thinking-low - Claude Opus 4.7 1M Low Thinking
claude-opus-4-7-thinking-xhigh - Claude Opus 4.7 1M Thinking
claude-4.6-opus-high-thinking - Claude Opus 4.6 1M Thinking
claude-4.6-opus-max-thinking - Claude Opus 4.6 1M Max Thinking
gpt-5.5-none - GPT-5.5 1M None
gpt-5.5-medium - GPT-5.5 1M
gpt-5.5-extra-high - GPT-5.5 1M Extra High
gpt-5.5-medium-fast - GPT-5.5 Fast
gpt-5.5-extra-high-fast - GPT-5.5 Extra High Fast
claude-4.6-sonnet-medium-thinking - Claude Sonnet 4.6 1M Thinking
composer-2.5 - Composer 2.5

Tip: use --model <id>
`;

function parse(output: string): CursorListedModel[] {
  const models: CursorListedModel[] = [];
  for (const raw of output.split(/\r?\n/u)) {
    const line = raw.trim();
    if (
      line === "" ||
      /^available models$/iu.test(line) ||
      /^tip:/iu.test(line)
    ) {
      continue;
    }
    const marker = line.match(/\s+\(([^)]+)\)$/u);
    const marks =
      marker?.[1]?.split(",").map((part) => part.trim().toLowerCase()) ?? [];
    let text = line;
    if (
      marks.length > 0 &&
      marks.every((part) => part === "current" || part === "default")
    ) {
      text = text.slice(0, marker?.index ?? text.length).trim();
    }
    const match = text.match(/^(\S+)(?:\s+-\s+(.+))?$/u);
    const id = match?.[1]?.trim();
    if (id === undefined) {
      continue;
    }
    const name = ((match?.[2]?.trim() ?? "") || id)
      .replaceAll("​", "")
      .split(/\s+/u)
      .filter(Boolean)
      .join(" ");
    models.push({
      id,
      name,
      ...(marks.includes("default") ? { default: true } : {}),
    });
  }
  return models;
}

describe("Cursor model families", () => {
  const raw = parse(listed);

  it("splits an id into its family and effort", () => {
    expect(splitCursorId("grok-4.7-low-fast")).toEqual({
      family: "grok-4.7-fast",
      effort: "low",
    });
    expect(splitCursorId("claude-opus-4-7-thinking-high")).toEqual({
      family: "claude-opus-4-7-thinking",
      effort: "high",
    });
    expect(splitCursorId("claude-4.6-opus-high-thinking")).toEqual({
      family: "claude-4.6-opus-thinking",
      effort: "high",
    });
    expect(splitCursorId("gpt-5.5-extra-high")).toEqual({
      family: "gpt-5.5",
      effort: "xhigh",
    });
  });

  it("folds each family into one model with its efforts", () => {
    const got = collapseCursorModels(raw).map(
      (model) => `${model.id}|${model.name}|${model.efforts.join(",")}`,
    );
    expect(got).toEqual([
      "auto|Auto|",
      "gpt-5.3-codex|Codex 5.3|low,high",
      "gpt-5.3-codex-high-fast|Codex 5.3 High Fast|",
      "grok-4.7|Grok 4.7|low,medium,xhigh",
      "grok-4.7-fast|Grok 4.7 Fast|low,medium,xhigh",
      "claude-opus-4-7|Claude Opus 4.7 1M|low,xhigh,max",
      "claude-opus-4-7-thinking|Claude Opus 4.7 1M Thinking|low,xhigh",
      "claude-4.6-opus-thinking|Claude Opus 4.6 1M Thinking|high,max",
      "gpt-5.5|GPT-5.5 1M|none,medium,xhigh",
      "gpt-5.5-fast|GPT-5.5 Fast|medium,xhigh",
      "claude-4.6-sonnet-medium-thinking|Claude Sonnet 4.6 1M Thinking|",
      "composer-2.5|Composer 2.5|",
    ]);
  });

  it("projects effortLevels for the picker and resolves a family plus effort", () => {
    const projected = projectCursorModels(raw);
    expect(projected.find((model) => model.id === "grok-4.7")).toMatchObject({
      id: "grok-4.7",
      displayName: "Grok 4.7",
      effortLevels: ["low", "medium", "xhigh"],
      defaultEffort: "medium",
    });
    expect(projected.find((model) => model.id === "composer-2.5")).toEqual({
      id: "composer-2.5",
      displayName: "Composer 2.5",
    });
    expect(resolveCursorModelId(raw, "grok-4.7", undefined)).toBe(
      "grok-4.7-medium",
    );
    expect(resolveCursorModelId(raw, "grok-4.7", "low")).toBe("grok-4.7-low");
    expect(resolveCursorModelId(raw, "claude-opus-4-7", undefined)).toBe(
      "claude-opus-4-7-xhigh",
    );
    expect(resolveCursorModelId(raw, "claude-opus-4-7-thinking", "low")).toBe(
      "claude-opus-4-7-thinking-low",
    );
    expect(resolveCursorModelId(raw, "claude-4.6-opus-thinking", "max")).toBe(
      "claude-4.6-opus-max-thinking",
    );
    expect(resolveCursorModelId(raw, "gpt-5.5", "xhigh")).toBe(
      "gpt-5.5-extra-high",
    );
    expect(resolveCursorModelId(raw, "gpt-5.5-fast", undefined)).toBe(
      "gpt-5.5-medium-fast",
    );
    expect(resolveCursorModelId(raw, "composer-2.5", undefined)).toBe(
      "composer-2.5",
    );
    expect(() => resolveCursorModelId(raw, "grok-4.7", "ludicrous")).toThrow(
      /ludicrous/u,
    );
  });

  it("resolves a display name the CLI reported back to its id", () => {
    const raw: CursorListedModel[] = [
      { id: "grok-4.7-low", name: "Grok 4.7 Low" },
      { id: "grok-4.7-high", name: "Grok 4.7 256K High" },
      { id: "grok-4.7-xhigh", name: "Grok 4.7 Extra High" },
    ];
    expect(resolveCursorModelId(raw, "Grok 4.7 256K High")).toBe(
      "grok-4.7-high",
    );
    expect(resolveCursorModelId(raw, "Grok 4.7 256K High", "high")).toBe(
      "grok-4.7-high",
    );
    expect(resolveCursorModelId(raw, "Grok 4.7 256K High", "low")).toBe(
      "grok-4.7-low",
    );
    expect(resolveCursorModelId(raw, "grok-4.7", "high")).toBe("grok-4.7-high");
  });
});

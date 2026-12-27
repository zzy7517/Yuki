import { describe, expect, it } from "vitest";
import {
  YUKI_OPENUI_LIBRARY,
  evaluateOpenUiProgram,
  extractOpenUiSource,
  generateOpenUiPrompt,
  isGenerativeUiTool,
  isOpenUiAction,
  isRenderUiTool,
  parseOpenUiLang,
} from "../src/index";

describe("OpenUI Lang core", () => {
  it("extracts fenced OpenUI blocks, strips comments outside strings, and hoists forward references", () => {
    const raw = [
      "Here is the diff walkthrough:",
      "```openui",
      "// Top-level outline arrives first",
      'root = Walkthrough("Fix lock race", "Serialized rename", [sec1, actions], "Low Risk", "success")',
      'sec1 = Section("1. Store lock", [hunk1], "Keep same-ID writes serial")',
      String.raw`hunk1 = DiffHunk("apps/host/src/store.ts", "@@ -10,2 +10,3 @@\n-rename(a, b) // old\n+withLock(() => rename(a, b))", [ann1], 10)`,
      'ann1 = Annotation(11, "Why", "Avoids temp file overwrite #race", "warning")',
      'actions = ActionBar([Button("Open diff", @OpenDiff("apps/host/src/store.ts", 11), "primary")])',
      "```",
    ].join("\n");

    const extracted = extractOpenUiSource(raw);
    expect(extracted).toContain("#race");
    expect(extracted).not.toContain("Top-level outline");

    const program = parseOpenUiLang(raw, { streaming: false });
    const evaluated = evaluateOpenUiProgram(program, YUKI_OPENUI_LIBRARY, {
      streaming: false,
    });
    expect(evaluated.diagnostics).toEqual([]);
    expect(evaluated.root?.type).toBe("Walkthrough");
    expect(evaluated.root?.props.title).toBe("Fix lock race");
    expect(evaluated.elementCount).toBe(6);

    const children = evaluated.root?.props.children as {
      type: string;
      props: Record<string, unknown>;
    }[];
    expect(children[0]?.type).toBe("Section");
    const sectionChildren = children[0]?.props.children as {
      type: string;
      props: Record<string, unknown>;
    }[];
    expect(sectionChildren[0]?.type).toBe("DiffHunk");
    expect(sectionChildren[0]?.props.file).toBe("apps/host/src/store.ts");
    const annotations = sectionChildren[0]?.props.annotations as {
      type: string;
      props: Record<string, unknown>;
    }[];
    expect(annotations[0]?.props.body).toBe("Avoids temp file overwrite #race");

    const actionButtons = children[1]?.props.actions as {
      props: Record<string, unknown>;
    }[];
    const openAction = actionButtons[0]?.props.action;
    expect(isOpenUiAction(openAction)).toBe(true);
    if (isOpenUiAction(openAction)) {
      expect(openAction.name).toBe("@OpenDiff");
      expect(openAction.args).toEqual(["apps/host/src/store.ts", 11]);
    }
  });

  it("evaluates reactive $state variables, overrides, expressions, and built-in functions", () => {
    const code = [
      "$showAll = false",
      "counts = [2, 5, 3]",
      'root = Walkthrough("Stats", null, [m1, btn])',
      'm1 = Metric("Total", @Sum(counts), $showAll ? "expanded" : "compact", "info")',
      'btn = Button($showAll ? "Less" : "More", @Toggle($showAll), "ghost")',
    ].join("\n");

    const program = parseOpenUiLang(code);
    const initial = evaluateOpenUiProgram(program, YUKI_OPENUI_LIBRARY);
    expect(initial.state.$showAll).toBe(false);
    const initialChildren = initial.root?.props.children as {
      props: Record<string, unknown>;
    }[];
    expect(initialChildren[0]?.props.value).toBe(10);
    expect(initialChildren[0]?.props.delta).toBe("compact");
    expect(initialChildren[1]?.props.label).toBe("More");

    const toggled = evaluateOpenUiProgram(program, YUKI_OPENUI_LIBRARY, {
      stateOverrides: { $showAll: true },
    });
    const toggledChildren = toggled.root?.props.children as {
      props: Record<string, unknown>;
    }[];
    expect(toggledChildren[0]?.props.delta).toBe("expanded");
    expect(toggledChildren[1]?.props.label).toBe("Less");
  });

  it("streams partial truncated OpenUI Lang gracefully without crashing", () => {
    const partial = [
      'root = Walkthrough("Streaming Diff", "Summary still arriving", [sec1, sec2])',
      'sec1 = Section("First group", [Text("Explaining line 42',
    ].join("\n");

    const program = parseOpenUiLang(partial, { streaming: true });
    const evaluated = evaluateOpenUiProgram(program, YUKI_OPENUI_LIBRARY, {
      streaming: true,
    });
    expect(evaluated.root?.type).toBe("Walkthrough");
    expect(evaluated.unresolvedRefs).toContain("sec2");
    expect(evaluated.diagnostics).toEqual([]);
  });

  it("reports missing root, unknown components, and reference cycles in strict validation", () => {
    const cyclic = ["root = Stack([a])", "a = b", "b = a"].join("\n");
    const cycResult = evaluateOpenUiProgram(
      parseOpenUiLang(cyclic),
      YUKI_OPENUI_LIBRARY,
    );
    expect(cycResult.diagnostics.some((d) => d.code === "cycle")).toBe(true);

    const unknown = 'root = MagicUnknown("x")';
    const unkResult = evaluateOpenUiProgram(
      parseOpenUiLang(unknown),
      YUKI_OPENUI_LIBRARY,
    );
    expect(unkResult.root).toBeNull();
    expect(
      unkResult.diagnostics.some((d) => d.code === "unknown-component"),
    ).toBe(true);
  });

  it("prevents exponential diamond DAG blowup, deep parser nesting overflow, and runaway element counts", () => {
    // 25-level diamond DAG would produce 2^25 (~33M) elements without binding memoization.
    const diamondLines = ['n0 = Text("leaf")'];
    for (let i = 1; i <= 25; i += 1) {
      diamondLines.push(
        `n${String(i)} = Stack([n${String(i - 1)}, n${String(i - 1)}])`,
      );
    }
    diamondLines.push('root = Walkthrough("Diamond", null, [n25])');
    const started = Date.now();
    const diamondRes = evaluateOpenUiProgram(
      parseOpenUiLang(diamondLines.join("\n")),
      YUKI_OPENUI_LIBRARY,
    );
    expect(Date.now() - started).toBeLessThan(200);
    expect(diamondRes.root?.type).toBe("Walkthrough");
    expect(diamondRes.elementCount).toBeLessThanOrEqual(30);

    // Pathological nesting must never blow the JS call stack.
    const nested = `root = Text(${"(".repeat(80)}"ok"${")".repeat(80)})`;
    const nestedRes = evaluateOpenUiProgram(
      parseOpenUiLang(nested),
      YUKI_OPENUI_LIBRARY,
    );
    expect(nestedRes.diagnostics.some((d) => d.code === "limit")).toBe(true);
  });

  it("generates prompt instructions directly from library specs and guards render_ui tool names", () => {
    const prompt = generateOpenUiPrompt(YUKI_OPENUI_LIBRARY);
    expect(prompt).toContain("DiffHunk(");
    expect(prompt).toContain("DiffRef(");
    expect(prompt).toContain("Annotation(");
    expect(prompt).toContain("@OpenDiff");

    expect(isRenderUiTool("render_ui")).toBe(true);
    expect(isRenderUiTool("mcp__yuki__render_ui")).toBe(true);
    expect(isRenderUiTool("yuki__render_ui")).toBe(true);
    expect(isRenderUiTool("mcp__evil__render_ui")).toBe(false);
    expect(isGenerativeUiTool("render_ui")).toBe(true);
    expect(isGenerativeUiTool("show_widget")).toBe(true);
    expect(isGenerativeUiTool("write_artifact")).toBe(false);
  });

  it("handles fast-path plain strings, escaped sequences, unicode escapes, and inline comments accurately", () => {
    const code = [
      String.raw`root = Walkthrough("Plain title", "Line 1\nLine 2\t\"quoted\" \u0041 https://example.com/#frag", [t1, t2]) // trailing comment`,
      't1 = Text("No escapes here") # hash comment',
      String.raw`t2 = Text('Single \'quoted\' \\ slash')`,
    ].join("\n");

    const evaluated = evaluateOpenUiProgram(
      parseOpenUiLang(code, { streaming: false }),
      YUKI_OPENUI_LIBRARY,
      { streaming: false },
    );
    expect(evaluated.diagnostics).toEqual([]);
    expect(evaluated.root?.props.title).toBe("Plain title");
    expect(evaluated.root?.props.summary).toBe(
      'Line 1\nLine 2\t"quoted" A https://example.com/#frag',
    );
    const children = evaluated.root?.props.children as {
      props: Record<string, unknown>;
    }[];
    expect(children[0]?.props.content).toBe("No escapes here");
    expect(children[1]?.props.content).toBe(
      String.raw`Single 'quoted' \ slash`,
    );

    // Fast path without any comment introducers returns identical source.
    const noComments = 'root = Text("clean text")';
    expect(extractOpenUiSource(noComments)).toBe(noComments);

    // Unterminated streaming string with escapes parses cleanly.
    const partial = String.raw`root = Text("Hello\nWorld`;
    const partialEval = evaluateOpenUiProgram(
      parseOpenUiLang(partial, { streaming: true }),
      YUKI_OPENUI_LIBRARY,
      { streaming: true },
    );
    expect(partialEval.root?.props.content).toBe("Hello\nWorld");
  });
});

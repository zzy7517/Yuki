import type { HostTool, HostToolResult } from "@botiverse/oar/mcp";
import {
  YUKI_OPENUI_LIBRARY,
  evaluateOpenUiProgram,
  parseOpenUiLang,
} from "@yuki/client-contracts";
import {
  WIDGET_GUIDE_TOPICS,
  isWidgetGuideTopic,
  widgetGuideFor,
} from "./guide";

/** Matches `apps/client/src/pages/chat/widgets/widget.tsx` (`MAX_CODE`). */
export const MAX_WIDGET_CODE_CHARS = 60_000;

export const GENERATIVE_UI_TOOL_INSTRUCTIONS = [
  "Interactive inline Generative UI (`render_ui`, `show_widget`, `read_widget_guide`) is available.",
  "- Prefer `render_ui` (native OpenUI Lang) to draw structured views directly inside chat messages with zero WebView overhead: inline code diffs with per-line modification explanations (`DiffHunk` / `DiffRef` + `Annotation`), multi-step `Walkthrough`s, comparison `Table`s, `Checklist`s, and `ActionBar` buttons (`@OpenDiff`, `@OpenFile`, `@ToAssistant`, `@Set`, `@Toggle`).",
  "- Use `show_widget` (HTML/SVG/CSS/JS sandbox, <= 60,000 chars) for freeform visuals: custom SVG diagrams, Chart.js/D3 charts, live sliders/calculators, or canvas demos that send choices back via `window.sendPrompt(text)`.",
  "- Call `read_widget_guide` on demand (`topic`: `diff`, `openui`, `walkthrough`, `charts`, `diagrams`, `forms`, `tables`, `interactive`) before generating complex views. For large (>60KB), multi-version, or exportable deliverables, prefer `write_artifact`.",
].join("\n");

function failure(message: string): HostToolResult {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

function stringArg(
  input: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = input[key];
  return typeof value === "string" ? value : undefined;
}

/**
 * Build host MCP tools for the `yuki.generative-ui` plugin:
 * - `render_ui`: native OpenUI Lang inline views (code diff walkthroughs, explanations, checklists, tables)
 * - `show_widget`: sandboxed HTML/SVG/JS inline widgets
 * - `read_widget_guide`: on-demand component signatures and recipes
 */
export function buildGenerativeUiTools(deps?: {
  isActive?: () => boolean;
}): HostTool[] {
  const assertActive = (): HostToolResult | undefined => {
    if (deps?.isActive && !deps.isActive()) {
      return failure("Generative UI plugin is currently disabled.");
    }
    return undefined;
  };

  const renderUi: HostTool = {
    name: "render_ui",
    description:
      'Render a native, theme-aware OpenUI Lang view inline in the chat message (zero WebView overhead across Web, macOS, and Android). Ideal for code diffs with line-anchored modification explanations (`DiffHunk`, `DiffRef`, `Annotation`), change `Walkthrough`s, `Section`s, `Tabs`, `Table`s, `Checklist`s, and `ActionBar` buttons (`@OpenDiff`, `@OpenFile`, `@ToAssistant`, `@Set`, `@Toggle`). Call `read_widget_guide(topic="diff")` or `read_widget_guide(topic="openui")` for exact component signatures.',
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description:
            "Short title for the inline view (used in collapsed tool rows and when exporting as an Artifact).",
        },
        code: {
          type: "string",
          description:
            "OpenUI Lang program (one statement per line, hoisted forward references, starting with `root = Walkthrough(...)` or another Yuki ADE component). Max 60,000 characters.",
        },
      },
      required: ["title", "code"],
    },
    handler(input) {
      const inactive = assertActive();
      if (inactive !== undefined) {
        return inactive;
      }

      const title = stringArg(input, "title")?.trim();
      if (title === undefined || title === "") {
        return failure("`title` must be a non-empty string.");
      }

      const code = stringArg(input, "code");
      if (code === undefined || code.trim() === "") {
        return failure("`code` must be a non-empty OpenUI Lang program.");
      }
      if (code.length > MAX_WIDGET_CODE_CHARS) {
        return failure(
          `code is ${String(code.length)} chars, exceeding the ${String(MAX_WIDGET_CODE_CHARS)}-char inline limit. Split into smaller views or use write_artifact.`,
        );
      }

      const program = parseOpenUiLang(code, { streaming: false });
      const evaluated = evaluateOpenUiProgram(program, YUKI_OPENUI_LIBRARY, {
        streaming: false,
      });

      if (!evaluated.root) {
        const reasons = evaluated.diagnostics
          .slice(0, 5)
          .map((d) => `L${String(d.line)} [${d.code}]: ${d.message}`)
          .join("; ");
        return failure(
          `OpenUI Lang validation failed (${reasons || "no renderable root component"}). Call read_widget_guide(topic="openui") for component signatures.`,
        );
      }

      const fatalUnknown = evaluated.diagnostics.filter(
        (d) => d.code === "unknown-component" || d.code === "syntax",
      );
      const warnSuffix =
        fatalUnknown.length > 0
          ? ` Warnings: ${fatalUnknown
              .slice(0, 3)
              .map((d) => `L${String(d.line)} ${d.message}`)
              .join("; ")}.`
          : "";

      return `Rendered native OpenUI view "${title}" (${String(evaluated.elementCount)} components).${warnSuffix}`;
    },
  };

  const showWidget: HostTool = {
    name: "show_widget",
    description:
      "Render an interactive HTML/SVG/CSS/JS widget inline in the chat timeline inside Yuki's theme-aware sandbox. Ideal for live calculators, sliders, SVG diagrams, charts, sortable tables, and decision forms (which can call `window.sendPrompt(text)` on click). Keep `widget_code` self-contained and <= 60,000 characters; use `write_artifact` for larger or persistent versioned deliverables.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description:
            "Short, descriptive widget title shown in collapsed rows and when saving to Artifacts.",
        },
        widget_code: {
          type: "string",
          description:
            "Self-contained HTML fragment (may include <style>, <svg>, and <script>) rendered inside the sandbox `#root`. Use Yuki CSS variables (--color-text-primary, --color-background-primary, --color-series-1..6) for automatic light/dark mode support.",
        },
      },
      required: ["title", "widget_code"],
    },
    handler(input) {
      const inactive = assertActive();
      if (inactive !== undefined) {
        return inactive;
      }

      const title = stringArg(input, "title")?.trim();
      if (title === undefined || title === "") {
        return failure("`title` must be a non-empty string.");
      }

      const code = stringArg(input, "widget_code");
      if (code === undefined || code.trim() === "") {
        return failure("`widget_code` must be a non-empty HTML/SVG string.");
      }
      if (code.length > MAX_WIDGET_CODE_CHARS) {
        return failure(
          `widget_code is ${String(code.length)} chars, exceeding the ${String(MAX_WIDGET_CODE_CHARS)}-char inline widget limit. Trim it or use write_artifact(kind="html") for larger interactive apps.`,
        );
      }

      const bytes = Buffer.byteLength(code, "utf8");
      return `Rendered inline interactive widget "${title}" (${String(bytes)} bytes). The user can interact with it directly in chat or save it as an Artifact.`;
    },
  };

  const readWidgetGuide: HostTool = {
    name: "read_widget_guide",
    description:
      "Read Yuki Generative UI schemas and recipes on demand—including native OpenUI Lang (`openui`, `diff`, `walkthrough`) and HTML sandbox (`charts`, `diagrams`, `forms`, `tables`, `interactive`) guidelines.",
    inputSchema: {
      type: "object",
      properties: {
        topic: {
          type: "string",
          enum: [...WIDGET_GUIDE_TOPICS],
          description:
            "Specific recipe topic (defaults to `overview`). Available: overview, openui, diff, walkthrough, charts, diagrams, forms, tables, interactive.",
        },
      },
    },
    handler(input) {
      const inactive = assertActive();
      if (inactive !== undefined) {
        return inactive;
      }

      const rawTopic = stringArg(input, "topic")?.trim();
      if (
        rawTopic !== undefined &&
        rawTopic !== "" &&
        !isWidgetGuideTopic(rawTopic.toLowerCase())
      ) {
        return failure(
          `Unknown widget guide topic "${rawTopic}". Choose one of: ${WIDGET_GUIDE_TOPICS.join(", ")}.`,
        );
      }
      return widgetGuideFor(rawTopic);
    },
  };

  return [renderUi, showWidget, readWidgetGuide];
}

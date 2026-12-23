import type { HostTool, HostToolResult } from "@botiverse/oar/mcp";
import { WIDGET_GUIDE_TOPICS, widgetGuideFor } from "./guide";

/** Matches `apps/client/src/pages/chat/widgets/widget.tsx` (`MAX_CODE`). */
export const MAX_WIDGET_CODE_CHARS = 60_000;

export const GENERATIVE_UI_TOOL_INSTRUCTIONS = [
  "Interactive inline Generative UI (`show_widget`, `read_widget_guide`) is available.",
  "- Use `show_widget` for compact, interactive inline visuals directly in chat: live calculators/sliders, charts, SVG architecture diagrams, sortable comparison tables, or decision forms that send choices back via `window.sendPrompt(text)`.",
  "- Keep widgets self-contained (<= 60,000 chars), theme-aware with Yuki CSS variables (`--color-text-primary`, `--color-background-primary`, `--color-series-1..6`), and locally interactive without requiring extra turns.",
  "- Call `read_widget_guide` on demand if you want styling variables, built-in SVG diagram classes, or interactive recipes. For large (>60KB), multi-version, or exportable deliverables, prefer `write_artifact`.",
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
 * Build host MCP tools for the `yuki.generative-ui` plugin.
 *
 * The client renders `show_widget` calls inline inside Yuki's dual-layer sandbox
 * (`apps/client/src/pages/chat/widgets/widget.tsx`), streaming `widget_code` live while
 * running and preserving `{ title, widget_code }` via `reply.ts` once complete.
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
      if (inactive) return inactive;

      const title = stringArg(input, "title")?.trim();
      if (!title) {
        return failure("`title` must be a non-empty string.");
      }

      const code = stringArg(input, "widget_code");
      if (!code || !code.trim()) {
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
      "Read Yuki Generative UI design rules, Tone UI CSS variables, built-in SVG diagram classes, CSP-allowed CDNs, and interactive recipes on demand before calling `show_widget`.",
    inputSchema: {
      type: "object",
      properties: {
        topic: {
          type: "string",
          enum: [...WIDGET_GUIDE_TOPICS],
          description:
            "Specific recipe topic (defaults to `overview`). Available: overview, charts, diagrams, forms, tables, interactive.",
        },
      },
    },
    handler(input) {
      const inactive = assertActive();
      if (inactive) return inactive;

      const rawTopic = stringArg(input, "topic")?.trim();
      if (
        rawTopic &&
        !(WIDGET_GUIDE_TOPICS as readonly string[]).includes(
          rawTopic.toLowerCase(),
        )
      ) {
        return failure(
          `Unknown widget guide topic "${rawTopic}". Choose one of: ${WIDGET_GUIDE_TOPICS.join(", ")}.`,
        );
      }
      return widgetGuideFor(rawTopic);
    },
  };

  return [showWidget, readWidgetGuide];
}

import type { HostPlugin, HostPluginContext } from "../types";
import { GENERATIVE_UI_MANIFEST, GENERATIVE_UI_PLUGIN_ID } from "./manifest";
import {
  buildGenerativeUiTools,
  GENERATIVE_UI_TOOL_INSTRUCTIONS,
} from "./tools";

export {
  GENERATIVE_UI_MANIFEST,
  GENERATIVE_UI_PLUGIN_ID,
} from "./manifest";
export { WIDGET_GUIDE_TOPICS, widgetGuideFor } from "./guide";
export type { WidgetGuideTopic } from "./guide";
export {
  buildGenerativeUiTools,
  GENERATIVE_UI_TOOL_INSTRUCTIONS,
  MAX_WIDGET_CODE_CHARS,
} from "./tools";

/**
 * Built-in Yuki host plugin providing Generative UI (`show_widget`, `read_widget_guide`)
 * across every runtime (Claude, Codex, Gemini, OpenCode, Antigravity, etc.).
 */
export class GenerativeUiPlugin implements HostPlugin {
  readonly manifest = GENERATIVE_UI_MANIFEST;
  #active = false;

  get id(): string {
    return GENERATIVE_UI_PLUGIN_ID;
  }

  get active(): boolean {
    return this.#active;
  }

  activate(ctx: HostPluginContext): void {
    this.#active = true;
    ctx.registerSessionTools(
      () => {
        if (!this.#active) return [];
        return buildGenerativeUiTools({ isActive: () => this.#active });
      },
      { instructions: GENERATIVE_UI_TOOL_INSTRUCTIONS },
    );
  }

  deactivate(): void {
    this.#active = false;
  }
}

import type { light } from "./theme";
import { Image, View } from "nsh";
import { logoSource } from "./model-logos";
import { runtimeLogo } from "./runtime-logos";
import { colors } from "./theme";
import { avatar, opacity } from "./tokens";

/** Whether this runtime has a bundled brand mark. Names and models are not used to guess. */
export function runtimeHasMark(runtime: string): boolean {
  return runtimeLogo(runtime, runtime) !== undefined;
}

/** The model id as lists show it: the runtime prefix is not part of the name. */
export function shownRuntimeModel(model?: string | null): string | undefined {
  const shown = model?.replace(/^[^:]+:/u, "").trim();
  return shown ? shown : undefined;
}

/**
 * The sidebar Leader caption. A Codex runtime configuration drops the leading runtime word so
 * the row can draw the mark; a named agent, and any other runtime, keep the name as written.
 */
export function codexLeaderCaption(agent: {
  name: string;
  runtime: string;
  runtimeOnly?: boolean;
  model?: string | null;
  thinkingLevel?: string | null;
}): { mark: "codex" | undefined; text: string } {
  if (
    agent.runtime !== "codex" ||
    !agent.runtimeOnly ||
    !runtimeHasMark(agent.runtime)
  )
    return { mark: undefined, text: agent.name };
  const structured = [
    shownRuntimeModel(agent.model),
    agent.thinkingLevel?.trim() || undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  if (structured) return { mark: "codex", text: structured };
  for (const word of ["codex", "Codex"]) {
    if (agent.name === word) return { mark: "codex", text: "" };
    const prefix = word + " · ";
    if (agent.name.startsWith(prefix))
      return { mark: "codex", text: agent.name.slice(prefix.length) };
  }
  return { mark: undefined, text: agent.name };
}

/**
 * The runtime's brand mark, never an agent's custom avatar. Chat rows use `AgentFace`, which a
 * saved picture or character can replace; a task row that needs the runtime itself draws this.
 */
export function RuntimeMark(props: {
  runtime: string;
  size?: number;
  monochrome?: boolean;
  tone?: keyof typeof light;
  testID?: string;
}) {
  const c = colors();
  const size = () => props.size ?? avatar.sm;
  const src = () => {
    const mark = runtimeLogo(props.runtime, props.runtime);
    if (mark === undefined) return undefined;
    const tint = c()[props.tone ?? (props.monochrome ? "faint" : "ink")];
    return logoSource(mark, tint, { monochrome: props.monochrome });
  };
  // Match Orca's 14px glyph in a 16px chat avatar. Square marks keep their corners.
  const markSide = () => Math.max(1, Math.round(size() * 0.875));
  return (
    <If when={src()}>
      {(logo) => (
        <View
          testID={props.testID}
          accessibilityElementsHidden
          style={{
            width: size(),
            height: size(),
            flexShrink: 0,
            alignItems: "center",
            justifyContent: "center",
            opacity: props.monochrome ? opacity.muted : 1,
          }}
        >
          <Image
            src={logo()}
            fadeDuration={0}
            style={{ width: markSide(), height: markSide() }}
          />
        </View>
      )}
    </If>
  );
}

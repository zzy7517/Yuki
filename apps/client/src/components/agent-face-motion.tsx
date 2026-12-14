import { AgentFace } from "./agent-face";

/**
 * The agent's avatar, the same picture `AgentFace` draws. An avatar is a still picture — a
 * character, a pattern, a picture, a runtime's mark — so `animate` does not change it. Not used
 * on any screen yet. Which faces should move is still to be decided.
 * @public
 */
export function AnimatedAgentFace(props: {
  id?: string | null;
  seed?: string;
  size?: number;
  /** On by default. An avatar does not move, so this holds the same picture. */
  animate?: boolean;
}) {
  return <AgentFace id={props.id} seed={props.seed} size={props.size} />;
}

import type { AgentView, ProjectView } from "@eta/client-contracts";
import { View } from "nsh";
import { Label, row } from "../components";
import {
  RuntimeMark,
  runtimeHasMark,
  shownRuntimeModel,
} from "../components/runtime-mark";
import { avatar, space } from "../components/tokens";
import { uiText } from "../i18n";
import { runtimeName } from "../services/machine-refusal";

/** What a project row says about its Leader: a mark and a model, never a guessed name. */
export type ProjectLeaderCaption = {
  spoken: string;
  runtime?: string;
  model?: string;
  fallback?: string;
};

export function projectLeaderCaption(
  project: ProjectView,
  agent: AgentView | undefined,
): ProjectLeaderCaption {
  if (!project.leaderAgentId)
    return {
      spoken: uiText("leaderUnset"),
      fallback: uiText("leaderUnset"),
    };
  if (!agent) return { spoken: uiText("leader") };
  const model = shownRuntimeModel(agent.model);
  const marked = runtimeHasMark(agent.runtime);
  const fallback = model || marked ? undefined : runtimeName(agent.runtime);
  const spoken = [uiText("leader"), runtimeName(agent.runtime), model]
    .filter(Boolean)
    .join(" · ");
  return {
    spoken,
    ...(marked ? { runtime: agent.runtime } : {}),
    ...(model ? { model } : {}),
    ...(fallback ? { fallback } : {}),
  };
}

export function ProjectLeaderCaptionView(props: {
  caption: ProjectLeaderCaption;
  testID?: string;
}) {
  const text = () => props.caption.model ?? props.caption.fallback;
  return (
    <View style={{ ...row, gap: space[4], minWidth: 0, flexShrink: 1 }}>
      <If when={props.caption.runtime}>
        {(runtime) => (
          <RuntimeMark
            runtime={runtime()}
            size={avatar.sm}
            testID={props.testID}
          />
        )}
      </If>
      <If when={text()}>
        {(label) => (
          <Label
            variant="caption"
            tone="muted"
            lines={1}
            style={{ minWidth: 0, flexShrink: 1 }}
          >
            {label()}
          </Label>
        )}
      </If>
    </View>
  );
}

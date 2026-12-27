import {
  Button,
  colors,
  Label,
  row,
  Selectable,
  StatusDot,
  control,
  space,
} from "../../../ui";
import type { SkillPlacementView } from "@yuki/client-contracts";
import { type JSX, type ViewStyle, View } from "nsh";

import { uiText } from "../../../i18n";
import {
  conflictLabel,
  placementLabel,
  placementRuntime,
  placementTone,
} from "./library";

/** What stands in a placement, and what the user can choose for it. */
export type PlacementChoice = "library" | "keep";

/**
 * One folder a skill is placed in, as its dialog and a project's page draw it: how it stands (a
 * dot and a word, docs/DESIGN.md §9), the folder itself, the agents whose new sessions read it
 * there, and, where something else stands in the way or was kept, the user's choice.
 */
export function PlacementLine(props: {
  placement: SkillPlacementView;
  /** An agent's name, for the agents that read the folder. */
  agentName?: (id: string) => string | undefined;
  /** The user's choice for a conflict, or to switch a kept one to the library's; absent where it is not this page's to make. */
  onResolve?: (choice: PlacementChoice) => void;
  /** A choice is under way: the buttons stand, to be pressed no further. */
  busy?: boolean;
  /** The row of choices stacks on a narrow column (a project's rail). */
  narrow?: boolean;
  /** Only how it stands and what can be chosen: a narrow column has no room for the folder. */
  brief?: boolean;
  style?: ViewStyle;
}): JSX.Element {
  const c = colors();
  const one = (): SkillPlacementView => props.placement;
  const tone = (): {
    color: "green" | "muted" | "warning" | "red";
    failed: boolean;
  } => placementTone(one().state);
  const runtime = (): string | undefined => placementRuntime(one().runtime);
  const names = (): string =>
    one()
      .agents.map((id) => props.agentName?.(id) ?? id)
      .join(", ");
  const choose = (): ((choice: PlacementChoice) => void) | undefined =>
    props.onResolve;
  const choosing = (): boolean =>
    choose() !== undefined &&
    (one().state === "conflict" || one().state === "kept");
  const detail = (): string | null => one().detail;
  /** What stands in the way; a folder, when the host did not say what. */
  const stands = (): string => {
    const what = one().conflict;
    return what === null
      ? uiText("libraryConflictFolder")
      : conflictLabel(what);
  };
  return (
    <View style={{ gap: space[4], ...props.style }}>
      <View style={{ ...row, gap: space[8], alignItems: "center" }}>
        <StatusDot color={c()[tone().color]} failed={tone().failed} />
        <Label variant="small" tone="mutedInk" lines={1} style={{ flex: 1 }}>
          {placementLabel(one().state)}
        </Label>
        <If when={runtime()}>
          {(name) => (
            <Label variant="small" tone="muted" lines={1}>
              {name()}
            </Label>
          )}
        </If>
      </View>
      <If when={props.brief !== true}>
        <Selectable>
          <Label variant="small" tone="muted" mono lines={2}>
            {one().directory}
          </Label>
        </Selectable>
        <If when={names() !== ""}>
          <Label variant="small" tone="muted" lines={1}>
            {names()}
          </Label>
        </If>
      </If>
      <If when={one().state === "copied" && props.brief !== true}>
        <Label variant="small" tone="muted">
          {uiText("libraryCopyHint")}
        </Label>
      </If>
      <If when={one().state === "conflict"}>
        <Label variant="small" tone="warningInk">
          {stands()}
        </Label>
      </If>
      <If when={one().state === "kept"}>
        <Label variant="small" tone="muted">
          {uiText("libraryKeptNote")}
        </Label>
      </If>
      <If when={one().state === "error"}>
        <If when={detail()}>
          {(why) => (
            <Selectable>
              <Label variant="small" tone="muted" mono>
                {why()}
              </Label>
            </Selectable>
          )}
        </If>
      </If>
      <If when={choosing()}>
        <View
          style={{
            ...row,
            gap: space[8],
            flexWrap: props.narrow === true ? "wrap" : undefined,
          }}
        >
          <Button
            label={uiText("libraryUseLibrary")}
            size={control.sm}
            disabled={props.busy}
            onPress={() => choose()?.("library")}
          />
          <If when={one().state === "conflict"}>
            <Button
              label={uiText("libraryKeepThere")}
              size={control.sm}
              disabled={props.busy}
              onPress={() => choose()?.("keep")}
            />
          </If>
        </View>
      </If>
    </View>
  );
}

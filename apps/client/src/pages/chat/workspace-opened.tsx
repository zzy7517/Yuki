/*
 * A file opened over either list: its name and its path, then its diff where git lists it as
 * changed and its words where it does not (`workspace-diff.tsx`), with the way back to the list.
 */
import { View } from "nsh";
import { Button, grow, Label, row } from "../../components";
import { EmptyState } from "../../components/empty-state";
import { control, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { WorkspaceEditor } from "./workspace-editor";
import { DiffCounts, WorkspaceDiff } from "./workspace-diff";
import { FailureLine, failedWords, readingWords } from "./workspace-failure";
import { openedFailure } from "./workspace-policy";
import type { WorkspaceState } from "./workspace-state";
import { baseName } from "./workspace-tree";

export function OpenedFile(props: { state: WorkspaceState }) {
  const state = props.state;
  const at = state.opened;
  const problem = state.openedFailure;
  function move(offset: number): void {
    const group = state.review();
    if (!group) {
      return;
    }
    const { items } = group;
    const index = (group.index + offset + items.length) % items.length;
    void state.openChange(items[index]!, { items, index });
  }
  return (
    <View style={{ ...grow, minHeight: 0 }}>
      <View
        style={{
          ...row,
          alignItems: "center",
          gap: space[8],
          height: space[40],
          paddingRight: space[12],
          flexShrink: 0,
        }}
      >
        <Button
          label={uiText("back")}
          icon="back"
          iconOnly
          tone="ghost"
          size={control.md}
          iconSize={icon.md}
          iconTestID="workspace-back"
          onPress={() => state.back()}
        />
        <Label
          variant="small"
          mono
          weight={weight.strong}
          lines={1}
          style={{ flex: 1, minWidth: 0 }}
        >
          {baseName(at()?.path ?? "")}
        </Label>
        <If when={state.diff()}>{(one) => <DiffCounts view={one()} />}</If>
      </View>
      <If when={state.review() || at()?.committed || state.diff()}>
        <View
          style={{
            ...row,
            alignItems: "center",
            paddingHorizontal: space[12],
            gap: space[4],
          }}
        >
          <Label variant="caption" tone="muted" lines={1} style={{ flex: 1 }}>
            {uiText(
              at()?.committed ? "workspaceBranchChanges" : "workspaceWorking",
            ) +
              (at()?.committed
                ? " · " + state.activeStatus()?.comparison?.target
                : "")}
          </Label>
          <If when={state.review()}>
            {(group) => (
              <>
                <Button
                  label={uiText("workspacePrevFile")}
                  icon="arrowLeft"
                  iconOnly
                  tone="ghost"
                  size={control.sm}
                  onPress={() => move(-1)}
                />
                <Label variant="caption" mono>
                  {group().index + 1 + "/" + group().items.length}
                </Label>
                <Button
                  label={uiText("workspaceNextFile")}
                  icon="arrowRight"
                  iconOnly
                  tone="ghost"
                  size={control.sm}
                  onPress={() => move(1)}
                />
              </>
            )}
          </If>
        </View>
      </If>
      <Label
        variant="caption"
        mono
        tone="muted"
        lines={1}
        style={{ paddingHorizontal: space[12], paddingBottom: space[4] }}
      >
        {(at()?.from ? at()?.from + " → " : "") + at()?.path}
      </Label>
      <If
        when={
          state.diff() === undefined &&
          state.file() === undefined &&
          problem() === undefined
        }
      >
        <EmptyState
          size="page"
          status="loading"
          loading={readingWords()}
          error={null}
          empty={{ title: failedWords() }}
        />
      </If>
      <If when={problem() !== undefined}>
        <FailureLine text={openedFailure(problem())} />
      </If>
      <If when={state.diff()}>
        {(one) => <WorkspaceDiff view={one()} state={state} />}
      </If>
      <If when={state.file()}>
        <WorkspaceEditor state={state} />
      </If>
    </View>
  );
}

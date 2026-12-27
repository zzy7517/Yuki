/*
 * A file opened over either list: its name and its path, then its diff where git lists it as
 * changed (`workspace-diff.tsx`) and its words where it does not (`workspace-editor.tsx`), with
 * the way back to the list.
 */
import {
  Button,
  grow,
  Icon,
  Label,
  row,
  control,
  icon,
  space,
  weight,
  Segmented,
} from "../../ui";
import { Scroll, View, type JSX } from "nsh";

import { EmptyState } from "../../components/empty-state";

import { uiText } from "../../i18n";
import {
  type AnnotationState,
  WorkspaceAnnotationBox,
} from "./workspace-annotation-box";
import { type EditorState, WorkspaceEditor } from "./workspace-editor";
import { DiffCounts, type DiffState, WorkspaceDiff } from "./workspace-diff";
import { FailureLine, failedWords, readingWords } from "./workspace-failure";
import { openedFailure } from "./workspace-policy";
import type { WorkspaceState } from "./workspace-state";

import { baseName, countsOf } from "./workspace-tree";

export type OpenedState = DiffState &
  EditorState &
  AnnotationState &
  Pick<
    WorkspaceState,
    | "activeStatus"
    | "back"
    | "diff"
    | "file"
    | "openChange"
    | "opened"
    | "openedFailure"
    | "review"
    | "visit"
  >;

export function OpenedFile(props: {
  state: OpenedState;
  onOpenCenter?: (() => void) | undefined;
}): JSX.Element {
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
      <If when={state.review()}>
        {(group) => (
          <If when={group().items.length > 1 && group().items.length <= 12}>
            <View style={{ paddingHorizontal: space[8], paddingTop: space[8] }}>
              <Scroll horizontal scrollbar={false}>
                <Segmented
                  value={String(group().index)}
                  height={control.md}
                  labelVariant="caption"
                  boldActive
                  options={group().items.map((item, index) => {
                    const counts = countsOf(item);
                    const short = baseName(item.path);
                    const name = group().items.some(
                      (other) =>
                        other !== item && baseName(other.path) === short,
                    )
                      ? item.path
                      : short;
                    return {
                      value: String(index),
                      label:
                        item.plus < 0 || item.minus < 0
                          ? name
                          : `${name}  +${counts.plus} −${counts.minus}`,
                    };
                  })}
                  onChange={(value) => {
                    if (Number(value) !== group().index) {
                      move(Number(value) - group().index);
                    }
                  }}
                />
              </Scroll>
            </View>
          </If>
        )}
      </If>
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
          onPress={() => {
            state.back();
          }}
        />
        <Icon name="file" size={icon.md} tone="muted" />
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
        <If when={Boolean(props.onOpenCenter)}>
          <Button
            label={uiText("centerOpenInTab")}
            tooltip={uiText("centerOpenInTab")}
            icon="external"
            iconOnly
            tone="ghost"
            size={control.md}
            iconSize={icon.md}
            iconTestID="workspace-open-in-center"
            onPress={() => props.onOpenCenter?.()}
          />
        </If>
      </View>
      <If when={state.review() || (at()?.committed ?? "") || state.diff()}>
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
              (at()?.committed ?? "") !== ""
                ? "workspaceBranchChanges"
                : "workspaceWorking",
            ) +
              ((at()?.committed ?? "") !== ""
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
                  onPress={() => {
                    move(-1);
                  }}
                />
                <Label variant="caption" mono>
                  {`${group().index + 1}/${group().items.length}`}
                </Label>
                <Button
                  label={uiText("workspaceNextFile")}
                  icon="arrowRight"
                  iconOnly
                  tone="ghost"
                  size={control.sm}
                  onPress={() => {
                    move(1);
                  }}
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
        {((at()?.from ?? "") !== "" ? at()?.from + " → " : "") + at()?.path}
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
      <If when={at()?.mode === "diff"}>
        <WorkspaceAnnotationBox state={state} />
      </If>
      {/* A new jump can reuse the same cached file. Give it a fresh initial position; only
          starting to edit keeps the view the reader is in. */}
      <Each of={state.file() ? [state.visit()] : []}>
        {() => <WorkspaceEditor state={state} />}
      </Each>
    </View>
  );
}

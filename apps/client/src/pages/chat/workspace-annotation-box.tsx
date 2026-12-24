import type { DiffExplainLocalResult } from "@yuki/client-contracts";
import { effect, type InputRef, type JSX, signal, untracked, View } from "nsh";
import {
  PluginActionSlot,
  diffExplainSelectionLabel,
  isLocalExplainResult,
} from "../../plugins";
import {
  border,
  control,
  radius,
  space,
  weight,
} from "../../components/tokens";
import {
  Button,
  colors,
  Fonts as useFonts,
  Label,
  monoFontFamily,
  row,
  Screen as useScreen,
  textFaces,
  textStyle,
} from "../../components";
import { uiText } from "../../i18n";
import { Field, Segmented, WarningLine } from "../../ui";
import { createDismissable } from "../../ui/behaviors";
import {
  annotationBlockedText,
  type TaskAnnotationAccess,
} from "./workspace-annotation";
import type {
  WorkspaceAnnotationDraft,
  WorkspaceState,
} from "./workspace-state";

export type AnnotationState = Pick<
  WorkspaceState,
  | "annotation"
  | "annotationAccess"
  | "annotationDelivery"
  | "annotationError"
  | "annotationFocus"
  | "annotationFormatted"
  | "annotationPreview"
  | "annotationStale"
  | "annotationTooLong"
  | "canSendAnnotation"
  | "cancelAnnotation"
  | "diff"
  | "extendingRange"
  | "resetAnnotationPreview"
  | "sendAnnotation"
  | "sendingAnnotation"
  | "setAnnotationFeedback"
  | "setAnnotationPreview"
>;

const previewHeight = { phone: 76, regular: 88 } as const;

function AnnotationLayer(props: {
  draft: () => WorkspaceAnnotationDraft;
  state: AnnotationState;
}): JSX.Element {
  const { state } = props;
  const c = colors();
  const fonts = useFonts();
  const layout = useScreen();
  const type = textFaces();
  const localExplain = signal<DiffExplainLocalResult | null>(null);
  createDismissable({
    onDismiss: () => {
      state.cancelAnnotation();
    },
    enabled: () => !state.sendingAnnotation(),
  });
  let feedbackInput: InputRef | undefined = undefined;
  let lastFocus = untracked(() => state.annotationFocus());
  effect(() => {
    const next = state.annotationFocus();
    if (next === lastFocus) {
      return;
    }
    lastFocus = next;
    feedbackInput?.focus();
  });
  const access = (): TaskAnnotationAccess => state.annotationAccess();
  const current = (): WorkspaceAnnotationDraft => props.draft();
  const subtitle = (): string => {
    const base = current().selection.baselineLabel;
    const status = access();
    if (!status.writable) {
      return base;
    }
    return `${base} · ${uiText("workspaceAnnotateTo", { name: status.executorName })}`;
  };
  const blockedWarning = (): string | undefined => {
    const status = access();
    if (!status.writable) {
      return annotationBlockedText(status.reason);
    }
    if (state.annotationStale()) {
      return uiText("workspaceAnnotateStale");
    }
    if (current().previewNeedsUpdate) {
      return uiText("workspaceAnnotatePreviewStale");
    }
    if (state.annotationTooLong()) {
      return uiText("composerTooLong");
    }
    return undefined;
  };
  const workerBusy = (): boolean => {
    const status = access();
    return status.writable && status.workerBusy;
  };
  return (
    <View
      testID="workspace-annotation-box"
      style={{
        borderTopWidth: 1,
        borderColor: c().border,
        backgroundColor: c().surface,
        padding: space[8],
        gap: space[8],
        flexShrink: 0,
      }}
    >
      <View style={{ gap: space[2] }}>
        <View
          style={{
            ...row,
            alignItems: "center",
            gap: space[4],
            flexWrap: "wrap",
          }}
        >
          <Label
            variant="caption"
            mono
            weight={weight.medium}
            lines={1}
            style={{ flex: 1, minWidth: 0 }}
          >
            {state.annotationFormatted()?.summary ?? ""}
          </Label>
          <Button
            size={control.sm}
            tone={state.extendingRange() ? "plain" : "ghost"}
            label={uiText(
              state.extendingRange()
                ? "workspaceSelectEndLine"
                : "workspaceSelectRange",
            )}
            disabled={state.sendingAnnotation() || state.diff() === undefined}
            onPress={() => {
              state.extendingRange.set(!state.extendingRange());
            }}
          />
          <PluginActionSlot
            slot="diff.annotation"
            compact
            tone="ghost"
            labelFor={diffExplainSelectionLabel}
            context={() => ({
              ...(access().writable
                ? { taskId: (access() as { taskId: string }).taskId }
                : {}),
              ...(state.diff()?.path ? { path: state.diff()!.path } : {}),
              snippet: state.annotationPreview(),
              lineRange: state.annotationFormatted()?.summary ?? "",
            })}
            onResult={(result) => {
              if (isLocalExplainResult(result.data)) {
                localExplain.set(result.data);
              }
            }}
          />
          <If when={current().customPreview !== null}>
            <Button
              size={control.sm}
              tone={current().previewNeedsUpdate ? "plain" : "ghost"}
              label={uiText(
                current().previewNeedsUpdate
                  ? "workspaceUpdatePreview"
                  : "workspaceResetPreview",
              )}
              disabled={state.sendingAnnotation()}
              onPress={() => {
                state.resetAnnotationPreview();
              }}
            />
          </If>
        </View>
        <Label variant="caption" tone="muted" lines={1}>
          {subtitle()}
        </Label>
      </View>
      <If when={localExplain()}>
        {(explained) => (
          <View
            testID="diff-local-explain-card"
            style={{
              borderWidth: border.hair,
              borderColor: c().border,
              borderRadius: radius.md,
              backgroundColor: c().canvas,
              padding: space[8],
              gap: space[4],
            }}
          >
            <View style={{ ...row, alignItems: "center", gap: space[8] }}>
              <Label
                variant="caption"
                weight={weight.strong}
                style={{ flex: 1, minWidth: 0 }}
              >
                {uiText("diffExplainLocalTitle")}
              </Label>
              <Button
                label={uiText("diffExplainLocalDismiss")}
                tone="ghost"
                size={control.sm}
                onPress={() => localExplain.set(null)}
              />
            </View>
            <Label variant="small" tone="mutedInk">
              {explained().explanation}
            </Label>
            <If when={explained().impact}>
              {(impact) => (
                <Label variant="caption" tone="muted">
                  {impact()}
                </Label>
              )}
            </If>
          </View>
        )}
      </If>
      <If when={state.extendingRange()}>
        <Label variant="caption" tone="muted">
          {uiText("workspaceSelectEndHint")}
        </Label>
      </If>
      <If when={blockedWarning()}>
        {(warningText) => (
          <View role="alert">
            <WarningLine text={warningText()} />
          </View>
        )}
      </If>
      <If when={state.annotationError() !== ""}>
        <View role="alert">
          <Label variant="caption" tone="red">
            {state.annotationError()}
          </Label>
        </View>
      </If>
      <Field
        label={uiText("workspaceCommentLabel")}
        placeholder={uiText("workspaceCommentPlaceholder")}
        compact
        value={current().feedback}
        readonly={state.sendingAnnotation()}
        inputRef={(node) => {
          feedbackInput = node;
          if (state.annotationFocus() > 0) {
            node.focus();
          }
        }}
        onChange={(value) => {
          state.setAnnotationFeedback(value);
        }}
        onSubmit={() => {
          void state.sendAnnotation();
        }}
      />
      <View style={{ gap: space[4] }}>
        <Label variant="caption" tone="muted">
          {uiText("workspacePreviewLabel")}
        </Label>
        <Field
          label={uiText("workspacePreviewLabel")}
          value={state.annotationPreview()}
          multiline
          readonly={state.sendingAnnotation()}
          onChange={(value) => {
            state.setAnnotationPreview(value);
          }}
          style={{
            ...textStyle(type("caption"), "prose"),
            fontFamily: monoFontFamily(fonts()),
            height:
              layout() === "phone"
                ? previewHeight.phone
                : previewHeight.regular,
            padding: space[8],
          }}
        />
      </View>
      <View
        style={{
          ...row,
          alignItems: "center",
          justifyContent: "flex-end",
          gap: space[8],
          flexWrap: "wrap",
        }}
      >
        <If when={workerBusy()}>
          <View style={{ marginRight: "auto" }}>
            <Segmented
              options={[
                { value: "steer", label: uiText("sendModeSteer") },
                { value: "queue", label: uiText("sendModeQueue") },
              ]}
              value={state.annotationDelivery()}
              onChange={(value) => {
                state.annotationDelivery.set(value);
              }}
              height={control.sm}
              labelVariant="caption"
              subtle
              boldActive
            />
          </View>
        </If>
        <Button
          label={uiText("cancel")}
          exit
          tone="ghost"
          size={control.md}
          disabled={state.sendingAnnotation()}
          onPress={() => {
            state.cancelAnnotation();
          }}
        />
        <Button
          label={uiText(
            state.annotationError() !== ""
              ? "workspaceRetryComment"
              : "workspaceSendComment",
          )}
          icon="arrowUp"
          iconTestID="workspace-annotation-send"
          tone="primary"
          size={control.md}
          busy={state.sendingAnnotation()}
          disabled={!state.canSendAnnotation()}
          onPress={() => {
            void state.sendAnnotation();
          }}
        />
      </View>
    </View>
  );
}

/** Inline composer shown under a task's diff when lines are selected for Worker feedback. */
export function WorkspaceAnnotationBox(props: {
  state: AnnotationState;
}): JSX.Element {
  return (
    <If when={props.state.annotation()}>
      {(draft) => <AnnotationLayer draft={draft} state={props.state} />}
    </If>
  );
}

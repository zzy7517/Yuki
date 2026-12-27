/**
 * Inline artifact annotation composer with stale-version warning, target access checks,
 * and task-worker steer/queue delivery switch.
 */
import { View, type JSX } from "nsh";

import { uiText } from "../../i18n";
import {
  Field,
  Segmented,
  WarningLine,
  Button,
  colors,
  Label,
  row,
  border,
  control,
  space,
  weight,
} from "../../ui";
import {
  artifactAnnotationBlockedText,
  type AnnotationTargetAccess,
} from "./artifact-annotation";
import type { ArtifactViewerState } from "./artifact-viewer-state";

export function ArtifactAnnotationBox(props: {
  state: ArtifactViewerState;
  phone: () => boolean;
}): JSX.Element {
  const c = colors();
  const s = props.state;
  const buttonSize = (): 28 | 44 =>
    props.phone() ? control.touch : control.md;
  const segmentedHeight = (): 24 | 44 =>
    props.phone() ? control.touch : control.sm;

  return (
    <If when={s.annotation()}>
      {(draft) => {
        const access = (): AnnotationTargetAccess => s.annotationAccess();
        const rangeLabel = (): string => {
          const anchor = draft().anchor;
          if (anchor) {
            return anchor.width !== undefined && anchor.height !== undefined
              ? uiText("artifactAnnotateArea", {
                  width: Math.round(100 * anchor.width),
                  height: Math.round(100 * anchor.height),
                })
              : uiText("artifactAnnotateElement", { tag: anchor.tag });
          }
          return draft().startLine === draft().endLine
            ? uiText("artifactAnnotateSingleLine", {
                line: draft().startLine,
              })
            : uiText("artifactAnnotateRange", {
                start: draft().startLine,
                end: draft().endLine,
              });
        };
        const annotationHeader = (): string =>
          `${s.title()} · ${uiText("artifactVersionTag", { version: draft().annotatedVersion })} · ${rangeLabel()}`;
        return (
          <View
            testID="artifact-annotation-box"
            style={{
              borderTopWidth: border.hair,
              borderColor: c().border,
              backgroundColor: c().surface,
              padding: space[12],
              gap: space[8],
              flexShrink: 0,
            }}
          >
            <View
              style={{
                ...row,
                alignItems: "center",
                justifyContent: "space-between",
                gap: space[8],
              }}
            >
              <Label variant="caption" mono weight={weight.medium} lines={1}>
                {annotationHeader()}
              </Label>
              <If when={access().writable}>
                <Label variant="caption" tone="muted" lines={1}>
                  {uiText("artifactAnnotateTo", {
                    name: (
                      access() as Extract<
                        ReturnType<typeof access>,
                        { writable: true }
                      >
                    ).recipientName,
                  })}
                </Label>
              </If>
            </View>

            <If when={draft().anchor}>
              {(anchor) => (
                <Label variant="caption" tone="muted" lines={2}>
                  {anchor().excerpt || anchor().selector}
                </Label>
              )}
            </If>

            <If when={s.staleAnnotation()}>
              <View role="alert" testID="artifact-annotation-stale">
                <WarningLine
                  text={uiText("artifactAnnotateStale", {
                    current: s.latestVersion(),
                    annotated: draft().annotatedVersion,
                  })}
                />
              </View>
            </If>

            <If when={!access().writable}>
              <View role="alert">
                <WarningLine
                  text={artifactAnnotationBlockedText(
                    (
                      access() as Extract<
                        ReturnType<typeof access>,
                        { writable: false }
                      >
                    ).reason,
                  )}
                />
              </View>
            </If>

            <If when={s.sendError() !== ""}>
              <View role="alert">
                <Label variant="caption" tone="red">
                  {s.sendError()}
                </Label>
              </View>
            </If>

            <Field
              label={uiText("artifactAnnotateLabel")}
              placeholder={uiText("artifactAnnotatePlaceholder")}
              compact
              value={draft().feedback}
              readonly={s.sending()}
              onChange={(value) => {
                s.annotation.update((prev) =>
                  prev ? { ...prev, feedback: value } : prev,
                );
              }}
              onSubmit={() => void s.sendAnnotation()}
            />

            <View
              style={{
                ...row,
                alignItems: "center",
                justifyContent: "flex-end",
                gap: space[8],
                flexWrap: "wrap",
              }}
            >
              <If
                when={((): boolean => {
                  const a = access();
                  return a.writable && a.kind === "task" && a.workerBusy;
                })()}
              >
                <View style={{ marginRight: "auto" }}>
                  <Segmented<"steer" | "queue">
                    options={[
                      { value: "steer", label: uiText("sendModeSteer") },
                      { value: "queue", label: uiText("sendModeQueue") },
                    ]}
                    value={s.delivery()}
                    onChange={s.delivery.set}
                    height={segmentedHeight()}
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
                size={buttonSize()}
                disabled={s.sending()}
                onPress={s.cancelAnnotation}
              />
              <Button
                label={uiText(
                  s.sending()
                    ? "artifactAnnotateSending"
                    : "artifactAnnotateSend",
                )}
                icon="arrowUp"
                tone="primary"
                size={buttonSize()}
                busy={s.sending()}
                disabled={
                  s.sending() ||
                  !access().writable ||
                  draft().feedback.trim() === ""
                }
                onPress={() => void s.sendAnnotation()}
              />
            </View>
          </View>
        );
      }}
    </If>
  );
}

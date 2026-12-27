import type { ArtifactSummary } from "@yuki/client-contracts";
import { computed, effect, keymap, signal, type JSX, View } from "nsh";
import { Markdown } from "../../components";
import { canHover } from "../../ui/pointer";

import { uiText } from "../../i18n";
import { computerUseDecisions } from "../../services/computer-use";
import type { OpenArtifactInput } from "../../services/artifacts";
import { useHost } from "../../services/host";
import {
  CopyButton,
  dialogWidth,
  Modal,
  Button,
  colors,
  Field,
  grow,
  Icon,
  Label,
  row,
  Selectable,
  SmoothScroll,
  hoverFade,
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../ui";
import {
  createPressable,
  dismissStackSize,
  shortcuts,
} from "../../ui/behaviors";
import { Question, QuestionForm } from "./approvals";
import { AskCard } from "./ask";
import {
  useNeedRunner,
  type NeedMessageKey,
  type NeedResolvedMeta,
} from "./needs-you-item";
import type { Need } from "./needs-you-model";
import {
  describeNeed,
  formatNeedTime,
  needKindLabel,
  type NeedPresentation,
} from "./needs-you-preview";

/** Phone bottom-sheet height for the reading & decision drawer. */
const phoneSheetHeight = "85%";
const artifactChipMaxWidth = 240;

export interface NeedsYouDrawerProps {
  item: () => Need;
  index: () => number;
  total: () => number;
  now: () => number;
  phone: () => boolean;
  canOpenSource: (item: Need) => boolean;
  feedbackFor: (id: string) => string;
  returningFor: (id: string) => boolean;
  onFeedbackChange: (id: string, value: string) => void;
  onReturningChange: (id: string, open: boolean) => void;
  onPrev: () => void;
  onNext: () => void;
  onOpenSource: (item: Need) => void;
  onOpenArtifact?: ((input: OpenArtifactInput) => void) | undefined;
  onResolved: (
    item: Need,
    toastKey: NeedMessageKey,
    meta?: NeedResolvedMeta,
  ) => void;
  onClose: () => void;
}

function copyableBody(item: Need): string {
  switch (item.kind) {
    case "review":
      return item.summary;
    case "draft":
    case "report":
      return item.body;
    default:
      return "";
  }
}

/**
 * Keyboard stepping for the open drawer (`[` / `]` and `Alt+↑` / `Alt+↓`),
 * mounted inside `<Modal>` so it knows the modal's own dismiss stack depth and
 * stays quiet while editing, composing IME, or behind a nested overlay.
 */
function DrawerKeymap(props: {
  total: () => number;
  onPrev: () => void;
  onNext: () => void;
}): null {
  const ownDepth = dismissStackSize();
  const canStep = (): boolean =>
    dismissStackSize() <= ownDepth && props.total() > 1;
  keymap.bind(
    {
      "[": () => {
        if (canStep()) {
          props.onPrev();
        }
      },
      "]": () => {
        if (canStep()) {
          props.onNext();
        }
      },
      "alt+up": () => {
        if (canStep()) {
          props.onPrev();
        }
      },
      "alt+down": () => {
        if (canStep()) {
          props.onNext();
        }
      },
    },
    { when: "notEditing" },
  );
  return null;
}

function ArtifactChip(props: {
  artifact: ArtifactSummary;
  onPress: () => void;
}): JSX.Element {
  const c = colors();
  const versionLabel = (): string =>
    uiText("artifactVersionTag", { version: props.artifact.currentVersion });
  const a11yLabel = (): string => `${props.artifact.title} ${versionLabel()}`;
  const press = createPressable({
    label: a11yLabel,
    hoverBackground: () => c().selected,
    onPress: props.onPress,
  });
  return (
    <View
      testID={`needs-drawer-artifact-${props.artifact.id}`}
      role="button"
      accessibilityLabel={a11yLabel()}
      accessibilityState={press.accessibilityState()}
      onMouseEnter={press.onMouseEnter}
      onMouseLeave={press.onMouseLeave}
      onPress={press.press}
      hoverStyle={
        canHover
          ? { backgroundColor: c().selected, borderColor: c().strong }
          : undefined
      }
      focusVisibleStyle={press.focusVisibleStyle()}
      style={{
        ...row,
        gap: space[4],
        height: control.md,
        paddingHorizontal: space[8],
        backgroundColor: c().surface,
        borderWidth: border.hair,
        borderColor: c().border,
        borderRadius: radius.md,
        cursor: "pointer",
        ...hoverFade(),
      }}
    >
      <Icon name="artifact" size={icon.sm} tone="muted" />
      <Label
        variant="caption"
        weight={weight.medium}
        tone="ink"
        lines={1}
        style={{ maxWidth: artifactChipMaxWidth }}
      >
        {props.artifact.title}
      </Label>
      <Label
        variant="caption"
        tone="faint"
        lines={1}
        style={{ flexShrink: 0, fontVariant: ["tabular-nums"] }}
      >
        {versionLabel()}
      </Label>
    </View>
  );
}

/**
 * 640px right-edge reading & decision drawer on desktop/tablet, and native
 * bottom sheet on phone. Reuses `<Modal side>` (Regular density, sharp edge,
 * Escape dismissible stack) and `<Markdown>` (14px/24px 1.7 Chinese prose).
 */
export function NeedsYouDrawer(props: NeedsYouDrawerProps): JSX.Element {
  const host = useHost();
  const current = (): Need => props.item();
  const info = (): NeedPresentation => describeNeed(current());
  const title = (): string =>
    current().kind === "permission" ? uiText("needsPermission") : info().title;
  const subtitle = (): string =>
    [
      uiText(needKindLabel[current().kind]),
      info().eyebrowOrigin,
      formatNeedTime(current(), props.now()).full,
    ]
      .filter(Boolean)
      .join(" · ");

  return (
    <Modal
      side={!props.phone()}
      sheet={props.phone()}
      phone={props.phone()}
      width={dialogWidth.xl}
      height={props.phone() ? phoneSheetHeight : "100%"}
      title={title()}
      subtitle={subtitle()}
      headerActions={
        <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
          <If when={copyableBody(current())}>
            <Each of={[current().id]} key={(id) => id}>
              {() => (
                <CopyButton
                  testID="needs-drawer-copy"
                  value={() => copyableBody(current())}
                  label={uiText("copy")}
                  iconOnly
                  tone="ghost"
                  labelTone="muted"
                  hoverTone="ink"
                  size={control.sm}
                  tooltip={uiText("copy")}
                  onError={(error) =>
                    void host.action(() => Promise.reject(error))
                  }
                />
              )}
            </Each>
          </If>
          <If when={props.total() > 1}>
            <View
              testID="needs-drawer-stepper"
              style={{ ...row, gap: space[2], flexShrink: 0 }}
            >
              <Button
                testID="needs-drawer-prev"
                icon="back"
                iconOnly
                tone="ghost"
                labelTone="muted"
                hoverTone="ink"
                size={control.sm}
                label={uiText("needsPrevItem")}
                tooltip={uiText("needsPrevItem")}
                disabled={props.index() <= 0}
                onPress={props.onPrev}
              />
              <Label
                variant="caption"
                tone="muted"
                style={{
                  fontVariant: ["tabular-nums"],
                  paddingHorizontal: space[4],
                }}
              >
                {`${props.index() + 1} / ${props.total()}`}
              </Label>
              <Button
                testID="needs-drawer-next"
                icon="right"
                iconOnly
                tone="ghost"
                labelTone="muted"
                hoverTone="ink"
                size={control.sm}
                label={uiText("needsNextItem")}
                tooltip={uiText("needsNextItem")}
                disabled={props.index() >= props.total() - 1}
                onPress={props.onNext}
              />
            </View>
          </If>
          <If when={props.canOpenSource(current())}>
            <Button
              testID="needs-drawer-source"
              icon="external"
              iconOnly={props.phone()}
              tone="ghost"
              labelTone="muted"
              hoverTone="ink"
              size={control.sm}
              label={uiText("needsSource")}
              tooltip={current().origin}
              onPress={() => {
                const target = current();
                props.onClose();
                props.onOpenSource(target);
              }}
            />
          </If>
        </View>
      }
      onClose={props.onClose}
    >
      <DrawerKeymap
        total={props.total}
        onPrev={props.onPrev}
        onNext={props.onNext}
      />
      <Each of={[current()]} key={(entry) => entry.id}>
        {(entry) => (
          <DrawerContent
            item={entry()}
            now={props.now}
            phone={props.phone}
            feedback={() => props.feedbackFor(entry().id)}
            returning={() => props.returningFor(entry().id)}
            onFeedbackChange={(value) => {
              props.onFeedbackChange(entry().id, value);
            }}
            onReturningChange={(open) => {
              props.onReturningChange(entry().id, open);
            }}
            onOpenArtifact={props.onOpenArtifact}
            onClose={props.onClose}
            onResolved={props.onResolved}
          />
        )}
      </Each>
    </Modal>
  );
}

function DrawerContent(props: {
  item: Need;
  now: () => number;
  phone: () => boolean;
  feedback: () => string;
  returning: () => boolean;
  onFeedbackChange: (value: string) => void;
  onReturningChange: (open: boolean) => void;
  onOpenArtifact?: ((input: OpenArtifactInput) => void) | undefined;
  onClose: () => void;
  onResolved: (
    item: Need,
    toastKey: NeedMessageKey,
    meta?: NeedResolvedMeta,
  ) => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const item = props.item;
  const { run, busy, key, disabled } = useNeedRunner(
    () => item,
    props.onResolved,
  );
  const padX = (): 16 | 20 => (props.phone() ? space[16] : space[20]);
  const composing = signal(false);

  const relatedArtifacts = computed<ArtifactSummary[]>(() => {
    if (item.kind !== "review" || !item.taskId) {
      return [];
    }
    if (!host.can("artifacts.list") || !props.onOpenArtifact) {
      return [];
    }
    return host
      .list<ArtifactSummary>("artifacts", "list")
      .filter(
        (artifact) =>
          artifact.archivedAt === null && artifact.taskId === item.taskId,
      )
      .sort(
        (a, b) =>
          Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt,
      );
  });

  function submitReturn(): void {
    if (item.kind !== "review") {
      return;
    }
    const text = props.feedback().trim();
    if (!text || disabled()) {
      return;
    }
    void run("needsReturn", "needsToastReturned", () =>
      host.call("inbox", "review", {
        taskId: item.taskId,
        id: item.id,
        decision: "return",
        feedback: text,
      }),
    );
  }

  effect(() => {
    if (item.kind !== "review" || !props.returning()) {
      composing.set(false);
      return;
    }
    return keymap.bind(
      shortcuts.modEnter,
      () => {
        if (composing()) {
          return;
        }
        submitReturn();
      },
      { when: "always", overFocused: true },
    );
  });

  function DrawerFooter(footerProps: {
    stacked?: boolean;
    children: JSX.Element;
  }): JSX.Element {
    return (
      <View
        testID="needs-drawer-footer"
        style={{
          flexShrink: 0,
          borderTopWidth: border.hair,
          borderColor: c().border,
          backgroundColor: c().canvas,
          paddingHorizontal: padX(),
          paddingVertical: space[12],
          gap: space[8],
          ...(footerProps.stacked === true ? {} : row),
        }}
      >
        {footerProps.children}
      </View>
    );
  }

  const body = (): JSX.Element => {
    switch (item.kind) {
      case "review":
        return (
          <View style={{ gap: space[16] }}>
            <Markdown value={item.summary} />
            <If when={relatedArtifacts().length > 0}>
              <View
                testID="needs-drawer-artifacts"
                style={{
                  gap: space[8],
                  paddingTop: space[12],
                  borderTopWidth: border.hair,
                  borderColor: c().border,
                }}
              >
                <Label variant="caption" tone="muted" weight={weight.medium}>
                  {uiText("needsRelatedArtifacts")}
                </Label>
                <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
                  <Each of={relatedArtifacts()} key={(artifact) => artifact.id}>
                    {(artifact) => (
                      <ArtifactChip
                        artifact={artifact()}
                        onPress={() => {
                          const target = artifact();
                          props.onClose();
                          props.onOpenArtifact?.({
                            artifactId: target.id,
                            title: target.title,
                            kind: target.kind,
                            version: undefined,
                            mode: "preview",
                          });
                        }}
                      />
                    )}
                  </Each>
                </View>
              </View>
            </If>
          </View>
        );
      case "draft":
        return (
          <View style={{ gap: space[12] }}>
            <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
              <Label variant="caption" tone="muted">
                {uiText("needsAssign", { agent: item.executor })}
              </Label>
              <Label variant="caption" tone="faint">
                {"·"}
              </Label>
              <Label variant="caption" tone="muted">
                {uiText(
                  item.backlog
                    ? "needsDraftBacklogMeta"
                    : "needsDraftStartMeta",
                )}
              </Label>
            </View>
            <Markdown value={item.body} />
          </View>
        );
      case "decision": {
        const q = item.question;
        // A request to operate an app is the question card's own, with its code to allow.
        const request =
          q.computerUse !== undefined && computerUseDecisions(q) !== undefined;
        const answered = (): void => {
          props.onResolved(item, "needsToastAnswered");
        };
        if (request) {
          return <Question item={q} inline onDone={answered} />;
        }
        return q.ask &&
          q.conversationId !== null &&
          q.conversationId !== "" &&
          q.replyId !== null &&
          q.replyId !== "" ? (
          <AskCard
            inline
            ask={q.ask}
            conversationId={q.conversationId}
            messageId={q.replyId}
            agentId={q.agentId}
            onDone={answered}
          />
        ) : (
          <QuestionForm item={q} onDone={answered} />
        );
      }
      case "permission":
        return (
          <Selectable>
            <Label variant="body">
              {uiText("needsScope", {
                sender: item.request.senderId,
                agent: item.agent,
              })}
            </Label>
          </Selectable>
        );
      case "report":
        return <Markdown value={item.body} />;
    }
  };

  const footer = (): JSX.Element | null => {
    switch (item.kind) {
      case "decision":
        return null;
      case "review": {
        const review = { taskId: item.taskId, id: item.id };
        return (
          <DrawerFooter stacked>
            <If when={props.returning()}>
              <Field
                autoFocus
                label={uiText("needsFeedback")}
                placeholder={uiText("needsFeedback")}
                value={props.feedback()}
                onChange={props.onFeedbackChange}
                onCompositionChange={(event) => {
                  composing.set(event.composing);
                }}
                onBlur={() => {
                  composing.set(false);
                }}
                onSubmit={submitReturn}
              />
            </If>
            <If
              when={props.returning()}
              else={
                <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
                  <If when={host.can("tasks.update")}>
                    <Button
                      testID="needs-drawer-later"
                      tone="ghost"
                      labelTone="muted"
                      size={control.md}
                      label={uiText("needsLater")}
                      disabled={disabled()}
                      busy={key() === "needsLater"}
                      onPress={() =>
                        void run(
                          "needsLater",
                          "needsToastLater",
                          () =>
                            host.call("tasks", "update", {
                              taskId: item.taskId,
                              status: "later",
                            }),
                          {
                            undo: () =>
                              host.call("tasks", "update", {
                                taskId: item.taskId,
                                status: "in_review",
                              }),
                          },
                        )
                      }
                    />
                  </If>
                  <View style={{ flex: 1 }} />
                  <Button
                    testID="needs-drawer-return-toggle"
                    tone="plain"
                    size={control.md}
                    label={uiText("needsReturn")}
                    disabled={disabled()}
                    onPress={() => {
                      props.onReturningChange(true);
                    }}
                  />
                  <Button
                    testID="needs-drawer-approve"
                    tone="primary"
                    size={control.md}
                    label={uiText("needsApprove")}
                    disabled={disabled()}
                    busy={key() === "needsApprove"}
                    onPress={() =>
                      void run("needsApprove", "needsToastApproved", () =>
                        host.call("inbox", "review", {
                          ...review,
                          decision: "accept",
                        }),
                      )
                    }
                  />
                </View>
              }
            >
              <View style={{ ...row, gap: space[8] }}>
                <Button
                  testID="needs-drawer-return-cancel"
                  tone="ghost"
                  labelTone="muted"
                  exit
                  size={control.md}
                  label={uiText("cancel")}
                  disabled={busy()}
                  onPress={() => {
                    props.onReturningChange(false);
                  }}
                />
                <View style={{ flex: 1 }} />
                <Button
                  testID="needs-drawer-return-submit"
                  tone="primary"
                  size={control.md}
                  shortcut={props.phone() ? undefined : shortcuts.modEnter}
                  label={uiText("needsSendReturn")}
                  disabled={disabled() || !props.feedback().trim()}
                  busy={key() === "needsReturn"}
                  onPress={submitReturn}
                />
              </View>
            </If>
          </DrawerFooter>
        );
      }
      case "draft": {
        const target = {
          conversationId: item.conversationId,
          messageId: item.messageId,
        };
        const confirmKey = item.backlog ? "needsBacklog" : "needsStart";
        return (
          <DrawerFooter>
            <Button
              testID="needs-drawer-decline"
              tone="ghost"
              labelTone="muted"
              size={control.md}
              label={uiText("needsDecline")}
              disabled={disabled()}
              busy={key() === "needsDecline"}
              onPress={() =>
                void run("needsDecline", "needsToastDiscarded", () =>
                  host.call("tasks", "discardDraft", target),
                )
              }
            />
            <View style={{ flex: 1 }} />
            <Button
              testID="needs-drawer-confirm"
              tone="primary"
              size={control.md}
              label={uiText(confirmKey)}
              disabled={disabled()}
              busy={key() === confirmKey}
              onPress={() =>
                void run(confirmKey, "needsToastStarted", () =>
                  host.call("tasks", "confirmDraft", target),
                )
              }
            />
          </DrawerFooter>
        );
      }
      case "permission": {
        const valid = (): boolean =>
          item.at > props.now() && item.at > Date.now();
        return (
          <DrawerFooter>
            <Button
              testID="needs-drawer-deny"
              tone="plain"
              size={control.md}
              label={uiText("needsDeny")}
              disabled={disabled() || !valid()}
              busy={key() === "needsDeny"}
              onPress={() => {
                if (!valid()) {
                  return;
                }
                void run("needsDeny", "needsToastDenied", () =>
                  host.call("channels", "rejectPair", item.request),
                );
              }}
            />
            <View style={{ flex: 1 }} />
            <Button
              testID="needs-drawer-allow"
              tone="primary"
              size={control.md}
              label={uiText("needsAllow")}
              disabled={disabled() || !valid()}
              busy={key() === "needsAllow"}
              onPress={() => {
                if (!valid()) {
                  return;
                }
                void run("needsAllow", "needsToastAllowed", () =>
                  host.call("channels", "confirmPair", item.request),
                );
              }}
            />
          </DrawerFooter>
        );
      }
      case "report":
        return (
          <DrawerFooter>
            <View style={{ flex: 1 }} />
            <Button
              testID="needs-drawer-mark-read"
              tone="primary"
              size={control.md}
              label={uiText("inboxMarkRead")}
              disabled={disabled()}
              busy={key() === "inboxMarkRead"}
              onPress={() =>
                void run(
                  "inboxMarkRead",
                  "needsToastRead",
                  () =>
                    host.call("inbox", "markRead", {
                      ids: [item.id],
                      unread: false,
                    }),
                  {
                    undo: () =>
                      host.call("inbox", "markRead", {
                        ids: [item.id],
                        unread: true,
                      }),
                  },
                )
              }
            />
          </DrawerFooter>
        );
    }
  };

  return (
    <View testID="needs-drawer-body" style={grow}>
      <SmoothScroll style={grow}>
        <View
          style={{
            paddingHorizontal: padX(),
            paddingVertical: space[16],
            gap: space[16],
          }}
        >
          {body()}
        </View>
      </SmoothScroll>
      {footer()}
    </View>
  );
}

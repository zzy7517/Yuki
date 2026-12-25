import { type JSX, signal, View, type ViewStyle } from "nsh";
import { Button, colors, Icon, Label, row, Selectable } from "../../components";
import { canHover } from "../../components/menu";
import { hoverFade, motion } from "../../components/motion";
import {
  border,
  control,
  icon,
  opacity,
  radius,
  shadow,
  space,
  weight,
} from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { createPressable } from "../../ui/behaviors";
import type { Need } from "./needs-you-model";
import {
  describeNeed,
  formatNeedTime,
  needKindIcon,
  needKindLabel,
} from "./needs-you-preview";
import { questionSubmission } from "./question-card";

export type NeedMessageKey = Parameters<typeof uiText>[0];

/** Shared guarded RPC runner for both the spotlight hero card and the 640px drawer. */
export function useNeedRunner(
  item: () => Need,
  onResolved: (resolved: Need, toastKey: NeedMessageKey) => void,
) {
  const host = useHost();
  const { submit, busy, key } = questionSubmission(() => item().id);
  const disabled = (): boolean => busy() || host.state().status !== "open";

  async function run(
    actionKey: NeedMessageKey,
    toastKey: NeedMessageKey,
    work: () => Promise<unknown>,
  ): Promise<void> {
    if (disabled()) return;
    const snapshot = item();
    const ok = await submit(actionKey, async () => {
      await work();
      return true;
    });
    if (ok) onResolved(snapshot, toastKey);
  }

  return { run, busy, key, disabled };
}

function decisionMeta(item: Extract<Need, { kind: "decision" }>): string {
  const askQuestions = item.question.ask?.questions;
  if (askQuestions && askQuestions.length > 1) {
    return uiText("needsQuestionsCount", { count: askQuestions.length });
  }
  const optionCount =
    askQuestions?.[0]?.options?.length ?? item.question.options.length;
  if (optionCount > 0) {
    return uiText("needsOptionsCount", { count: optionCount });
  }
  return "";
}

/**
 * Spotlight Hero Card rendered at the top of the Needs You rail.
 * Shows only the active action item with clean 3-line stripped preview,
 * relative time, `index / total` counter, and at most one `tone="primary"` CTA.
 */
export function NeedHeroCard(props: {
  item: Need;
  index: number;
  total: number;
  now: number;
  onOpenDrawer: () => void;
  onResolved: (item: Need, toastKey: NeedMessageKey) => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  // Keyed mount owns submission state for this exact item identity.
  const item = props.item;
  const info = () => describeNeed(props.item);
  const { run, key, disabled } = useNeedRunner(
    () => props.item,
    props.onResolved,
  );

  const time = () => formatNeedTime(props.item, props.now);
  const metaText = () =>
    `${props.index + 1} / ${props.total} · ${time().short}`;
  const footerStyle = (): ViewStyle => ({
    ...row,
    flexWrap: "wrap",
    gap: space[8],
    borderTopWidth: border.hair,
    borderColor: c().border,
    paddingTop: space[8],
  });

  const renderBody = (): JSX.Element | null => {
    switch (item.kind) {
      case "permission":
        return (
          <View testID="needs-hero-title">
            <Selectable>
              <Label variant="small">{info().title}</Label>
            </Selectable>
          </View>
        );
      case "review":
        return (
          <View style={{ gap: space[4] }}>
            <View testID="needs-hero-title">
              <Label variant="small" weight={weight.strong} lines={2}>
                {info().title}
              </Label>
            </View>
            <If when={info().preview}>
              <View testID="needs-hero-preview">
                <Label variant="small" tone="mutedInk" lines={3}>
                  {info().preview}
                </Label>
              </View>
            </If>
          </View>
        );
      case "draft":
        return (
          <View style={{ gap: space[4] }}>
            <View testID="needs-hero-title">
              <Label variant="small" weight={weight.strong} lines={2}>
                {info().title}
              </Label>
            </View>
            <Label variant="caption" tone="muted" lines={1}>
              {uiText("needsAssign", { agent: item.executor })}
            </Label>
            <If when={info().preview}>
              <View testID="needs-hero-preview">
                <Label variant="small" tone="mutedInk" lines={3}>
                  {info().preview}
                </Label>
              </View>
            </If>
          </View>
        );
      case "decision": {
        const meta = () => decisionMeta(item);
        return (
          <View style={{ gap: space[4] }}>
            <View testID="needs-hero-title">
              <Label variant="small" weight={weight.strong} lines={2}>
                {info().title}
              </Label>
            </View>
            <If when={info().preview}>
              <View testID="needs-hero-preview">
                <Label variant="small" tone="mutedInk" lines={3}>
                  {info().preview}
                </Label>
              </View>
            </If>
            <If when={meta()}>
              <Label variant="caption" tone="muted" lines={1}>
                {meta()}
              </Label>
            </If>
          </View>
        );
      }
      case "report":
        return null;
    }
  };

  const renderFooter = (): JSX.Element | null => {
    switch (item.kind) {
      case "review": {
        const review = { taskId: item.taskId, id: item.id };
        return (
          <View style={footerStyle()}>
            <Button
              testID="needs-hero-open"
              tone="ghost"
              labelTone="muted"
              hoverTone="ink"
              size={control.sm}
              labelVariant="caption"
              label={uiText(info().isLong ? "needsMore" : "needsDetails")}
              onPress={props.onOpenDrawer}
            />
            <View style={{ flex: 1 }} />
            <If when={host.can("tasks.update")}>
              <Button
                testID="needs-hero-later"
                tone="plain"
                size={control.sm}
                label={uiText("needsLaterShort")}
                accessibilityLabel={uiText("needsLater")}
                disabled={disabled()}
                busy={key() === "needsLater"}
                onPress={() =>
                  void run("needsLater", "needsToastLater", () =>
                    host.call("tasks", "update", {
                      taskId: item.taskId,
                      status: "later",
                    }),
                  )
                }
              />
            </If>
            <Button
              testID="needs-hero-approve"
              tone="primary"
              size={control.sm}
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
        );
      }
      case "draft": {
        const target = {
          conversationId: item.conversationId,
          messageId: item.messageId,
        };
        const confirmKey = item.backlog ? "needsBacklog" : "needsStart";
        return (
          <View style={footerStyle()}>
            <Button
              testID="needs-hero-open"
              tone="ghost"
              labelTone="muted"
              hoverTone="ink"
              size={control.sm}
              labelVariant="caption"
              label={uiText(info().isLong ? "needsMore" : "needsDetails")}
              onPress={props.onOpenDrawer}
            />
            <View style={{ flex: 1 }} />
            <Button
              testID="needs-hero-decline"
              tone="plain"
              size={control.sm}
              label={uiText("needsDeclineShort")}
              accessibilityLabel={uiText("needsDecline")}
              disabled={disabled()}
              busy={key() === "needsDecline"}
              onPress={() =>
                void run("needsDecline", "needsToastDiscarded", () =>
                  host.call("tasks", "discardDraft", target),
                )
              }
            />
            <Button
              testID="needs-hero-confirm"
              tone="primary"
              size={control.sm}
              label={uiText(confirmKey)}
              disabled={disabled()}
              busy={key() === confirmKey}
              onPress={() =>
                void run(confirmKey, "needsToastStarted", () =>
                  host.call("tasks", "confirmDraft", target),
                )
              }
            />
          </View>
        );
      }
      case "decision":
        return (
          <View style={{ ...footerStyle(), justifyContent: "flex-end" }}>
            <Button
              testID="needs-hero-answer"
              tone="primary"
              size={control.sm}
              label={uiText("needsReviewAndAnswer")}
              onPress={props.onOpenDrawer}
            />
          </View>
        );
      case "permission": {
        const valid = (): boolean =>
          item.at > props.now && item.at > Date.now();
        return (
          <View style={footerStyle()}>
            <Button
              testID="needs-hero-open"
              tone="ghost"
              labelTone="muted"
              hoverTone="ink"
              size={control.sm}
              labelVariant="caption"
              label={uiText("needsDetails")}
              onPress={props.onOpenDrawer}
            />
            <View style={{ flex: 1 }} />
            <Button
              testID="needs-hero-deny"
              tone="plain"
              size={control.sm}
              label={uiText("needsDenyShort")}
              accessibilityLabel={uiText("needsDeny")}
              disabled={disabled() || !valid()}
              busy={key() === "needsDeny"}
              onPress={() => {
                if (!valid()) return;
                void run("needsDeny", "needsToastDenied", () =>
                  host.call("channels", "rejectPair", item.request),
                );
              }}
            />
            <Button
              testID="needs-hero-allow"
              tone="primary"
              size={control.sm}
              label={uiText("needsAllow")}
              disabled={disabled() || !valid()}
              busy={key() === "needsAllow"}
              onPress={() => {
                if (!valid()) return;
                void run("needsAllow", "needsToastAllowed", () =>
                  host.call("channels", "confirmPair", item.request),
                );
              }}
            />
          </View>
        );
      }
      case "report":
        return null;
    }
  };

  return (
    <View
      testID="needs-hero-card"
      style={{
        backgroundColor: c().canvas,
        borderWidth: border.hair,
        borderColor: c().strong,
        borderRadius: radius.lg,
        boxShadow: shadow().card,
        padding: space[12],
        gap: space[8],
      }}
    >
      <View style={{ ...row, gap: space[8], minWidth: 0 }}>
        <View style={{ ...row, gap: space[4], flex: 1, minWidth: 0 }}>
          <Icon
            name={needKindIcon[item.kind]}
            size={icon.sm}
            tone="warningInk"
          />
          <Label
            variant="caption"
            weight={weight.medium}
            tone="warningInk"
            style={{ flexShrink: 0 }}
          >
            {uiText(needKindLabel[item.kind])}
          </Label>
          <If when={info().eyebrowOrigin}>
            <Label variant="caption" tone="faint" style={{ flexShrink: 0 }}>
              {"·"}
            </Label>
            <Label
              variant="caption"
              tone="muted"
              lines={1}
              style={{ flex: 1, minWidth: 0 }}
            >
              {info().eyebrowOrigin}
            </Label>
          </If>
        </View>
        <View testID="needs-hero-meta" style={{ flexShrink: 0 }}>
          <Label
            variant="caption"
            tone="faint"
            lines={1}
            style={{ fontVariant: ["tabular-nums"] }}
          >
            {metaText()}
          </Label>
        </View>
      </View>
      {renderBody()}
      {renderFooter()}
    </View>
  );
}

/**
 * Compact 2-line FYI report row inside the collapsible Reports fold.
 * Clicking opens the 640px Markdown reader; desktop hover reveals a quiet
 * in-place "Read" micro-action over the right timestamp.
 */
export function NeedReportRow(props: {
  item: Need;
  first: boolean;
  now: number;
  phone: boolean;
  onOpenDrawer: () => void;
  onResolved: (item: Need, toastKey: NeedMessageKey) => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const info = () => describeNeed(props.item);
  const hovered = signal(false);
  const actionHovered = signal(false);
  const { run, busy, disabled } = useNeedRunner(
    () => props.item,
    props.onResolved,
  );
  const showQuickRead = (): boolean =>
    canHover && !props.phone && hovered() && !disabled();
  const time = () => formatNeedTime(props.item, props.now);
  const a11yLabel = () =>
    [uiText("needsReport"), info().title, time().full]
      .filter(Boolean)
      .join(" · ");

  const press = createPressable({
    label: a11yLabel,
    focusRingKind: "inset",
    onPress: props.onOpenDrawer,
  });

  function markRead(): void {
    const id = props.item.id;
    void run("inboxMarkRead", "needsToastRead", () =>
      host.call("inbox", "markRead", { ids: [id], unread: false }),
    );
  }

  return (
    <View
      onMouseEnter={() => hovered.set(canHover)}
      onMouseLeave={() => {
        hovered.set(false);
        actionHovered.set(false);
      }}
      style={{
        position: "relative",
        borderTopWidth: props.first ? 0 : border.hair,
        borderColor: c().border,
        backgroundColor:
          canHover && hovered() ? c().selectedSoft : "transparent",
        ...hoverFade(),
      }}
    >
      <View
        testID={`needs-report-row-${props.item.id}`}
        role="button"
        accessibilityLabel={a11yLabel()}
        accessibilityState={press.accessibilityState()}
        onPress={press.press}
        focusVisibleStyle={press.focusVisibleStyle()}
        style={{
          paddingHorizontal: space[8],
          paddingVertical: space[8],
          gap: space[2],
          cursor: "pointer",
        }}
      >
        <View style={{ ...row, gap: space[8], minWidth: 0 }}>
          <Icon name="lines" size={icon.sm} tone="muted" />
          <View
            style={{
              flex: 1,
              minWidth: 0,
              ...(showQuickRead() ? { paddingRight: space[40] } : {}),
            }}
          >
            <Label variant="small" weight={weight.medium} lines={1}>
              {info().title}
            </Label>
          </View>
          <View
            style={{
              flexShrink: 0,
              opacity: showQuickRead() ? 0 : 1,
              transitionProperty: "opacity",
              transitionDuration: motion.hover,
            }}
          >
            <Label
              variant="caption"
              tone="faint"
              lines={1}
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {time().short}
            </Label>
          </View>
        </View>
        <If when={info().preview}>
          <Label
            variant="caption"
            tone="muted"
            lines={1}
            style={{ paddingLeft: space[20] }}
          >
            {info().preview}
          </Label>
        </If>
      </View>
      <If when={showQuickRead()}>
        <View
          testID={`needs-report-read-${props.item.id}`}
          role="button"
          focusable={false}
          accessibilityLabel={uiText("inboxMarkRead")}
          accessibilityState={{ busy: busy() }}
          onMouseEnter={() => actionHovered.set(true)}
          onMouseLeave={() => actionHovered.set(false)}
          onPress={markRead}
          style={{
            position: "absolute",
            top: space[4],
            right: space[8],
            ...row,
            justifyContent: "center",
            height: control.sm,
            paddingHorizontal: space[8],
            borderRadius: radius.sm,
            borderWidth: border.hair,
            borderColor: actionHovered() ? c().strong : c().border,
            backgroundColor: actionHovered() ? c().selected : c().surface,
            cursor: busy() ? "default" : "pointer",
            opacity: busy() ? opacity.disabled : 1,
            ...hoverFade(),
          }}
        >
          <Label
            variant="caption"
            weight={weight.medium}
            tone={actionHovered() ? "ink" : "mutedInk"}
            lines={1}
          >
            {uiText("needsMarkReadShort")}
          </Label>
        </View>
      </If>
    </View>
  );
}

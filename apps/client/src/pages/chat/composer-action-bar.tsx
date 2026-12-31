import {
  ActionItem,
  ActionMenu,
  Button,
  colors,
  grow,
  Icon,
  Label,
  row,
  StatusDot,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../ui";
import { computed, type JSX, View } from "nsh";

import { glassMainAction } from "../../ui/glass";
import { MenuRow } from "../../ui/menu-frame";

import { uiText } from "../../i18n";

const sendModeWidth = 280;
const overflowMenuWidth = 224;
const defaultPhoneWidth = 368;
const defaultDesktopWidth = 640;
const agentPickerMinPhone = 124;
const agentPickerMinDesktop = 148;
const sendModeMinWidth = 88;
const barPaddingBudget = 24;
export const ultraNarrowThreshold = 340;

export interface ComposerBarLayoutInput {
  /** Measured width of the composer card (`onLayout`); falls back to viewport default when unknown. */
  width?: number | undefined;
  phone: boolean;
  hasAttach: boolean;
  hasMention: boolean;
  hasAgentPicker: boolean;
  hasSendMode: boolean;
  hasDictation: boolean;
  hasInlineStop: boolean;
  hasContextEntry?: boolean;
}

export interface ComposerBarLayout {
  /** `@` mention sits inline on the bar; false folds it into the `+` overflow menu. */
  inlineMention: boolean;
  /** Dictation toggle sits inline on the bar; false folds it into the `+` overflow menu. */
  inlineDictation: boolean;
  /** Steer / Queue switcher sits inline on the bar; false folds it into the `+` overflow menu. */
  inlineSendMode: boolean;
  /** Ultra-narrow width folds secondary context/usage entry into the `+` overflow menu. */
  foldContextInMenu: boolean;
  /** `+` opens an overflow `ActionMenu` instead of acting as a direct file-attach button. */
  useOverflowMenu: boolean;
  /** Whether the leading `+` button is rendered at all. */
  showPlus: boolean;
}

/**
 * Deterministic priority-overflow layout for the single-row composer action bar.
 *
 * Tier 0 (always pinned, never wraps): `+`, model/agent picker, primary CTA (and inline Stop).
 * Tier 1 (contextual): Steer/Queue send mode while a recipient is replying.
 * Tier 2 (secondary tools): `@` mention, voice dictation, ultra-narrow context entry — smoothly
 * fold into the `+` overflow menu as width tightens.
 */
export function resolveComposerBarLayout(
  input: ComposerBarLayoutInput,
): ComposerBarLayout {
  const effectiveWidth =
    input.width ?? (input.phone ? defaultPhoneWidth : defaultDesktopWidth);
  const foldContextInMenu =
    Boolean(input.hasContextEntry) && effectiveWidth < ultraNarrowThreshold;
  const buttonStep = (input.phone ? control.lg : control.md) + space[4];
  const ctaStep = control.lg + space[4];
  const hasAnyLeftAction =
    input.hasAttach ||
    input.hasMention ||
    input.hasDictation ||
    input.hasSendMode ||
    foldContextInMenu;

  let remaining =
    effectiveWidth -
    barPaddingBudget -
    ctaStep -
    (input.hasInlineStop ? ctaStep : 0) -
    (hasAnyLeftAction ? buttonStep : 0) -
    (input.hasAgentPicker
      ? input.phone
        ? agentPickerMinPhone
        : agentPickerMinDesktop
      : 0);

  let overflowedHigherTier = false;

  let inlineSendMode = false;
  if (input.hasSendMode) {
    if (remaining >= sendModeMinWidth) {
      inlineSendMode = true;
      remaining -= sendModeMinWidth;
    } else {
      overflowedHigherTier = true;
    }
  }

  let inlineMention = false;
  if (input.hasMention) {
    if (!overflowedHigherTier && remaining >= buttonStep) {
      inlineMention = true;
      remaining -= buttonStep;
    } else {
      overflowedHigherTier = true;
    }
  }

  let inlineDictation = false;
  if (input.hasDictation && !overflowedHigherTier && remaining >= buttonStep) {
    inlineDictation = true;
    remaining -= buttonStep;
  }

  const overflowCount =
    (input.hasSendMode && !inlineSendMode ? 1 : 0) +
    (input.hasMention && !inlineMention ? 1 : 0) +
    (input.hasDictation && !inlineDictation ? 1 : 0) +
    (foldContextInMenu ? 1 : 0);

  const useOverflowMenu = overflowCount > 0;
  const showPlus = input.hasAttach || useOverflowMenu;

  return {
    inlineMention,
    inlineDictation,
    inlineSendMode,
    foldContextInMenu,
    useOverflowMenu,
    showPlus,
  };
}

export interface SendModeConfig {
  value: "steer" | "queue";
  name: string;
  onChange: (next: "steer" | "queue") => void;
}

export interface ComposerActionBarProps {
  phone: boolean;
  height: number;
  width?: number | undefined;
  blocked: boolean;
  composing: boolean;
  writing: boolean;
  blank: boolean;
  canMention: boolean;
  canAttach: boolean;
  hasAgentPicker?: boolean;
  canDictation?: boolean;
  dictationOpen?: boolean;
  onToggleDictation?: () => void;
  sendMode?: SendModeConfig | undefined;
  contextEntry?:
    | {
        label: string;
        detail?: string;
        onSelect: () => void;
      }
    | undefined;
  onMention: () => void;
  onAttach: () => void;
  disabled: boolean;
  editingQueued?: boolean;
  onSend: () => void;
  onStop?: () => void;
  stopLabel?: string | undefined;
  stopTooltip?: string | undefined;
  children?: JSX.Element;
}

/**
 * Single-row adaptive composer action bar.
 * Keeps `+`, model/agent picker, and the single primary CTA clear across desktop,
 * narrow split panes, and phones while folding secondary controls into `+`.
 */
export function ComposerActionBar(props: ComposerActionBarProps): JSX.Element {
  const controlSize = (): 32 | 28 => (props.phone ? control.lg : control.md);
  // Running with nothing drafted: the primary button stops the reply directly.
  // Running with a draft: Send stays primary (steer/queue) and a secondary Stop sits beside it.
  // Reserve the inline-stop width budget whenever `writing && onStop` (not gated on `!blank`)
  // so typing the first character never shifts the bar or unmounts an open `+` overflow menu.
  const primaryStop = (): boolean =>
    props.editingQueued !== true &&
    props.writing &&
    props.blank &&
    Boolean(props.onStop);
  const inlineStop = (): boolean =>
    props.editingQueued !== true &&
    props.writing &&
    !props.blank &&
    Boolean(props.onStop);
  const layout = computed(() =>
    resolveComposerBarLayout({
      width: props.width,
      phone: props.phone,
      hasAttach: props.canAttach,
      hasMention: props.canMention,
      hasAgentPicker: Boolean(props.hasAgentPicker),
      hasSendMode: Boolean(props.sendMode),
      hasDictation: Boolean(props.canDictation && props.onToggleDictation),
      hasInlineStop: Boolean(props.writing && props.onStop),
      hasContextEntry: Boolean(props.contextEntry),
    }),
  );
  const primarySendLabel = (): string =>
    props.sendMode
      ? props.sendMode.value === "queue"
        ? uiText("sendModeQueue")
        : uiText("sendModeSteer")
      : uiText("send");

  return (
    <View
      testID="composer-actions"
      style={{
        ...row,
        height: props.height,
        paddingLeft: space[8],
        paddingRight: space[8],
        paddingBottom: space[4],
        gap: space[4],
      }}
    >
      <View
        style={{
          ...row,
          gap: space[4],
          minWidth: 0,
          flexShrink: 1,
        }}
      >
        <If when={layout().showPlus}>
          <If
            when={layout().useOverflowMenu}
            else={
              <Button
                label={uiText("attachFiles")}
                tooltip={uiText("attachFiles")}
                tone="ghost"
                labelTone="muted"
                hoverTone="ink"
                size={controlSize()}
                icon="plus"
                iconSize={icon.md}
                iconOnly
                disabled={props.blocked || props.composing}
                onPress={props.onAttach}
              />
            }
          >
            <ActionMenu
              label={uiText("composerMoreActions")}
              sheetTitle={uiText("composerMoreActions")}
              align="start"
              icon="plus"
              iconSize={icon.md}
              valueTone="muted"
              popupWidth={overflowMenuWidth}
              disabled={props.blocked || props.composing}
              triggerStyle={{
                minWidth: controlSize(),
                width: controlSize(),
                height: controlSize(),
                paddingHorizontal: 0,
              }}
            >
              <If when={props.canAttach}>
                <ActionItem
                  label={uiText("attachFiles")}
                  onSelect={props.onAttach}
                />
              </If>
              <If when={props.canMention && !layout().inlineMention}>
                <ActionItem
                  label={uiText("composerMention")}
                  detail="@"
                  onSelect={props.onMention}
                />
              </If>
              <If
                when={
                  props.canDictation &&
                  props.onToggleDictation &&
                  !layout().inlineDictation
                }
              >
                <ActionItem
                  label={uiText("composerDictationToggle")}
                  checked={Boolean(props.dictationOpen)}
                  onSelect={() => props.onToggleDictation?.()}
                />
              </If>
              <If when={!layout().inlineSendMode ? props.sendMode : undefined}>
                {(mode) => (
                  <>
                    <ActionItem
                      label={uiText("sendModeSteer")}
                      detail={uiText("steerModeImmediate")}
                      checked={mode().value === "steer"}
                      onSelect={() => {
                        mode().onChange("steer");
                      }}
                    />
                    <ActionItem
                      label={uiText("sendModeQueue")}
                      detail={uiText("queueModeNextTurn")}
                      checked={mode().value === "queue"}
                      onSelect={() => {
                        mode().onChange("queue");
                      }}
                    />
                  </>
                )}
              </If>
              <If
                when={
                  layout().foldContextInMenu ? props.contextEntry : undefined
                }
              >
                {(entry) => (
                  <ActionItem
                    label={entry().label}
                    detail={entry().detail}
                    onSelect={entry().onSelect}
                  />
                )}
              </If>
            </ActionMenu>
          </If>
        </If>
        <If when={props.canMention && layout().inlineMention}>
          <Button
            label="@"
            accessibilityLabel={uiText("composerMention")}
            tooltip={uiText("composerMention")}
            tone="ghost"
            labelTone="muted"
            hoverTone="ink"
            size={controlSize()}
            disabled={props.blocked || props.composing}
            onPress={props.onMention}
          />
        </If>
        <If
          when={
            props.canDictation &&
            props.onToggleDictation &&
            layout().inlineDictation
          }
        >
          <Button
            label={uiText("composerDictation")}
            accessibilityLabel={uiText("composerDictationToggle")}
            tooltip={uiText("composerDictationToggle")}
            tone="ghost"
            labelTone={props.dictationOpen === true ? "ink" : "muted"}
            hoverTone="ink"
            selected={Boolean(props.dictationOpen)}
            size={controlSize()}
            labelVariant="caption"
            disabled={props.blocked || props.composing}
            onPress={() => props.onToggleDictation?.()}
          />
        </If>
        {props.children}
        <If when={layout().inlineSendMode ? props.sendMode : undefined}>
          {(mode) => (
            <SendModeMenu
              phone={props.phone}
              value={mode().value}
              name={mode().name}
              onChange={mode().onChange}
            />
          )}
        </If>
      </View>
      <View style={{ flex: 1, minWidth: space[4] }} />
      <View
        style={{
          ...row,
          gap: space[4],
          minWidth: 0,
          flexShrink: 0,
        }}
      >
        <If when={inlineStop()}>
          <Button
            label={props.stopLabel ?? uiText("composerStopReply")}
            tooltip={props.stopTooltip ?? uiText("composerStopReplyShortcut")}
            icon="stop"
            iconOnly
            tone="plain"
            labelTone="mutedInk"
            hoverTone="ink"
            size={control.lg}
            iconSize={icon.sm}
            style={{ borderRadius: radius.pill }}
            disabled={props.blocked || props.composing}
            onPress={() => props.onStop?.()}
          />
        </If>
        <If
          when={primaryStop()}
          else={
            <Button
              label={
                props.editingQueued === true ? uiText("save") : uiText("send")
              }
              tooltip={
                props.editingQueued === true
                  ? uiText("save")
                  : props.sendMode
                    ? `${primarySendLabel()} · ${
                        props.sendMode.value === "queue"
                          ? uiText("queueModeNextTurn")
                          : uiText("steerModeImmediate")
                      }`
                    : uiText("send")
              }
              icon={props.editingQueued === true ? "check" : "arrowUp"}
              iconOnly
              size={control.lg}
              iconSize={icon.md}
              labelWeight={weight.regular}
              style={{
                borderRadius: radius.pill,
                ...glassMainAction(props.disabled || props.composing),
              }}
              tone="primary"
              disabled={props.disabled || props.composing}
              onPress={props.onSend}
            />
          }
        >
          <Button
            label={props.stopLabel ?? uiText("composerStopReply")}
            tooltip={props.stopTooltip ?? uiText("composerStopReplyShortcut")}
            icon="stop"
            iconOnly
            size={control.lg}
            iconSize={icon.sm}
            style={{
              borderRadius: radius.pill,
              ...glassMainAction(props.blocked || props.composing),
            }}
            tone="primary"
            disabled={props.blocked || props.composing}
            onPress={() => props.onStop?.()}
          />
        </If>
      </View>
    </View>
  );
}

/** Steer into the reply that is running, or hold the message for the turn after it. */
export function SendModeMenu(props: {
  phone?: boolean;
  value: "steer" | "queue";
  name: string;
  onChange: (next: "steer" | "queue") => void;
}): JSX.Element {
  const c = colors();
  const label = (): string =>
    uiText(props.value === "queue" ? "sendModeQueue" : "sendModeSteer");
  return (
    <ActionMenu
      label={uiText("sendModeLabel")}
      align="start"
      value={label}
      leading={
        props.value === "queue" ? (
          <Icon name="routines" size={icon.sm} tone="muted" />
        ) : (
          <StatusDot color={c().blue} running />
        )
      }
      valueTone={props.value === "queue" ? "muted" : "ink"}
      truncateValue
      sheetTitle={uiText("sendModeLabel")}
      popupWidth={sendModeWidth}
      triggerStyle={{
        height: props.phone === true ? control.lg : control.md,
        borderWidth: 0,
        paddingHorizontal: space[8],
        gap: space[4],
      }}
    >
      <View
        style={{
          ...row,
          gap: space[8],
          paddingHorizontal: space[12],
          paddingVertical: space[8],
        }}
      >
        <StatusDot color={c().green} running />
        <Label variant="caption" tone="muted" lines={1} style={grow}>
          {uiText("sendModeRunning", { name: props.name })}
        </Label>
      </View>
      <ModeOption
        label={uiText("sendModeSteer")}
        tag={uiText("steerModeImmediate")}
        hint={uiText("sendModeSteerHint")}
        checked={props.value === "steer"}
        onSelect={() => {
          props.onChange("steer");
        }}
      />
      <ModeOption
        label={uiText("sendModeQueue")}
        tag={uiText("queueModeNextTurn")}
        hint={uiText("sendModeQueueHint")}
        checked={props.value === "queue"}
        onSelect={() => {
          props.onChange("queue");
        }}
      />
    </ActionMenu>
  );
}

function ModeOption(props: {
  label: string;
  tag: string;
  hint: string;
  checked: boolean;
  onSelect: () => void;
}): JSX.Element {
  return (
    <MenuRow
      label={props.label}
      role="menuitemradio"
      checked={props.checked}
      style={{
        ...row,
        alignItems: "flex-start",
        gap: space[8],
        paddingHorizontal: space[12],
        paddingVertical: space[8],
      }}
      onSelect={props.onSelect}
    >
      <View style={{ flex: 1, gap: space[2] }}>
        <View style={{ ...row, gap: space[4] }}>
          <Label variant="small" weight={weight.medium}>
            {props.label}
          </Label>
          <Label variant="caption" tone="muted">
            {props.tag}
          </Label>
        </View>
        <Label variant="caption" tone="muted">
          {props.hint}
        </Label>
      </View>
      <If when={props.checked}>
        <Icon name="check" size={icon.sm} />
      </If>
    </MenuRow>
  );
}

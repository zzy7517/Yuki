import { MAX_ATTACHMENTS } from "@eta/client-contracts";
import { type JSX, View } from "nsh";
import { Button, colors, Label, row } from "../../components";
import { mix } from "../../components/palettes";
import { control, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";

/** Individual files keep their retry and remove controls in the editor. */
export function AttachmentSummary(props: {
  state: { files: number; uploading: number; failed: number };
}): JSX.Element {
  return (
    <If when={props.state.files > 0}>
      <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
        <Label variant="caption" tone="muted">
          {uiText("composerFiles", {
            count: props.state.files,
            limit: MAX_ATTACHMENTS,
          })}
        </Label>
        <If when={props.state.uploading > 0}>
          <Label variant="caption" tone="mutedInk">
            {uiText("composerUploading", { count: props.state.uploading })}
          </Label>
        </If>
        <If when={props.state.failed > 0}>
          <View role="alert" style={{ flexShrink: 1 }}>
            <Label variant="caption" tone="red">
              {uiText("composerFailed", { count: props.state.failed })}
            </Label>
          </View>
        </If>
      </View>
    </If>
  );
}

/** The editor owns the selection, draft and suggestion list. Both keyboard and pointer use its send path. */
export function PromptComposerActions(props: {
  phone: boolean;
  height: number;
  separate: boolean;
  blocked: boolean;
  /** Still allow @ and editing while the project or addressee prevents sending. */
  routingBlocked: boolean;
  composing: boolean;
  canMention: boolean;
  canAttach: boolean;
  onMention: () => void;
  onAttach: () => void;
  uploading: number;
  failed: number;
  disabled: boolean;
  onSend: () => void;
  children?: JSX.Element;
  beforeSend?: JSX.Element;
}): JSX.Element {
  const c = colors();
  const size = (): 24 | 32 => (props.phone ? control.lg : control.sm);
  return (
    <View
      style={{
        ...row,
        height: props.height,
        backgroundColor: props.separate
          ? mix(c().input, c().canvas, 0.35)
          : undefined,
        paddingLeft: props.phone ? 0 : space[8],
        paddingRight: props.phone ? space[4] : space[8],
        paddingBottom: props.phone || props.separate ? 0 : space[4],
        gap: space[4],
      }}
    >
      <If when={props.canAttach}>
        <Button
          label={uiText("attachFiles")}
          tooltip={uiText("attachFiles")}
          tone="ghost"
          labelTone="muted"
          hoverTone="ink"
          size={size()}
          icon={props.separate ? "clip" : "plus"}
          iconOnly
          disabled={props.blocked || props.composing}
          onPress={props.onAttach}
        />
      </If>
      <If when={props.canMention}>
        <Button
          label="@"
          accessibilityLabel={uiText("composerMention")}
          tooltip={uiText("composerMention")}
          tone="ghost"
          labelTone="muted"
          hoverTone="ink"
          size={size()}
          disabled={props.blocked || props.composing}
          onPress={props.onMention}
        />
      </If>
      {props.children}
      <View style={{ flex: props.phone && !props.beforeSend ? 0 : 1 }} />
      {props.beforeSend}
      <Button
        label={uiText("send")}
        icon={props.phone ? "arrowUp" : props.separate ? "send" : undefined}
        iconOnly={props.phone || props.separate}
        tooltip={props.separate ? uiText("send") : undefined}
        end={props.phone || props.separate ? undefined : "return"}
        size={props.phone ? control.lg : control.sm}
        iconSize={props.phone || props.separate ? icon.md : undefined}
        labelWeight={weight.regular}
        style={
          props.phone || props.separate
            ? undefined
            : { paddingHorizontal: space[12], gap: space[8] }
        }
        tone={props.separate ? "plain" : "primary"}
        dimDisabled={
          props.separate ||
          props.routingBlocked ||
          props.uploading > 0 ||
          props.failed > 0 ||
          !!props.blocked
        }
        disabled={props.disabled || props.composing}
        onPress={props.onSend}
      />
    </View>
  );
}

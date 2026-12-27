import {
  Button,
  colors,
  dotSize,
  control,
  icon,
  radius,
  space,
} from "../../ui";
import { SessionMenu } from "./native-actions";
import { type JSX, View } from "nsh";
import { panelAttention } from "./conversation-panel";
import { uiText } from "../../i18n";
import type { ConversationViewProps } from "./conversation-controller";
import { ConversationMemberControls } from "./conversation-member-controls";

function PanelToggle(view: ConversationViewProps): JSX.Element {
  const c = colors();
  const {
    session: { props, host, phone, directAgent, isMain, project },
    navigation: {
      drawer,
      hasPanel,
      collapsedChatArtifactCount,
      panelToggleLabel,
      panelOpen,
      togglePanel,
    },
  } = view.chat;
  function drawerLabel(accessibility = false): string {
    if (phone()) {
      return uiText("conversationInfo");
    }
    const count = collapsedChatArtifactCount();
    if (count === 0) {
      return uiText("panel");
    }
    return accessibility
      ? panelToggleLabel()
      : uiText("panelWithArtifacts", { count });
  }
  return (
    <If when={hasPanel()}>
      <View testID="panel-header-toggle">
        <If
          when={props.layout === "desktop"}
          else={
            <Button
              label={drawerLabel()}
              accessibilityLabel={drawerLabel(true)}
              tooltip={
                !phone() && collapsedChatArtifactCount() > 0
                  ? panelToggleLabel()
                  : undefined
              }
              icon={phone() ? "info" : "sidebar"}
              iconOnly={phone()}
              tone={phone() ? "ghost" : "plain"}
              size={phone() ? control.touch : undefined}
              iconSize={phone() ? icon.md : undefined}
              labelVariant="caption"
              style={{ gap: space[4] }}
              onPress={() => {
                drawer.set(true);
              }}
            />
          }
        >
          <Button
            label={
              !panelOpen() && collapsedChatArtifactCount() > 0
                ? String(collapsedChatArtifactCount())
                : uiText(panelOpen() ? "hidePanel" : "showPanel")
            }
            accessibilityLabel={panelToggleLabel()}
            tooltip={panelToggleLabel()}
            expanded={panelOpen()}
            icon="sidebar"
            iconOnly={panelOpen() || collapsedChatArtifactCount() === 0}
            tone="ghost"
            labelTone={
              !panelOpen() && collapsedChatArtifactCount() > 0
                ? "mutedInk"
                : "muted"
            }
            hoverTone="ink"
            labelVariant="caption"
            size={control.md}
            iconSize={icon.md}
            onPress={() => {
              togglePanel();
            }}
          />
        </If>
        <If
          when={
            props.layout === "tablet" &&
            panelAttention(
              host,
              props.id,
              (directAgent() ?? "") !== "" && isMain()
                ? project()?.id
                : undefined,
            )
          }
        >
          <View
            testID="panel-attention"
            style={{
              position: "absolute",
              top: -3,
              right: -3,
              width: dotSize,
              height: dotSize,
              borderRadius: radius.pill,
              backgroundColor: c().blue,
            }}
          />
        </If>
      </View>
    </If>
  );
}

export function ConversationTools(view: ConversationViewProps): JSX.Element {
  const {
    session: {
      props,
      host,
      phone,
      group,
      globalHome,
      state: { members, archived },
    },
    navigation: { canBrowse, panel, drawer, browsing, workspace, showFiles },
    actions: { canResetContext, clearingContext, resetContextNow },
  } = view.chat;
  return (
    <>
      <ConversationMemberControls chat={view.chat} />
      <If when={!phone()}>
        <View style={{ flex: 1 }} />
      </If>
      <If when={canBrowse() && props.layout !== "desktop"}>
        <Button
          label={uiText("workspacePanel")}
          tooltip={uiText("workspacePanel")}
          icon="folder"
          iconOnly
          iconTestID="chat-workspace-toggle"
          expanded={globalHome() ? panel() === "Files" && drawer() : browsing()}
          tone="ghost"
          labelTone="muted"
          size={phone() ? control.touch : control.md}
          iconSize={icon.md}
          onPress={() => {
            if (browsing()) {
              workspace.set(false);
            } else {
              showFiles();
            }
          }}
        />
      </If>
      <If when={canResetContext()}>
        <Button
          label={uiText("clearContextAction")}
          tooltip={phone() ? undefined : uiText("clearContextTooltip")}
          icon="refresh"
          iconOnly
          tone="ghost"
          labelTone="muted"
          hoverTone="ink"
          size={phone() ? control.touch : control.md}
          iconSize={icon.md}
          busy={clearingContext()}
          disabled={clearingContext() || archived()}
          onPress={() => void resetContextNow()}
        />
      </If>
      <If
        when={
          group() &&
          props.captain !== true &&
          !archived() &&
          host.can("sessions.exportVoyage") &&
          members().some((m) => m.sessionId !== null && m.sessionId !== "")
        }
      >
        <SessionMenu kind="exportVoyage" members={members()} phone={phone()} />
      </If>
      <PanelToggle chat={view.chat} />
    </>
  );
}

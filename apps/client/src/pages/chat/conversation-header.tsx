import { colors, control, Header, icon, Label, row, space } from "../../ui";
import { type JSX, View } from "nsh";
import { uiText, useText } from "../../i18n";
import { RailButton } from "../../navigation/rail-controls";
import { CenterAddMenu } from "./center-add-menu";
import { CenterTabBar } from "./center-tab-bar";
import { CenterTabBody } from "./center-tab-body";
import type { ConversationViewProps } from "./conversation-controller";
import { ConversationTools } from "./conversation-tools";
import { SwarmWorkerBar } from "./swarm/swarm-worker-bar";

export function ConversationHeader(view: ConversationViewProps): JSX.Element {
  const {
    session: { props, host, phone, title },
    navigation: { canBrowse },
    tabs: { ownCenterEnabled, ownCenter, ownCenterTarget, ownCenterRoot },
    swarm,
  } = view.chat;
  const text = useText();
  const c = colors();
  function directoryLabel(): string {
    const directory = props.embedded?.directory;
    return directory === undefined || directory === ""
      ? uiText("centerFreeChatHint")
      : directory;
  }
  const resolveInset = (): number | undefined => {
    if (phone()) {
      return props.captain === true ? space[16] : undefined;
    }
    return space[12];
  };
  return (
    <>
      <If when={!props.embedded && !props.taskSession}>
        <Header
          title={title()}
          layout={props.layout}
          onBack={props.onBack}
          inset={resolveInset()}
          end={phone() && props.captain !== true ? space[4] : undefined}
          compact={phone() && props.captain !== true}
          leading={
            props.onExpandList ? (
              <RailButton
                label={text("expandSidebar")}
                icon="sidebar"
                size={control.md}
                iconSize={icon.md}
                expanded={false}
                attach={props.attachExpandList}
                onPress={() => props.onExpandList?.()}
              />
            ) : undefined
          }
        >
          <If when={phone() && props.captain}>
            <Label variant="caption" tone="muted">
              {uiText(
                host.captain()?.status === "working" ? "working" : "idle",
              )}
            </Label>
          </If>
          <ConversationTools chat={view.chat} />
          <If when={ownCenterEnabled() && canBrowse()}>
            <CenterAddMenu
              controller={ownCenter}
              target={ownCenterTarget}
              rootPath={ownCenterRoot}
            />
          </If>
        </Header>
      </If>
      <If when={props.embedded?.swarmWorker}>
        {(worker) => (
          <SwarmWorkerBar
            conversationId={props.id}
            memberName={worker().memberName}
            fallbackDirectory={props.embedded?.directory}
            phone={phone()}
            swarm={swarm}
            onBackToCoordinator={() => {
              worker().onBackToCoordinator();
            }}
          />
        )}
      </If>
      <If when={props.embedded && !props.embedded.swarmWorker}>
        <View
          testID="temp-session-bar"
          style={{
            ...row,
            alignItems: "center",
            gap: space[8],
            paddingHorizontal: space[12],
            paddingVertical: space[8],
            borderBottomWidth: 1,
            borderColor: c().border,
            flexShrink: 0,
          }}
        >
          <Label
            variant="caption"
            mono={Boolean(props.embedded?.directory)}
            tone="muted"
            lines={1}
            style={{ flex: 1, minWidth: 0 }}
          >
            {directoryLabel()}
          </Label>
        </View>
      </If>
    </>
  );
}

export function ConversationTabs(view: ConversationViewProps): JSX.Element {
  const {
    session: {
      props,
      phone,
      title,
      state: { leaderId },
    },
    tabs: {
      ownCenterEnabled,
      ownCenter,
      ownCenterTarget,
      links,
      ownOpenFileInCenter,
    },
    actions: { widgetDraft },
  } = view.chat;
  return (
    <>
      <If when={ownCenterEnabled()}>
        <CenterTabBar
          controller={ownCenter}
          mainLabel={title()}
          mainAgentId={leaderId()}
          phone={phone()}
        />
      </If>
      <If when={ownCenterEnabled()}>
        <CenterTabBody
          controller={ownCenter}
          onOpenFile={links.open}
          onOpenFileInCenter={ownOpenFileInCenter}
          conversationId={props.id}
          taskId={props.taskId}
          workspaceTarget={ownCenterTarget}
          onArtifactDraftPrompt={(draftText) => {
            widgetDraft.set({ conversationId: props.id, text: draftText });
          }}
        />
      </If>
    </>
  );
}

import { colors, dialogWidth, Modal } from "../../ui";
import { type JSX, View, windowSize } from "nsh";
import { PaneHandle } from "../../components";
import { ConversationPanel } from "./conversation-panel";
import { paneWidth } from "../../app/pane-width";
import { uiText } from "../../i18n";
import { ChatFiles, LeaderFiles, WorkspaceDock } from "./workspace-dock";
import { PhoneConversationInfo, PhoneSession } from "./conversation-info";
import type { ConversationViewProps } from "./conversation-controller";

export function ConversationSidePanel(
  view: ConversationViewProps,
): JSX.Element {
  const {
    session: {
      props,
      phone,
      globalHome,
      projectNames,
      manageProject,
      projectChat,
      title,
      group,
      isMain,
      state: { info, members, leaderId },
    },
    navigation: {
      panel,
      drawer,
      workspace,
      chatFiles,
      canBrowse,
      openTask,
      browsing,
      panelOpen,
      hasPanel,
    },
    participants: { invite, removing, member, memberSteps, model },
    tabs: {
      choices,
      links,
      chosenDirectory,
      centerFiles,
      byDirectory,
      directoryIds,
      openArtifact,
    },
  } = view.chat;
  const c = colors();
  function closeDrawer(): void {
    drawer.set(false);
    member.set(undefined);
    props.onCloseTask();
  }
  function Panel(): JSX.Element {
    return (
      <ConversationPanel
        id={props.id}
        layout={props.layout}
        captain={props.captain}
        taskId={props.taskId}
        drawer={props.layout !== "desktop" && drawer()}
        global={globalHome()}
        covered={props.covered}
        chatFiles={chatFiles()}
        files={() =>
          globalHome() ? (
            <LeaderFiles
              id={props.id}
              choices={choices}
              layout={props.layout}
              navigation={links.navigation}
              chosen={chosenDirectory}
              available={canBrowse()}
              center={centerFiles()}
            />
          ) : (
            <ChatFiles
              chosen={chosenDirectory}
              layout={props.layout}
              navigation={links.navigation}
              owner={{ conversationId: props.id }}
              byDirectory={byDirectory()}
              center={centerFiles()}
              ids={directoryIds()}
            />
          )
        }
        inspect={
          phone() && globalHome() ? (
            <PhoneSession
              members={members()}
              leaderId={leaderId()}
              onInspect={(selection) => {
                member.set(selection);
              }}
            />
          ) : undefined
        }
        tab={panel}
        model={model}
        info={info()}
        members={members()}
        group={group()}
        leaderId={leaderId()}
        isMain={isMain()}
        onManageProject={props.onManageProject}
        memberSteps={memberSteps()}
        onToggleSteps={(session) => {
          memberSteps.set(memberSteps() === session ? "" : session);
        }}
        onInvite={() => {
          invite.set(true);
        }}
        onRemove={(id) => {
          removing.set(id);
        }}
        onTask={(id) => {
          drawer.set(false);
          openTask(id);
        }}
        onNeedConversation={(id) => {
          drawer.set(false);
          props.onNeedConversation?.(id);
        }}
        onNeedChannels={() => {
          drawer.set(false);
          props.onNeedChannels?.();
        }}
        onOpenOverview={
          props.onOpenTasksOverview
            ? (): void => {
                drawer.set(false);
                props.onOpenTasksOverview?.();
              }
            : undefined
        }
        onRelatedTask={props.onRelatedTask}
        onCloseTask={props.onCloseTask}
        onCloseDrawer={() => {
          drawer.set(false);
        }}
        onOpenArtifact={openArtifact()}
      />
    );
  }
  return (
    <>
      <If when={browsing()}>
        <WorkspaceDock
          chosen={chosenDirectory}
          layout={props.layout}
          navigation={links.navigation}
          owner={{ conversationId: props.id }}
          byDirectory={byDirectory()}
          center={centerFiles()}
          ids={directoryIds()}
          close={() => {
            workspace.set(false);
          }}
        />
      </If>
      <If when={panelOpen()}>
        <View
          style={{
            width: paneWidth("panel"),
            borderLeftWidth: 1,
            borderColor: c().border,
            flexShrink: 0,
          }}
        >
          <Panel />
          <PaneHandle pane="panel" />
        </View>
      </If>
      <If
        when={drawer() && !invite() && props.layout !== "desktop" && hasPanel()}
      >
        <Modal
          title={phone() ? uiText("conversationInfo") : uiText("panel")}
          width={dialogWidth.sm}
          side={!phone()}
          hideHeader
          sheet={phone()}
          overPhoneNavigation
          height={phone() ? Math.max(0, windowSize().height - 104) : "100%"}
          phone={phone()}
          onClose={closeDrawer}
        >
          <If when={phone() && !globalHome()} else={<Panel />}>
            <PhoneConversationInfo
              id={props.id}
              name={title()}
              projects={projectNames()}
              members={members()}
              info={info()}
              leaderId={leaderId()}
              onClose={closeDrawer}
              onManageProject={projectChat() ? manageProject() : undefined}
              onInspect={(selection) => {
                member.set(selection);
              }}
              onTask={(id) => {
                drawer.set(false);
                props.onTask(id);
              }}
            />
          </If>
        </Modal>
      </If>
    </>
  );
}

import type { ProjectView } from "@eta/client-contracts";
import type { JSX, ViewRef } from "nsh";
import type { Layout } from "../../components";
import { computed, View } from "nsh";
import { grow, Header, row, colors } from "../../components";
import { RailButton } from "../../navigation/rail-controls";
import { control, icon, space } from "../../components/tokens";
import { uiText, useText } from "../../i18n";
import { useHost } from "../../services/host";
import { Composer } from "./composer";
import {
  discardOutgoing,
  openComposerDraft,
  retryOutgoing,
} from "./composer-draft";
import { ChatGreeting } from "./conversation-timeline";
import { Message } from "./message";
import { deliveries, outgoingRow } from "./outbox";
import {
  hasProjectChats,
  coordinationMachines,
  projectChatLocation,
} from "../../services/project-chats";
import { ProjectNotices } from "./project-notices";
import {
  projectRecipients,
  pendingMainChat,
} from "../../services/conversation-kind";

/**
 * The first messages on their way, and the ones the host would not take: a message that failed
 * stays above the box with Retry, Edit and Discard, as in a chat's transcript, until it is sent,
 * taken back into the box, or dropped. Its words and files are never lost to a failure.
 */
function PendingOutgoing(props: {
  id: string;
  store: ReturnType<typeof openComposerDraft>;
  phone: boolean;
  onSent: (conversationId: string) => void;
}) {
  const host = useHost();
  const origin = host.address()!.origin;
  const store = props.store;
  const rows = computed(() =>
    deliveries({
      outgoing: store.value().outgoing,
      landed: store.landed(),
      shown: new Set<string>(),
    }),
  );
  const told = (answer: { message: { conversationId: string } }) =>
    props.onSent(answer.message.conversationId);
  const actions = (id: string) => ({
    onRetry: () => retryOutgoing(store, host, origin, props.id, id, told),
    onEdit: () => {
      const message = store.value().outgoing.find((item) => item.id === id);
      if (message) store.editing.set(message);
    },
    onDiscard: () => discardOutgoing(store, host, props.id, id),
  });
  return (
    <View testID="project-main-outgoing">
      <Each of={rows()} key={(entry) => entry.message.id}>
        {(entry) => (
          <Message
            item={outgoingRow(props.id, entry().message)}
            additions={[]}
            canInsert={false}
            onInsert={() => {}}
            delivery={
              entry().landed
                ? undefined
                : { failure: entry().failure, ...actions(entry().message.id) }
            }
            phone={props.phone}
            members={[]}
            onWidgetDraft={() => {}}
            onTask={() => {}}
            onReadDraft={() => {}}
            registerAction={() => () => {}}
          />
        )}
      </Each>
    </View>
  );
}

/** The Leader owns the project entry. Choosing who answers edits only the
 * draft until the host accepts a first message and publishes the real chat. */
export function ProjectMainChat(props: {
  project: ProjectView;
  layout: Layout;
  onTask: (id: string) => void;
  onCreated: (conversationId: string) => void;
  onGlobalLeader?: () => void;
  onManageProject?: ((projectId: string) => void) | undefined;
  onCreateAgent?: ((machineId: string | undefined) => void) | undefined;
  phoneStatus?: (() => JSX.Element) | undefined;
  onBack?: () => void;
  /** A tablet's list is folded away: the button that brings it back, before the title. */
  onExpandList?: () => void;
  attachExpandList?: (node: ViewRef | null) => void;
  contentWidth?: number;
  alignComposer?: boolean;
}) {
  const host = useHost();
  const c = colors();
  const text = useText();
  const phone = () => props.layout === "phone";
  const project = () => props.project;
  const leader = () => project().leaderAgentId ?? null;
  const id = pendingMainChat(project().id);
  const store = openComposerDraft(host.address()!.origin, id);
  const canChoose = () =>
    !!leader() &&
    !project().archived &&
    hasProjectChats(host) &&
    host.can("conversations.switchProjectAgent") &&
    host.can("conversations.sendProjectMain");
  const recipient = () =>
    canChoose() ? (store.value().pendingAgentId ?? leader()) : leader();
  const addressable = computed(() =>
    hasProjectChats(host) ? undefined : projectRecipients(host, project()),
  );
  return (
    <View style={{ ...row, ...grow, alignItems: "stretch" }}>
      <View style={{ ...grow, backgroundColor: c().canvas }}>
        <Header
          title={project().name}
          layout={props.layout}
          onBack={props.onBack}
          inset={phone() ? undefined : space[12]}
          end={phone() ? space[4] : undefined}
          compact={phone()}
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
          <If when={!phone()}>
            <View style={{ flex: 1 }} />
          </If>
          <If when={props.onManageProject}>
            <RailButton
              label={uiText("manageProject")}
              icon="settings"
              size={phone() ? control.touch : control.md}
              iconSize={icon.md}
              expanded={false}
              onPress={() => props.onManageProject?.(project().id)}
            />
          </If>
        </Header>
        {props.phoneStatus?.()}
        <ProjectNotices
          project={project()}
          layout={props.layout}
          worker={recipient() !== leader()}
          onManageProject={props.onManageProject}
          onGlobalLeader={props.onGlobalLeader}
          onCreateAgent={props.onCreateAgent}
        />
        <View
          style={{
            ...grow,
            width: "100%",
            maxWidth: props.contentWidth,
            alignSelf: "center",
            // design-value: the greeting sits a little above the middle, over the composer
            paddingTop: "12%",
            backgroundColor: c().canvas,
          }}
        >
          <If when={recipient()}>
            {(id) => (
              <ChatGreeting
                agentId={id()}
                directory={
                  recipient() === leader() &&
                  coordinationMachines(host, project())
                    ? undefined
                    : hasProjectChats(host)
                      ? projectChatLocation(project())
                      : project().directories?.length === 0
                        ? undefined
                        : project().display
                }
              />
            )}
          </If>
        </View>
        <PendingOutgoing
          id={id}
          store={store}
          phone={phone()}
          onSent={props.onCreated}
        />
        <Composer
          id={id}
          draft={store}
          agentPicker={canChoose() ? "project" : undefined}
          pendingProject={project()}
          name={project().name}
          members={[]}
          leader={recipient()}
          group={!hasProjectChats(host)}
          type="project"
          projectId={project().id}
          directoryId={project().directories?.[0]?.id}
          addressable={addressable()}
          missingDirectory={project().directories?.length === 0}
          commandsEnabled={false}
          canAttach={false}
          writing={false}
          held={[]}
          phone={phone()}
          tablet={props.layout === "tablet"}
          alignWithContent={props.alignComposer}
          onSent={props.onCreated}
        />
      </View>
    </View>
  );
}

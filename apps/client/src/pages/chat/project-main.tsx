import type { OccupancyView, ProjectView } from "@eta/client-contracts";
import type { ViewRef } from "nsh";
import type { Layout } from "../../components";
import { computed, View } from "nsh";
import { grow, Header, row, colors } from "../../components";
import { RailButton } from "../../navigation/rail-controls";
import { control, icon, space } from "../../components/tokens";
import { uiText, useText } from "../../i18n";
import { useHost } from "../../services/host";
import { Composer, type AddressableAgent } from "./composer";
import {
  discardOutgoing,
  openComposerDraft,
  retryOutgoing,
} from "./composer-draft";
import { ChatGreeting } from "./conversation-timeline";
import { Message } from "./message";
import { deliveries, outgoingRow } from "./outbox";
import { ProjectNotices } from "./project-notices";
import {
  addressableAgents,
  pendingMainChat,
} from "../../services/conversation-kind";

/**
 * The first messages on their way, and the ones the host would not take: a message that failed
 * stays above the box with Retry, Edit and Discard, as in a chat's transcript, until it is sent,
 * taken back into the box, or dropped. Its words and files are never lost to a failure.
 */
function PendingOutgoing(props: {
  id: string;
  phone: boolean;
  onSent: (conversationId: string) => void;
}) {
  const host = useHost();
  const origin = host.address()!.origin;
  const store = openComposerDraft(origin, props.id);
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

/**
 * A project's main chat before its first message: the Leader's face, the composer, and what the
 * project lacks to send (its Leader, a folder). Nothing is made by opening it: the first message
 * that goes through is addressed to the project (`conversations.send` with `projectId` and
 * `main`), and the host makes the chat with it; the page then gives way to that chat
 * (`onCreated`). Another window's first message makes the chat too, and the page gives way the
 * moment the project names one.
 */
export function ProjectMainChat(props: {
  project: ProjectView;
  layout: Layout;
  onCreated: (conversationId: string) => void;
  onManageProject?: ((projectId: string) => void) | undefined;
  onCreateAgent?: ((machineId: string | undefined) => void) | undefined;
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
  /** Who `@` can name: every agent that runs on the project's machine, and where each works now. */
  const addressable = computed((): AddressableAgent[] => {
    const one = project();
    const occupied =
      host.section<OccupancyView[]>("conversations", "occupied") ?? [];
    const busy = new Map(
      occupied
        .filter((at) => at.projectId === one.id)
        .map((at) => [at.agentId, at.conversationId] as const),
    );
    return addressableAgents(
      host.people(),
      one.machineId,
      host
        .list<{ id: string; kind: string }>("machines")
        .find((machine) => machine.kind === "primary")?.id,
    ).map((agent) => ({
      id: agent.id,
      name: agent.name,
      busyIn: busy.has(agent.id)
        ? (host.conversation(busy.get(agent.id))?.name ?? undefined)
        : undefined,
    }));
  });
  return (
    <View style={{ ...row, ...grow, alignItems: "stretch" }}>
      <View style={grow}>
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
          <If when={props.onManageProject}>
            <RailButton
              label={uiText("manageProject")}
              icon="settings"
              size={control.md}
              iconSize={icon.md}
              expanded={false}
              onPress={() => props.onManageProject?.(project().id)}
            />
          </If>
        </Header>
        <ProjectNotices
          project={project()}
          layout={props.layout}
          onManageProject={props.onManageProject}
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
          <If when={leader()}>{(id) => <ChatGreeting agentId={id()} />}</If>
        </View>
        <PendingOutgoing
          id={pendingMainChat(project().id)}
          phone={phone()}
          onSent={props.onCreated}
        />
        <Composer
          id={pendingMainChat(project().id)}
          name={project().name}
          members={[]}
          leader={leader()}
          group
          type="project"
          projectId={project().id}
          directoryId={project().directories?.[0]?.id}
          addressable={addressable()}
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

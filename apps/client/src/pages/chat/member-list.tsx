import type { ConversationInfo, MemberView } from "@eta/client-contracts";
import { View } from "nsh";
import { EmptyState } from "../../components/empty-state";
import { space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { hasLeader } from "../../services/conversation-kind";
import { useHost } from "../../services/host";
import { canSetLeader, SetLeaderButton } from "./global-leader-home";

/**
 * Right-panel context body.
 * Agent switching, speed, current-agent usage, context ring, steps, subagents,
 * and native goals now live directly around the composer; the right panel only
 * retains conversation-level settings (e.g. Global Leader door on free chats)
 * alongside waiting questions/approvals rendered by `ConversationPanel`.
 */
export function ConversationMembers(props: {
  members: MemberView[];
  group: boolean;
  info?: ConversationInfo;
  leaderId?: string | null;
  onManageProject?: (projectId: string) => void;
  expandedSession: string;
  onToggleSteps: (session: string) => void;
  onInvite: () => void;
  onRemove: (agentId: string) => void;
  /** True when the panel already renders waiting items or Captain controls. */
  hasOtherContent?: boolean;
}) {
  const host = useHost();
  const leaderHost = () => hasLeader(host);
  const projectOf = (id: string | undefined) =>
    id ? host.projects().find((entry) => entry.id === id) : undefined;
  const free = () =>
    props.info
      ? props.info.type
        ? props.info.type === "free"
        : !projectOf(props.info.projectId)
      : false;
  const showGlobalLeader = () =>
    leaderHost() && free() && canSetLeader(host, props.info);

  return (
    <>
      <If when={showGlobalLeader()}>
        <SetLeaderButton info={props.info} />
      </If>
      <If when={!showGlobalLeader() && !props.hasOtherContent}>
        <View style={{ padding: space[12] }}>
          <EmptyState
            size="row"
            status="empty"
            loading={null}
            error={null}
            empty={{
              title: uiText("nothingIsWaitingForYou"),
              description: uiText("nothingIsWaitingForYouDescription"),
            }}
            style={{ paddingHorizontal: space[12], paddingVertical: space[12] }}
          />
        </View>
      </If>
    </>
  );
}

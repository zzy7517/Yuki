import type { ConversationInfo, MemberView } from "@yuki/client-contracts";
import type { JSX } from "nsh";
import { View } from "nsh";
import { colors, grow, Icon, Label, row, SmoothScroll } from "../../components";
import { AgentFace } from "../../components/agent-face";
import { EmptyState } from "../../components/empty-state";
import { CloseButton } from "../../ui/button";
import {
  avatar,
  control,
  icon,
  opacity,
  space,
  weight,
} from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { canSetLeader, SetLeaderButton } from "./global-leader-home";
import { MemoryPanel, memoryScope } from "./memory-panel";

const rowHeight = 52;
const infoEmpty = {
  paddingHorizontal: space[16],
  paddingVertical: space[12],
};

/**
 * A phone's conversation info sheet.
 * Active agent controls, speed, usage, and context live directly around the composer;
 * this sheet keeps conversation-level settings and session inspection.
 */
export function PhoneConversationInfo(props: {
  id: string;
  name: string;
  projects: string[];
  members: MemberView[];
  info?: ConversationInfo;
  leaderId?: string | null;
  onManageProject?: (projectId: string) => void;
  onClose: () => void;
  onInspect: (value: { id: string; session: string }) => void;
  onTask: (id: string) => void;
}) {
  const host = useHost();
  const memory = () => memoryScope(host, props.id, props.info);
  const c = colors();
  const free = () => props.info?.type === "free";
  const showGlobalLeader = () => free() && canSetLeader(host, props.info);
  return (
    <View style={grow}>
      <View
        style={{
          ...row,
          height: control.touch,
          paddingLeft: space[16],
          paddingRight: space[8],
          flexShrink: 0,
          borderBottomWidth: 1,
          borderColor: c().border,
        }}
      >
        <View style={{ flex: 1, minWidth: 0 }}>
          <Label weight={weight.strong} lines={1}>
            {props.name}
          </Label>
          <Each of={props.projects} key={(one) => one}>
            {(one) => (
              <Label variant="caption" tone="muted" lines={1}>
                {one()}
              </Label>
            )}
          </Each>
        </View>
        <CloseButton
          size={control.lg}
          iconSize={icon.md}
          onPress={props.onClose}
        />
      </View>
      <SmoothScroll style={grow} scrollbar={false}>
        <If when={memory()}>
          {(scope) => (
            <MemoryPanel
              id={props.id}
              scope={scope()}
              source={
                props.info?.type === "project" && props.info.isMain !== true
                  ? "log_index"
                  : undefined
              }
              phone
            />
          )}
        </If>
        <If when={showGlobalLeader()}>
          <SetLeaderButton info={props.info} phone />
        </If>
        <PhoneSession
          members={props.members}
          leaderId={props.info?.directAgentId ?? props.leaderId}
          onInspect={props.onInspect}
          showEmpty={!showGlobalLeader() && !memory()}
        />
      </SmoothScroll>
    </View>
  );
}

function InfoRow(props: {
  height: number;
  title: string;
  detail?: string;
  children: JSX.Element;
  onPress?: () => void;
  testID?: string;
}) {
  const c = colors();
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={props.title}
      onPress={() => props.onPress?.()}
      hoverStyle={props.onPress ? { backgroundColor: c().selected } : undefined}
      style={{
        ...row,
        height: props.height,
        gap: space[12],
        paddingLeft: space[16],
        paddingRight: space[12],
        flexShrink: 0,
        borderBottomWidth: 1,
        borderColor: c().border,
        cursor: props.onPress ? "pointer" : "default",
      }}
    >
      {props.children}
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Label variant="body" lines={1}>
          {props.title}
        </Label>
        <If when={props.detail}>
          <Label variant="caption" tone="muted" lines={1}>
            {props.detail}
          </Label>
        </If>
      </View>
      <View style={{ opacity: opacity.disabled }}>
        <Icon name="right" size={icon.md} />
      </View>
    </View>
  );
}

export function PhoneSession(props: {
  members: MemberView[];
  leaderId?: string | null;
  onInspect: (value: { id: string; session: string }) => void;
  showEmpty?: boolean;
}) {
  const host = useHost();
  const activeAgentId = () => props.leaderId ?? props.members[0]?.agentId;
  const activeMember = () => {
    const id = activeAgentId();
    return id
      ? props.members.find((member) => member.agentId === id)
      : props.members[0];
  };
  return (
    <If
      when={activeMember()?.sessionId ? activeMember() : undefined}
      else={
        <If when={props.showEmpty}>
          <EmptyState
            size="row"
            status="empty"
            loading={null}
            error={null}
            empty={{
              title: uiText("nothingIsWaitingForYou"),
              description: uiText("nothingIsWaitingForYouDescription"),
            }}
            style={infoEmpty}
          />
        </If>
      }
    >
      {(member) => (
        <InfoRow
          testID={`info-member-${member().agentId}`}
          height={rowHeight}
          title={host.agentDisplay(member().agentId)?.name ?? uiText("agent")}
          detail={uiText("composerInspectAgent")}
          onPress={() =>
            props.onInspect({
              id: member().agentId,
              session: member().sessionId!,
            })
          }
        >
          <View
            style={{
              width: space[32],
              height: space[32],
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <AgentFace id={member().agentId} size={avatar.md} />
          </View>
        </InfoRow>
      )}
    </If>
  );
}

import {
  Button,
  colors,
  Icon,
  Label,
  row,
  Banner,
  StatusDot,
  control,
  icon,
  opacity,
  space,
  weight,
} from "../../ui";
import { coordinationMachines } from "../../services/project-chats";
import type { CaptainOperationView } from "@yuki/client-contracts";
import { type JSX, View } from "nsh";
import { uiText } from "../../i18n";
import { Notice } from "./chat-notice";
import { useSshHosts } from "../../services/ssh-hosts";
import { MachineLinkNote, machineLinkOf } from "../../components/machine-link";
import { HomeLeaderUnsupported } from "./leader-unsupported";
import type { ConversationViewProps } from "./conversation-controller";

export function ConversationNotices(view: ConversationViewProps): JSX.Element {
  const { props, host, phone, project, globalHome, offline, noFolder } =
    view.chat.session;
  const c = colors();
  const approvals = (): CaptainOperationView[] =>
    host
      .list<CaptainOperationView>("captain", "operations")
      .filter((op) => op.requiresApproval && op.status === "pending");
  // The conversation's machine, where its agents work: said over the transcript while the link
  // to it is down, as the work there goes on all the same.
  const sshHosts = useSshHosts();
  const link = (): ReturnType<typeof machineLinkOf> =>
    machineLinkOf(
      sshHosts(),
      coordinationMachines(host, project())
        ? (host.agent(project()?.leaderAgentId)?.machineId ?? undefined)
        : project()?.machineId,
    );
  return (
    <>
      <If when={phone() && props.captain === true && approvals().length > 0}>
        <View
          role="button"
          accessibilityLabel={uiText("reviewProposals")}
          onPress={() => props.onPending?.()}
          style={{
            ...row,
            height: control.touch,
            flexShrink: 0,
            gap: space[8],
            paddingLeft: space[16],
            paddingRight: space[12],
            backgroundColor: c().selected,
            borderBottomWidth: 1,
            borderColor: c().border,
            cursor: "pointer",
          }}
        >
          <StatusDot color={c().warning} />
          <Label variant="small" lines={1} style={{ flex: 1 }}>
            {approvals().length === 1
              ? uiText("proposalWaitingForApproval")
              : uiText("proposalsWaitingForApproval", {
                  count: approvals().length,
                })}
          </Label>
          <Label variant="small" weight={weight.strong}>
            {uiText("reviewProposals")}
          </Label>
          <View style={{ opacity: opacity.disabled }}>
            <Icon name="right" size={icon.md} />
          </View>
        </View>
      </If>
      <If when={offline()}>
        <Banner
          tone="warning"
          text={uiText("connectionLostReconnectingWhatYouSee")}
        />
      </If>
      <If when={link()}>
        {(one) => <MachineLinkNote link={one()} what="talk" />}
      </If>
      {/* The home's Leader cannot be one: said here, and another is chosen here. */}
      <If when={globalHome()}>
        <HomeLeaderUnsupported phone={phone()} />
      </If>
      {/* What the project lacks before a word can be sent: a folder. */}
      <If when={noFolder() ? project() : undefined}>
        {(one) => (
          <Notice phone={phone()} testID="project-notice-folder">
            <View
              style={{
                flex: phone() ? undefined : 1,
                minWidth: 0,
                gap: space[4],
              }}
            >
              <Label variant="small" weight={weight.strong} lines={2}>
                {uiText("noFolderTitle")}
              </Label>
              <Label variant="caption" lines={2}>
                {uiText("noFolderBody")}
              </Label>
            </View>
            <If when={props.onManageProject}>
              <Button
                label={uiText("linkFolder")}
                icon="folder"
                tone="plain"
                size={phone() ? control.touch : control.sm}
                onPress={() => props.onManageProject?.(one().id)}
              />
            </If>
          </Notice>
        )}
      </If>
    </>
  );
}

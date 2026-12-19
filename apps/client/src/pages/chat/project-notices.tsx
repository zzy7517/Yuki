import type { ProjectView } from "@eta/client-contracts";
import type { JSX } from "nsh";
import type { Layout } from "../../components";
import { signal, View } from "nsh";
import { Button, colors, Icon, Label, row } from "../../components";
import { LeaderSelect } from "../../components/leader-select";
import { showToast } from "../../components/toast";
import { border, control, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import {
  coordinationMachines,
  hasProjectChats,
  singleLeader,
} from "../../services/project-chats";
import { rememberLeader } from "../../services/leader";

/** The Leader picker's own width in a banner: a name and its arrow, not the banner's whole width. */
const pickerWidth = 220;

/**
 * What stops a project's chat before the first word, said in the chat itself with the way out:
 * the project has no Leader yet (one is chosen here), or no folder (the project's settings link
 * one). Drawn where the host's refusals `leader_required` and `project_has_no_directory` would
 * otherwise be the first the person heard of it.
 */
export function ProjectNotices(props: {
  project: ProjectView;
  worker?: boolean;
  onGlobalLeader?: (() => void) | undefined;
  layout: Layout;
  /** Opens the project's settings (its folders are linked there). */
  onManageProject?: ((projectId: string) => void) | undefined;
  /** Opens the agent creator on a machine, where there is nobody to choose a Leader from. */
  onCreateAgent?: ((machineId: string | undefined) => void) | undefined;
}): JSX.Element {
  const host = useHost();
  const phone = (): boolean => props.layout === "phone";
  const noLeader = (): boolean =>
    !props.worker && props.project.leaderAgentId === null;
  const noFolder = (): boolean =>
    props.project.directories !== undefined &&
    props.project.directories.length === 0;
  return (
    <>
      <If
        when={
          !props.worker && !noFolder()
            ? coordinationMachines(host, props.project)
            : undefined
        }
      >
        {(machines) => (
          <View
            style={{ paddingHorizontal: space[16], paddingVertical: space[4] }}
          >
            <Label variant="caption" tone="muted">
              {uiText("leaderCoordinates", machines())}
            </Label>
          </View>
        )}
      </If>
      <If when={noLeader()}>
        <Notice phone={phone()} testID="project-notice-leader">
          <View
            style={{
              flex: phone() ? undefined : 1,
              minWidth: 0,
              gap: space[4],
            }}
          >
            <Label variant="small" weight={weight.strong} lines={2}>
              {uiText("leaderRequiredTitle")}
            </Label>
            <Label variant="caption" lines={2}>
              {uiText(
                singleLeader(host)
                  ? "homeLeaderNeeded"
                  : hasProjectChats(host)
                    ? "projectLeaderNeeded"
                    : "leaderRequiredBody",
              )}
            </Label>
          </View>
          <If
            when={singleLeader(host)}
            else={
              <LeaderPicker
                phone={phone()}
                project={props.project}
                onCreateAgent={props.onCreateAgent}
              />
            }
          >
            <Button
              label={uiText("globalLeaderEntry")}
              size={phone() ? control.touch : control.sm}
              onPress={() => props.onGlobalLeader?.()}
            />
          </If>
        </Notice>
      </If>
      <If when={noFolder()}>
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
              onPress={() => props.onManageProject?.(props.project.id)}
            />
          </If>
        </Notice>
      </If>
    </>
  );
}

/** One line of warning: what is missing, and the control that supplies it. */
function Notice(props: {
  phone: boolean;
  testID: string;
  children?: JSX.Element;
}): JSX.Element {
  const c = colors();
  return (
    <View
      testID={props.testID}
      role="alert"
      style={{
        ...(props.phone
          ? { flexDirection: "column", alignItems: "stretch" }
          : { ...row, alignItems: "center" }),
        paddingVertical: space[8],
        paddingHorizontal: space[16],
        gap: space[8],
        flexShrink: 0,
        backgroundColor: c().warningFill,
        borderBottomWidth: border.hair,
        borderColor: c().warning,
      }}
    >
      <If when={!props.phone}>
        <Icon name="warning" tone="warningInk" size={control.sm} />
      </If>
      {props.children}
    </View>
  );
}

/** The project's Leader, changed from the chat: saved at once, and remembered for the next project. */
function LeaderPicker(props: {
  phone: boolean;
  project: ProjectView;
  onCreateAgent?: ((machineId: string | undefined) => void) | undefined;
}): JSX.Element {
  const host = useHost();
  const busy = signal(false);
  function choose(agentId: string): void {
    if (busy() || agentId === props.project.leaderAgentId) {
      return;
    }
    busy.set(true);
    void host
      .optimistic(props.project.id, { leaderAgentId: agentId }, () =>
        host.call("projects", "setLeader", {
          projectId: props.project.id,
          agentId,
        }),
      )
      .then(() => {
        rememberLeader(host, agentId);
        showToast({
          title: uiText("leaderChanged", {
            name: host.agent(agentId)?.name ?? agentId,
          }),
          tone: "green",
        });
      })
      .catch((problem: unknown) => {
        showToast({
          title: uiText("leaderChangeFailed"),
          body: problemText(problem, host.names),
          tone: "red",
        });
      })
      .finally(() => busy.set(false));
  }
  return (
    <LeaderSelect
      accessibilityLabel={uiText("leaderChoose")}
      value={props.project.leaderAgentId ?? undefined}
      machineId={props.project.machineId}
      disabled={busy()}
      triggerStyle={{
        width: props.phone ? "100%" : pickerWidth,
        maxWidth: "100%",
        flexShrink: 0,
      }}
      onChange={choose}
      onCreateAgent={
        props.onCreateAgent
          ? (): void | undefined =>
              props.onCreateAgent?.(props.project.machineId)
          : undefined
      }
    />
  );
}

import {
  Button,
  colors,
  dialogWidth,
  Label,
  Modal,
  row,
  SmoothScroll,
  space,
  weight,
} from "../../../ui";
import type { MachineResults, MachineView } from "@yuki/client-contracts";
import { cleanup, signal, View, type JSX } from "nsh";

import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import { problemText } from "../../../services/problem-text";

/** Maximum height of the scrollable preview summary inside the remove-machine confirmation modal. */
const previewMaxHeight = 240;

/** Machine removal is only available for non-primary machines when the host exports both ops. */
export function canRemoveMachine(
  host: { can(op: string): boolean },
  item: MachineView,
): boolean {
  return (
    item.kind !== "primary" &&
    host.can("machines.removePreview") &&
    host.can("machines.remove")
  );
}

/** Permanently removing a machine previews every affected agent, project, chat, and active run first. */
export function RemoveMachine(props: {
  item: MachineView;
  phone: boolean;
  onClose: () => void;
  onRemoved?: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const busy = signal(false);
  const supported = (): boolean => canRemoveMachine(host, props.item);
  const loading = signal(supported());
  const error = signal<string | undefined>(
    supported() ? undefined : problemText("unknown op: machines.removePreview"),
  );
  const preview = signal<MachineResults["removePreview"] | undefined>();

  let alive = true;
  cleanup(() => {
    alive = false;
  });

  const loadPreview = async (): Promise<void> => {
    try {
      const result = await host.call<MachineResults["removePreview"]>(
        "machines",
        "removePreview",
        { machineId: props.item.id },
      );
      if (!alive) {
        return;
      }
      preview.set(result);
      loading.set(false);
    } catch (caughtError: unknown) {
      if (!alive) {
        return;
      }
      error.set(problemText(caughtError));
      loading.set(false);
    }
  };

  if (supported()) {
    void loadPreview();
  }

  const hasDependents = (): boolean => {
    const p = preview();
    if (!p) {
      return false;
    }
    return (
      p.agents.length > 0 ||
      p.projects.length > 0 ||
      p.conversations.length > 0 ||
      p.activeRuns > 0 ||
      p.activeReplies > 0
    );
  };

  async function remove(): Promise<void> {
    if (!supported() || busy() || loading() || (error() ?? "") !== "") {
      return;
    }
    busy.set(true);
    const result = await host.action(async () => {
      const reply = await host.call("machines", "remove", {
        machineId: props.item.id,
      });
      return reply;
    });
    busy.set(false);
    if (result !== undefined) {
      props.onClose();
      props.onRemoved?.();
    }
  }

  return (
    <Modal
      title={uiText("removeMachine2")}
      phone={props.phone}
      sheet={props.phone}
      width={props.phone ? undefined : dialogWidth.md}
      modalFocus
      overPhoneNavigation
      onClose={() => {
        if (!busy()) {
          props.onClose();
        }
      }}
    >
      <View style={{ padding: space[16], gap: space[12] }}>
        <Label>
          {uiText("removeMachineWarning", { name: props.item.name })}
        </Label>
        <If when={loading()}>
          <Label variant="small" tone="muted">
            {uiText("removeMachineLoading")}
          </Label>
        </If>
        <If when={error()}>
          {(message) => (
            <Label variant="small" tone="red">
              {message()}
            </Label>
          )}
        </If>
        <If when={!loading() && (error() ?? "") === ""}>
          <If when={preview()}>
            {(data) => (
              <If
                when={hasDependents()}
                else={
                  <Label variant="small" tone="muted">
                    {uiText("removeMachineNoDependents")}
                  </Label>
                }
              >
                <SmoothScroll style={{ maxHeight: previewMaxHeight }}>
                  <View
                    style={{
                      padding: space[12],
                      gap: space[8],
                      backgroundColor: c().selected,
                    }}
                  >
                    <If when={data().agents.length > 0}>
                      <View style={{ gap: space[4] }}>
                        <Label
                          variant="caption"
                          weight={weight.strong}
                          tone="mutedInk"
                        >
                          {uiText("removeMachineAgents", {
                            count: data().agents.length,
                          })}
                        </Label>
                        <Each of={data().agents} key={(agent) => agent.id}>
                          {(agent) => (
                            <Label variant="small">
                              {uiText("removeMachineAgentExternal", {
                                name: agent().name,
                                runtime: agent().runtime,
                              })}
                            </Label>
                          )}
                        </Each>
                      </View>
                    </If>
                    <If when={data().projects.length > 0}>
                      <View style={{ gap: space[4] }}>
                        <Label
                          variant="caption"
                          weight={weight.strong}
                          tone="mutedInk"
                        >
                          {uiText("removeMachineProjects", {
                            count: data().projects.length,
                          })}
                        </Label>
                        <Each
                          of={data().projects}
                          key={(project) => project.id}
                        >
                          {(project) => (
                            <Label variant="small">
                              {`${project().name} (${project().path})`}
                            </Label>
                          )}
                        </Each>
                      </View>
                    </If>
                    <If when={data().conversations.length > 0}>
                      <View style={{ gap: space[4] }}>
                        <Label
                          variant="caption"
                          weight={weight.strong}
                          tone="mutedInk"
                        >
                          {uiText("removeMachineConversations", {
                            count: data().conversations.length,
                          })}
                        </Label>
                        <Each
                          of={data().conversations}
                          key={(conversation) => conversation.id}
                        >
                          {(conversation) => (
                            <Label variant="small">
                              {conversation().archived
                                ? uiText("removeMachineArchivedTag", {
                                    name: conversation().name,
                                  })
                                : conversation().name}
                            </Label>
                          )}
                        </Each>
                      </View>
                    </If>
                    <If
                      when={data().activeRuns > 0 || data().activeReplies > 0}
                    >
                      <Label variant="small" tone="warning">
                        {uiText("removeMachineActiveWork", {
                          runs: data().activeRuns,
                          replies: data().activeReplies,
                        })}
                      </Label>
                    </If>
                  </View>
                </SmoothScroll>
              </If>
            )}
          </If>
        </If>
        <View style={{ ...row, justifyContent: "flex-end", gap: space[8] }}>
          <Button
            label={uiText("cancel")}
            exit
            tone="ghost"
            disabled={busy()}
            onPress={props.onClose}
          />
          <Button
            label={busy() ? uiText("removing") : uiText("removeMachine")}
            tone="danger"
            busy={busy()}
            disabled={busy() || loading() || (error() ?? "") !== ""}
            onPress={() => void remove()}
          />
        </View>
      </View>
    </Modal>
  );
}

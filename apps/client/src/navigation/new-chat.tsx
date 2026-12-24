import { signal, View } from "nsh";
import { Button, Label, row, type Layout } from "../components";
import { control, space } from "../components/tokens";
import { uiText } from "../i18n";
import { AddProjectDialog } from "../pages/projects/add/add-project-dialog";
import { RuntimePicker } from "../pages/settings/agents/runtime";
import { useHost } from "../services/host";
import { hasProjectChats, singleLeader } from "../services/project-chats";
import { ProjectSelect } from "./project-select";

/** Choosing a location is local. Selecting an agent or applying a runtime is
 * the only action that opens the draft, through the existing workspace paths. */
export function NewChatPicker(props: {
  layout: Layout;
  initialProject: string;
  onSelect: (agentId: string, projectId: string) => void;
  onClose: (cancelled: boolean) => void;
}) {
  const host = useHost();
  const adding = signal(false);
  const projectId = signal(props.initialProject);
  const project = () =>
    host
      .projects()
      .find((p) => p.id === projectId() && !p.archived && p.kind === "project");
  const machine = () =>
    projectId() ? (project()?.machineId ?? host.primaryId()) : undefined;
  const machineName = () => {
    const id = machine();
    return id ? host.names.machine?.(id) : undefined;
  };
  const unavailable = () => !!projectId() && !project();
  const location = () => (
    <If
      when={
        singleLeader(host) &&
        hasProjectChats(host) &&
        host.can("conversations.create")
      }
    >
      <View style={{ ...row, gap: space[12] }}>
        <Label variant="small" tone="muted">
          {uiText("chatWorkLocation")}
        </Label>
        <View style={{ flex: 1, minWidth: 0 }}>
          <ProjectSelect value={projectId()} onChange={projectId.set} />
        </View>
        <If when={host.can("projects.add")}>
          <Button
            icon="plus"
            iconOnly
            tone="ghost"
            size={props.layout === "phone" ? control.touch : control.md}
            label={uiText("addProject")}
            tooltip={uiText("addProject")}
            onPress={() => adding.set(true)}
          />
        </If>
      </View>
      <If when={project()}>
        {(current) => (
          <Label variant="caption" tone="muted" lines={1}>
            {[machineName(), current().display].filter(Boolean).join(" · ")}
          </Label>
        )}
      </If>
    </If>
  );
  let chosen = false;
  return (
    <If
      when={adding()}
      else={
        <RuntimePicker
          purpose="chat"
          beforeChoices={location}
          machineId={machine()}
          disabled={unavailable()}
          phone={props.layout === "phone"}
          onSelect={(id) => {
            chosen = true;
            props.onSelect(id, projectId());
          }}
          onClose={() => props.onClose(!chosen)}
        />
      }
    >
      <AddProjectDialog
        layout={props.layout}
        onClose={() => adding.set(false)}
        onAdded={(id) => {
          projectId.set(id);
          adding.set(false);
        }}
      />
    </If>
  );
}

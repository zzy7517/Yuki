import { computed, signal, View, type JSX } from "nsh";
import {
  ActionMenu,
  ActionItem,
  Button,
  Label,
  row,
  type Layout,
} from "../components";
import { control, space } from "../components/tokens";
import { uiText } from "../i18n";
import { AddProjectDialog } from "../pages/projects/add/add-project-dialog";
import { RuntimePicker } from "../pages/settings/agents/runtime";
import { preferredCheckoutMachine } from "../services/agent-machine";
import { useHost } from "../services/host";
import { hasProjectChats, singleLeader } from "../services/project-chats";
import { ProjectSelect } from "../navigation/project-select";

/** Choosing a location is local. Selecting an agent or applying a runtime is
 * the only action that opens the draft, through the existing workspace paths. */
export function NewChatPicker(props: {
  layout: Layout;
  initialProject: string;
  onSelect: (agentId: string, projectId: string) => void;
  onClose: (cancelled: boolean) => void;
}): JSX.Element {
  const host = useHost();
  const adding = signal(false);
  const projectId = signal(props.initialProject);
  const project = computed(() =>
    host
      .projects()
      .find((p) => p.id === projectId() && !p.archived && p.kind === "project"),
  );
  const picked = signal("");
  const isGit = (): boolean => project()?.mode === "git";
  const bound = computed(() => [
    ...new Set(project()?.checkouts?.map((one) => one.machineId)),
  ]);
  const online = computed(() =>
    host
      .list("machines")
      .filter((m) => m.kind === "primary" || m.status === "online")
      .map((m) => m.id),
  );
  const machine = computed((): string | undefined => {
    const current = project();
    if (!current) {
      return undefined;
    }
    if (!isGit()) {
      return current.machineId ?? host.primaryId();
    }
    if (bound().includes(picked())) {
      return picked();
    }
    return preferredCheckoutMachine(current, online());
  });
  const name = (id: string): string => host.names.machine?.(id) ?? id;
  const unavailable = (): boolean =>
    projectId() !== "" && (!project() || (isGit() && (machine() ?? "") === ""));
  const chooseProject = (id: string): void => {
    picked.set("");
    projectId.set(id);
  };
  const locationText = (): string => {
    const id = machine();
    if (unavailable()) {
      return uiText("gitCheckoutMissing");
    }
    const current = project();
    const directory = isGit()
      ? current?.checkouts?.find((c) => c.machineId === id)?.directory
      : current;
    return [id === undefined || id === "" ? "" : name(id), directory?.display]
      .filter(Boolean)
      .join(" · ");
  };
  const location = (): JSX.Element => (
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
          <ProjectSelect value={projectId()} onChange={chooseProject} />
        </View>
        <If when={host.can("projects.add")}>
          <Button
            icon="plus"
            iconOnly
            tone="ghost"
            size={props.layout === "phone" ? control.touch : control.md}
            label={uiText("addProject")}
            tooltip={uiText("addProject")}
            onPress={() => {
              adding.set(true);
            }}
          />
        </If>
      </View>
      <If when={project()}>
        <If
          when={isGit() && bound().length > 1}
          else={
            <Label variant="caption" tone="muted" lines={1}>
              {locationText()}
            </Label>
          }
        >
          <ActionMenu
            label={uiText("taskMachine")}
            value={name(machine() ?? "")}
            truncateValue
          >
            <Each of={bound()} key={(id) => id}>
              {(id) => (
                <ActionItem
                  label={name(id())}
                  checked={machine() === id()}
                  detail={
                    online().includes(id()) ? "" : uiText("gitMachineOffline")
                  }
                  onSelect={() => {
                    picked.set(id());
                  }}
                />
              )}
            </Each>
          </ActionMenu>
        </If>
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
          onClose={() => {
            props.onClose(!chosen);
          }}
        />
      }
    >
      <AddProjectDialog
        layout={props.layout}
        onClose={() => {
          adding.set(false);
        }}
        onAdded={(id) => {
          chooseProject(id);
          adding.set(false);
        }}
      />
    </If>
  );
}

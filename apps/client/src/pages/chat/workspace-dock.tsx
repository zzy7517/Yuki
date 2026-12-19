import { cleanup, signal, type Signal, View } from "nsh";
import {
  colors,
  Compact,
  dialogWidth,
  Label,
  type Layout,
  Modal,
  PaneHandle,
  row,
} from "../../components";
import { space } from "../../components/tokens";
import { paneWidth } from "../../app/pane-width";
import { useHost } from "../../services/host";
import { uiText } from "../../i18n";
import { LayoutSelect } from "../../ui";
import {
  chromeBackdrop,
  chromeSurface,
  noWindowChrome,
  WindowChrome,
} from "../../ui/desktop-frame";
import { WorkspacePanel } from "./workspace-panel";
import type { FileReference } from "./workspace-links";

type DockProps = {
  owner: { taskId: string } | { conversationId: string };
  ids: string[];
  byDirectory?: boolean;
  layout: Layout;
  pending: Signal<FileReference | undefined>;
  close: () => void;
};

/** Only the right pane changes. The timeline, its history cursor and composer stay mounted. */
export function WorkspaceDock(props: DockProps) {
  cleanup(() => props.pending.set(undefined));
  const c = colors();
  const phone = () => props.layout === "phone";
  const content = () => (
    <Compact>
      <Projects
        owner={props.owner}
        ids={props.ids}
        byDirectory={props.byDirectory}
        layout={props.layout}
        pending={props.pending}
        close={props.close}
      />
    </Compact>
  );
  return (
    <If
      when={props.layout === "desktop"}
      else={
        <Modal
          title={uiText("workspacePanel")}
          phone={phone()}
          phonePage={phone()}
          side={!phone()}
          overPhoneNavigation
          width={dialogWidth.lg}
          height="100%"
          onClose={props.close}
        >
          {content()}
        </Modal>
      }
    >
      <View
        {...chromeBackdrop()}
        style={{
          width: paneWidth("panel"),
          borderLeftWidth: 1,
          borderColor: c().border,
          flexShrink: 0,
          backgroundColor: chromeSurface(c()),
        }}
      >
        <WindowChrome.Provider value={() => noWindowChrome}>
          {content()}
        </WindowChrome.Provider>
        <PaneHandle pane="panel" />
      </View>
    </If>
  );
}

function Projects(props: DockProps) {
  const host = useHost();
  const chosen = signal("");
  const id = () => (props.ids.includes(chosen()) ? chosen() : props.ids[0]);
  const name = (key: string) => {
    if (props.byDirectory) {
      const owner = host
        .projects()
        .find((p) => p.directories?.some((d) => d.id === key));
      if (owner?.kind === "agent_home") return uiText("workspaceHome");
      const directory = owner?.directories?.find((d) => d.id === key);
      if (
        directory &&
        props.ids.some((otherId) => {
          if (otherId === key) return false;
          const other = host
            .projects()
            .flatMap((p) => p.directories ?? [])
            .find((d) => d.id === otherId);
          return other?.display === directory.display;
        })
      )
        return directory.path || key;
      return directory?.display ?? key;
    }
    const project = host.projects().find((p) => p.id === key);
    if (!project) return key;
    if (
      props.ids.some(
        (id) =>
          id !== key &&
          host.projects().find((p) => p.id === id)?.name === project.name,
      )
    )
      return project.path;
    return project.kind === "agent_home"
      ? uiText("workspaceHome")
      : project.name || project.path;
  };
  const label = () => (
    <View
      style={{
        ...row,
        paddingHorizontal: space[12],
        paddingVertical: space[8],
      }}
    >
      <Label variant="small" lines={1} style={{ flex: 1 }}>
        {name(id() ?? "")}
      </Label>
      <If when={props.ids.length > 1}>
        <Label tone="muted">▾</Label>
      </If>
    </View>
  );
  return (
    <>
      <If when={!id()}>
        <Label style={{ padding: space[12] }}>{uiText("workspaceBind")}</Label>
      </If>
      <If when={id()}>
        <If when={props.ids.length > 1} else={label()}>
          <LayoutSelect
            accessibilityLabel={uiText(
              props.byDirectory ? "workingDirectories" : "workspaceProject",
            )}
            items={props.ids.map((key) => ({ value: key, title: name(key) }))}
            value={id()}
            trigger={label()}
            onChange={({ value }) => {
              props.pending.set(undefined);
              chosen.set(value ?? "");
            }}
          />
        </If>
        <Each
          of={[
            {
              ...props.owner,
              ...(props.byDirectory
                ? { directoryId: id()! }
                : { projectId: id()! }),
            },
          ]}
          key={(target) => JSON.stringify([host.address()?.origin, target])}
        >
          {(target) => (
            <WorkspacePanel
              target={target()}
              pending={props.pending}
              select={chosen.set}
              transparent={props.layout === "desktop"}
              repos={props.ids.map((key) => ({
                label: name(key),
                target: {
                  ...props.owner,
                  ...(props.byDirectory
                    ? { directoryId: key }
                    : { projectId: key }),
                },
              }))}
            />
          )}
        </Each>
      </If>
    </>
  );
}

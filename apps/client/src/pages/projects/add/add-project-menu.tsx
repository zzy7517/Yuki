import type { ProjectResults } from "@yuki/client-contracts";
import { useHost } from "../../../services/host";
import {
  FieldDialog,
  type Layout,
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  SmoothScroll,
  menuMotion,
  screenInsets,
  control,
  icon,
  radius,
  shadow,
  space,
  weight,
} from "../../../ui";
import { projectFailure } from "../project-failure";
import {
  type ViewStyle,
  keymap,
  reduceMotion,
  safeArea,
  signal,
  View,
  type JSX,
} from "nsh";

import { Popover, Sheet } from "nsh/base";

import { canHover } from "../../../ui/pointer";

import { uiText } from "../../../i18n";
import { SshHostForm } from "../../settings/ssh/ssh-host-form";
import {
  isHostChoice,
  useHostChoices,
  type HostChoice,
} from "../../hosts/host-choices";
import { HostList, hostRowHeight, useHostConnect } from "../../hosts/host-list";
import { type AddWay, AddProjectDialog } from "./add-project-dialog";
import { GitProjectDialog } from "../git-project-dialog";

/** The menu's width (orca's `w-60`): a name, and the host it adds on. */
const menuWidth = 264;
/** How much of the screen a phone's sheet may take. */
const sheetMaxHeight = "80%";

/** The ways, as the menu lists them. */
const ways = (
  supportsGitProject: boolean,
): {
  way: AddWay | "empty" | "git";
  label: string;
  icon: "folder" | "globe" | "plus" | "gitBranch";
  enter: boolean;
}[] => [
  ...(supportsGitProject
    ? [
        {
          way: "git" as const,
          label: uiText("apNewGitProjectMenu"),
          icon: "gitBranch" as const,
          enter: false,
        },
      ]
    : []),
  { way: "browse", label: uiText("apBrowseMenu"), icon: "folder", enter: true },
  ...(!supportsGitProject
    ? [
        {
          way: "clone" as const,
          label: uiText("apCloneMenu"),
          icon: "globe" as const,
          enter: false,
        },
      ]
    : []),
  { way: "create", label: uiText("apCreateMenu"), icon: "plus", enter: false },
  {
    way: "empty",
    label: uiText("newEmptyProject"),
    icon: "plus",
    enter: false,
  },
];

/**
 * The menu that adds a project (after orca's `AddProjectMenu`): a title with the host it adds
 * on, whose capsule opens the hosts (this computer, the machines, the SSH hosts, and a way to
 * add one), and the available ways to create a project. Each opens the dialog on its way, with no way back to the start. The trigger is the
 * page's own button.
 */
export function AddProjectMenu(props: {
  layout: Layout;
  /** How the trigger is drawn: the page's own `+`. */
  trigger: ViewStyle;
  iconOnly: boolean;
  tone: "primary" | "ghost";
  size?: number;
  iconSize?: number;
  onAdded: (id: string) => void;
}): JSX.Element {
  const host = useHost();
  const empty = signal(false);
  const gitOpen = signal(false);
  const name = signal("");
  const busy = signal(false);
  const error = signal<string | undefined>();
  const phone = (): boolean => props.layout === "phone";
  async function createEmpty(): Promise<void> {
    if (!name().trim() || busy()) {
      return;
    }
    busy.set(true);
    try {
      const { project } = await host.call<ProjectResults["createEmpty"]>(
        "projects",
        "createEmpty",
        {
          name: name().trim(),
          machineId: machineId(),
        },
      );
      empty.set(false);
      props.onAdded(project.id);
    } catch (problem) {
      error.set(projectFailure(problem).text);
    } finally {
      busy.set(false);
    }
  }
  const c = colors();
  const choices = useHostChoices();
  const connect = useHostConnect();
  const open = signal(false);
  /** The menu's two pages: the ways, and the hosts its capsule opens. */
  const page = signal<"ways" | "hosts">("ways");
  const machineId = signal<string | undefined>();
  const adding = signal(false);
  const dialog = signal<AddWay | undefined>();
  const rise = () => menuMotion("end", reduceMotion());
  const thisComputer = (): HostChoice => choices()[0];
  const chosen = (): HostChoice | undefined =>
    choices().find((one) => isHostChoice(machineId(), one, thisComputer()));
  const hostName = (): string =>
    chosen()?.name ?? uiText("sshHostThisComputer");

  function show(next: boolean): void {
    if (!next) {
      page.set("ways");
    }
    open.set(next);
  }
  function choose(way: AddWay | "empty" | "git"): void {
    open.set(false);
    page.set("ways");
    if (way === "git") {
      gitOpen.set(true);
    } else if (way === "empty") {
      name.set("");
      error.set(undefined);
      empty.set(true);
    } else {
      dialog.set(way);
    }
  }

  const capsule = (): JSX.Element => (
    <View
      role="button"
      accessibilityLabel={uiText("sshHostProjectHost")}
      accessibilityValue={{ text: hostName() }}
      onPress={() => {
        page.set("hosts");
      }}
      hoverStyle={canHover ? { backgroundColor: c().selected } : undefined}
      focusVisibleStyle={focusRing(c())}
      style={{
        ...row,
        alignItems: "center",
        height: control.sm,
        paddingHorizontal: space[8],
        gap: space[4],
        borderWidth: 1,
        borderColor: c().strong,
        borderRadius: space[12],
        cursor: "pointer",
      }}
    >
      <Label variant="caption" lines={1}>
        {hostName()}
      </Label>
      <Icon name="right" size={icon.sm} tone="muted" />
    </View>
  );
  const caption = (text: string): JSX.Element => (
    <Label variant="caption" tone="muted" lines={1}>
      {text}
    </Label>
  );
  const rule = (): JSX.Element => (
    <View style={{ height: 1, backgroundColor: c().border }} />
  );

  const waysPage = (): JSX.Element => (
    <>
      <View
        style={{
          ...row,
          alignItems: "center",
          height: space[32],
          paddingHorizontal: space[12],
          gap: space[8],
        }}
      >
        <Label variant="small" weight={weight.strong} lines={1} style={grow}>
          {uiText("addProject")}
        </Label>
        {capsule()}
      </View>
      {rule()}
      <Each
        of={ways(host.can("projects.createGit")).filter(
          (one) => one.way !== "empty" || host.can("projects.createEmpty"),
        )}
        key={(one) => one.way}
      >
        {(one) => (
          <View
            role="menuitem"
            accessibilityLabel={one().label}
            onPress={() => {
              choose(one().way);
            }}
            hoverStyle={
              canHover ? { backgroundColor: c().selected } : undefined
            }
            focusVisibleStyle={focusRing(c(), "inset")}
            style={{
              ...row,
              alignItems: "center",
              height: hostRowHeight.popup,
              paddingHorizontal: space[12],
              gap: space[12],
              cursor: "pointer",
            }}
          >
            <Icon name={one().icon} size={icon.md} tone="muted" />
            <Label variant="small" lines={1} style={grow}>
              {one().label}
            </Label>
            <If when={one().enter}>
              <Label variant="caption" tone="muted">
                {keymap.label("enter")}
              </Label>
            </If>
          </View>
        )}
      </Each>
    </>
  );
  const hostsPage = (): JSX.Element => (
    <>
      <View
        style={{
          ...row,
          alignItems: "center",
          height: space[32],
          paddingHorizontal: space[12],
          gap: space[8],
        }}
      >
        <View
          role="button"
          accessibilityLabel={uiText("addProject")}
          onPress={() => {
            page.set("ways");
          }}
          hoverStyle={canHover ? { backgroundColor: c().selected } : undefined}
          focusVisibleStyle={focusRing(c())}
          style={{
            ...row,
            alignItems: "center",
            height: control.sm,
            paddingRight: space[8],
            gap: space[4],
            cursor: "pointer",
          }}
        >
          <Icon name="back" size={icon.sm} />
          <Label variant="small" weight={weight.strong} lines={1}>
            {uiText("addProject")}
          </Label>
        </View>
        <View style={grow} />
        {caption(uiText("sshHostProjectHost"))}
      </View>
      {rule()}
      <HostList
        sheet={phone()}
        value={machineId()}
        onPick={(machine) => {
          machineId.set(machine);
          page.set("ways");
        }}
        connect={connect}
        onAddHost={() => {
          adding.set(true);
        }}
      />
    </>
  );
  const content = (): JSX.Element => (
    <If when={page() === "ways"} else={hostsPage()}>
      {waysPage()}
    </If>
  );

  const surfaceInsets = screenInsets();
  const bottomInset = (): number =>
    Math.max(safeArea().bottom, surfaceInsets().bottom);
  const popupStyle = () => ({
    borderWidth: 1,
    borderColor: c().strong,
    borderRadius: radius.lg,
    overflow: "hidden" as const,
    backgroundColor: c().canvas,
    boxShadow: shadow().popover,
    ...rise().style,
  });
  const trigger = (): JSX.Element => (
    <Button
      label={uiText("addProject")}
      icon="plus"
      iconOnly={props.iconOnly}
      tone={props.tone}
      size={props.size}
      iconSize={props.iconSize}
      style={props.trigger}
      onPress={() => {
        show(!open());
      }}
    />
  );
  return (
    <>
      <If
        when={phone()}
        else={
          <Popover
            placement="bottom"
            align="end"
            offset={3}
            margin={8}
            open={open()}
            onOpenChange={(event) => {
              show(event.open);
            }}
            popupStyle={{ width: menuWidth, ...popupStyle() }}
            popupStartingStyle={rise().starting}
            popupEndingStyle={rise().ending}
            trigger={trigger()}
          >
            {content()}
          </Popover>
        }
      >
        <View style={{ minWidth: 0, alignSelf: "center" }}>{trigger()}</View>
        <Sheet
          side="bottom"
          open={open()}
          onOpenChange={(event) => {
            show(event.open);
          }}
          popupStyle={{
            width: "100%",
            borderTopWidth: 1,
            borderColor: c().strong,
            backgroundColor: c().canvas,
            maxHeight: sheetMaxHeight,
            paddingBottom: space[8] + bottomInset(),
          }}
          backdropStyle={{ backgroundColor: c().sheetScrim }}
        >
          <View
            style={{
              alignItems: "center",
              paddingTop: space[8],
              paddingBottom: space[4],
            }}
          >
            <View
              style={{
                width: space[40] - space[4],
                height: space[4],
                backgroundColor: c().strong,
              }}
            />
          </View>
          <SmoothScroll role="menu" style={{ flexShrink: 1 }} scrollbar={false}>
            {content()}
          </SmoothScroll>
        </Sheet>
      </If>
      <If when={gitOpen()}>
        <GitProjectDialog
          phone={phone()}
          onAdded={(id) => {
            gitOpen.set(false);
            props.onAdded(id);
          }}
          onClose={() => {
            gitOpen.set(false);
          }}
        />
      </If>
      <If when={empty()}>
        <FieldDialog
          title={uiText("newEmptyProject")}
          label={uiText("projectName")}
          saveLabel={uiText("createLogicalProject")}
          value={name()}
          phone={phone()}
          busy={busy()}
          valid={!!name().trim()}
          error={error()}
          onChange={name.set}
          onSave={() => void createEmpty()}
          onClose={() => {
            empty.set(false);
          }}
        />
      </If>
      <If when={dialog()}>
        {(way) => (
          <AddProjectDialog
            layout={props.layout}
            way={way()}
            machineId={machineId()}
            onClose={() => {
              dialog.set(undefined);
            }}
            onAdded={(id) => {
              dialog.set(undefined);
              props.onAdded(id);
            }}
          />
        )}
      </If>
      <If when={adding()}>
        <SshHostForm
          phone={phone()}
          onClose={() => {
            adding.set(false);
          }}
        />
      </If>
    </>
  );
}

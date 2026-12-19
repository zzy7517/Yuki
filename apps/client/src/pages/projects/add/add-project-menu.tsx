import type { ProjectResults } from "@eta/client-contracts";
import { useHost } from "../../../services/host";
import { FieldDialog } from "../../../ui";
import { projectFailure } from "../project-failure";
import { corner, Skin } from "../../../components/window-style";
import type { ViewStyle } from "nsh";
import type { Layout } from "../../../components";
import { Popover, Sheet } from "nsh/base";
import { reduceMotion, safeArea, signal, View } from "nsh";
import {
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  SmoothScroll,
} from "../../../components";
import { canHover } from "../../../components/menu";
import { menuMotion } from "../../../components/motion";
import { screenInsets } from "../../../components/safe-area";
import {
  control,
  icon,
  shadow,
  space,
  weight,
} from "../../../components/tokens";
import { uiText } from "../../../i18n";
import { SshHostForm } from "../../settings/ssh/ssh-host-form";
import { isHostChoice, useHostChoices } from "../../hosts/host-choices";
import { HostList, hostRowHeight, useHostConnect } from "../../hosts/host-list";
import { type AddWay, AddProjectDialog } from "./add-project-dialog";
import { LeaderField } from "./leader-field";
import { singleLeader } from "../../../services/project-chats";
import { hasLeader } from "../../../services/conversation-kind";
import { rememberLeader, useProjectLeader } from "../../../services/leader";

/** The menu's width (orca's `w-60`): a name, and the host it adds on. */
const menuWidth = 264;
/** How much of the screen a phone's sheet may take. */
const sheetMaxHeight = "80%";

/** The ways, as the menu lists them. */
const ways = (): {
  way: AddWay | "empty";
  label: string;
  icon: "folder" | "globe" | "plus";
  enter: boolean;
}[] => [
  { way: "browse", label: uiText("apBrowseMenu"), icon: "folder", enter: true },
  { way: "clone", label: uiText("apCloneMenu"), icon: "globe", enter: false },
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
  /** Opens the agent creator on a machine, where there is nobody to choose a Leader from. */
  onCreateAgent?: (machineId: string | undefined) => void;
}) {
  const host = useHost();
  /** This host makes a project with its Leader together: the empty one has a Leader to pick too. */
  const withLeader = (): boolean => hasLeader(host) && !singleLeader(host);
  const empty = signal(false);
  const name = signal("");
  const busy = signal(false);
  const error = signal<string | undefined>(undefined);
  const phone = (): boolean => props.layout === "phone";
  /** The new project's Leader, among the agents of the host chosen for it. */
  const leader = useProjectLeader(() => machineId());
  const leaderReady = (): boolean => !withLeader() || !!leader.chosen();
  async function createEmpty(): Promise<void> {
    if (!name().trim() || busy() || !leaderReady()) {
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
          ...(withLeader() ? { leaderAgentId: leader.chosen()! } : {}),
        },
      );
      if (withLeader()) {
        rememberLeader(host, leader.chosen());
      }
      empty.set(false);
      props.onAdded(project.id);
    } catch (problem) {
      error.set(projectFailure(problem).text);
    } finally {
      busy.set(false);
    }
  }
  const skin = Skin();
  const c = colors();
  const choices = useHostChoices();
  const connect = useHostConnect();
  const open = signal(false);
  /** The menu's two pages: the ways, and the hosts its capsule opens. */
  const page = signal<"ways" | "hosts">("ways");
  const machineId = signal<string | undefined>(undefined);
  const adding = signal(false);
  const dialog = signal<AddWay | undefined>(undefined);
  const rise = () => menuMotion("end", reduceMotion());
  const thisComputer = () => choices()[0];
  const chosen = () =>
    choices().find((one) => isHostChoice(machineId(), one, thisComputer()));
  const hostName = (): string =>
    chosen()?.name ?? uiText("sshHostThisComputer");

  function show(next: boolean): void {
    if (!next) {
      page.set("ways");
    }
    open.set(next);
  }
  function choose(way: AddWay | "empty"): void {
    open.set(false);
    page.set("ways");
    if (way === "empty") {
      name.set("");
      error.set(undefined);
      empty.set(true);
    } else {
      dialog.set(way);
    }
  }

  const capsule = () => (
    <View
      role="button"
      accessibilityLabel={uiText("sshHostProjectHost")}
      accessibilityValue={{ text: hostName() }}
      onPress={() => page.set("hosts")}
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
  const caption = (text: string) => (
    <Label variant="caption" tone="muted" lines={1}>
      {text}
    </Label>
  );
  const rule = () => (
    <View style={{ height: 1, backgroundColor: c().border }} />
  );

  const waysPage = () => (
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
        of={ways().filter(
          (one) => one.way !== "empty" || host.can("projects.createEmpty"),
        )}
        key={(one) => one.way}
      >
        {(one) => (
          <View
            role="menuitem"
            accessibilityLabel={one().label}
            onPress={() => choose(one().way)}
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
                ⏎
              </Label>
            </If>
          </View>
        )}
      </Each>
    </>
  );
  const hostsPage = () => (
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
          onPress={() => page.set("ways")}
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
        onAddHost={() => adding.set(true)}
      />
    </>
  );
  const content = () => (
    <If when={page() === "ways"} else={hostsPage()}>
      {waysPage()}
    </If>
  );

  const surfaceInsets = screenInsets();
  const bottomInset = (): number =>
    Math.max(safeArea().bottom, surfaceInsets().bottom);
  const popupStyle = ():
    | {
        transformOrigin?: undefined;
        transitionProperty?: undefined;
        transitionDuration?: undefined;
        transitionTimingFunction?: undefined;
        borderWidth: number;
        borderColor: string;
        borderRadius: number;
        overflow: "hidden";
        backgroundColor: string;
        boxShadow: {
          x: number;
          y: number;
          blur: number;
          color: string;
          spread?: number;
        }[];
      }
    | {
        transformOrigin: string;
        transitionProperty: string;
        transitionDuration: 160;
        transitionTimingFunction: `cubic-bezier(${string})`;
        borderWidth: number;
        borderColor: string;
        borderRadius: number;
        overflow: "hidden";
        backgroundColor: string;
        boxShadow: {
          x: number;
          y: number;
          blur: number;
          color: string;
          spread?: number;
        }[];
      } => ({
    borderWidth: 1,
    borderColor: c().strong,
    borderRadius: corner(skin(), "lg"),
    overflow: "hidden" as const,
    backgroundColor: c().canvas,
    boxShadow: shadow().popover,
    ...rise().style,
  });
  const trigger = () => (
    <Button
      label={uiText("addProject")}
      icon="plus"
      iconOnly={props.iconOnly}
      tone={props.tone}
      size={props.size}
      iconSize={props.iconSize}
      style={props.trigger}
      onPress={() => show(!open())}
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
            onOpenChange={(event) => show(event.open)}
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
          onOpenChange={(event) => show(event.open)}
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
      <If when={empty()}>
        <FieldDialog
          title={uiText("newEmptyProject")}
          label={uiText("projectName")}
          saveLabel={uiText("createLogicalProject")}
          value={name()}
          phone={phone()}
          busy={busy()}
          valid={!!name().trim() && leaderReady()}
          description={
            withLeader() ? (
              <LeaderField
                leader={leader}
                machineId={machineId()}
                phone={phone()}
                disabled={busy()}
                onCreateAgent={
                  props.onCreateAgent
                    ? (): void | undefined => props.onCreateAgent?.(machineId())
                    : undefined
                }
              />
            ) : undefined
          }
          error={error()}
          onChange={name.set}
          onSave={() => void createEmpty()}
          onClose={() => empty.set(false)}
        />
      </If>
      <If when={dialog()}>
        {(way) => (
          <AddProjectDialog
            layout={props.layout}
            way={way()}
            machineId={machineId()}
            onCreateAgent={props.onCreateAgent}
            onClose={() => dialog.set(undefined)}
            onAdded={(id) => {
              dialog.set(undefined);
              props.onAdded(id);
            }}
          />
        )}
      </If>
      <If when={adding()}>
        <SshHostForm phone={phone()} onClose={() => adding.set(false)} />
      </If>
    </>
  );
}

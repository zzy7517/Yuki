import type {
  SshFailure,
  SshHostResults,
  SshHostView,
} from "@yuki/client-contracts";
import { type JSX, signal, View } from "nsh";

import { EmptyState } from "../../../components/empty-state";
import { MenuRule } from "../../../ui/menu-frame";
import { canHover } from "../../../ui/pointer";
import { shownWhile } from "../../../ui/pending";

import { showToast } from "../../../components/toast";

import { uiText, useText } from "../../../i18n";
import { compareByName } from "../../../services/agent-machine";
import { openDevbox } from "../../../services/devbox";
import { useHost } from "../../../services/host";
import {
  sshAddress,
  sshConnectionNotes,
  sshProgram,
  sshStatus,
  sshVerbLabel,
  type SshTone,
  useSshConnections,
  useSshSaid,
} from "../../../services/ssh-hosts";
import {
  ConfirmDialog,
  SettingCell,
  SettingGroup,
  type Layout,
  ActionItem,
  ActionMenu,
  Button,
  colors,
  focusRing,
  Icon,
  Label,
  row,
  Selectable,
  StatusDot,
  control,
  icon,
  space,
  weight,
  createDataTable,
  DataTableToolbar,
  SearchField,
} from "../../../ui";
import { emptyStyle } from "../section";
import { MachineResourceSummary } from "../machines/machine-resources";
import { ForgetKeyLine } from "./forget-key";
import { DevboxPairing } from "./devbox-pairing";
import { SshHostForm } from "./ssh-host-form";

/** Past this many hosts the count gives way to a filter (orca's list). */
const filterFrom = 10;
/** The header's filter box. */
const filterWidth = { desktop: 160, phone: 120 } as const;
/** The menu's trigger, over the row's right padding. */
const menuSize = space[24];

/** One thing the row's menu offers. */
interface RowAction {
  label: string;
  disabled?: boolean;
  /** Set apart from the ones before it by a rule: the way out, whose red is in its confirmation (DESIGN §12). */
  apart?: boolean;
  run: () => void;
}

/** What a row says beside the name: the address, and which key stands for the host. */
function metaOf(item: SshHostView): JSX.Element {
  const key = item.identityFile.split(/[\\/]/u).at(-1) ?? item.identityFile;
  return (
    <>
      <Label
        variant="small"
        tone="mutedInk"
        lines={1}
        style={{ flexShrink: 1 }}
      >
        {sshAddress(item)}
      </Label>
      <If when={key !== ""}>
        <Label variant="small" tone="muted" lines={1} style={{ flexShrink: 1 }}>
          {`· ${key}`}
        </Label>
      </If>
    </>
  );
}

/** The dot and the word of a status; nothing at all while the host is simply not connected. A failure's dot is a cross, a connection being brought up breathes (DESIGN §9). */
function StatusWord(props: {
  word: string | undefined;
  tone: SshTone | undefined;
  running?: boolean;
}): JSX.Element {
  const c = colors();
  return (
    <If when={props.word}>
      {(word) => (
        <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
          <If when={props.tone}>
            {(tone) => (
              <StatusDot
                color={c()[tone()]}
                running={props.running}
                failed={tone() === "red"}
              />
            )}
          </If>
          <Label variant="small" tone="mutedInk" lines={1}>
            {word()}
          </Label>
        </View>
      )}
    </If>
  );
}

/**
 * One SSH host, as orca's `SshTargetCard` draws it: its name, how it is reached and which key
 * stands for it; how its connection stands (nothing while it is simply not connected); the
 * button that brings it up or takes it down, which keeps its place and shows itself only
 * while the pointer rests on the row or the keyboard is in it, so the list does not bristle
 * with buttons; and its menu, where a connection is tested, the host edited, its details
 * shown, or it forgotten. On a host that reaches its hosts for a command at a time there is
 * no connection to show: the row says what the last connection came to, and offers the test.
 */
function SshHostRow(props: {
  openDetails: () => void;
  item: SshHostView;
  keeps: boolean;
  phone: boolean;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const testing = signal(false);
  const dialog = signal<"" | "edit" | "remove" | "pair">("");
  const hovered = signal(false);
  const focused = signal(false);
  const item = (): SshHostView => props.item;
  const status = () => sshStatus(item(), props.keeps);
  /** What the row says of the host: as it stood while a connection being brought up is still too young to be said of (DESIGN §12), then as it is. The button alone reads the host as it is, and is not to be pressed from the first moment. */
  const said = useSshSaid(item);
  const stood = () => sshStatus(said.host(), props.keeps);
  /** A test is said to be under way only once it has lasted a moment (DESIGN §12); the menu, and its item, are closed to it from the first moment all the same. */
  const testingShown = shownWhile(testing);
  /** Why it is not up: the last attempt's; else, on a host that keeps no connection, what the last test came to. */
  const failure = (): SshFailure | undefined =>
    props.keeps
      ? (said.host().connection?.failure ?? undefined)
      : (said.host().lastTest?.failure ?? undefined);
  /** The menu's item, and the lane while a test is said to be under way. */
  const testLabel = (): string =>
    uiText(testing() && testingShown() ? "sshTesting" : "sshTest");
  /** The lane says a connection is being tested in the place of the status. */
  const lane = (): { word: string | undefined; tone: SshTone | undefined } =>
    testing() && testingShown()
      ? { word: testLabel(), tone: undefined }
      : { word: stood().word, tone: stood().tone };
  /** The button keeps its place (so the row does not move), and shows itself when the row is hovered or focused; one that takes the connection down, or says it is coming up, is always there. */
  const shown = (): boolean =>
    status().verb === "disconnect" ||
    status().verb === "connecting" ||
    !canHover ||
    hovered() ||
    focused();

  /** Bring the connection up, or take it down; how it goes is read off the row afterwards. */
  async function toggle(): Promise<void> {
    const verb = status().verb;
    if (testing()) {
      return;
    }
    if (verb === "disconnect" && host.can("sshHosts.disconnect")) {
      await host.action(() =>
        host.call("sshHosts", "disconnect", { hostId: item().id }),
      );
    } else if (
      (verb === "connect" || verb === "reconnect" || verb === "retry") &&
      host.can("sshHosts.connect")
    ) {
      await host.action(() =>
        host.call("sshHosts", "connect", { hostId: item().id }),
      );
    }
  }
  /** Connect once; what came of it the row shows, and a toast says. */
  async function test(): Promise<void> {
    if (testing()) {
      return;
    }
    testing.set(true);
    const result = await host.action(() =>
      host.call<SshHostResults["test"]>("sshHosts", "test", {
        hostId: item().id,
      }),
    );
    testing.set(false);
    if (result === undefined) {
      return;
    }
    const why = result.host.lastTest?.failure;
    if (result.host.lastTest?.ok === true) {
      showToast({ title: uiText("sshTestOk"), tone: "green" });
    } else {
      showToast({
        title: uiText("sshTestFailed"),
        ...(why ? { body: `${why.text} ${why.next}` } : {}),
        tone: "red",
      });
    }
  }
  const canPairPhone = (): boolean =>
    host.address()?.local === true && host.can("relay.devboxPair");
  const actions = (): RowAction[] => {
    const out: RowAction[] = [];
    if (host.address()?.local === true && host.can("relay.devbox")) {
      for (const fallback of [true, false]) {
        out.push({
          label: uiText(fallback ? "devboxConnect" : "devboxSshOnly"),
          disabled: testing(),
          run: () => {
            void host.action(async () => {
              await openDevbox(host, item().id, fallback);
            });
          },
        });
      }
    }
    if (canPairPhone()) {
      out.push({
        label: uiText("devboxPairPhone"),
        disabled: testing(),
        run: () => {
          dialog.set("pair");
        },
      });
    }
    if (host.can("sshHosts.test")) {
      out.push({
        label: testLabel(),
        // Said of a host that is up, or being brought up, by its connection already.
        disabled: testing() || status().ready || status().verb === "connecting",
        run: () => void test(),
      });
    }
    if (host.can("sshHosts.update")) {
      out.push({
        label: uiText("sshEditDots"),
        run: () => {
          dialog.set("edit");
        },
      });
    }
    if (host.can("sshHosts.details")) {
      out.push({
        label: uiText("sshDetails"),
        run: props.openDetails,
      });
    }
    if (host.can("sshHosts.remove")) {
      out.push({
        label: uiText("sshRemoveDots"),
        apart: true,
        run: () => {
          dialog.set("remove");
        },
      });
    }
    return out;
  };
  const menuLabel = (): string =>
    uiText("sshHostActions", { name: item().name });
  const notes = (): string[] => sshConnectionNotes(said.host());
  const canOpen = (): boolean => host.can("sshHosts.details");

  /** The status and the button, together at the end of the row's first line, so what is said under it has the whole width; on a phone, on a line of their own under it. */
  const trailing = (): JSX.Element => (
    <View style={{ ...row, gap: space[8], flexShrink: 0, marginLeft: "auto" }}>
      <StatusWord
        word={lane().word}
        tone={lane().tone}
        running={!testing() && stood().verb === "connecting"}
      />
      {mainButton()}
    </View>
  );
  const meta = (): JSX.Element => (
    <View style={{ ...row, gap: space[4], flexShrink: 1, minWidth: 0 }}>
      {metaOf(item())}
    </View>
  );
  const mainButton = (): JSX.Element => (
    <If when={status().verb !== "none"}>
      <View
        testID={`ssh-host-action-${item().id}`}
        style={{
          flexShrink: 0,
          opacity: shown() ? 1 : 0,
          pointerEvents: shown() ? "auto" : "none",
        }}
      >
        <Button
          label={sshVerbLabel(stood().verb)}
          // Named for the host, as the menu's own Details is told apart from it.
          accessibilityLabel={
            stood().verb === "details"
              ? uiText("sshDetailsTitle", { name: item().name })
              : undefined
          }
          tone="plain"
          size={control.sm}
          disabled={status().verb === "connecting"}
          onPress={() => {
            if (status().verb === "details") {
              props.openDetails();
            } else {
              void toggle();
            }
          }}
        />
      </View>
    </If>
  );
  return (
    <>
      <SettingCell style={{ position: "relative" }}>
        <View
          testID={`ssh-host-row-${item().id}`}
          onFocusIn={() => {
            focused.set(true);
          }}
          onFocusOut={() => {
            focused.set(false);
          }}
          onMouseEnter={() => {
            hovered.set(true);
          }}
          onMouseLeave={() => {
            hovered.set(false);
          }}
          style={{
            paddingLeft: space[16],
            paddingTop: space[12],
            paddingBottom: space[12],
            paddingRight: space[16] + menuSize + space[8],
            gap: space[4],
          }}
        >
          <View style={{ ...row, gap: space[8] }}>
            <View
              role={canOpen() ? "button" : undefined}
              accessibilityLabel={canOpen() ? item().name : undefined}
              onPress={canOpen() ? props.openDetails : undefined}
              focusVisibleStyle={focusRing(c(), "inset")}
              hoverStyle={
                canOpen() ? { backgroundColor: c().selectedSoft } : undefined
              }
              style={{
                ...row,
                flex: 1,
                minWidth: 0,
                gap: space[8],
                cursor: canOpen() ? "pointer" : undefined,
              }}
            >
              <View style={{ width: space[24], alignItems: "center" }}>
                <Icon name="hardDrives" size={icon.md} tone="muted" />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                <Label lines={1}>{item().name}</Label>
                {meta()}
                <If when={item().resources}>
                  {(resources) => (
                    <MachineResourceSummary
                      resources={resources()}
                      testID={`ssh-summary-${item().id}`}
                    />
                  )}
                </If>
              </View>
            </View>
            <If when={!props.phone}>{trailing()}</If>
          </View>
          <If when={failure()}>
            {(why) => (
              <>
                <Selectable>
                  <Label variant="small" tone="red" weight={weight.regular}>
                    {why().text}
                  </Label>
                </Selectable>
                <View
                  style={{ ...row, gap: space[8], alignItems: "flex-start" }}
                >
                  <Selectable style={{ flex: 1, minWidth: 0 }}>
                    <Label variant="small" tone="muted">
                      {why().next}
                    </Label>
                  </Selectable>
                  {/* With no connection to bring up, the way to try again is right here. */}
                  <If when={!props.keeps && host.can("sshHosts.test")}>
                    <Button
                      label={uiText("sshTestAgain")}
                      tone="ghost"
                      size={control.sm}
                      labelTone="muted"
                      hoverTone="ink"
                      busy={testing()}
                      onPress={() => void test()}
                    />
                  </If>
                </View>
                {/* A changed key: the command for the user's own file, here and not only in Details. */}
                <If when={why().kind === "host-key" ? true : undefined}>
                  <ForgetKeyLine host={item()} />
                </If>
              </>
            )}
          </If>
          <If when={sshProgram(said.host())}>
            {(program) => (
              <>
                <Label
                  variant="small"
                  tone={program().tone}
                  weight={weight.regular}
                >
                  {program().title}
                </Label>
                {/* Why, and what to do: the host's sentences, as a connection's failure is shown. */}
                <If when={program().failure}>
                  {(why) => (
                    <Selectable>
                      <Label variant="small" tone="red" weight={weight.regular}>
                        {why().text}
                      </Label>
                      <Label variant="small" tone="muted">
                        {why().next}
                      </Label>
                    </Selectable>
                  )}
                </If>
              </>
            )}
          </If>
          <Each of={notes()} key={(line) => line}>
            {(line) => (
              <Selectable>
                <Label variant="small" tone="muted">
                  {line()}
                </Label>
              </Selectable>
            )}
          </Each>
        </View>
        <If when={props.phone}>
          <View
            style={{
              paddingLeft: space[16],
              paddingRight: space[16],
              paddingBottom: space[8],
            }}
          >
            {trailing()}
          </View>
        </If>
        <View
          style={{ position: "absolute", top: space[12], right: space[16] }}
        >
          <ActionMenu
            label={menuLabel()}
            sheetTitle={menuLabel()}
            disabled={testing()}
            triggerStyle={{
              minWidth: menuSize,
              width: menuSize,
              height: menuSize,
              paddingHorizontal: 0,
            }}
            triggerHoverStyle={{ backgroundColor: c().border }}
          >
            <Each of={actions()} key={(entry) => entry.label}>
              {(entry, index) => (
                <>
                  <If when={index() > 0 && entry().apart}>
                    <MenuRule
                      style={{
                        height: 1,
                        marginVertical: space[4],
                        backgroundColor: c().border,
                      }}
                    />
                  </If>
                  <ActionItem
                    label={entry().label}
                    disabled={entry().disabled}
                    onSelect={entry().run}
                  />
                </>
              )}
            </Each>
          </ActionMenu>
        </View>
      </SettingCell>
      <If when={dialog() === "pair" && canPairPhone()}>
        <DevboxPairing
          hostId={item().id}
          name={item().name}
          onClose={() => {
            dialog.set("");
          }}
        />
      </If>
      <If when={dialog() === "edit"}>
        <SshHostForm
          phone={props.phone}
          editing={item()}
          onClose={() => {
            dialog.set("");
          }}
        />
      </If>
      <If when={dialog() === "remove"}>
        <RemoveSshHost
          phone={props.phone}
          item={item()}
          onClose={() => {
            dialog.set("");
          }}
        />
      </If>
    </>
  );
}

/**
 * Forgetting a host: what it comes to, said before it does — nothing is removed on the computer,
 * the sessions there go on, the projects leave and the groups and tasks stay — and how many
 * projects left once it has (the count is the host's, known only then).
 */
function RemoveSshHost(props: {
  item: SshHostView;
  phone: boolean;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const busy = signal(false);
  // A refusal is said where every action's is (`host.action`).
  async function remove(): Promise<void> {
    if (busy()) {
      return;
    }
    busy.set(true);
    const result = await host.action(() =>
      host.call<SshHostResults["remove"]>("sshHosts", "remove", {
        hostId: props.item.id,
      }),
    );
    busy.set(false);
    if (result === undefined) {
      return;
    }
    // What left the list with it, in the host's count (known only now): one, or more than one.
    showToast({
      title: uiText("sshHostForgotten", { name: props.item.name }),
      ...(result.projects > 0
        ? {
            body: uiText(
              result.projects === 1 ? "sshRemoveProject" : "sshRemoveProjects",
              { count: result.projects },
            ),
          }
        : {}),
      tone: "blue",
    });
    props.onClose();
  }
  return (
    <ConfirmDialog
      title={uiText("sshRemoveTitle")}
      description={
        uiText("sshRemoveDescription", { name: props.item.name }) +
        // A host that is connected has a connection, which is closed; one that is not has none.
        (props.item.connection?.status === "connected"
          ? ` ${uiText("sshRemoveCloses")}`
          : "")
      }
      confirmLabel={uiText("sshRemoveDots")}
      tone="danger"
      phone={props.phone}
      busy={busy()}
      onConfirm={() => void remove()}
      onClose={props.onClose}
    />
  );
}

/** The hosts of one source, under a heading that counts them; nothing when there are none. */
function SshGroup(props: {
  title: string;
  hosts: SshHostView[];
  onDetails: (id: string) => void;
  keeps: boolean;
  phone: boolean;
}): JSX.Element {
  const c = colors();
  return (
    <If when={props.hosts.length > 0}>
      <SettingCell
        style={{
          ...row,
          height: space[32],
          paddingHorizontal: space[16],
          gap: space[8],
          backgroundColor: c().surface,
        }}
      >
        <Label
          variant="caption"
          tone="mutedInk"
          weight={weight.medium}
          lines={1}
        >
          {props.title}
        </Label>
        <Label variant="caption" tone="muted">
          {props.hosts.length}
        </Label>
      </SettingCell>
      <Each of={props.hosts} key={(one) => one.id}>
        {(one) => (
          <SshHostRow
            openDetails={() => {
              props.onDetails(one().id);
            }}
            item={one()}
            keeps={props.keeps}
            phone={props.phone}
          />
        )}
      </Each>
    </If>
  );
}

/** The SSH part of Machines shares the page's scroll and filters only its own rows. */
export function SshHostsSection(props: {
  hosts: SshHostView[];
  onDetails: (id: string) => void;
  layout: Layout;
}): JSX.Element {
  const host = useHost();
  const text = useText();
  const c = colors();
  const hosts = (): SshHostView[] => props.hosts;
  const keeps = useSshConnections();
  const adding = signal(false);
  const syncing = signal(false);
  const filter = signal("");
  const phone = (): boolean => props.layout === "phone";
  /** What the filter leaves, by name or address. */
  const table = createDataTable({
    source: hosts,
    query: filter,
    fields: (item) => [item.name, sshAddress(item)],
    compare: compareByName,
  });
  const shown = table.rows;
  /** Every alias of the config not added yet, brought in at once; nothing to do is said too. */
  async function sync(): Promise<void> {
    if (syncing() || !host.can("sshHosts.configHosts")) {
      return;
    }
    syncing.set(true);
    const config = await host.action(() =>
      host.call<SshHostResults["configHosts"]>("sshHosts", "configHosts", {}),
    );
    const aliases = (config?.hosts ?? [])
      .filter((one) => !one.alreadyAdded && one.previouslyRemoved !== true)
      .map((one) => one.alias);
    if (config === undefined || aliases.length === 0) {
      syncing.set(false);
      if (config !== undefined) {
        showToast({ title: uiText("sshAlreadyInSync"), tone: "blue" });
      }
      return;
    }
    const result = await host.action(() =>
      host.call<SshHostResults["importConfig"]>("sshHosts", "importConfig", {
        aliases,
      }),
    );
    syncing.set(false);
    if (result !== undefined) {
      showToast({
        title: uiText(result.added === 1 ? "sshSyncedOne" : "sshSynced", {
          count: result.added,
        }),
        tone: "green",
      });
    }
  }
  const tall = (): boolean => props.layout !== "desktop";
  const actionSize = (): 28 | undefined => (tall() ? control.md : undefined);
  const actionStyle = (): { paddingHorizontal: 12; gap: 4 } | undefined =>
    tall() ? { paddingHorizontal: space[12], gap: space[4] } : undefined;
  /** The page's two actions. A phone has not the width for them beside the title: they go under it. */
  const actions = (): JSX.Element => (
    <>
      <If
        when={
          host.can("sshHosts.importConfig") && host.can("sshHosts.configHosts")
        }
      >
        <Button
          label={uiText("sshSyncConfig")}
          icon="refresh"
          spinIcon
          size={actionSize()}
          style={actionStyle()}
          disabled={syncing()}
          onPress={() => void sync()}
        />
      </If>
      <If when={host.can("sshHosts.add")}>
        <Button
          label={uiText("sshAddHost")}
          icon="plus"
          size={actionSize()}
          style={actionStyle()}
          onPress={() => {
            adding.set(true);
          }}
        />
      </If>
    </>
  );
  const sshCountLabel = (): string | undefined =>
    hosts().length > 0 && hosts().length < filterFrom
      ? uiText(hosts().length === 1 ? "sshHostsCountOne" : "sshHostsCount", {
          count: hosts().length,
        })
      : undefined;
  return (
    <>
      <View
        style={{
          ...row,
          paddingHorizontal: space[16],
          paddingTop: space[12],
          paddingBottom: space[8],
          gap: space[8],
          flexWrap: "wrap",
        }}
      >
        <View
          style={{
            ...row,
            alignItems: "baseline",
            flex: 1,
            minWidth: 0,
            gap: space[8],
          }}
        >
          <Label
            variant="small"
            tone="mutedInk"
            weight={weight.medium}
            lines={1}
          >
            {text("sshHosts")}
          </Label>
          <If when={sshCountLabel()}>
            {(countText) => (
              <Label variant="caption" tone="muted" lines={1}>
                {countText()}
              </Label>
            )}
          </If>
        </View>
        <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
          <If when={hosts().length >= filterFrom || !!filter()}>
            <SearchField
              label={uiText("sshFilterHosts")}
              placeholder={uiText("sshFilterHosts")}
              value={filter()}
              compact
              onChange={filter.set}
              style={{
                width: phone() ? filterWidth.phone : filterWidth.desktop,
              }}
              inputStyle={{
                backgroundColor: c().canvas,
              }}
            />
          </If>
          <If when={!tall()}>{actions()}</If>
        </View>
      </View>
      <If when={tall()}>
        <View
          style={{
            ...row,
            justifyContent: "flex-end",
            gap: space[8],
            paddingHorizontal: space[16],
            paddingBottom: space[8],
            flexWrap: "wrap",
          }}
        >
          {actions()}
        </View>
      </If>
      <SettingGroup>
        <If when={hosts().length > 1 || !!filter()}>
          <SettingCell>
            <DataTableToolbar
              count={shown().length}
              total={hosts().length}
              query={filter()}
              clear={() => {
                filter.set("");
              }}
              order={table.order()}
              onSort={table.cycleOrder}
            />
          </SettingCell>
        </If>
        <If
          when={hosts().length}
          else={
            <SettingCell>
              <EmptyState
                size="row"
                status="empty"
                loading={null}
                error={null}
                empty={{
                  title: uiText("sshNoHostsYet"),
                }}
                style={emptyStyle}
              />
            </SettingCell>
          }
        >
          <If when={shown().length === 0}>
            <SettingCell>
              <EmptyState
                size="row"
                status="empty"
                loading={null}
                error={null}
                empty={{ title: uiText("sshNoHostsMatch") }}
                announce
                style={emptyStyle}
              />
            </SettingCell>
          </If>
          <SshGroup
            onDetails={props.onDetails}
            title={uiText("sshFromConfigGroup")}
            hosts={shown().filter((one) => one.source === "ssh-config")}
            keeps={keeps()}
            phone={phone()}
          />
          <SshGroup
            onDetails={props.onDetails}
            title={uiText("sshManualGroup")}
            hosts={shown().filter((one) => one.source === "manual")}
            keeps={keeps()}
            phone={phone()}
          />
        </If>
      </SettingGroup>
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

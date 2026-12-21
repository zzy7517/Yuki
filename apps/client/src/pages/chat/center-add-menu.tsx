import type {
  WorkspaceSessionInfo,
  WorkspaceTarget,
  WorkspaceTerminalInfo,
} from "@eta/client-contracts";
import { cleanup, signal, View } from "nsh";
import { colors, focusRing, Icon, Label, row } from "../../components";
import {
  canHover,
  inSheet,
  MenuFrame,
  MenuRow,
  MenuRule,
  touchRow,
  touchScreen,
  touchSlop,
} from "../../components/menu";
import { control, icon, radius, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { hint } from "../../ui";
import { logProblem } from "../../services/problem-text";
import { workspaceProblem } from "./workspace-policy";
import {
  targetKey,
  numberForSession,
  numberForTerminal,
  type CenterTabsController,
  type CenterTerminalTab,
} from "./center-tabs-state";

/** Anchored popup width for the `+` menu. */
// design-value: action menu popup width for terminal and temporary session labels
const addMenuWidth = 220;
const sheetRowHeight = 52;
const desktopRowHeight = 32;

export function CenterAddMenu(props: {
  controller: CenterTabsController;
  target: () => WorkspaceTarget | undefined;
  rootPath: () => string | undefined;
}) {
  const host = useHost();
  let disposed = false;
  cleanup(() => {
    disposed = true;
  });
  const c = colors();
  const addOpen = signal(false);
  const creating = signal(false);
  const banner = props.controller.banner;
  const backgroundTerminals = signal<WorkspaceTerminalInfo[]>([]);
  const backgroundSessions = signal<WorkspaceSessionInfo[]>([]);

  const canTerminal = () =>
    Boolean(props.target()) && host.can("taskWorkspace.terminalOpen");
  const canTempSession = () =>
    Boolean(props.target()?.taskId) && host.can("taskWorkspace.sessionCreate");
  const showAddMenu = () => canTerminal() || canTempSession();

  const listedScope = signal("");
  const sameScope = () => {
    const current = props.target();
    return current && targetKey(current) === listedScope();
  };
  let generation = 0;
  async function refreshAddMenu() {
    const request = ++generation;
    backgroundTerminals.set([]);
    backgroundSessions.set([]);
    const target = props.target();
    listedScope.set(target ? targetKey(target) : "");
    if (target && canTerminal() && host.can("taskWorkspace.terminalList")) {
      try {
        const listed = await host.call("taskWorkspace", "terminalList", target);
        if (request !== generation) return;
        backgroundTerminals.set(listed.terminals.filter((one) => one.open));
      } catch {
        if (request !== generation) return;
      }
    }
    if (
      target?.taskId &&
      canTempSession() &&
      host.can("taskWorkspace.sessionList")
    ) {
      try {
        const listed = await host.call("taskWorkspace", "sessionList", target);
        if (request !== generation) return;
        backgroundSessions.set(listed.sessions);
      } catch {
        if (request !== generation) return;
      }
    }
  }

  async function openNewTerminal() {
    const target = props.target();
    if (!target || !canTerminal() || creating()) return;
    const rootPath = props.rootPath();
    creating.set(true);
    banner.set("");
    try {
      const opened = await host.call("taskWorkspace", "terminalOpen", target);
      props.controller.openTerminal({
        target,
        terminalId: opened.terminalId,
        rootPath,
      });
    } catch (error) {
      logProblem(error);
      banner.set(workspaceProblem(error));
    } finally {
      creating.set(false);
    }
  }

  async function openNewTempSession() {
    const target = props.target();
    if (!target?.taskId || !canTempSession() || creating()) return;
    const origin = host.address()?.origin;
    creating.set(true);
    banner.set("");
    try {
      const created = await host.call("taskWorkspace", "sessionCreate", target);
      if (host.address()?.origin !== origin) return;
      const current = !disposed && props.target();
      if (
        !current ||
        targetKey(target) !== targetKey(current) ||
        !canTempSession()
      ) {
        if (created.session.draft && host.can("taskWorkspace.sessionDiscard"))
          await host.call("taskWorkspace", "sessionDiscard", {
            taskId: created.session.taskId,
            conversationId: created.session.conversationId,
          });
        return;
      }
      props.controller.openSession(created.session);
    } catch (error) {
      logProblem(error);
      banner.set(workspaceProblem(error));
    } finally {
      creating.set(false);
    }
  }

  const detachedTerminals = () => {
    if (!sameScope() || !canTerminal()) return [];
    const openIds = new Set(
      props.controller
        .tabs()
        .filter((one): one is CenterTerminalTab => one.kind === "terminal")
        .map((one) => one.terminalId),
    );
    return backgroundTerminals().filter((one) => !openIds.has(one.terminalId));
  };

  const detachedSessions = () => {
    if (!sameScope() || !canTempSession()) return [];
    const openIds = new Set(
      props.controller
        .tabs()
        .filter((one) => one.kind === "session")
        .map((one) => one.conversationId),
    );
    return backgroundSessions().filter(
      (one) => !openIds.has(one.conversationId),
    );
  };

  const menuRowStyle = () => ({
    ...row,
    gap: space[8],
    paddingHorizontal: inSheet() ? space[16] : space[12],
    minHeight: inSheet()
      ? sheetRowHeight
      : touchScreen
        ? touchRow
        : desktopRowHeight,
  });

  return (
    <If when={showAddMenu()}>
      <MenuFrame
        align="end"
        disabled={creating()}
        onOpenChange={(open) => {
          addOpen.set(open);
          if (open) void refreshAddMenu();
        }}
        popupStyle={{
          width: addMenuWidth,
          paddingVertical: space[4],
          borderWidth: 1,
          borderColor: c().strong,
          backgroundColor: c().canvas,
        }}
        trigger={
          <View
            testID="center-tab-add"
            role="button"
            accessibilityLabel={uiText("centerTabAdd")}
            tooltip={hint(uiText("centerTabAdd"), c)}
            accessibilityState={{
              expanded: addOpen(),
              disabled: creating(),
            }}
            hitSlop={touchSlop(control.md)}
            hoverStyle={
              canHover ? { backgroundColor: c().selectedSoft } : undefined
            }
            focusVisibleStyle={focusRing(c())}
            style={{
              width: control.md,
              height: control.md,
              borderRadius: radius.md,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: addOpen() ? c().selected : "transparent",
              cursor: creating() ? "default" : "pointer",
              flexShrink: 0,
            }}
          >
            <Icon name="plus" size={icon.md} tone="mutedInk" />
          </View>
        }
      >
        <If when={canTerminal()}>
          <MenuRow
            label={uiText("centerAddTerminal")}
            style={menuRowStyle()}
            onSelect={() => void openNewTerminal()}
          >
            <Icon name="terminal" size={icon.md} tone="muted" />
            <Label variant="small" style={{ flex: 1 }}>
              {uiText("centerAddTerminal")}
            </Label>
          </MenuRow>
        </If>
        <If when={canTempSession()}>
          <MenuRow
            label={uiText("centerAddTempSession")}
            style={menuRowStyle()}
            onSelect={() => void openNewTempSession()}
          >
            <Icon name="chat" size={icon.md} tone="muted" />
            <Label variant="small" style={{ flex: 1 }}>
              {uiText("centerAddTempSession")}
            </Label>
          </MenuRow>
        </If>
        <If when={detachedTerminals().length > 0}>
          <MenuRule style={{ height: 1, backgroundColor: c().border }} />
          <Each of={detachedTerminals()} key={(item) => item.terminalId}>
            {(item) => {
              const num = numberForTerminal(
                props.controller.record,
                item().terminalId,
              );
              const text = uiText("centerExistingTerminal", {
                index: num,
              });
              return (
                <MenuRow
                  label={text}
                  style={menuRowStyle()}
                  onSelect={() => {
                    const target = props.target();
                    if (!target) return;
                    props.controller.openTerminal({
                      target,
                      terminalId: item().terminalId,
                      rootPath: props.rootPath(),
                    });
                  }}
                >
                  <Icon name="terminal" size={icon.sm} tone="muted" />
                  <Label variant="small" lines={1} style={{ flex: 1 }}>
                    {text}
                  </Label>
                </MenuRow>
              );
            }}
          </Each>
        </If>
        <If when={detachedSessions().length > 0}>
          <MenuRule style={{ height: 1, backgroundColor: c().border }} />
          <Each of={detachedSessions()} key={(item) => item.conversationId}>
            {(item) => {
              const num = numberForSession(
                props.controller.record,
                item().conversationId,
              );
              const displayName = uiText("centerTempSessionName", {
                index: num,
              });
              const text = uiText("centerReopenTempSession", {
                name: displayName,
              });
              return (
                <MenuRow
                  label={text}
                  style={menuRowStyle()}
                  onSelect={() => props.controller.openSession(item())}
                >
                  <Icon name="chat" size={icon.sm} tone="muted" />
                  <Label variant="small" lines={1} style={{ flex: 1 }}>
                    {text}
                  </Label>
                </MenuRow>
              );
            }}
          </Each>
        </If>
      </MenuFrame>
    </If>
  );
}

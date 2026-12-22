import type {
  WorkspaceSessionInfo,
  WorkspaceTarget,
} from "@yuki/client-contracts";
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
import { hostIdentity } from "../../services/host-storage-key";
import { hint } from "../../ui";
import { logProblem } from "../../services/problem-text";
import { taskSessionLabel } from "./task-sessions";
import { workspaceProblem } from "./workspace-policy";
import { targetKey, type CenterTabsController } from "./center-tabs-state";

/** Anchored popup widths for the `+` menu (compact for primary actions, wider with session names). */
const addMenuWidth = 184;
const addMenuWideWidth = 220;
const sheetRowHeight = 52;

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
  const backgroundSessions = signal<WorkspaceSessionInfo[]>([]);

  const canTerminal = () =>
    Boolean(props.target()) && host.can("taskWorkspace.terminalOpen");
  const canTempSession = () =>
    Boolean(props.target()?.taskId) && host.can("taskWorkspace.sessionCreate");
  const showAddMenu = () => canTerminal() || canTempSession();
  // When opening a terminal is the only possible action, click directly instead of showing a
  // single-item popup menu.
  const directTerminal = () => canTerminal() && !canTempSession();

  const listedScope = signal("");
  const sameScope = () => {
    const current = props.target();
    return current && targetKey(current) === listedScope();
  };
  let generation = 0;
  async function refreshAddMenu() {
    const request = ++generation;
    const target = props.target();
    const nextScope = target ? targetKey(target) : "";
    if (nextScope !== listedScope()) {
      backgroundSessions.set([]);
      listedScope.set(nextScope);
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
      } catch (error) {
        if (request !== generation) return;
        // Read failure is unknown, never "empty": keep the previous list and surface the error.
        logProblem(error);
        banner.set(workspaceProblem(error));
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
    const origin = hostIdentity(host.address());
    creating.set(true);
    banner.set("");
    try {
      const created = await host.call("taskWorkspace", "sessionCreate", target);
      if (hostIdentity(host.address()) !== origin) return;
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
    minHeight: inSheet() ? sheetRowHeight : touchScreen ? touchRow : control.lg,
  });

  const triggerStyle = (pressed: boolean) => ({
    width: control.md,
    height: control.md,
    borderRadius: radius.md,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    backgroundColor: pressed ? c().selected : "transparent",
    cursor: creating() ? ("default" as const) : ("pointer" as const),
    flexShrink: 0,
  });

  return (
    <If when={showAddMenu()}>
      <If
        when={!directTerminal()}
        else={
          <View
            testID="center-tab-add"
            role="button"
            accessibilityLabel={uiText("centerNewTerminal")}
            tooltip={hint(uiText("centerNewTerminal"), c)}
            accessibilityState={{
              disabled: creating(),
            }}
            hitSlop={touchSlop(control.md)}
            hoverStyle={
              canHover && !creating()
                ? { backgroundColor: c().selectedSoft }
                : undefined
            }
            focusVisibleStyle={focusRing(c())}
            onPress={() => void openNewTerminal()}
            style={triggerStyle(false)}
          >
            <Icon name="terminal" size={icon.md} tone="mutedInk" />
          </View>
        }
      >
        <MenuFrame
          align="end"
          offset={space[4]}
          margin={space[8]}
          disabled={creating()}
          onOpenChange={(open) => {
            addOpen.set(open);
            if (open) void refreshAddMenu();
          }}
          popupStyle={{
            width:
              detachedSessions().length > 0 ? addMenuWideWidth : addMenuWidth,
            paddingVertical: space[4],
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
              style={triggerStyle(addOpen())}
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
              <Icon name="terminal" size={icon.sm} tone="muted" />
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
              <Icon name="chat" size={icon.sm} tone="muted" />
              <Label variant="small" style={{ flex: 1 }}>
                {uiText("centerAddTempSession")}
              </Label>
            </MenuRow>
          </If>
          <If when={detachedSessions().length > 0}>
            <MenuRule
              style={{
                height: 1,
                marginVertical: space[4],
                backgroundColor: c().border,
              }}
            />
            <Each of={detachedSessions()} key={(item) => item.conversationId}>
              {(item) => {
                const text = () =>
                  uiText("centerReopenTempSession", {
                    name: taskSessionLabel(host, item()),
                  });
                return (
                  <MenuRow
                    label={text()}
                    style={menuRowStyle()}
                    onSelect={() => props.controller.openSession(item())}
                  >
                    <Icon name="chat" size={icon.sm} tone="muted" />
                    <Label variant="small" lines={1} style={{ flex: 1 }}>
                      {text()}
                    </Label>
                  </MenuRow>
                );
              }}
            </Each>
          </If>
        </MenuFrame>
      </If>
    </If>
  );
}

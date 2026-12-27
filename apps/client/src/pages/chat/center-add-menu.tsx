import {
  type ConversationResults,
  type ConversationSummary,
  type WorkspaceBrowserInfo,
  type WorkspaceTarget,
} from "@yuki/client-contracts";
import { cleanup, signal, View, type JSX } from "nsh";

import { inSheet, MenuFrame, MenuRow, MenuRule } from "../../ui/menu-frame";
import { canHover, touchRow, touchScreen, touchSlop } from "../../ui/pointer";

import { uiText } from "../../i18n";
import { registerConversationDraft } from "../../services/conversation-drafts";
import { useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";
import { logProblem } from "../../services/problem-text";
import {
  hint,
  colors,
  focusRing,
  Icon,
  Label,
  row,
  control,
  icon,
  radius,
  space,
} from "../../ui";
import { browserProblem, browserTabDisplayTitle } from "./browser-session";
import {
  sessionInputFromConversation,
  targetKey,
  type CenterTabsController,
} from "./center-tabs-state";
import { workspaceProblem } from "./workspace-policy";

/** Anchored popup widths for the `+` menu (compact for primary actions, wider with session names). */
const addMenuWidth = 184;
const addMenuWideWidth = 220;
const sheetRowHeight = 52;

export function CenterAddMenu(props: {
  controller: CenterTabsController;
  target: () => WorkspaceTarget | undefined;
  rootPath: () => string | undefined;
}): JSX.Element {
  const host = useHost();
  let disposed = false;
  cleanup(() => {
    disposed = true;
  });
  const c = colors();
  const addOpen = signal(false);
  const creating = signal(false);
  const defaultNodeLabel = signal("");
  const openBrowsers = signal<readonly WorkspaceBrowserInfo[]>([]);
  const banner = props.controller.banner;
  let browserProbeSeq = 0;

  const canTerminal = (): boolean =>
    Boolean(props.target()) && host.can("taskWorkspace.terminalOpen");
  const canBrowser = (): boolean =>
    Boolean(props.target()) && host.can("taskWorkspace.browserOpen");
  const canBrowserNodes = (): boolean =>
    canBrowser() && host.can("taskWorkspace.browserNodes");
  const canBrowserList = (): boolean =>
    canBrowser() && host.can("taskWorkspace.browserList");
  const usesUnifiedCreate = (): boolean =>
    host.can("conversations.discardDraft") && host.can("conversations.create");
  const canFreeChat = (): boolean =>
    Boolean(props.target()?.taskId) &&
    (usesUnifiedCreate() || host.can("taskWorkspace.sessionCreate"));
  const showAddMenu = (): boolean =>
    canTerminal() || canFreeChat() || canBrowser();
  // When opening a terminal is the only possible action, click directly instead of showing a
  // single-item popup menu.
  const directTerminal = (): boolean =>
    canTerminal() && !canFreeChat() && !canBrowser();

  function loadBrowserChoices(): void {
    const target = props.target();
    if (!target) {
      return;
    }
    const seq = ++browserProbeSeq;
    const origin = hostIdentity(host.address());
    const key = targetKey(target);
    const current = (): boolean | undefined => {
      const now = !disposed && props.target();
      return (
        seq === browserProbeSeq &&
        hostIdentity(host.address()) === origin &&
        now &&
        targetKey(now) === key
      );
    };
    defaultNodeLabel.set("");
    if (canBrowserNodes()) {
      void host
        .call("taskWorkspace", "browserNodes", { ...target, refresh: true })
        .then(({ nodes, defaultNodeId }) => {
          if (current() !== true) {
            return;
          }
          const node =
            nodes.find((one) => one.nodeId === defaultNodeId) ??
            nodes.find((one) => one.isWorkspaceDefault);
          defaultNodeLabel.set(node?.label ?? "");
        })
        .catch(() => {
          // Discovery is advisory. The host resolves the workspace default on open.
        });
    }
    openBrowsers.set([]);
    if (canBrowserList()) {
      void host
        .call("taskWorkspace", "browserList", target)
        .then((reply) => {
          if (current() === true) {
            openBrowsers.set(reply.browsers);
          }
        })
        .catch(() => {});
    }
  }

  async function openNewBrowser(): Promise<void> {
    const target = props.target();
    if (!target || !canBrowser() || creating()) {
      return;
    }
    const origin = hostIdentity(host.address());
    creating.set(true);
    banner.set("");
    try {
      const opened = await host.call("taskWorkspace", "browserOpen", target);
      if (hostIdentity(host.address()) !== origin) {
        return;
      }
      const current = !disposed && props.target();
      if (!current || targetKey(target) !== targetKey(current)) {
        if (host.can("taskWorkspace.browserClose")) {
          void host
            .call("taskWorkspace", "browserClose", {
              ...target,
              browserId: opened.browser.browserId,
            })
            .catch(() => {});
        }
        return;
      }
      props.controller.openBrowser({
        target,
        browser: opened.browser,
      });
    } catch (error) {
      logProblem(error);
      banner.set(browserProblem(error));
    } finally {
      creating.set(false);
    }
  }

  const detachedBrowsers = (): WorkspaceBrowserInfo[] => {
    if (!canBrowser()) {
      return [];
    }
    const mountedIds = new Set(
      props.controller
        .tabs()
        .filter((one) => one.kind === "browser")
        .map((one) => one.browserId),
    );
    return openBrowsers().filter(
      (one) => one.open && !mountedIds.has(one.browserId),
    );
  };

  async function openNewTerminal(): Promise<void> {
    const target = props.target();
    if (!target || !canTerminal() || creating()) {
      return;
    }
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

  function taskMachineId(taskId: string): string | undefined {
    const task = host.tasks().find((one) => one.id === taskId);
    if (
      task?.machineId !== undefined &&
      task?.machineId !== null &&
      task?.machineId !== ""
    ) {
      return task.machineId;
    }
    const project =
      task?.projectId !== undefined &&
      task?.projectId !== null &&
      task?.projectId !== ""
        ? host.projects().find((one) => one.id === task.projectId)
        : undefined;
    return project?.machineId ?? undefined;
  }

  async function openNewFreeChat(): Promise<void> {
    const target = props.target();
    if (
      target?.taskId === undefined ||
      target?.taskId === "" ||
      !canFreeChat() ||
      creating()
    ) {
      return;
    }
    const origin = hostIdentity(host.address());
    creating.set(true);
    banner.set("");
    try {
      if (usesUnifiedCreate()) {
        const created = await host.call<ConversationResults["create"]>(
          "conversations",
          "create",
          {
            workspaceTask: {
              taskId: target.taskId,
              ...(target.directoryId !== undefined && target.directoryId !== ""
                ? { directoryId: target.directoryId }
                : {}),
            },
            draft: true,
          },
        );
        if (hostIdentity(host.address()) !== origin) {
          return;
        }
        const current = !disposed && props.target();
        if (
          !current ||
          targetKey(target) !== targetKey(current) ||
          !canFreeChat()
        ) {
          if (created.draft && host.can("conversations.discardDraft")) {
            await host.call("conversations", "discardDraft", {
              conversationId: created.conversation.id,
            });
          }
          return;
        }
        const directoryId =
          created.conversation.workspaceTask?.directoryId ??
          target.directoryId ??
          created.conversation.directoryIds?.[0] ??
          "";
        const machineId = taskMachineId(target.taskId);
        const agentId =
          created.conversation.stewardId ??
          created.conversation.leaderId ??
          undefined;
        if (created.draft && origin !== undefined && origin !== "") {
          registerConversationDraft(origin, {
            id: created.conversation.id,
            summary: created.conversation,
            workspaceTask: {
              taskId: target.taskId,
              directoryId,
              machineId,
              agentId,
            },
          });
        }
        props.controller.openSession({
          conversationId: created.conversation.id,
          taskId: target.taskId,
          directoryId,
          machineId,
          name: created.conversation.name,
          nameSource: created.conversation.nameSource,
          agentId,
          draft: created.draft,
        });
        return;
      }
      const created = await host.call("taskWorkspace", "sessionCreate", target);
      if (hostIdentity(host.address()) !== origin) {
        return;
      }
      const current = !disposed && props.target();
      if (
        !current ||
        targetKey(target) !== targetKey(current) ||
        !canFreeChat()
      ) {
        if (created.session.draft && host.can("taskWorkspace.sessionDiscard")) {
          await host.call("taskWorkspace", "sessionDiscard", {
            taskId: created.session.taskId,
            conversationId: created.session.conversationId,
          });
        }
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

  /** Closed task-workspace free chats read directly from `host.conversations()` (no extra RPC). */
  const detachedChats = (): ConversationSummary[] => {
    const taskId = props.target()?.taskId;
    if (taskId === undefined || taskId === "" || !canFreeChat()) {
      return [];
    }
    const openIds = new Set(
      props.controller
        .tabs()
        .filter((one) => one.kind === "session")
        .map((one) => one.conversationId),
    );
    return host
      .conversations()
      .filter(
        (chat) =>
          !chat.archived &&
          chat.kind === "group" &&
          chat.workspaceTask?.taskId === taskId &&
          !openIds.has(chat.id),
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
          onOpenChange={(next) => {
            addOpen.set(next);
            if (next) {
              loadBrowserChoices();
            }
          }}
          popupStyle={{
            width:
              detachedChats().length > 0 || detachedBrowsers().length > 0
                ? addMenuWideWidth
                : addMenuWidth,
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
          <If when={canFreeChat()}>
            <MenuRow
              label={uiText("centerAddFreeChat")}
              style={menuRowStyle()}
              onSelect={() => void openNewFreeChat()}
            >
              <Icon name="chat" size={icon.sm} tone="muted" />
              <Label variant="small" style={{ flex: 1 }}>
                {uiText("centerAddFreeChat")}
              </Label>
            </MenuRow>
          </If>
          <If when={canBrowser()}>
            <MenuRow
              label={uiText("centerAddBrowser")}
              style={menuRowStyle()}
              onSelect={() => void openNewBrowser()}
            >
              <Icon name="globe" size={icon.sm} tone="muted" />
              <Label variant="small" style={{ flex: 1 }}>
                {uiText("centerAddBrowser")}
              </Label>
              <If when={defaultNodeLabel()}>
                {(label) => (
                  <Label
                    variant="caption"
                    tone="muted"
                    lines={1}
                    style={{ flexShrink: 1 }}
                  >
                    {label()}
                  </Label>
                )}
              </If>
            </MenuRow>
          </If>
          <If when={detachedBrowsers().length > 0}>
            <MenuRule
              style={{
                height: 1,
                marginVertical: space[4],
                backgroundColor: c().border,
              }}
            />
            <Each of={detachedBrowsers()} key={(item) => item.browserId}>
              {(item) => {
                const title = (): string => browserTabDisplayTitle(item(), 1);
                const text = (): string =>
                  uiText("centerReopenBrowser", { title: title() });
                return (
                  <MenuRow
                    label={text()}
                    style={menuRowStyle()}
                    onSelect={() => {
                      const target = props.target();
                      if (target) {
                        props.controller.openBrowser({
                          target,
                          browser: item(),
                        });
                      }
                    }}
                  >
                    <Icon name="globe" size={icon.sm} tone="muted" />
                    <Label variant="small" lines={1} style={{ flex: 1 }}>
                      {text()}
                    </Label>
                  </MenuRow>
                );
              }}
            </Each>
          </If>
          <If when={detachedChats().length > 0}>
            <MenuRule
              style={{
                height: 1,
                marginVertical: space[4],
                backgroundColor: c().border,
              }}
            />
            <Each of={detachedChats()} key={(item) => item.id}>
              {(item) => {
                const text = (): string =>
                  uiText("centerReopenFreeChat", { name: item().name });
                return (
                  <MenuRow
                    label={text()}
                    style={menuRowStyle()}
                    onSelect={() => {
                      const taskId = props.target()?.taskId;
                      const input = sessionInputFromConversation(
                        item(),
                        taskId !== undefined && taskId !== ""
                          ? taskMachineId(taskId)
                          : undefined,
                      );
                      if (input) {
                        props.controller.openSession(input);
                      }
                    }}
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

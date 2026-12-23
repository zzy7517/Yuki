import {
  BROWSER_DEFAULT_PROFILE,
  isValidBrowserProfileName,
  type BrowserNodeView,
  type BrowserProfileSpec,
  type ConversationResults,
  type ConversationSummary,
  type WorkspaceBrowserInfo,
  type WorkspaceTarget,
} from "@yuki/client-contracts";
import { cleanup, signal, View, type ViewStyle } from "nsh";
import { colors, focusRing, Icon, Label, row } from "../../components";
import {
  canHover,
  inSheet,
  MenuFrame,
  MenuRow,
  MenuRule,
  MenuSub,
  touchRow,
  touchScreen,
  touchSlop,
  useMenu,
} from "../../components/menu";
import { control, icon, radius, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { registerConversationDraft } from "../../services/conversation-drafts";
import { useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";
import { logProblem } from "../../services/problem-text";
import { FieldDialog, hint } from "../../ui";
import {
  browserSavedProfiles,
  rememberBrowserProfile,
} from "./browser-profiles";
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
}) {
  const host = useHost();
  let disposed = false;
  cleanup(() => {
    disposed = true;
  });
  const c = colors();
  const addOpen = signal(false);
  const creating = signal(false);
  const browserNodes = signal<readonly BrowserNodeView[]>([]);
  const defaultBrowserNodeId = signal<string | null>(null);
  const openBrowsers = signal<readonly WorkspaceBrowserInfo[]>([]);
  const newProfileOpen = signal(false);
  const newProfileDraft = signal("");
  const newProfileError = signal("");
  const banner = props.controller.banner;
  let browserProbeSeq = 0;

  const canTerminal = () =>
    Boolean(props.target()) && host.can("taskWorkspace.terminalOpen");
  const canBrowser = () =>
    Boolean(props.target()) && host.can("taskWorkspace.browserOpen");
  const canBrowserNodes = () =>
    canBrowser() && host.can("taskWorkspace.browserNodes");
  const canBrowserList = () =>
    canBrowser() && host.can("taskWorkspace.browserList");
  const usesUnifiedCreate = () =>
    host.can("conversations.discardDraft") && host.can("conversations.create");
  const canFreeChat = () =>
    Boolean(props.target()?.taskId) &&
    (usesUnifiedCreate() || host.can("taskWorkspace.sessionCreate"));
  const showAddMenu = () => canTerminal() || canFreeChat() || canBrowser();
  // When opening a terminal is the only possible action, click directly instead of showing a
  // single-item popup menu.
  const directTerminal = () => canTerminal() && !canFreeChat() && !canBrowser();

  function loadBrowserChoices() {
    const target = props.target();
    if (!target) return;
    const seq = ++browserProbeSeq;
    const origin = hostIdentity(host.address());
    const key = targetKey(target);
    if (canBrowserNodes()) {
      void host
        .call("taskWorkspace", "browserNodes", { ...target, refresh: true })
        .then((reply) => {
          const current = !disposed && props.target();
          if (
            seq !== browserProbeSeq ||
            hostIdentity(host.address()) !== origin ||
            !current ||
            targetKey(current) !== key
          ) {
            return;
          }
          browserNodes.set(reply.nodes);
          defaultBrowserNodeId.set(reply.defaultNodeId);
        })
        .catch(() => {
          // Node discovery is advisory; users can still open on the workspace default.
        });
    }
    if (canBrowserList()) {
      void host
        .call("taskWorkspace", "browserList", target)
        .then((reply) => {
          const current = !disposed && props.target();
          if (
            seq !== browserProbeSeq ||
            hostIdentity(host.address()) !== origin ||
            !current ||
            targetKey(current) !== key
          ) {
            return;
          }
          openBrowsers.set(reply.browsers.filter((one) => one.open));
        })
        .catch(() => {});
    }
  }

  async function openNewBrowser(nodeId?: string, profile?: BrowserProfileSpec) {
    const target = props.target();
    if (!target || !canBrowser() || creating()) return;
    const origin = hostIdentity(host.address());
    creating.set(true);
    banner.set("");
    try {
      const opened = await host.call("taskWorkspace", "browserOpen", {
        ...target,
        ...(nodeId ? { node: nodeId } : {}),
        ...(profile ? { profile } : {}),
      });
      if (hostIdentity(host.address()) !== origin) return;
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
      if (
        opened.browser.profile.kind === "named" &&
        opened.browser.profile.name !== BROWSER_DEFAULT_PROFILE
      ) {
        rememberBrowserProfile(opened.browser.profile.name);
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

  function submitNewProfile() {
    const trimmed = newProfileDraft().trim();
    if (!isValidBrowserProfileName(trimmed)) {
      newProfileError.set(uiText("browserProfileNameInvalid"));
      return;
    }
    rememberBrowserProfile(trimmed);
    newProfileOpen.set(false);
    newProfileDraft.set("");
    newProfileError.set("");
    void openNewBrowser(undefined, { kind: "named", name: trimmed });
  }

  const detachedBrowsers = (): WorkspaceBrowserInfo[] => {
    if (!canBrowser()) return [];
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

  const defaultBrowserNode = () => {
    const nodes = browserNodes();
    const preferred = defaultBrowserNodeId();
    return (
      nodes.find((one) => one.nodeId === preferred) ??
      nodes.find((one) => one.isWorkspaceDefault)
    );
  };

  const nodeDetail = (node: BrowserNodeView): string => {
    if (node.status === "offline") return uiText("browserNodeOffline");
    if (node.status === "unavailable") return uiText("browserNodeUnavailable");
    const parts: string[] = [];
    if (node.isWorkspaceDefault || node.nodeId === defaultBrowserNodeId()) {
      parts.push(uiText("centerAddBrowserDefault"));
    }
    if (node.defaultMode === "attach") {
      parts.push(uiText("browserNodeAttach"));
    } else if (node.kind === "client") {
      parts.push(uiText("browserNodeClient"));
    } else {
      parts.push(uiText("browserNodeHeadless"));
    }
    return parts.join(" · ");
  };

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

  function taskMachineId(taskId: string): string | undefined {
    const task = host.tasks().find((one) => one.id === taskId);
    if (task?.machineId) return task.machineId;
    const project = task?.projectId
      ? host.projects().find((one) => one.id === task.projectId)
      : undefined;
    return project?.machineId ?? undefined;
  }

  async function openNewFreeChat() {
    const target = props.target();
    if (!target?.taskId || !canFreeChat() || creating()) return;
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
              ...(target.directoryId
                ? { directoryId: target.directoryId }
                : {}),
            },
            draft: true,
          },
        );
        if (hostIdentity(host.address()) !== origin) return;
        const current = !disposed && props.target();
        if (
          !current ||
          targetKey(target) !== targetKey(current) ||
          !canFreeChat()
        ) {
          if (created.draft && host.can("conversations.discardDraft"))
            await host.call("conversations", "discardDraft", {
              conversationId: created.conversation.id,
            });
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
        if (created.draft && origin) {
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
      if (hostIdentity(host.address()) !== origin) return;
      const current = !disposed && props.target();
      if (
        !current ||
        targetKey(target) !== targetKey(current) ||
        !canFreeChat()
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

  /** Closed task-workspace free chats read directly from `host.conversations()` (no extra RPC). */
  const detachedChats = (): ConversationSummary[] => {
    const taskId = props.target()?.taskId;
    if (!taskId || !canFreeChat()) return [];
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
            if (next) loadBrowserChoices();
          }}
          popupStyle={{
            width:
              detachedChats().length > 0 ||
              detachedBrowsers().length > 0 ||
              browserNodes().length > 1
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
              <If when={defaultBrowserNode()}>
                {(node) => (
                  <Label
                    variant="caption"
                    tone="muted"
                    lines={1}
                    style={{ flexShrink: 1 }}
                  >
                    {node().label}
                  </Label>
                )}
              </If>
            </MenuRow>
          </If>
          <If when={canBrowser() && browserNodes().length > 1}>
            <BrowserNodeSubmenu
              nodes={browserNodes}
              menuRowStyle={menuRowStyle}
              nodeDetail={nodeDetail}
              onSelectNode={(nodeId) => void openNewBrowser(nodeId)}
            />
          </If>
          <If when={canBrowser()}>
            <BrowserProfileSubmenu
              menuRowStyle={menuRowStyle}
              onSelectProfile={(profile) =>
                void openNewBrowser(undefined, profile)
              }
              onNewProfile={() => {
                newProfileDraft.set("");
                newProfileError.set("");
                newProfileOpen.set(true);
              }}
            />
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
                const title = () => browserTabDisplayTitle(item(), 1);
                const text = () =>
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
                const text = () =>
                  uiText("centerReopenFreeChat", { name: item().name });
                return (
                  <MenuRow
                    label={text()}
                    style={menuRowStyle()}
                    onSelect={() => {
                      const taskId = props.target()?.taskId;
                      const input = sessionInputFromConversation(
                        item(),
                        taskId ? taskMachineId(taskId) : undefined,
                      );
                      if (input) props.controller.openSession(input);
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
      <If when={newProfileOpen()}>
        <FieldDialog
          title={uiText("browserProfileNewTitle")}
          label={uiText("browserProfileNameLabel")}
          value={newProfileDraft()}
          phone={false}
          busy={creating()}
          valid={isValidBrowserProfileName(newProfileDraft().trim())}
          saveLabel={uiText("browserProfileOpenAction")}
          description={
            <Label variant="small" tone="muted">
              {uiText("browserProfileNameHint")}
            </Label>
          }
          error={newProfileError() || undefined}
          onChange={(value) => {
            newProfileDraft.set(value);
            if (newProfileError()) newProfileError.set("");
          }}
          onSave={submitNewProfile}
          onClose={() => newProfileOpen.set(false)}
        />
      </If>
    </If>
  );
}

function BrowserProfileSubmenu(props: {
  menuRowStyle: () => ViewStyle;
  onSelectProfile: (profile: BrowserProfileSpec) => void;
  onNewProfile: () => void;
}) {
  const c = colors();
  const menu = useMenu();
  const title = uiText("centerAddBrowserProfile");
  return (
    <MenuSub
      id="browser-profiles"
      title={title}
      trigger={
        <MenuRow
          label={title}
          closeOnSelect={false}
          style={props.menuRowStyle()}
          onSelect={() => menu.push("browser-profiles")}
        >
          <Icon name="sliders" size={icon.sm} tone="muted" />
          <Label variant="small" lines={1} style={{ flex: 1 }}>
            {title}
          </Label>
          <Icon name="right" size={icon.sm} tone="muted" />
        </MenuRow>
      }
    >
      <MenuRow
        label={uiText("browserProfileDefault")}
        style={props.menuRowStyle()}
        onSelect={() =>
          props.onSelectProfile({
            kind: "named",
            name: BROWSER_DEFAULT_PROFILE,
          })
        }
      >
        <Icon name="globe" size={icon.sm} tone="muted" />
        <Label variant="small" lines={1} style={{ flex: 1 }}>
          {uiText("browserProfileDefault")}
        </Label>
      </MenuRow>
      <Each of={browserSavedProfiles()} key={(name) => name}>
        {(name) => (
          <MenuRow
            label={name()}
            style={props.menuRowStyle()}
            onSelect={() =>
              props.onSelectProfile({ kind: "named", name: name() })
            }
          >
            <Icon name="sliders" size={icon.sm} tone="muted" />
            <Label variant="small" lines={1} style={{ flex: 1 }}>
              {name()}
            </Label>
          </MenuRow>
        )}
      </Each>
      <MenuRow
        label={uiText("centerAddBrowserIncognito")}
        style={props.menuRowStyle()}
        onSelect={() => props.onSelectProfile({ kind: "incognito" })}
      >
        <Icon name="lock" size={icon.sm} tone="muted" />
        <Label variant="small" lines={1} style={{ flex: 1 }}>
          {uiText("centerAddBrowserIncognito")}
        </Label>
      </MenuRow>
      <MenuRule
        style={{
          height: 1,
          marginVertical: space[4],
          backgroundColor: c().border,
        }}
      />
      <MenuRow
        label={uiText("browserProfileNew")}
        style={props.menuRowStyle()}
        onSelect={props.onNewProfile}
      >
        <Icon name="plus" size={icon.sm} tone="muted" />
        <Label variant="small" lines={1} style={{ flex: 1 }}>
          {uiText("browserProfileNew")}
        </Label>
      </MenuRow>
    </MenuSub>
  );
}

function BrowserNodeSubmenu(props: {
  nodes: () => readonly BrowserNodeView[];
  menuRowStyle: () => ViewStyle;
  nodeDetail: (node: BrowserNodeView) => string;
  onSelectNode: (nodeId: string) => void;
}) {
  const menu = useMenu();
  const title = uiText("centerAddBrowserNode");
  return (
    <MenuSub
      id="browser-nodes"
      title={title}
      trigger={
        <MenuRow
          label={title}
          closeOnSelect={false}
          style={props.menuRowStyle()}
          onSelect={() => menu.push("browser-nodes")}
        >
          <Icon name="hardDrives" size={icon.sm} tone="muted" />
          <Label variant="small" lines={1} style={{ flex: 1 }}>
            {title}
          </Label>
          <Icon name="right" size={icon.sm} tone="muted" />
        </MenuRow>
      }
    >
      <Each of={props.nodes()} key={(node) => node.nodeId}>
        {(node) => {
          const disabled = () => node().status !== "ready";
          const detail = () => props.nodeDetail(node());
          return (
            <MenuRow
              label={node().label}
              description={detail()}
              disabled={disabled()}
              style={props.menuRowStyle()}
              onSelect={() => props.onSelectNode(node().nodeId)}
            >
              <Icon
                name={
                  node().kind === "client"
                    ? "monitor"
                    : node().kind === "ssh"
                      ? "hardDrives"
                      : "globe"
                }
                size={icon.sm}
                tone="muted"
              />
              <Label
                variant="small"
                tone={disabled() ? "muted" : "ink"}
                lines={1}
                style={{ flex: 1 }}
              >
                {node().label}
              </Label>
              <Label variant="caption" tone="muted" style={{ flexShrink: 0 }}>
                {detail()}
              </Label>
            </MenuRow>
          );
        }}
      </Each>
    </MenuSub>
  );
}

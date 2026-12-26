import type { ConversationResults, MemberView } from "@yuki/client-contracts";
import { computed, effect, signal, View } from "nsh";
import { Button, colors, Label, row } from "../../components";
import { control, space } from "../../components/tokens";
import { localizedText as t, uiText } from "../../i18n";
import { showToast } from "../../components/toast";
import { isTaskOnlyPluginAction, pluginActionsOf } from "../../plugins";
import { followSession, useHost } from "../../services/host";
import { changeGoal, goalDetail, type Goal } from "./native-goal";

type CommandEntry = ConversationResults["commands"]["commands"][number];

export interface ComposerSlashState {
  slashHint: () => boolean;
  goalUnavailable: () => boolean;
  controlGoal: (command: string) => boolean;
  statusLabel: () => string;
  page: () => number;
  setPage: (next: number) => void;
  totalFiltered: () => number;
  matches: () => CommandEntry[];
  refresh: () => void;
}

/**
 * Discovers runtime and plugin slash commands, manages pagination, and handles
 * direct `/goal` control commands for the active composer session.
 */
export function useComposerSlash(options: {
  conversationId: string;
  projectId: () => string | undefined;
  commandsEnabled: () => boolean | undefined;
  membersCount: () => number;
  isTaskChat: () => boolean;
  namedOnly: () => boolean;
  answering: () => MemberView | undefined;
  text: () => string;
  onClear: () => void;
}): ComposerSlashState {
  const host = useHost();

  const pluginSlashEntries = computed<CommandEntry[]>(() =>
    host.can("plugins.runSlash")
      ? pluginActionsOf(host)
          .filter(
            (action) =>
              Boolean(action.slash) &&
              (options.isTaskChat() || !isTaskOnlyPluginAction(action)),
          )
          .map((action) => ({
            name: action.slash!,
            ...(action.description === undefined
              ? { description: action.label }
              : { description: action.description }),
            ...(action.slashHint === undefined
              ? {}
              : { argumentHint: action.slashHint }),
          }))
      : [],
  );

  const slashHint = () =>
    ((options.commandsEnabled() ?? options.membersCount() === 1) ||
      pluginSlashEntries().length > 0) &&
    !options.text().includes("\n") &&
    options.text().trim().startsWith("/");

  const menu = signal<ConversationResults["commands"] | undefined>(undefined);
  const page = signal(0);
  const reload = signal(0);
  let sequence = 0;
  let previous = "";

  effect(() => {
    const id = options.answering()?.agentId;
    const agent = id ? host.agent(id) : undefined;
    const enabled =
      slashHint() && (!host.ops().length || host.can("conversations.commands"));
    const key = enabled
      ? JSON.stringify([
          options.conversationId,
          options.projectId(),
          id,
          options.answering()?.sessionId ?? null,
          agent?.runtime,
          agent?.machineId,
          reload(),
        ])
      : "";
    if (key === previous) return;
    previous = key;
    const token = ++sequence;
    page.set(0);
    menu.set(undefined);
    if (!enabled) return;
    void host
      .call<ConversationResults["commands"]>(
        "conversations",
        "commands",
        { conversationId: options.conversationId },
        { timeoutMs: 125000 },
      )
      .then((value) => {
        if (sequence === token) menu.set(value);
      })
      .catch(() => {
        if (sequence === token)
          menu.set({ commands: [], status: "unavailable" });
      });
  });

  const goalSession = () =>
    slashHint() && /^\/goal(?:\s|$)/i.test(options.text().trim())
      ? (options.answering()?.sessionId ?? undefined)
      : undefined;
  followSession(goalSession);

  // Goal control acts directly on a session. Never pick a historical
  // participant or send a control command as ordinary text to another agent.
  const goalUnavailable = () =>
    options.namedOnly() &&
    /^\/goal(?:\s+(?:clear|pause|resume))?$/i.test(options.text().trim()) &&
    !goalSession();

  const changingGoal = signal(false);
  // A live pause/clear must not queue behind the work it is meant to control.
  function controlGoal(command: string) {
    const session = goalSession();
    const match = /^\/goal(?:\s+(pause|resume|clear))?$/.exec(command);
    if (
      !session ||
      !match ||
      !host.section<{ goals: boolean }>("sessions." + session, "liveFacts")
        ?.goals
    )
      return false;
    const goal = host.section<Goal | null>("sessions." + session, "nativeGoal");
    if (!goal) return false;
    const action = match[1];
    if (action !== "pause" && action !== "resume" && action !== "clear") {
      showToast({ title: goal.objective, body: goalDetail(goal) });
      options.onClear();
    } else if (!changingGoal()) {
      changingGoal.set(true);
      void host
        .action(() => changeGoal(host, session, goal, action))
        .then((title) => {
          if (!title) return;
          showToast({ title });
          if (options.text().trim().toLowerCase() === command)
            options.onClear();
        })
        .finally(() => changingGoal.set(false));
    }
    return true;
  }

  // Structured goal controls and host-intercepted plugin commands may exist even when the CLI has no slash catalog.
  const commandList = computed<CommandEntry[]>(() => {
    const plugins = pluginSlashEntries();
    const rawEntries =
      options.commandsEnabled() === false ? [] : (menu()?.commands ?? []);
    const seen = new Set(plugins.map((entry) => entry.name.toLowerCase()));
    const entries = [
      ...plugins,
      ...rawEntries.filter((entry) => !seen.has(entry.name.toLowerCase())),
    ];
    const member = options.answering();
    const runtime = member && host.agent(member.agentId)?.runtime;
    if (
      options.commandsEnabled() === false ||
      (runtime !== "codex" && runtime !== "dsh") ||
      !host.can("sessions.setGoal")
    )
      return entries;
    const facts = member?.sessionId
      ? host.section<{ goals?: boolean }>(
          "sessions." + member.sessionId,
          "liveFacts",
        )
      : undefined;
    if (facts?.goals === false) return entries;
    return [
      {
        name: "goal",
        argumentHint: t(
          "<objective> | pause | resume | clear",
          "<目标> | pause | resume | clear",
        ),
        description:
          runtime === "codex"
            ? t(
                "Optional token budget: /goal --tokens 5000 <objective>",
                "可选预算：/goal --tokens 5000 <目标>",
              )
            : t("Set, inspect or manage a goal", "设置、查看或管理目标"),
      },
      ...entries.filter((entry) => entry.name.toLowerCase() !== "goal"),
    ];
  });

  const statusLabel = () => {
    const value = menu();
    if (!value) return t("Reading commands…", "读取命令中…");
    if (value.status === "unavailable")
      return t("Command lookup failed", "命令查询失败");
    if (value.status === "unsupported")
      return t("Command discovery unavailable", "不支持命令查询");
    if (value.status === "partial")
      return t("Incomplete results", "结果不完整");
    return commandList().length === 0
      ? t("No commands found", "没有发现命令")
      : "";
  };

  const slashName = () =>
    options.text().trim().slice(1).split(/\s/, 1)[0]?.toLowerCase() ?? "";
  effect(() => {
    slashName();
    page.set(0);
  });

  const filtered = computed(() =>
    commandList().filter((command) =>
      command.name.toLowerCase().startsWith(slashName()),
    ),
  );
  const matches = () => filtered().slice(page(), page() + 6);

  return {
    slashHint,
    goalUnavailable,
    controlGoal,
    statusLabel,
    page,
    setPage: (next) => page.set(next),
    totalFiltered: () => filtered().length,
    matches,
    refresh: () => reload.set(reload() + 1),
  };
}

/** Compact slash command hint and completion list rendered above the composer card. */
export function ComposerSlashPanel(props: {
  slash: ComposerSlashState;
  canListCommands: boolean;
  onSelectCommand: (name: string) => void;
}) {
  const c = colors();
  return (
    <>
      <If when={props.slash.slashHint()}>
        <Label variant="small" tone="muted">
          {uiText("slashHint")}
        </Label>
        <If when={props.canListCommands}>
          <View style={{ ...row, gap: space[4] }}>
            <Label variant="caption" tone="muted" style={{ flex: 1 }}>
              {props.slash.statusLabel()}
            </Label>
            <If when={props.slash.page() > 0}>
              <Button
                tone="ghost"
                size={control.sm}
                label={t("Previous", "上一页")}
                onPress={() => props.slash.setPage(props.slash.page() - 6)}
              />
            </If>
            <If when={props.slash.totalFiltered() > props.slash.page() + 6}>
              <Button
                tone="ghost"
                size={control.sm}
                label={t("Next", "下一页")}
                onPress={() => props.slash.setPage(props.slash.page() + 6)}
              />
            </If>
            <Button
              tone="ghost"
              size={control.sm}
              label={t("Refresh", "刷新")}
              onPress={() => props.slash.refresh()}
            />
          </View>
        </If>
      </If>
      <If when={props.slash.slashHint() && props.slash.matches().length > 0}>
        <View style={{ gap: space[2] }}>
          <Each of={props.slash.matches()}>
            {(command) => (
              <View
                role="button"
                accessibilityLabel={`/${command().name}`}
                onPress={() => props.onSelectCommand(command().name)}
                hoverStyle={{ backgroundColor: c().selected }}
                style={{
                  paddingHorizontal: space[8],
                  paddingVertical: space[4],
                }}
              >
                <Label variant="small">
                  {[
                    "/" + command().name,
                    command().argumentHint,
                    command().uncertain
                      ? t("Manual invocation unknown", "手动调用权限未知")
                      : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                </Label>
                <If when={command().description}>
                  {(description) => (
                    <Label variant="caption" tone="muted" lines={1}>
                      {description()}
                    </Label>
                  )}
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>
    </>
  );
}

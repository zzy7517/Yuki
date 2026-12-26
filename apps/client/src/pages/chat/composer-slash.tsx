import {
  hasDistinctPromptName,
  parseLeadingSlashTrigger,
  selectPromptShortcutCandidates,
  type ConversationResults,
  type MemberView,
  type PromptShortcutScope,
  type PromptShortcutView,
} from "@yuki/client-contracts";
import { computed, effect, signal, View } from "nsh";
import { Button, colors, Label, row } from "../../components";
import {
  control,
  opacity,
  radius,
  space,
  weight,
} from "../../components/tokens";
import { showToast } from "../../components/toast";
import { localizedText as t, uiText } from "../../i18n";
import { isTaskOnlyPluginAction, pluginActionsOf } from "../../plugins";
import { useFeatures } from "../../services/features";
import { follow, followSession, useHost } from "../../services/host";
import { Badge } from "../../ui";
import { formatPromptUnavailableReason } from "../settings/prompts";
import { changeGoal, goalDetail, type Goal } from "./native-goal";

type CommandEntry = ConversationResults["commands"]["commands"][number];

const PAGE_SIZE = 6;
/** Built-in and core runtime commands that Enter on `/` must never hijack before commands load. */
const RESERVED_BUILTIN_COMMANDS = new Set(["clear", "new", "goal", "compact"]);

export type SlashEntry =
  | {
      readonly kind: "command";
      readonly key: string;
      readonly name: string;
      readonly source: "plugin" | "runtime";
      readonly argumentHint?: string | undefined;
      readonly description?: string | undefined;
      readonly uncertain?: boolean | undefined;
    }
  | {
      readonly kind: "prompt";
      readonly key: string;
      readonly shortcut: PromptShortcutView;
      readonly disabled: boolean;
      readonly disabledReason?: string | undefined;
    };

export interface ComposerSlashState {
  slashHint: () => boolean;
  showCommandBar: () => boolean;
  showCommandHint: () => boolean;
  goalUnavailable: () => boolean;
  controlGoal: (command: string) => boolean;
  statusLabel: () => string;
  page: () => number;
  setPage: (next: number) => void;
  totalFiltered: () => number;
  matches: () => SlashEntry[];
  highlightedKey: () => string | undefined;
  setHighlightedKey: (key: string | undefined) => void;
  activeEntry: () => SlashEntry | undefined;
  canNavigate: () => boolean;
  canInterceptEnter: () => boolean;
  canInterceptTab: () => boolean;
  canDismiss: () => boolean;
  moveSelection: (delta: -1 | 1) => void;
  dismiss: () => void;
  refresh: () => void;
}

/**
 * Discovers runtime commands, plugin slash commands, and context-matched Prompt Shortcuts,
 * manages keyboard highlight and pagination, and handles direct `/goal` control commands.
 */
export function useComposerSlash(options: {
  conversationId: string;
  projectId: () => string | undefined;
  scope: () => PromptShortcutScope;
  commandsEnabled: () => boolean | undefined;
  membersCount: () => number;
  isTaskChat: () => boolean;
  namedOnly: () => boolean;
  answering: () => MemberView | undefined;
  text: () => string;
  onClear: () => void;
}): ComposerSlashState {
  const host = useHost();
  const features = useFeatures();

  follow(() => (features.prompts() ? "prompts" : undefined));

  const pluginSlashEntries = computed<(CommandEntry & { source: "plugin" })[]>(
    () =>
      host.can("plugins.runSlash")
        ? pluginActionsOf(host)
            .filter(
              (action) =>
                Boolean(action.slash) &&
                (options.isTaskChat() || !isTaskOnlyPluginAction(action)),
            )
            .map((action) => ({
              name: action.slash!,
              source: "plugin" as const,
              ...(action.description === undefined
                ? { description: action.label }
                : { description: action.description }),
              ...(action.slashHint === undefined
                ? {}
                : { argumentHint: action.slashHint }),
            }))
        : [],
  );

  const commandsAllowed = () =>
    options.commandsEnabled() ?? options.membersCount() === 1;

  const trigger = computed(() => parseLeadingSlashTrigger(options.text()));
  const dismissedFor = signal<string | undefined>(undefined);
  const dismissed = () =>
    dismissedFor() !== undefined && dismissedFor() === options.text();

  const showCommandHint = () =>
    !dismissed() &&
    trigger()?.trigger === "/" &&
    (commandsAllowed() || pluginSlashEntries().length > 0);

  const menu = signal<ConversationResults["commands"] | undefined>(undefined);
  const page = signal(0);
  const reload = signal(0);
  const activeKey = signal<string | undefined>(undefined);
  const userNavigated = signal(false);
  let sequence = 0;
  let previous = "";

  // Fetch runtime commands only for leading `/`, preserving cached results across Esc dismissal.
  effect(() => {
    const id = options.answering()?.agentId;
    const agent = id ? host.agent(id) : undefined;
    const enabled =
      trigger()?.trigger === "/" &&
      commandsAllowed() &&
      (!host.ops().length || host.can("conversations.commands"));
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
    trigger()?.trigger === "/" && /^\/goal(?:\s|$)/i.test(options.text().trim())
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
  const commandList = computed<
    (CommandEntry & { source: "plugin" | "runtime" })[]
  >(() => {
    const plugins = pluginSlashEntries();
    const rawEntries =
      options.commandsEnabled() === false
        ? []
        : (menu()?.commands ?? []).map((entry) => ({
            ...entry,
            source: "runtime" as const,
          }));
    const seen = new Set(plugins.map((entry) => entry.name.toLowerCase()));
    const entries: (CommandEntry & { source: "plugin" | "runtime" })[] = [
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
        source: "runtime",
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

  const promptShortcuts = () =>
    features.prompts() ? host.list<PromptShortcutView>("prompts") : [];

  const filtered = computed<SlashEntry[]>(() => {
    const current = trigger();
    if (!current || dismissed()) return [];

    const query = current.query;
    const matchedCommands: Extract<SlashEntry, { kind: "command" }>[] =
      commandList()
        .filter((command) => command.name.toLowerCase().startsWith(query))
        .map((command) => ({
          kind: "command",
          key: `cmd:${command.source}:${command.name.toLowerCase()}`,
          name: command.name,
          source: command.source,
          argumentHint: command.argumentHint,
          description: command.description,
          uncertain: command.uncertain,
        }));

    const matchedPrompts: Extract<SlashEntry, { kind: "prompt" }>[] =
      !current.hasArgs && features.prompts()
        ? selectPromptShortcutCandidates(
            promptShortcuts(),
            options.scope(),
            query,
          ).map((candidate) => ({
            kind: "prompt",
            key: `prompt:${candidate.shortcut.id}`,
            shortcut: candidate.shortcut,
            disabled: candidate.availability.kind !== "available",
            disabledReason: formatPromptUnavailableReason(
              host,
              candidate.availability,
            ),
          }))
        : [];

    if (query === "") {
      return current.trigger === "、"
        ? [...matchedPrompts, ...matchedCommands]
        : [...matchedCommands, ...matchedPrompts];
    }

    const exactCommands = matchedCommands.filter(
      (entry) => entry.name.toLowerCase() === query,
    );
    const otherCommands = matchedCommands.filter(
      (entry) => entry.name.toLowerCase() !== query,
    );
    const exactAvailablePrompts = matchedPrompts.filter(
      (entry) => !entry.disabled && entry.shortcut.slug.toLowerCase() === query,
    );
    const otherAvailablePrompts = matchedPrompts.filter(
      (entry) => !entry.disabled && entry.shortcut.slug.toLowerCase() !== query,
    );
    const unavailablePrompts = matchedPrompts.filter((entry) => entry.disabled);

    // Exact native/plugin commands always win first so `/compact`, `/goal`, `/review` are never hijacked.
    return [
      ...exactCommands,
      ...exactAvailablePrompts,
      ...otherCommands,
      ...otherAvailablePrompts,
      ...unavailablePrompts,
    ];
  });

  const slashHint = () =>
    !dismissed() &&
    trigger() !== null &&
    (showCommandHint() || filtered().length > 0);

  const showCommandBar = () => showCommandHint() && commandsAllowed();

  const statusLabel = () => {
    const value = menu();
    if (!value) return t("Reading commands…", "读取命令中…");
    if (value.status === "unavailable")
      return t("Command lookup failed", "命令查询失败");
    if (value.status === "unsupported")
      return t("Command discovery unavailable", "不支持命令查询");
    if (value.status === "partial")
      return t("Incomplete results", "结果不完整");
    return commandList().length === 0 && filtered().length === 0
      ? t("No commands found", "没有发现命令")
      : "";
  };

  effect(() => {
    options.text();
    page.set(0);
    activeKey.set(undefined);
    userNavigated.set(false);
  });

  const enabledEntries = computed(() =>
    filtered().filter((entry) => entry.kind === "command" || !entry.disabled),
  );

  const highlightedKey = (): string | undefined => {
    const enabled = enabledEntries();
    if (enabled.length === 0) return undefined;
    const current = activeKey();
    if (current !== undefined && enabled.some((entry) => entry.key === current))
      return current;
    return enabled[0]?.key;
  };

  const activeEntry = (): SlashEntry | undefined => {
    const key = highlightedKey();
    if (key === undefined) return undefined;
    return filtered().find((entry) => entry.key === key);
  };

  function moveSelection(delta: -1 | 1) {
    const enabled = enabledEntries();
    if (enabled.length === 0) return;
    const currentKey = highlightedKey();
    const currentIndex = enabled.findIndex((entry) => entry.key === currentKey);
    const nextIndex =
      currentIndex < 0
        ? 0
        : (currentIndex + delta + enabled.length) % enabled.length;
    const next = enabled[nextIndex]!;
    activeKey.set(next.key);
    userNavigated.set(true);
    const fullIndex = filtered().findIndex((entry) => entry.key === next.key);
    if (fullIndex >= 0) {
      const targetPage = Math.floor(fullIndex / PAGE_SIZE) * PAGE_SIZE;
      if (targetPage !== page()) page.set(targetPage);
    }
  }

  const singleTokenOpen = () => {
    const current = trigger();
    return Boolean(slashHint() && current && !current.hasArgs);
  };

  const canNavigate = () => singleTokenOpen() && enabledEntries().length > 0;

  const canInterceptEnter = () => {
    const current = trigger();
    if (!singleTokenOpen() || !current) return false;
    const entry = activeEntry();
    if (!entry || entry.kind !== "prompt" || entry.disabled) return false;
    if (
      !userNavigated() &&
      current.trigger === "/" &&
      RESERVED_BUILTIN_COMMANDS.has(current.query)
    ) {
      return false;
    }
    return true;
  };

  const canInterceptTab = () =>
    singleTokenOpen() && activeEntry() !== undefined;

  const canDismiss = () => slashHint();

  const matches = () => filtered().slice(page(), page() + PAGE_SIZE);

  return {
    slashHint,
    showCommandBar,
    showCommandHint,
    goalUnavailable,
    controlGoal,
    statusLabel,
    page,
    setPage: (next) => page.set(next),
    totalFiltered: () => filtered().length,
    matches,
    highlightedKey,
    setHighlightedKey: (key) => activeKey.set(key),
    activeEntry,
    canNavigate,
    canInterceptEnter,
    canInterceptTab,
    canDismiss,
    moveSelection,
    dismiss: () => dismissedFor.set(options.text()),
    refresh: () => reload.set(reload() + 1),
  };
}

function SlashOptionRow(props: {
  entry: SlashEntry;
  selected: boolean;
  onHover: () => void;
  onSelect: () => void;
}) {
  const c = colors();
  const isPrompt = () => props.entry.kind === "prompt";
  const disabled = () =>
    props.entry.kind === "prompt" ? props.entry.disabled : false;
  const slug = () =>
    props.entry.kind === "prompt"
      ? props.entry.shortcut.slug
      : props.entry.name;
  const primaryText = () =>
    props.entry.kind === "prompt"
      ? `/${props.entry.shortcut.slug}`
      : [
          "/" + props.entry.name,
          props.entry.argumentHint,
          props.entry.uncertain
            ? t("Manual invocation unknown", "手动调用权限未知")
            : "",
        ]
          .filter(Boolean)
          .join(" ");
  const distinctName = () =>
    props.entry.kind === "prompt" &&
    hasDistinctPromptName(props.entry.shortcut.name, props.entry.shortcut.slug)
      ? props.entry.shortcut.name
      : undefined;
  const detail = () =>
    props.entry.kind === "prompt"
      ? props.entry.disabled
        ? props.entry.disabledReason
        : props.entry.shortcut.description
      : props.entry.description;
  const badgeLabel = () =>
    props.entry.kind === "prompt"
      ? uiText("slashKindPrompt")
      : uiText(
          props.entry.source === "plugin"
            ? "slashKindPlugin"
            : "slashKindCommand",
        );

  return (
    <View
      role="button"
      testID={isPrompt() ? `slash-prompt-${slug()}` : undefined}
      accessibilityLabel={`/${slug()}`}
      accessibilityState={{
        disabled: disabled(),
        selected: !disabled() && props.selected,
      }}
      onMouseEnter={() => {
        if (!disabled()) props.onHover();
      }}
      onPress={() => {
        if (!disabled()) props.onSelect();
      }}
      hoverStyle={disabled() ? undefined : { backgroundColor: c().selected }}
      style={{
        paddingHorizontal: space[8],
        paddingVertical: space[4],
        borderRadius: radius.sm,
        gap: space[2],
        opacity: disabled() ? opacity.disabled : 1,
        backgroundColor:
          !disabled() && props.selected ? c().selected : undefined,
        cursor: disabled() ? undefined : "pointer",
      }}
    >
      <View
        style={{
          ...row,
          alignItems: "center",
          justifyContent: "space-between",
          gap: space[8],
          minWidth: 0,
        }}
      >
        <View
          style={{
            ...row,
            alignItems: "baseline",
            gap: space[8],
            flex: 1,
            minWidth: 0,
          }}
        >
          <Label
            variant="small"
            mono={isPrompt()}
            weight={isPrompt() ? weight.medium : undefined}
            lines={1}
          >
            {primaryText()}
          </Label>
          <If when={distinctName()}>
            {(name) => (
              <Label
                variant="caption"
                tone="mutedInk"
                lines={1}
                style={{ flexShrink: 1, minWidth: 0 }}
              >
                {name()}
              </Label>
            )}
          </If>
        </View>
        <Badge size="caption" tone="neutral" label={badgeLabel()} />
      </View>
      <If when={detail()}>
        {(text) => (
          <Label variant="caption" tone="muted" lines={1}>
            {text()}
          </Label>
        )}
      </If>
    </View>
  );
}

/** Compact slash command and prompt shortcut completion panel rendered above the composer card. */
export function ComposerSlashPanel(props: {
  slash: ComposerSlashState;
  canListCommands: boolean;
  onSelect: (entry: SlashEntry) => void;
}) {
  return (
    <>
      <If when={props.slash.slashHint()}>
        <If when={props.slash.showCommandHint()}>
          <Label variant="small" tone="muted">
            {uiText("slashHint")}
          </Label>
        </If>
        <If
          when={
            (props.canListCommands && props.slash.showCommandBar()) ||
            props.slash.totalFiltered() > PAGE_SIZE
          }
        >
          <View style={{ ...row, gap: space[4] }}>
            <Label variant="caption" tone="muted" style={{ flex: 1 }}>
              {props.canListCommands && props.slash.showCommandBar()
                ? props.slash.statusLabel()
                : ""}
            </Label>
            <If when={props.slash.page() > 0}>
              <Button
                tone="ghost"
                size={control.sm}
                label={t("Previous", "上一页")}
                onPress={() =>
                  props.slash.setPage(props.slash.page() - PAGE_SIZE)
                }
              />
            </If>
            <If
              when={
                props.slash.totalFiltered() > props.slash.page() + PAGE_SIZE
              }
            >
              <Button
                tone="ghost"
                size={control.sm}
                label={t("Next", "下一页")}
                onPress={() =>
                  props.slash.setPage(props.slash.page() + PAGE_SIZE)
                }
              />
            </If>
            <If when={props.canListCommands && props.slash.showCommandBar()}>
              <Button
                tone="ghost"
                size={control.sm}
                label={t("Refresh", "刷新")}
                onPress={() => props.slash.refresh()}
              />
            </If>
          </View>
        </If>
      </If>
      <If when={props.slash.slashHint() && props.slash.matches().length > 0}>
        <View
          role="listbox"
          testID="composer-slash-list"
          style={{ gap: space[2] }}
        >
          <Each of={props.slash.matches()} key={(entry) => entry.key}>
            {(entry) => (
              <SlashOptionRow
                entry={entry()}
                selected={props.slash.highlightedKey() === entry().key}
                onHover={() => props.slash.setHighlightedKey(entry().key)}
                onSelect={() => props.onSelect(entry())}
              />
            )}
          </Each>
        </View>
      </If>
    </>
  );
}

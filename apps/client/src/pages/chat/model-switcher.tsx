import type {
  AgentResults,
  AgentRuntimeInfo,
  AgentView,
  ThinkingLevel,
} from "@eta/client-contracts";
import { agentThinking, keptLevel } from "@eta/client-contracts";
import { computed, signal, View } from "nsh";
import {
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { hint } from "../../components/controls";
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
import { shownWhile } from "../../components/pending";
import { Spinner } from "../../components/spinner";
import { control, icon, opacity, space, weight } from "../../components/tokens";
import { corner, Skin } from "../../components/window-style";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { runtimeName } from "../../services/machine-refusal";
import { SearchField } from "../../ui/search-field";
import { askRuntime } from "../settings/runtimes/status";

/** Popover width: roomy enough for provider model names and thinking pills. */
const popupWidth = 288;
const modelListMaxHeight = 224;
const triggerMaxWidth = 220;
const compactTriggerMaxWidth = 148;
const rowHeight = 32;
const sheetRowHeight = 48;

/** Per-host runtime model catalog cache so switching chats reuses probed lists. */
const runtimeCache = new WeakMap<object, Map<string, AgentRuntimeInfo>>();

function cacheFor(host: object): Map<string, AgentRuntimeInfo> {
  let map = runtimeCache.get(host);
  if (!map) {
    map = new Map();
    runtimeCache.set(host, map);
  }
  return map;
}

/** Short localized display label for a thinking effort level. */
export function thinkingShortLabel(level: ThinkingLevel): string {
  switch (level) {
    case "off":
      return uiText("composerThinkingOff");
    case "minimal":
      return uiText("composerThinkingMinimal");
    case "low":
      return uiText("composerThinkingLow");
    case "medium":
      return uiText("composerThinkingMedium");
    case "high":
      return uiText("composerThinkingHigh");
    case "xhigh":
      return uiText("composerThinkingXhigh");
    case "max":
      return uiText("composerThinkingMax");
    case "ultra":
      return uiText("composerThinkingUltra");
  }
}

/** Strip a leading `runtime:` prefix when showing a raw model identifier. */
function stripRuntimePrefix(value: string, runtime: string): string {
  const prefix = `${runtime}:`;
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

/**
 * Compact model & thinking effort switcher adapted from Tone UI `ToneModelSwitcher`
 * (`/r/tone/api/model-switcher.md`). Reads the active agent's runtime catalog lazily on open
 * and persists selections through the existing `agents.update` operation, honoring host busy
 * and permission boundaries.
 */
export function ComposerModelSwitcher(props: {
  agent: AgentView;
  sessionModel?: string | undefined;
  phone: boolean;
  compact?: boolean;
  disabled?: boolean;
  busy?: boolean;
  onChanged?: () => void;
}) {
  const host = useHost();
  const c = colors();
  const skin = Skin();
  const open = signal(false);
  const query = signal("");
  const loading = signal(false);
  const failed = signal(false);
  const saving = signal(false);
  const cacheVersion = signal(0);

  const cacheKey = () =>
    `${props.agent.machineId ?? ""}::${props.agent.runtime}`;
  const runtimeInfo = () => {
    cacheVersion();
    return cacheFor(host).get(cacheKey());
  };

  let probeGen = 0;
  async function loadRuntime(fresh: boolean) {
    if (!host.can("agents.runtimes")) return;
    const key = cacheKey();
    const machineId = props.agent.machineId;
    const runtime = props.agent.runtime;
    const gen = ++probeGen;
    loading.set(true);
    failed.set(false);
    try {
      const info = await askRuntime(host, machineId, runtime, fresh);
      if (gen !== probeGen) return;
      cacheFor(host).set(key, info);
      cacheVersion.update((v) => v + 1);
    } catch {
      if (gen !== probeGen) return;
      failed.set(!cacheFor(host).has(key));
    } finally {
      if (gen === probeGen) loading.set(false);
    }
  }

  const waiting = shownWhile(loading);
  const showSpinner = () => loading() && waiting() && !runtimeInfo();
  const canEdit = () => host.can("agents.update") && !props.disabled;
  const triggerDisabled = () => !canEdit() || !!props.busy || saving();

  const models = () => runtimeInfo()?.models ?? [];
  const currentModelId = () => props.agent.model ?? "";
  const currentThinking = () => props.agent.thinkingLevel ?? null;

  const modelLabel = () => {
    const configured = currentModelId();
    if (configured) {
      const matched = models().find(
        (entry) => `${props.agent.runtime}:${entry.id}` === configured,
      );
      return (
        matched?.name ?? stripRuntimePrefix(configured, props.agent.runtime)
      );
    }
    if (props.sessionModel) {
      return stripRuntimePrefix(props.sessionModel, props.agent.runtime);
    }
    return uiText("runtimeDefault");
  };

  const thinkingBadge = () => {
    const level = currentThinking();
    return level ? thinkingShortLabel(level) : "";
  };

  const levels = computed(() => {
    const info = runtimeInfo();
    return agentThinking(props.agent.runtime, props.agent.model, {
      runtimes: info ? [info] : undefined,
    });
  });

  const showThinking = () =>
    levels().basis !== "none" || currentThinking() !== null;

  const searchable = () => models().length > 6;
  const filteredModels = computed(() => {
    const q = query().trim().toLowerCase();
    const all = models();
    if (!q) return all;
    return all.filter(
      (entry) =>
        entry.name.toLowerCase().includes(q) ||
        entry.id.toLowerCase().includes(q),
    );
  });

  const missingConfigured = () => {
    const configured = currentModelId();
    if (!configured) return false;
    return !models().some(
      (entry) => `${props.agent.runtime}:${entry.id}` === configured,
    );
  };

  async function applyModel(nextModel: string | null) {
    if (triggerDisabled()) return;
    if ((props.agent.model ?? null) === nextModel) {
      open.set(false);
      return;
    }
    const info = runtimeInfo();
    const nextLevels = agentThinking(props.agent.runtime, nextModel, {
      runtimes: info ? [info] : undefined,
    });
    const nextThinking = keptLevel(nextLevels, currentThinking());
    saving.set(true);
    const updated = await host.action(() =>
      host.call<AgentResults["update"]>("agents", "update", {
        agentId: props.agent.id,
        model: nextModel,
        ...(nextThinking !== currentThinking()
          ? { thinkingLevel: nextThinking }
          : {}),
      }),
    );
    saving.set(false);
    if (updated) {
      open.set(false);
      props.onChanged?.();
    }
  }

  async function applyThinking(nextLevel: ThinkingLevel | null) {
    if (triggerDisabled()) return;
    if (currentThinking() === nextLevel) return;
    saving.set(true);
    const updated = await host.action(() =>
      host.call<AgentResults["update"]>("agents", "update", {
        agentId: props.agent.id,
        thinkingLevel: nextLevel,
      }),
    );
    saving.set(false);
    if (updated) props.onChanged?.();
  }

  const triggerHeight = () => (props.phone ? control.lg : control.sm);
  const itemRowStyle = () => ({
    ...row,
    gap: space[8],
    paddingHorizontal: inSheet() ? space[16] : space[12],
    minHeight: inSheet() ? sheetRowHeight : touchScreen ? touchRow : rowHeight,
  });

  const triggerContent = (interactive: boolean) => (
    <View
      style={{
        ...row,
        gap: space[4],
        minWidth: 0,
        flexShrink: 1,
      }}
    >
      <Label
        variant="small"
        tone={interactive ? "mutedInk" : "muted"}
        lines={1}
        style={{ flexShrink: 1, minWidth: 0 }}
      >
        {modelLabel()}
      </Label>
      <If when={thinkingBadge()}>
        {(badge) => (
          <Label
            variant="caption"
            tone="muted"
            lines={1}
            style={{ flexShrink: 0 }}
          >
            {badge()}
          </Label>
        )}
      </If>
      <If when={saving()}>
        <Spinner size={icon.sm} tone="muted" />
      </If>
      <If when={interactive && !saving()}>
        <Icon name="down" size={icon.sm} tone="muted" />
      </If>
    </View>
  );

  // Read-only view when the host does not expose `agents.update`.
  if (!host.can("agents.update")) {
    return (
      <View
        testID="composer-model-readonly"
        tooltip={hint(
          uiText("composerModelReadOnlyHint", { name: props.agent.name }),
          c,
        )}
        style={{
          ...row,
          height: triggerHeight(),
          maxWidth: props.compact ? compactTriggerMaxWidth : triggerMaxWidth,
          paddingHorizontal: space[8],
          flexShrink: 1,
          minWidth: 0,
        }}
      >
        {triggerContent(false)}
      </View>
    );
  }

  return (
    <MenuFrame
      align="end"
      scroll
      disabled={triggerDisabled()}
      open={open()}
      onOpenChange={(next) => {
        open.set(next);
        if (next) {
          query.set("");
          if (!runtimeInfo() && !loading()) void loadRuntime(false);
        }
      }}
      popupStyle={{
        width: popupWidth,
        borderWidth: 1,
        borderColor: c().strong,
        backgroundColor: c().canvas,
      }}
      sheetHeader={
        <View
          style={{
            ...row,
            height: control.touch,
            paddingLeft: space[16],
            paddingRight: space[8],
          }}
        >
          <Label weight={weight.strong} lines={1} style={grow}>
            {uiText("composerModelLabel")}
          </Label>
          <Button
            label={uiText("close")}
            icon="close"
            iconOnly
            iconSize={icon.md}
            tone="ghost"
            size={control.lg}
            onPress={() => open.set(false)}
          />
        </View>
      }
      trigger={
        <View
          testID="composer-model-switcher"
          role="button"
          accessibilityLabel={uiText("composerModelLabel")}
          accessibilityValue={{
            text: thinkingBadge()
              ? `${modelLabel()} ${thinkingBadge()}`
              : modelLabel(),
          }}
          accessibilityState={{
            disabled: triggerDisabled(),
            busy: saving(),
            expanded: open(),
          }}
          hitSlop={touchSlop(triggerHeight())}
          tooltip={hint(
            props.busy
              ? uiText("composerModelBusyHint")
              : uiText("composerModelLabel"),
            c,
          )}
          hoverStyle={
            canHover && !triggerDisabled()
              ? { backgroundColor: c().selected }
              : undefined
          }
          focusVisibleStyle={focusRing(c())}
          style={{
            ...row,
            height: triggerHeight(),
            minWidth: 0,
            maxWidth: props.compact ? compactTriggerMaxWidth : triggerMaxWidth,
            flexShrink: 1,
            paddingHorizontal: space[8],
            borderRadius: corner(skin(), "md"),
            backgroundColor: open() ? c().selected : undefined,
            opacity: triggerDisabled() ? opacity.disabled : 1,
            cursor: triggerDisabled() ? "default" : "pointer",
          }}
        >
          {triggerContent(true)}
        </View>
      }
    >
      <View style={{ paddingVertical: space[4] }}>
        <View
          style={{
            ...row,
            justifyContent: "space-between",
            paddingLeft: inSheet() ? space[16] : space[12],
            paddingRight: space[8],
            paddingVertical: space[4],
            gap: space[8],
          }}
        >
          <Label
            variant="caption"
            tone="muted"
            lines={1}
            style={{ flex: 1, minWidth: 0 }}
          >
            {uiText("composerModelScope", {
              name: props.agent.name,
              runtime: runtimeInfo()?.label ?? runtimeName(props.agent.runtime),
            })}
          </Label>
          <If when={host.can("agents.runtimes")}>
            <Button
              label={uiText("composerModelRefresh")}
              tooltip={uiText("composerModelRefresh")}
              icon="refresh"
              iconOnly
              spinIcon
              busy={loading()}
              tone="ghost"
              labelTone="muted"
              hoverTone="ink"
              size={control.sm}
              iconSize={icon.sm}
              onPress={() => void loadRuntime(true)}
            />
          </If>
        </View>
        <If when={searchable()}>
          <View
            style={{
              paddingHorizontal: inSheet() ? space[16] : space[8],
              paddingBottom: space[4],
            }}
          >
            <SearchField
              label={uiText("searchModels")}
              placeholder={uiText("searchModels")}
              value={query()}
              compact
              onChange={query.set}
            />
          </View>
        </If>
        <If when={showSpinner()}>
          <View
            style={{
              ...row,
              gap: space[8],
              paddingHorizontal: space[12],
              paddingVertical: space[12],
            }}
          >
            <Spinner size={icon.sm} tone="muted" />
            <Label variant="small" tone="muted">
              {uiText("composerModelLoading")}
            </Label>
          </View>
        </If>
        <If when={!showSpinner() && failed()}>
          <View
            style={{
              ...row,
              justifyContent: "space-between",
              gap: space[8],
              paddingHorizontal: space[12],
              paddingVertical: space[8],
            }}
          >
            <Label variant="small" tone="muted" style={{ flex: 1 }}>
              {uiText("composerModelProbeFailed")}
            </Label>
            <Button
              label={uiText("composerModelRetry")}
              tone="ghost"
              size={control.sm}
              onPress={() => void loadRuntime(true)}
            />
          </View>
        </If>
        <If when={!showSpinner()}>
          <SmoothScroll
            style={{ maxHeight: modelListMaxHeight }}
            scrollbar={false}
          >
            <If when={!query().trim()}>
              <MenuRow
                role="menuitemradio"
                label={uiText("runtimeDefault")}
                checked={!currentModelId()}
                disabled={saving()}
                closeOnSelect={false}
                style={itemRowStyle()}
                onSelect={() => void applyModel(null)}
              >
                <Label
                  variant="small"
                  weight={!currentModelId() ? weight.medium : weight.regular}
                  lines={1}
                  style={{ flex: 1, minWidth: 0 }}
                >
                  {uiText("runtimeDefault")}
                </Label>
                <If when={!currentModelId()}>
                  <Icon name="check" size={icon.sm} />
                </If>
              </MenuRow>
            </If>
            <If when={missingConfigured() && !query().trim()}>
              <MenuRow
                role="menuitemradio"
                label={modelLabel()}
                checked
                disabled={saving()}
                closeOnSelect={false}
                style={itemRowStyle()}
                onSelect={() => open.set(false)}
              >
                <Label
                  variant="small"
                  weight={weight.medium}
                  lines={1}
                  style={{ flex: 1, minWidth: 0 }}
                >
                  {modelLabel()}
                </Label>
                <Icon name="check" size={icon.sm} />
              </MenuRow>
            </If>
            <Each of={filteredModels()} key={(entry) => entry.id}>
              {(entry) => {
                const value = () => `${props.agent.runtime}:${entry().id}`;
                const selected = () => currentModelId() === value();
                return (
                  <MenuRow
                    role="menuitemradio"
                    label={entry().name}
                    checked={selected()}
                    disabled={saving()}
                    closeOnSelect={false}
                    style={itemRowStyle()}
                    onSelect={() => void applyModel(value())}
                  >
                    <Label
                      variant="small"
                      weight={selected() ? weight.medium : weight.regular}
                      lines={1}
                      style={{ flex: 1, minWidth: 0 }}
                    >
                      {entry().name}
                    </Label>
                    <If when={selected()}>
                      <Icon name="check" size={icon.sm} />
                    </If>
                  </MenuRow>
                );
              }}
            </Each>
            <If when={query().trim() && filteredModels().length === 0}>
              <View
                style={{
                  alignItems: "center",
                  paddingVertical: space[12],
                  paddingHorizontal: space[12],
                }}
              >
                <Label variant="small" tone="muted">
                  {uiText("noModelsMatch")}
                </Label>
              </View>
            </If>
          </SmoothScroll>
        </If>
        <If when={showThinking()}>
          <MenuRule
            style={{
              height: 1,
              marginVertical: space[4],
              backgroundColor: c().border,
            }}
          />
          <View
            testID="composer-thinking-section"
            style={{
              paddingHorizontal: inSheet() ? space[16] : space[12],
              paddingTop: space[4],
              paddingBottom: space[8],
              gap: space[8],
            }}
          >
            <Label variant="caption" tone="muted">
              {uiText("thinkingLevel")}
            </Label>
            <View style={{ ...row, flexWrap: "wrap", gap: space[4] }}>
              <ThinkingChoice
                label={uiText("modelDefault")}
                selected={currentThinking() === null}
                disabled={saving()}
                onPress={() => void applyThinking(null)}
              />
              <Each of={levels().levels} key={(level) => level}>
                {(level) => (
                  <ThinkingChoice
                    label={thinkingShortLabel(level())}
                    selected={currentThinking() === level()}
                    disabled={saving()}
                    onPress={() => void applyThinking(level())}
                  />
                )}
              </Each>
            </View>
          </View>
        </If>
      </View>
    </MenuFrame>
  );
}

function ThinkingChoice(props: {
  label: string;
  selected: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  const c = colors();
  const skin = Skin();
  return (
    <View
      role="button"
      accessibilityLabel={props.label}
      accessibilityState={{
        selected: props.selected,
        disabled: props.disabled,
      }}
      onPress={() => {
        if (!props.disabled) props.onPress();
      }}
      hoverStyle={
        canHover && !props.disabled
          ? { backgroundColor: c().selected }
          : undefined
      }
      focusVisibleStyle={focusRing(c())}
      style={{
        ...row,
        justifyContent: "center",
        height: control.sm,
        paddingHorizontal: space[8],
        borderWidth: 1,
        borderColor: props.selected ? c().ink : c().border,
        borderRadius: corner(skin(), "md"),
        backgroundColor: props.selected ? c().selected : "transparent",
        opacity: props.disabled ? opacity.disabled : 1,
        cursor: props.disabled ? "default" : "pointer",
      }}
    >
      <Label
        variant="caption"
        tone={props.selected ? "ink" : "mutedInk"}
        weight={props.selected ? weight.medium : weight.regular}
      >
        {props.label}
      </Label>
    </View>
  );
}

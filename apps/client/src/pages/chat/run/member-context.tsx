import type {
  SessionLiveFactsView,
  SessionViewSections,
  ViewDiagnostics,
  AgentView,
  AgentRuntime,
} from "@yuki/client-contracts";
import { cleanup, Clipboard, effect, signal, View, type JSX } from "nsh";
import { DetailSkeleton } from "../../../components";
import { useContextUsage } from "../../../components/context-ring";

import { uiText } from "../../../i18n";
import { followSession, useHost } from "../../../services/host";
import {
  Disclosure,
  Button,
  Caption,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  Selectable,
  SmoothScroll,
  control,
  icon,
  space,
} from "../../../ui";
import {
  ContextSourcesView,
  displayRuntimeLabel,
  parseContextBreakdownResponse,
  type ParsedContextSources,
} from "../context-sources-view";
import { ToolOutput } from "./tool-code";

/** A prompt block's or a tool's row, folded. */
const foldRowHeight = { phone: 40, desktop: 32 } as const;

/** One fold: a block of the prompt, or a tool. */
interface FoldItem {
  key: string;
  name: string;
  /** The muted words after the name: a tool's first line. */
  brief?: string;
  /** The caption at the end of the row: a block's half and size. */
  meta?: string;
  body: string;
}

/**
 * Keys for names that come from another process and may repeat: the name, and which one of them
 * this is. A position alone would move an open fold onto another row when one is added.
 */
function keyed<T extends { name: string }>(
  items: T[],
): { item: T; key: string }[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const nth = (seen.get(item.name) ?? 0) + 1;
    seen.set(item.name, nth);
    return { item, key: nth === 1 ? item.name : `${item.name}#${nth}` };
  });
}

type SourcesState =
  | "idle"
  | "loading"
  | "failed"
  | "legacy"
  | ParsedContextSources;

/**
 * What a member's session has in its context, aligned with `ContextTray`:
 * reads host-injected context sources and any cached runtime breakdown snapshot without triggering
 * live provider `count_tokens` calls automatically, and lets users manually query runtime
 * breakdown when the live session supports it. Falls back to legacy `prompt`/`tools` sections
 * only when connected to an older host that does not publish `hostSources`.
 */
export function MemberContext(props: {
  session: string;
  agentId: string;
  phone: boolean;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const retryTick = signal(0);
  const target = (): string =>
    props.session ? `sessions.${props.session}` : "";
  followSession(() => {
    retryTick();
    return props.session || undefined;
  });
  const usage = useContextUsage(() => props.session || undefined);
  const open = signal<Record<string, boolean>>({});
  const copied = signal("");
  const sourcesState = signal<SourcesState>("idle");
  const queryingRuntime = signal(false);

  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  const agent = (): AgentView | undefined => host.agent(props.agentId);
  const runtime = (): "" | AgentRuntime => agent()?.runtime ?? "";
  const arrived = (): boolean =>
    Boolean(target()) && host.state().targets[target()] !== undefined;
  const failed = (): boolean =>
    Boolean(target()) && Boolean(host.state().missing[target()]);
  const section = <K extends keyof SessionViewSections & string>(
    name: K,
  ): SessionViewSections[K] | undefined =>
    target() ? host.section<SessionViewSections[K]>(target(), name) : undefined;
  const liveFacts = (): SessionLiveFactsView | null | undefined =>
    target()
      ? host.section<SessionLiveFactsView | null>(target(), "liveFacts")
      : undefined;
  const prompt = (): ViewDiagnostics | undefined =>
    section("prompt") as ViewDiagnostics | undefined;

  const canBreakdown = (): boolean =>
    Boolean(props.session && host.can("sessions.breakdown"));

  async function loadSources(includeRuntime: boolean): Promise<void> {
    const session = props.session;
    if (!session || !host.can("sessions.breakdown")) {
      return;
    }
    if (includeRuntime) {
      if (queryingRuntime()) {
        return;
      }
      queryingRuntime.set(true);
    } else {
      sourcesState.set("loading");
    }
    try {
      const response = await host.call(
        "sessions",
        "breakdown",
        includeRuntime ? { session } : { session, includeRuntime: false },
      );
      if (disposed || session !== props.session) {
        return;
      }
      const parsed = parseContextBreakdownResponse(response);
      if (parsed.hasData) {
        sourcesState.set(parsed);
      } else {
        sourcesState.set("legacy");
      }
    } catch {
      if (disposed || session !== props.session) {
        return;
      }
      if (!includeRuntime) {
        sourcesState.set("failed");
      }
    } finally {
      if (!disposed && session === props.session && includeRuntime) {
        queryingRuntime.set(false);
      }
    }
  }

  effect(() => {
    retryTick();
    const session = props.session;
    if (session && host.can("sessions.breakdown")) {
      void loadSources(false);
    } else {
      sourcesState.set("legacy");
    }
  });

  const parsedSources = (): ParsedContextSources | undefined => {
    const current = sourcesState();
    return typeof current === "object" ? current : undefined;
  };

  const canQueryRuntime = (): boolean => {
    const facts = liveFacts();
    if (facts === null) {
      return false;
    }
    if (facts?.contextBreakdown !== undefined) {
      return facts.contextBreakdown;
    }
    const meta = parsedSources()?.runtimeBreakdown;
    return Boolean(meta?.live && meta.supported);
  };

  const runtimeLabel = (): string =>
    displayRuntimeLabel(parsedSources()?.hostSources?.runtime ?? runtime());

  // Legacy built-in loop blocks (older hosts only).
  const blocks = (): FoldItem[] =>
    keyed(
      (Array.isArray(prompt()?.sections) ? prompt()!.sections : [])
        .filter((block) => block !== null && typeof block === "object")
        .map((block) => ({
          name: typeof block.name === "string" ? block.name : "?",
          stable: block.stable === true,
          text: typeof block.text === "string" ? block.text : "",
        })),
    ).map(({ item, key }) => ({
      key: `prompt:${key}`,
      name: item.name,
      meta: uiText("contextBlockMeta", {
        half: item.stable ? "stable" : "adaptive",
        chars: item.text.length.toLocaleString(),
      }),
      body: item.text,
    }));

  const tools = (): FoldItem[] => {
    const list = section("tools");
    return keyed(
      (Array.isArray(list) ? list : []).map((tool) => ({
        name: typeof tool?.name === "string" ? tool.name : "?",
        description:
          typeof tool?.description === "string" ? tool.description.trim() : "",
      })),
    ).map(({ item, key }) => ({
      key: `tool:${key}`,
      name: item.name,
      brief: (item.description.split("\n")[0] ?? "").trim(),
      body: item.description,
    }));
  };

  const summary = (): string => {
    const current = usage();
    if (!current) {
      return "";
    }
    const epoch = section("branch")?.compactionEpoch ?? 0;
    return [
      uiText("contextRing", { detail: current.detail }),
      epoch > 0 ? uiText("contextCompactions", { count: String(epoch) }) : "",
    ]
      .filter(Boolean)
      .join(" · ");
  };

  const loadingLegacy = (): boolean =>
    !runtime() && !!target() && !failed() && !arrived();

  const legacyNotice = (): string => {
    if (runtime()) {
      return uiText("contextOtherRuntime", {
        name: agent()?.name ?? uiText("agent"),
        runtime: displayRuntimeLabel(runtime()),
      });
    }
    if (!target()) {
      return uiText("contextNoPrompt");
    }
    if (failed()) {
      return uiText("contextReadFailed");
    }
    return "";
  };

  function Fold(item: () => FoldItem): JSX.Element {
    const opened = (): boolean => open()[item().key] === true;
    const copyLabel = (): string =>
      copied() === item().key
        ? uiText("copied")
        : uiText("copyBlock", { name: item().name });
    return (
      <View
        style={{
          borderLeftWidth: 1,
          borderRightWidth: 1,
          borderBottomWidth: 1,
          borderColor: c().border,
        }}
      >
        <Disclosure.Root
          open={opened}
          onOpenChange={(next) => {
            open.update((items) => ({ ...items, [item().key]: next }));
          }}
        >
          <Disclosure.Trigger
            label={item().name}
            style={{
              height: props.phone ? foldRowHeight.phone : foldRowHeight.desktop,
              paddingHorizontal: space[12],
              gap: space[4],
              backgroundColor: c().canvas,
            }}
          >
            <Label variant="small" lines={1} style={{ flexShrink: 0 }}>
              {item().name}
            </Label>
            <Label
              variant="small"
              tone="muted"
              lines={1}
              style={{ flex: 1, minWidth: 0 }}
            >
              {(item().brief ?? "") !== "" ? `· ${item().brief}` : ""}
            </Label>
            <If when={item().meta}>
              <Label variant="caption" tone="muted" style={{ flexShrink: 0 }}>
                {item().meta}
              </Label>
            </If>
          </Disclosure.Trigger>
          <Disclosure.Content>
            <View
              style={{
                padding: space[12],
                paddingTop: space[8],
                gap: space[4],
                backgroundColor: c().surface,
              }}
            >
              <View style={{ ...row, justifyContent: "flex-end" }}>
                <View
                  role="button"
                  accessibilityLabel={copyLabel()}
                  onPress={() => {
                    const { key, body } = item();
                    void host.action(async () => {
                      await Clipboard.writeText(body);
                      copied.set(key);
                      setTimeout(() => {
                        if (copied() === key) {
                          copied.set("");
                        }
                      }, 2500);
                    });
                  }}
                  focusVisibleStyle={focusRing(c())}
                  style={{
                    ...row,
                    gap: space[4],
                    height: control.sm,
                    cursor: "pointer",
                  }}
                >
                  <Icon
                    name={copied() === item().key ? "check" : "copy"}
                    size={icon.sm}
                    tone="muted"
                  />
                  <Label variant="caption" tone="muted">
                    {copied() === item().key
                      ? uiText("copied")
                      : uiText("copyAction")}
                  </Label>
                </View>
              </View>
              <Selectable>
                <ToolOutput
                  text={
                    item().body.replaceAll(/^\s*\n|\s+$/gu, "") ||
                    uiText("noRunDetails")
                  }
                />
              </Selectable>
            </View>
          </Disclosure.Content>
        </Disclosure.Root>
      </View>
    );
  }

  function Group(group: {
    title: string;
    caption: string;
    items: () => FoldItem[];
    empty: string;
  }): JSX.Element {
    return (
      <View style={{ gap: space[4] }}>
        <View style={{ ...row, gap: space[8] }}>
          <Caption text={group.title} />
          <Label variant="caption" tone="muted" lines={1} style={grow}>
            {group.caption}
          </Label>
        </View>
        <If
          when={group.items().length}
          else={
            <Label variant="small" tone="muted">
              {group.empty}
            </Label>
          }
        >
          <View style={{ borderTopWidth: 1, borderColor: c().border }}>
            <Each of={group.items()} key={(item) => item.key}>
              {(item) => Fold(item)}
            </Each>
          </View>
        </If>
      </View>
    );
  }

  const inset = props.phone ? space[16] : space[12];
  return (
    <SmoothScroll style={grow} scrollbar={false}>
      <View style={{ padding: inset, gap: space[16] }}>
        <If when={summary()}>
          <Label variant="small" tone="muted">
            {summary()}
          </Label>
        </If>
        <If
          when={canBreakdown() && sourcesState() !== "legacy"}
          else={
            <If
              when={!loadingLegacy() && !legacyNotice()}
              else={
                <If
                  when={loadingLegacy()}
                  else={
                    <View style={{ alignItems: "flex-start", gap: space[8] }}>
                      <Label variant="small" tone="muted">
                        {legacyNotice()}
                      </Label>
                      <If when={failed()}>
                        <Button
                          label={uiText("retry")}
                          icon="refresh"
                          onPress={() => {
                            retryTick.update((count) => count + 1);
                            host.reconnect();
                          }}
                        />
                      </If>
                    </View>
                  }
                >
                  <DetailSkeleton
                    label={uiText("contextReading")}
                    style={{ padding: 0 }}
                  />
                </If>
              }
            >
              <Group
                title={uiText("contextPrompt")}
                caption={
                  prompt()
                    ? uiText("contextPromptSummary", {
                        stable: prompt()!.stableChars.toLocaleString(),
                        adaptive: prompt()!.adaptiveChars.toLocaleString(),
                        count: String(blocks().length),
                      })
                    : ""
                }
                items={blocks}
                empty={uiText("contextNoPrompt")}
              />
              <Group
                title={uiText("contextTools")}
                caption={uiText("contextToolCount", {
                  count: String(tools().length),
                })}
                items={tools}
                empty={uiText("contextNoTools")}
              />
            </If>
          }
        >
          <If when={sourcesState() === "loading"}>
            <DetailSkeleton
              label={uiText("contextReading")}
              style={{ padding: 0 }}
            />
          </If>
          <If when={sourcesState() === "failed"}>
            <View style={{ alignItems: "flex-start", gap: space[8] }}>
              <Label variant="small" tone="muted">
                {uiText("contextReadFailed")}
              </Label>
              <Button
                label={uiText("retry")}
                icon="refresh"
                onPress={() => {
                  retryTick.update((count) => count + 1);
                }}
              />
            </View>
          </If>
          <If when={parsedSources()}>
            {(current) => (
              <View style={{ gap: space[12] }}>
                <If when={current().breakdown !== null && canQueryRuntime()}>
                  <View style={{ alignItems: "flex-start" }}>
                    <Button
                      label={uiText("contextRefreshRuntimeBreakdown")}
                      tone="ghost"
                      size={control.md}
                      icon="refresh"
                      busy={queryingRuntime()}
                      onPress={() => void loadSources(true)}
                    />
                  </View>
                </If>
                <ContextSourcesView
                  data={current()}
                  runtimeLabel={runtimeLabel()}
                  canQueryRuntime={canQueryRuntime()}
                  queryingRuntime={queryingRuntime()}
                  onQueryRuntime={() => void loadSources(true)}
                />
              </View>
            )}
          </If>
        </If>
      </View>
    </SmoothScroll>
  );
}

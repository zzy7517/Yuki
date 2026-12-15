import { ChildSessions } from "./children";
import { NativeActions } from "./native-actions";
import type {
  ConversationInfo,
  ConversationMemberUsage,
  ConversationUsage,
  GenerationRate,
  MemberSpend,
  MemberView,
} from "@eta/client-contracts";
import { displaySpend } from "@eta/client-contracts";
import { effect, reduceMotion, signal, untracked, View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  colors,
  Field,
  Label,
  row,
} from "../../components";
import { AgentFace } from "../../components/agent-face";
import { useContextUsage } from "../../components/context-ring";
import { hint } from "../../components/controls";
import { EmptyState } from "../../components/empty-state";
import { fade, motion, passing } from "../../components/motion";
import { RollingNumber } from "../../components/rolling-number";
import { StatusDot } from "../../components/status-dot";
import { avatar, control, icon, sizes, space } from "../../components/tokens";
import { formatLocale, uiText } from "../../i18n";
import {
  exactTokens,
  formatConversationUsageLine,
  formatCost,
  formatHitRateValue,
  formatUsd,
  hitRateValue,
} from "../../usage";
import { useHost } from "../../services/host";
import { activeReply, memberStatus } from "./member-status";
import { RuntimeInventory } from "./runtime-inventory";
import { MemberStepsLedger, MemberStepsToggle } from "./member-steps";

function formatRss(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The bar atop the member list. */

/** Labels for the one shared conversation usage line (`src/usage/format.ts`). */
const usageLabels = () => ({
  tok: (count: string) => uiText("usageTok", { count }),
  unpriced: (count: string) => uiText("usageUnpricedCount", { count }),
  cacheHit: (rate: string) => uiText("usageCacheHitShort", { rate }),
  locale: formatLocale(),
});

export function ConversationMembers(props: {
  members: MemberView[];
  group: boolean;
  info?: ConversationInfo;
  expandedSession: string;
  onToggleSteps: (session: string) => void;
  onInspect: (member: { id: string; session: string }) => void;
  onInvite: () => void;
  onRemove: (agentId: string) => void;
}) {
  const host = useHost();
  const c = colors();
  /**
   * Whether members can be invited. A general chat lives in its one agent's own directory, where
   * nobody else's session runs: the host would refuse anyone, so the way in is not offered there.
   */
  const canInvite = () =>
    props.group &&
    host.projects().find((entry) => entry.id === props.info?.projectId)
      ?.kind !== "agent_home";
  const convUsage = () =>
    props.info
      ? (host.section<ConversationUsage | null>(
          `conversations.${props.info.id}`,
          "usage",
        ) ?? undefined)
      : undefined;
  const convUsageLine = (u: ConversationUsage) =>
    formatConversationUsageLine(u, usageLabels());
  const convUsageHint = (u: ConversationUsage) => {
    const locale = formatLocale();
    const lines = [
      uiText("usageBreakdown", {
        input: exactTokens(u.input, locale),
        output: exactTokens(u.output, locale),
        cache: exactTokens(u.cacheRead + u.cacheWrite, locale),
      }),
    ];
    if (u.cost !== null && u.cost > 0) {
      lines.push(
        `${uiText("usageCost")}: ${formatCost(u.cost, u.unpriced, locale)}`,
      );
    }
    if (u.cacheSavings !== undefined && u.cacheSavings > 0) {
      lines.push(
        `${uiText("usageCacheSavings")}: ${formatUsd(u.cacheSavings, { locale })}`,
      );
    }
    if (u.unpriced > 0) {
      lines.push(uiText("usageUnpricedCount", { count: String(u.unpriced) }));
    }
    return lines.join("\n");
  };
  const memberUsageOf = (
    agentId: string,
  ): ConversationMemberUsage | undefined =>
    convUsage()?.members?.find((m) => m.agentId === agentId);
  return (
    <>
      <View
        style={{
          ...row,
          justifyContent: "space-between",
          height: sizes.sectionHeader,
          paddingHorizontal: space[12],
          borderBottomWidth: 1,
          borderColor: c().border,
        }}
      >
        <Label variant="small" tone="muted">
          {uiText(
            props.members.length === 1
              ? "oneConversationMember"
              : "conversationMembers",
            {
              count: props.members.length,
            },
          )}
        </Label>
        <If when={canInvite()}>
          <Button
            label={uiText("invite2")}
            tone="ghost"
            labelTone="muted"
            disabled={props.info?.archived}
            onPress={props.onInvite}
          />
        </If>
      </View>
      <If when={convUsage()}>
        {(u) => (
          <View
            tooltip={hint(convUsageHint(u()), c)}
            style={{
              ...row,
              justifyContent: "space-between",
              paddingHorizontal: space[12],
              paddingVertical: space[4],
              borderBottomWidth: 1,
              borderColor: c().border,
            }}
          >
            <Label variant="caption" tone="muted">
              {uiText("usageChatTotal")}
            </Label>
            <Label variant="caption" tone="muted" lines={1}>
              {convUsageLine(u())}
            </Label>
          </View>
        )}
      </If>
      <If when={!props.members.length}>
        <EmptyState
          size="row"
          status="empty"
          loading={null}
          error={null}
          empty={{
            title: uiText("noMembersYet"),
            actions:
              canInvite() && !props.info?.archived
                ? [{ label: uiText("invite2"), onPress: props.onInvite }]
                : undefined,
          }}
          style={{ paddingHorizontal: space[12], paddingVertical: space[12] }}
        />
      </If>
      <Each of={props.members} key={(entry) => entry.agentId}>
        {(entry) => (
          <View style={{ borderBottomWidth: 1, borderColor: c().border }}>
            <View
              style={{
                ...row,
                paddingVertical: space[8],
                paddingHorizontal: space[12],
                gap: space[8],
              }}
            >
              <MemberFace agentId={entry().agentId} />
              <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                <View style={{ ...row, gap: space[4], minWidth: 0 }}>
                  <Label lines={1} style={{ flexShrink: 1, minWidth: 0 }}>
                    {host.agent(entry().agentId)?.name ?? uiText("agent")}
                  </Label>
                  <StatusDot
                    color={activeReply(entry().status) ? c().blue : c().muted}
                    opacity={activeReply(entry().status) ? 1 : 0.4}
                  />
                  <Label
                    variant="caption"
                    tone="muted"
                    lines={1}
                    style={{ flexShrink: 1, minWidth: 0 }}
                  >
                    {memberStatus(entry().status)}
                  </Label>
                  <If
                    when={
                      entry().status === "working" ? entry().sessionId : null
                    }
                  >
                    {(session) => <MemberRate session={session()} />}
                  </If>
                </View>
                <If when={props.info?.projectId}>
                  {(project) => (
                    <RuntimeInventory
                      agentId={entry().agentId}
                      projectId={project()}
                    />
                  )}
                </If>
                <If
                  when={entry().sessionId}
                  else={
                    <Label variant="caption" tone="muted" lines={1}>
                      {uiText("memberNoConversation")}
                    </Label>
                  }
                >
                  {(session) => (
                    <>
                      <NativeGoal session={session()} />
                      <If when={!props.info?.archived}>
                        <ChildSessions
                          session={session()}
                          agentId={entry().agentId}
                        />
                        <NativeActions
                          session={session()}
                          busy={activeReply(entry().status)}
                          title={props.info?.name ?? ""}
                        />
                      </If>
                      <MemberStats
                        session={session()}
                        model={host.agent(entry().agentId)?.model}
                        direct={props.members.length === 1}
                        memberUsage={memberUsageOf(entry().agentId)}
                      />
                    </>
                  )}
                </If>
              </View>
              <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
                <If when={entry().sessionId}>
                  {(session) => (
                    <>
                      <MemberStepsToggle
                        session={session()}
                        open={props.expandedSession === session()}
                        onToggle={() => props.onToggleSteps(session())}
                      />
                      <Button
                        label={uiText("inspectRun")}
                        onPress={() =>
                          props.onInspect({
                            id: entry().agentId,
                            session: session(),
                          })
                        }
                      />
                    </>
                  )}
                </If>
                <ActionMenu
                  label={uiText("memberActions", {
                    name: host.agent(entry().agentId)?.name ?? uiText("agent"),
                  })}
                  triggerStyle={{
                    minWidth: icon.md,
                    width: icon.md,
                    height: space[24],
                    paddingHorizontal: 0,
                  }}
                >
                  <If when={props.group && props.info}>
                    <ActionItem
                      label={uiText("makeSteward")}
                      disabled={
                        props.info?.stewardId === entry().agentId ||
                        props.info?.archived
                      }
                      onSelect={() =>
                        void host.action(() =>
                          host.call("conversations", "setSteward", {
                            conversationId: props.info!.id,
                            agentId: entry().agentId,
                          }),
                        )
                      }
                    />
                    <ActionItem
                      label={uiText("removeMember")}
                      disabled={
                        props.members.length <= 1 || props.info?.archived
                      }
                      onSelect={() => props.onRemove(entry().agentId)}
                    />
                  </If>
                  <If when={entry().sessionId}>
                    {(session) => (
                      <ActionItem
                        label={uiText("inspectRun")}
                        onSelect={() =>
                          props.onInspect({
                            id: entry().agentId,
                            session: session(),
                          })
                        }
                      />
                    )}
                  </If>
                </ActionMenu>
              </View>
            </View>
            <If
              when={
                entry().sessionId && props.expandedSession === entry().sessionId
              }
            >
              <MemberStepsLedger session={entry().sessionId!} />
            </If>
          </View>
        )}
      </Each>
    </>
  );
}

/**
 * A member's face in a fixed slot. The context is not ringed around it any more: how full it is
 * reads in words on the line under the name (`MemberStats`), as docs/DESIGN.md §17 has the
 * right panel.
 */
function MemberFace(props: { agentId: string }) {
  return (
    <View
      testID="member-face"
      style={{
        width: avatar.lg,
        height: avatar.lg,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <AgentFace id={props.agentId} size={avatar.md} />
    </View>
  );
}

/**
 * How fast a working member's model writes: the estimate of the generation in flight, else the
 * last generation's measured rate. Its digits roll to each new value (`RollingNumber`); assistive
 * technologies read the whole value.
 */
function MemberRate(props: { session: string }) {
  const host = useHost();
  const c = colors();
  const rate = () =>
    host.section<GenerationRate | null>(`sessions.${props.session}`, "rate");
  return (
    <If when={rate()}>
      {(current) => {
        const estimate = () => current().basis === "estimate";
        const value = () => Math.round(current().tokensPerSec);
        // The unit around the number, as the message places it.
        const [before, after] = uiText("memberRate", { rate: "\u0000" }).split(
          "\u0000",
        );
        const shown = passing();
        void shown.play(fade(1, motion.counter.appear), true);
        // The `≈` stays while it fades out once the rate is measured.
        const mark = passing();
        let wanted = untracked(estimate);
        const marked = signal(wanted);
        effect(() => {
          if (estimate() === wanted) return;
          wanted = estimate();
          if (wanted) {
            marked.set(true);
            void mark.play(fade(1, motion.counter.appear), true);
          } else if (untracked(reduceMotion)) marked.set(false);
          else
            void mark
              .play(fade(0, motion.counter.appear))
              .then(({ finished }) => finished && !wanted && marked.set(false));
        });
        return (
          <View
            testID={`rate:${props.session}`}
            accessibilityLabel={uiText(
              estimate() ? "memberRateAbout" : "memberRate",
              { rate: String(value()) },
            )}
            tooltip={hint(
              uiText(estimate() ? "memberRateEstimate" : "memberRateMeasured"),
              c,
            )}
            style={{ ...row, gap: space[4], flexShrink: 0, ...shown.style() }}
          >
            <Label variant="caption" tone="muted">
              ·
            </Label>
            <View accessibilityElementsHidden style={{ ...row, flexShrink: 0 }}>
              <If when={marked()}>
                <View style={mark.style()}>
                  <Label variant="caption" tone="muted" mono>
                    ≈
                  </Label>
                </View>
              </If>
              <If when={before}>
                <Label variant="caption" tone="muted" mono>
                  {before}
                </Label>
              </If>
              <RollingNumber value={value()} variant="caption" tone="muted" />
              <Label variant="caption" tone="muted" mono>
                {after}
              </Label>
            </View>
          </View>
        );
      }}
    </If>
  );
}

/**
 * What one member's session holds and has spent, on one line: how full the context is, then the
 * tokens and the tool count. The model is a name, not a count, and the one field that can run
 * longer than the row, so it is the line's tooltip (as in the web sidebar's inline stats).
 */
function NativeGoal(props: { session: string }) {
  const host = useHost();
  const target = () => `sessions.${props.session}`;
  const goal = () =>
    host.section<{
      objective: string;
      status: string;
      tokenBudget?: number | null;
    } | null>(target(), "nativeGoal");
  const facts = () =>
    host.section<{ goals: boolean } | null>(target(), "liveFacts");
  const draft = signal("");
  const statusDraft = signal("");
  const budgetDraft = signal("");
  const shown = () => facts()?.goals === true || !!goal()?.objective;
  const save = () => {
    const objective = draft().trim();
    if (!objective) return;
    const status = statusDraft().trim();
    const budget = Number(budgetDraft().trim());
    const tokenBudget =
      budgetDraft().trim() !== "" && Number.isInteger(budget) && budget > 0
        ? budget
        : undefined;
    void host.action(async () => {
      await host.call("sessions", "setGoal", {
        session: props.session,
        objective,
        ...(status === "" ? {} : { status }),
        ...(tokenBudget === undefined ? {} : { tokenBudget }),
      });
      draft.set("");
      statusDraft.set("");
      budgetDraft.set("");
    });
  };
  const detail = () => {
    const current = goal();
    if (!current?.objective) return "";
    const budget =
      typeof current.tokenBudget === "number"
        ? uiText("goalBudgetLine", { count: current.tokenBudget })
        : "";
    const status = current.status
      ? uiText("goalStatusLine", { status: current.status })
      : "";
    return [status, budget].filter(Boolean).join(" · ");
  };
  return (
    <If when={shown()}>
      <View style={{ gap: space[4] }}>
        <If when={goal()?.objective}>
          {(objective) => (
            <View style={{ ...row, gap: space[8] }}>
              <Label
                variant="caption"
                tone="muted"
                lines={1}
                style={{ flex: 1 }}
              >
                {uiText("nativeGoal", { objective: objective() })}
                {detail() ? ` · ${detail()}` : ""}
              </Label>
              <Button
                label={uiText("clearGoal")}
                tone="ghost"
                size={control.sm}
                labelVariant="caption"
                onPress={() =>
                  void host.action(() =>
                    host.call("sessions", "clearGoal", {
                      session: props.session,
                    }),
                  )
                }
              />
            </View>
          )}
        </If>
        <View style={{ ...row, gap: space[4] }}>
          <Field
            label={uiText("goalPlaceholder")}
            value={draft()}
            onChange={draft.set}
            onSubmit={save}
            style={{ flex: 1, height: control.md }}
          />
          <Button
            label={uiText("setGoal")}
            tone="ghost"
            size={control.sm}
            labelVariant="caption"
            disabled={!draft().trim()}
            onPress={save}
          />
        </View>
        <View style={{ ...row, gap: space[4] }}>
          <Field
            label={uiText("goalStatusPlaceholder")}
            value={statusDraft()}
            onChange={statusDraft.set}
            onSubmit={save}
            style={{ flex: 1, height: control.md }}
          />
          <Field
            label={uiText("goalBudgetPlaceholder")}
            value={budgetDraft()}
            onChange={budgetDraft.set}
            onSubmit={save}
            style={{ flex: 1, height: control.md }}
          />
        </View>
      </View>
    </If>
  );
}

function MemberStats(props: {
  session: string;
  model?: string | null;
  /** A one-seat chat reads the runtime's own usage, context and session file. */
  direct?: boolean;
  /** Per-member cumulative usage from `conversations.<id>.usage.members`. */
  memberUsage?: ConversationMemberUsage;
}) {
  const host = useHost();
  const c = colors();
  const target = () => `sessions.${props.session}`;
  const context = useContextUsage(() => props.session);
  const spend = (key: keyof MemberSpend) =>
    displaySpend(
      host.section<MemberSpend>(target(), "spend")?.[key],
      formatLocale(),
    );
  const tools = () => host.section<unknown[]>(target(), "tools");
  const model = () =>
    host.section<{ id: string }>(target(), "model")?.id ??
    props.model ??
    uiText("defaultModel");
  const spent = () => {
    const mu = props.memberUsage;
    if (mu !== undefined && mu.requests > 0) {
      const summary = formatConversationUsageLine(mu, usageLabels());
      return tools()
        ? `${uiText("usageSpendLabel")} ${summary} · ${uiText("memberTools", {
            count: String(tools()!.length),
          })}`
        : `${uiText("usageSpendLabel")} ${summary}`;
    }
    return `${uiText("memberUsage", {
      input: spend("input"),
      output: spend("output"),
      cache: spend("cache"),
    })} · ${uiText("memberTools", {
      count: tools() ? String(tools()!.length) : "—",
    })}`;
  };
  const spentTooltip = () => {
    const mu = props.memberUsage;
    if (mu === undefined || mu.requests === 0) return model();
    const locale = formatLocale();
    const parts = [
      model(),
      uiText("usageBreakdown", {
        input: exactTokens(mu.input, locale),
        output: exactTokens(mu.output, locale),
        cache: exactTokens(mu.cacheRead + mu.cacheWrite, locale),
      }),
    ];
    const hit = hitRateValue(mu.cacheReportedRead, mu.cacheReportedPrompt);
    if (hit !== null) {
      parts.push(`${uiText("usageCacheHitRate")}: ${formatHitRateValue(hit)}`);
    }
    return parts.join("\n");
  };
  /** How full the context is, said whole for assistive technologies and a hover. */
  const reading = () => {
    const current = context();
    return current && uiText("contextRing", { detail: current.detail });
  };
  const facts = () =>
    host.section<{
      effort: string | null;
      serviceTier: string | null;
    } | null>(target(), "liveFacts");
  const memory = signal("");
  const sessionFile = signal("");
  const parts = signal<
    { name: string; tokens: number; kind: string }[] | undefined
  >(undefined);
  const ledger = () =>
    props.direct
      ? host.section<{
          usage: {
            total: { input: number; output: number } | null;
          };
          context: { percent: number | null } | null;
          children: number;
        } | null>(target(), "ledger")
      : null;
  const ledgerLine = () => {
    const current = ledger();
    if (!current) return "";
    const bits: string[] = [];
    if (current.usage.total) {
      bits.push(
        uiText("runtimeUsage", {
          input: current.usage.total.input.toLocaleString(formatLocale()),
          output: current.usage.total.output.toLocaleString(formatLocale()),
        }),
      );
    }
    const percent = current.context?.percent;
    if (typeof percent === "number") {
      bits.push(uiText("runtimeContext", { percent: Math.round(percent) }));
    }
    if (current.children > 0) {
      bits.push(uiText("sessionChildren", { count: current.children }));
    }
    return bits.join(" · ");
  };
  return (
    <View
      tooltip={hint(spentTooltip(), c)}
      style={{ minWidth: 0, gap: space[2] }}
    >
      <View style={{ ...row, minWidth: 0, gap: space[4] }}>
        <If when={context()}>
          {(current) => (
            <View
              role="button"
              accessibilityLabel={reading() ?? uiText("contextRead")}
              tooltip={hint(reading(), c)}
              onPress={() =>
                void host.action(async () => {
                  const [answer, used, file] = await Promise.all([
                    host.call<{
                      breakdown: {
                        categories: {
                          name: string;
                          tokens: number;
                          kind: string;
                        }[];
                      } | null;
                    }>("sessions", "breakdown", { session: props.session }),
                    host.call<{
                      resources: { rss: number; processes: number } | null;
                    }>("sessions", "resources", { session: props.session }),
                    props.direct
                      ? host.call<{ path: string | null }>(
                          "sessions",
                          "nativeFile",
                          { session: props.session },
                        )
                      : Promise.resolve(undefined),
                  ]);
                  parts.set(answer?.breakdown?.categories);
                  const reading = used?.resources;
                  memory.set(
                    reading
                      ? uiText("runtimeMemory", {
                          processes: reading.processes,
                          rss: formatRss(reading.rss),
                        })
                      : "",
                  );
                  sessionFile.set(
                    file?.path
                      ? uiText("nativeSessionFile", { path: file.path })
                      : "",
                  );
                })
              }
              style={{ ...row, gap: space[4], flexShrink: 0 }}
            >
              <Label variant="caption" tone="muted">
                {uiText("usageContextLabel")}
              </Label>
              <Label variant="caption">{current().label}</Label>
            </View>
          )}
        </If>
        <If when={facts()?.effort || facts()?.serviceTier}>
          <Label variant="caption" tone="muted" lines={1} style={{ flex: 1 }}>
            {facts()?.effort
              ? ` · ${uiText("runtimeEffort", { level: facts()?.effort ?? "" })}`
              : ""}
            {facts()?.serviceTier
              ? ` · ${uiText("serviceTier", { tier: facts()?.serviceTier ?? "" })}`
              : ""}
          </Label>
        </If>
      </View>
      <Label variant="caption" tone="muted" lines={1}>
        {spent()}
      </Label>
      <If when={ledgerLine()}>
        {(text) => (
          <Label variant="caption" tone="muted" lines={1}>
            {text()}
          </Label>
        )}
      </If>
      <If when={memory()}>
        {(text) => (
          <Label variant="caption" tone="muted" lines={1}>
            {text()}
          </Label>
        )}
      </If>
      <If when={sessionFile()}>
        {(text) => (
          <Label variant="caption" tone="muted" lines={1}>
            {text()}
          </Label>
        )}
      </If>
      <If when={parts()}>
        {(rows) => (
          <View style={{ paddingTop: space[4] }}>
            <Each of={rows()}>
              {(part) => (
                <Label variant="caption" tone="muted" lines={1}>
                  {`${part().name} · ${part().tokens}`}
                </Label>
              )}
            </Each>
          </View>
        )}
      </If>
    </View>
  );
}

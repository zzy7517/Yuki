import {
  type Layout,
  Button,
  colors,
  Icon,
  Label,
  row,
  Selectable,
  StatusDot,
  avatar,
  control,
  icon,
  radius,
  space,
  Disclosure,
} from "../../ui";
import type {
  AgentRequestView,
  MessageView,
  AgentRequestStatus,
} from "@yuki/client-contracts";

import { signal, View, type JSX } from "nsh";

import { AgentFace } from "../../components/agent-face";

import { showToast } from "../../components/toast";

import { uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";

/**
 * A request between agents, as the person reads it: who asked whom, how it stands, and (opened)
 * what was asked and what came back. The timeline draws one as a folded line when a request
 * arrives in the chat's project or is answered to the chat (`data.event`, `agent_request` and
 * `agent_request_result`); the project's page lists the recent ones the same way.
 */

/** The two events a system row of a chat carries for a request (`docs/project-leader.md` §3.4). */
export type AgentRequestEvent = "agent_request" | "agent_request_result";

export function agentRequestEvent(
  message: MessageView,
): AgentRequestEvent | undefined {
  const event = message.data.event;
  if (message.kind !== "system") {
    return undefined;
  }
  return event === "agent_request" || event === "agent_request_result"
    ? event
    : undefined;
}

const statusLabel = (status: AgentRequestView["status"]): string =>
  uiText(
    status === "queued"
      ? "collaborationQueued"
      : status === "working"
        ? "collaborationWorking"
        : status === "answered"
          ? "collaborationAnswered"
          : status === "failed"
            ? "collaborationFailed"
            : "collaborationCancelled",
  );

/** The request a system row is about, by the id it carries. */
export function useAgentRequest() {
  const host = useHost();
  return (id: string | undefined): AgentRequestView | undefined =>
    id !== undefined && id !== ""
      ? host
          .list<AgentRequestView>("collaboration")
          .find((request) => request.id === id)
      : undefined;
}

export function AgentRequestCard(props: {
  /** The request; none where the host's list no longer has it. */
  request: AgentRequestView | undefined;
  /** The row's event, for the line said while the request itself is not at hand. */
  event?: AgentRequestEvent | undefined;
  layout: Layout;
  /**
   * Whether it may be taken back: the host's rule, for whoever asks (`cancel_request`, or
   * `collaboration.cancel` from the project's page). Only while it is unanswered: a turn under
   * way is stopped. After it has ended the host says `request_finished`.
   */
  cancellable?: boolean;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const open = signal(false);
  const busy = signal(false);
  const phone = (): boolean => props.layout === "phone";
  const request = (): AgentRequestView | undefined => props.request;
  const name = (agentId: string): string =>
    host.agentDisplay(agentId)?.name ?? uiText("taskDeletedAgent");
  const project = (id: string | null): string =>
    id !== null && id !== "" ? (host.projectDisplay(id)?.name ?? "") : "";
  /** "Ada asked Bo" (of project api), or the other way round where the names are missing. */
  const line = (): string => {
    const one = request();
    if (!one) {
      return uiText(
        props.event === "agent_request_result"
          ? "collaborationAnsweredLine"
          : "collaborationArrivedLine",
      );
    }
    const to = `${name(one.to.agentId)}${one.to.projectId !== null && one.to.projectId !== "" ? ` · ${project(one.to.projectId)}` : ""}`;
    return uiText("collaborationAsk", {
      from: name(one.from.agentId),
      to,
    });
  };
  const status = (): AgentRequestStatus | undefined => request()?.status;
  const tone = (): "red" | "blue" | "green" | "muted" =>
    status() === "failed"
      ? "red"
      : status() === "answered"
        ? "green"
        : status() === "cancelled"
          ? "muted"
          : "blue";
  function cancel(): void {
    const one = request();
    if (!one || busy()) {
      return;
    }
    busy.set(true);
    void host
      .action(() => host.call("collaboration", "cancel", { requestId: one.id }))
      .then(() => {
        open.set(false);
      })
      .catch((problem: unknown) => {
        showToast({
          title: uiText("saveFailed"),
          body: problemText(problem, host.names),
          tone: "red",
        });
      })
      .finally(() => {
        busy.set(false);
      });
  }
  const one = (): AgentRequestView | undefined => request();
  return (
    <View
      testID="agent-request-card"
      style={{
        alignSelf: "stretch",
        marginHorizontal: phone() ? 0 : space[16],
        borderWidth: 1,
        borderColor: c().border,
        borderRadius: radius.sm,
        backgroundColor: c().surface,
      }}
    >
      <Disclosure.Root open={open} onOpenChange={open.set}>
        <Disclosure.Trigger
          label={line()}
          style={{
            minHeight: control.touch,
            paddingHorizontal: space[12],
            paddingVertical: space[8],
            gap: space[8],
          }}
        >
          <Icon
            name={one()?.kind === "delegate" ? "gitBranch" : "chat"}
            size={icon.sm}
            tone="muted"
          />
          <If when={phone() ? undefined : one()}>
            {(current) => (
              <>
                <AgentFace id={current().from.agentId} size={avatar.sm} />
                <AgentFace id={current().to.agentId} size={avatar.sm} />
              </>
            )}
          </If>
          <Label
            variant="small"
            lines={phone() ? 2 : 1}
            style={{ flex: 1, minWidth: 0 }}
          >
            {line()}
          </Label>
          <If when={status()}>
            {(state) => (
              <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
                <StatusDot
                  color={c()[tone()]}
                  running={state() === "working" || state() === "queued"}
                  failed={state() === "failed"}
                />
                <Label variant="caption" tone={tone()} lines={1}>
                  {statusLabel(state())}
                </Label>
              </View>
            )}
          </If>
        </Disclosure.Trigger>
        <Disclosure.Content>
          <View
            style={{
              gap: space[8],
              paddingHorizontal: space[12],
              paddingBottom: space[12],
            }}
          >
            <If when={one()}>
              {(current) => (
                <>
                  <Label variant="caption" tone="muted">
                    {uiText("collaborationRequest")}
                  </Label>
                  <Selectable>
                    <Label variant="small">{current().text}</Label>
                  </Selectable>
                  <If when={current().result}>
                    {(result) => (
                      <>
                        <Label variant="caption" tone="muted">
                          {uiText("collaborationResult")}
                        </Label>
                        <Selectable>
                          <Label variant="small">{result()}</Label>
                        </Selectable>
                      </>
                    )}
                  </If>
                  <If when={current().detail}>
                    {(detail) => (
                      <Label variant="small" tone="red">
                        {detail()}
                      </Label>
                    )}
                  </If>
                  <If when={current().task}>
                    {(task) => (
                      <Label variant="caption" tone="muted" lines={1}>
                        {uiText("collaborationTask", {
                          number: task().number,
                        })}{" "}
                        · {task().title}
                      </Label>
                    )}
                  </If>
                  {/* Unanswered: a request waits for nobody, so this is mostly a turn under way. */}
                  <If
                    when={
                      props.cancellable &&
                      (current().status === "queued" ||
                        current().status === "working")
                    }
                  >
                    <View>
                      <Button
                        label={uiText("collaborationCancel")}
                        tone="ghost"
                        labelTone="muted"
                        size={phone() ? control.touch : control.sm}
                        busy={busy()}
                        onPress={cancel}
                      />
                    </View>
                  </If>
                </>
              )}
            </If>
          </View>
        </Disclosure.Content>
      </Disclosure.Root>
    </View>
  );
}

/** The recent requests to do with a project, newest first. */
export function projectRequests(
  requests: readonly AgentRequestView[],
  projectId: string,
): AgentRequestView[] {
  return requests
    .filter(
      (request) =>
        request.from.projectId === projectId ||
        request.to.projectId === projectId,
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** The project's own list of them, for its page: the newest few, each a card. */
export function CollaborationList(props: {
  projectId: string;
  layout: Layout;
  /** How many to list before "more" folds the rest away. */
  limit?: number;
}): JSX.Element {
  const host = useHost();
  // The list is an eager target; followed here so what is drawn goes on changing.
  follow(() => (host.can("collaboration.list") ? "collaboration" : undefined));
  const shown = signal<number | undefined>();
  const requests = (): AgentRequestView[] =>
    projectRequests(
      host.list<AgentRequestView>("collaboration"),
      props.projectId,
    );
  const limit = (): number => props.limit ?? 5;
  const listed = (): AgentRequestView[] =>
    shown() === undefined ? requests().slice(0, limit()) : requests();
  return (
    <View style={{ gap: space[8], paddingTop: space[4] }}>
      <If when={!requests().length}>
        <Label variant="caption" tone="muted">
          {uiText("collaborationEmpty")}
        </Label>
      </If>
      <Each of={listed()} key={(request) => request.id}>
        {(request) => (
          <AgentRequestCard
            request={request()}
            layout={props.layout}
            cancellable
          />
        )}
      </Each>
      <If when={shown() === undefined && requests().length > limit()}>
        <View>
          <Button
            label={uiText("collaborationShowMore", {
              count: requests().length - limit(),
            })}
            tone="ghost"
            labelTone="muted"
            size={control.sm}
            onPress={() => {
              shown.set(requests().length);
            }}
          />
        </View>
      </If>
    </View>
  );
}

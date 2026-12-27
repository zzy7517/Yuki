import { Button, Label, row, control, space } from "../../ui";
import type { SessionLiveFactsView } from "@yuki/client-contracts";
import { cleanup, effect, type JSX, signal, View } from "nsh";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import {
  ContextSourcesView,
  displayRuntimeLabel,
  parseContextBreakdownResponse,
  type ParsedContextSources,
} from "./context-sources-view";

type TrayState = "idle" | "loading" | "failed" | "empty" | ParsedContextSources;

/** A manual read can call the provider. Never poll it or merge it with a different window snapshot. */
export function ContextTray(props: {
  session?: string;
  agentId?: string;
  children: JSX.Element;
}): JSX.Element {
  const host = useHost();
  const state = signal<TrayState>("idle");
  const refreshing = signal(false);
  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  let lastSession = props.session;
  effect(() => {
    const current = props.session;
    if (current !== lastSession) {
      lastSession = current;
      state.set("idle");
      refreshing.set(false);
    }
  });

  const liveFacts = (): SessionLiveFactsView | null | undefined =>
    props.session !== undefined && props.session !== ""
      ? host.section<SessionLiveFactsView | null>(
          `sessions.${props.session}`,
          "liveFacts",
        )
      : undefined;

  const data = (): ParsedContextSources | undefined => {
    const current = state();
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
    const meta = data()?.runtimeBreakdown;
    if (meta !== undefined) {
      return meta.live && meta.supported;
    }
    return true;
  };

  const runtimeLabel = (): string => {
    const fromHost = data()?.hostSources?.runtime;
    const fromAgent =
      props.agentId !== undefined && props.agentId !== ""
        ? host.agent(props.agentId)?.runtime
        : undefined;
    return displayRuntimeLabel(fromHost ?? fromAgent);
  };

  async function read(): Promise<void> {
    if (state() === "loading" || refreshing()) {
      return;
    }
    const session = props.session;
    if (session === undefined || session === "") {
      return;
    }
    const hadData = data() !== undefined;
    if (hadData) {
      refreshing.set(true);
    } else {
      state.set("loading");
    }
    try {
      const response = await host.call("sessions", "breakdown", {
        session,
      });
      if (disposed || session !== props.session) {
        return;
      }
      const parsed = parseContextBreakdownResponse(response);
      if (parsed.hasData) {
        state.set(parsed);
      } else if (parsed.invalidBreakdown) {
        state.set("failed");
      } else {
        state.set("empty");
      }
    } catch {
      if (!disposed && session === props.session && !hadData) {
        state.set("failed");
      }
    } finally {
      if (!disposed && session === props.session) {
        refreshing.set(false);
      }
    }
  }

  return (
    <View style={{ gap: space[4] }}>
      <If when={props.session && host.can("sessions.breakdown")}>
        <View style={{ gap: space[8] }}>
          <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
            <If when={data()}>
              <Button
                label={uiText("back")}
                tone="ghost"
                size={control.md}
                icon="back"
                onPress={() => {
                  state.set("idle");
                }}
              />
            </If>
            <If when={!data() || canQueryRuntime()}>
              <Button
                label={uiText(
                  state() === "failed"
                    ? "retry"
                    : data()
                      ? "contextRefreshRuntimeBreakdown"
                      : "contextSources",
                )}
                tone="ghost"
                size={control.md}
                icon={state() === "idle" ? "lines" : "refresh"}
                busy={state() === "loading" || refreshing()}
                onPress={() => void read()}
              />
            </If>
            <If when={state() === "failed" || state() === "empty"}>
              <Label variant="caption" tone="muted">
                {uiText(
                  state() === "failed"
                    ? "contextReadFailed"
                    : "contextUnavailable",
                )}
              </Label>
            </If>
          </View>
          <If when={data()}>
            {(current) => (
              <ContextSourcesView
                data={current()}
                runtimeLabel={runtimeLabel()}
                canQueryRuntime={canQueryRuntime()}
                queryingRuntime={refreshing()}
                onQueryRuntime={() => void read()}
              />
            )}
          </If>
        </View>
      </If>
      <If when={!data() || !host.can("sessions.breakdown")}>
        {props.children}
      </If>
    </View>
  );
}

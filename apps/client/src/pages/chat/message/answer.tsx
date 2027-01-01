import type {
  AgentRuntime,
  AgentRuntimeInfo,
  MachineView,
} from "@yuki/client-contracts";
import { runtimeName } from "../../../services/machine-refusal";
import { RuntimeConnectionDialog } from "../../settings/runtimes/connection-dialog";
import { createRuntimeListing } from "../../settings/runtimes/listing";
import {
  type JSX,
  createMotion,
  signal,
  effect,
  reduceMotion,
  cleanup,
  View,
  type ViewRef,
  computed,
} from "nsh";
import {
  colors,
  space,
  WarningLine,
  row,
  Button,
  control,
  icon,
  focusRing,
  Label,
  weight,
  ActionLink,
} from "../../../ui";
import type { MessagePart } from "./model";
import { latestPlanOf, InlinePlan } from "./plan";
import { missingRemoteCli, replyFailure } from "../reply-failure";
import { uiText } from "../../../i18n";
import { chatText } from "../../../components/editor";
import { CaptainReview } from "../captain-review";
import { messageTime } from "../message-time";
import { InsertedBlock } from "./inserts";

/** Streaming caret blink period. */
const CARET_BLINK_MS = 900;

/** 2px accent caret shown at the end of a streaming AI answer (steady under reduced motion). */
function StreamingCaret(): JSX.Element {
  const c = colors();
  const blink = createMotion();
  effect(() => {
    if (reduceMotion()) {
      blink.stop();
      blink.reset();
      return;
    }
    void blink.play({
      keyframes: { opacity: [1, 0.2, 1] },
      duration: CARET_BLINK_MS,
      easing: "easeInOut",
      iterations: "infinite",
    });
  });
  cleanup(() => {
    blink.stop();
  });
  return (
    <View
      testID="streaming-caret"
      style={{
        width: space[2],
        height: space[16],
        backgroundColor: c().blue,
        marginTop: space[2],
        ...(reduceMotion() ? {} : blink.style),
      }}
    />
  );
}
function ConfigureRuntime(props: {
  machine: MachineView;
  runtime: AgentRuntime;
  phone: boolean;
}): JSX.Element {
  const listing = createRuntimeListing();
  const opened = signal<AgentRuntimeInfo | undefined>();
  const check = async (): Promise<void> => {
    const info = await listing.refreshRuntime(props.machine, props.runtime);
    if (info) {
      opened.set(info);
    }
  };
  return (
    <>
      <Button
        label={uiText("replyConfigureRuntime")}
        size={control.sm}
        labelVariant="caption"
        busy={listing.probing(props.machine, props.runtime)}
        onPress={() => void check()}
      />
      <If when={listing.error(props.machine)}>
        {(error) => <WarningLine text={error()} />}
      </If>
      <If when={opened()}>
        {(runtime) => (
          <RuntimeConnectionDialog
            mode={{ kind: "builtin", runtime: runtime() }}
            machine={props.machine}
            listing={listing}
            phone={props.phone}
            onClose={() => {
              opened.set(undefined);
            }}
          />
        )}
      </If>
    </>
  );
}

export function MessageAnswer(input: MessagePart): JSX.Element {
  const model = input.model;
  const {
    props,
    item,
    active,
    content,
    answer,
    review,
    c,
    report,
    openReport,
    stored,
    pluginsFor,
    minAnswerHeight,
    pieces,
    mentionRefs,
    sender,
  } = model;
  let reply: ViewRef | undefined = undefined;
  const activePlan = computed(() => latestPlanOf(content().steps));
  const missing = computed(() =>
    item().status === "failed" ? missingRemoteCli(item()) : undefined,
  );
  const remote = (): MachineView | undefined => {
    const agent = model.host.agent(item().agentId);
    if (
      agent?.machineId === undefined ||
      agent.runtime !== missing()?.runtime
    ) {
      return undefined;
    }
    return model.host
      .list<MachineView>("machines")
      .find(
        (machine) =>
          machine.kind !== "primary" && machine.id === agent.machineId,
      );
  };
  const setup = computed(
    (): { machine: MachineView; runtime: AgentRuntime } | undefined => {
      const cli = missing();
      if (
        !cli ||
        props.readOnly === true ||
        !model.host.can("agents.runtimes") ||
        !model.host.can("agents.configureRuntime")
      ) {
        return undefined;
      }
      const machine = remote();
      return machine?.status === "online"
        ? { machine, runtime: cli.runtime }
        : undefined;
    },
  );
  const failure = (): string => {
    const cli = missing();
    if (!cli) {
      return replyFailure(item(), props.sameFailureAsNext);
    }
    const machine = remote();
    return machine
      ? uiText("replyMissingCli", {
          machine: machine.name,
          runtime: runtimeName(cli.runtime),
          command: cli.command,
        })
      : uiText("replyMissingRemoteCli", { command: cli.command });
  };

  return (
    <>
      <If when={activePlan()}>{(plan) => <InlinePlan items={plan()} />}</If>
      <If when={item().status === "failed" && !review()}>
        {/* A failed reply says why, as a warning line, with Retry when available; its time is
         * in the row above, with its name. */}
        <View style={{ gap: space[8], paddingHorizontal: space[2] }}>
          <WarningLine text={failure()} />
          <If when={props.onRetry}>
            <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
              <If when={setup()}>
                {(target) => (
                  <ConfigureRuntime
                    machine={target().machine}
                    runtime={target().runtime}
                    phone={props.phone}
                  />
                )}
              </If>
              <Button
                label={uiText("retry")}
                icon="refresh"
                size={control.sm}
                iconSize={icon.sm}
                labelVariant="caption"
                style={{ gap: space[4], paddingHorizontal: space[8] }}
                onPress={() => props.onRetry?.()}
              />
            </View>
          </If>
        </View>
      </If>
      <If
        when={review()}
        else={
          <If when={answer()}>
            {(text) => (
              <View
                testID="reply-answer"
                ref={(node) => {
                  reply = node;
                }}
                onLayout={(event) => {
                  if (
                    active() &&
                    event.bounds.size.height > minAnswerHeight()
                  ) {
                    minAnswerHeight.set(event.bounds.size.height);
                  }
                }}
                style={{
                  paddingTop:
                    pieces().at(-1)?.type === "segment" ? space[2] : 0,
                  minHeight:
                    active() && minAnswerHeight() > 0
                      ? minAnswerHeight()
                      : undefined,
                }}
              >
                <If when={report()}>
                  {(header) => (
                    <ActionLink
                      openWith="app"
                      accessibilityLabel={header().title}
                      onPress={() => {
                        openReport(header().number);
                      }}
                      focusVisibleStyle={focusRing(c())}
                      hoverStyle={{ backgroundColor: c().selectedSoft }}
                      style={{
                        cursor: "pointer",
                        alignSelf: "flex-start",
                        maxWidth: "100%",
                      }}
                    >
                      <Label tone="blue" weight={weight.medium}>
                        {header().title}
                      </Label>
                    </ActionLink>
                  )}
                </If>
                <chatText.View
                  text={{
                    text: report()?.body ?? text(),
                    mentions: mentionRefs(),
                  }}
                  plugins={pluginsFor(item())}
                  streaming={active()}
                  label={uiText("replyOf", {
                    name: sender.accessibleName(),
                  })}
                  onSelectionChange={(event) =>
                    props.onSelectionChange?.(event, reply)
                  }
                />
                <If when={active()}>
                  <StreamingCaret />
                </If>
              </View>
            )}
          </If>
        }
      >
        {(items) => (
          <View style={{ gap: space[4] }}>
            <CaptainReview
              items={items()}
              time={messageTime(item().createdAt, false)}
              onPending={props.onPending}
            />
            {/* The card's time and its Insert are in the row above it, with the other
             * replies'. */}
            <InsertedBlock
              additions={props.additions}
              phone={props.phone}
              taskContext={props.taskContext}
              textOf={stored}
              pluginsFor={pluginsFor}
            />
          </View>
        )}
      </If>
    </>
  );
}

import { signal, View, type ScrollRef } from "nsh";
import {
  Button,
  colors,
  Field,
  grow,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { control, radius, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import { Empty } from "../../ui";

type Exchange = { question: string; answer: string };

// A new process handles every question. Keep whole recent pairs within the RPC limit.
function followUp(history: Exchange[], question: string): string {
  const recent: Exchange[] = [];
  let prompt = question;
  for (const pair of history.slice(-6).reverse()) {
    recent.unshift(pair);
    const next =
      "Previous BTW exchanges (JSON):\n" +
      JSON.stringify(recent) +
      "\nCurrent question:\n" +
      question;
    if (next.length > Math.min(64000, question.length + 16000)) break;
    prompt = next;
  }
  return prompt;
}

/** Owned by the conversation. A late reply writes only to its original thread. */
export function createBtwThread(
  host: ReturnType<typeof useHost>,
  session: string,
) {
  const exchanges = signal<Exchange[]>([]);
  const draft = signal("");
  const pending = signal("");
  const error = signal("");
  const state = signal<"checking" | "ready" | "unsupported" | "failed">(
    "checking",
  );
  async function check() {
    state.set("checking");
    error.set("");
    try {
      const actions = await host.call(
        "sessions",
        "nativeActions",
        { session },
        { timeoutMs: 60000 },
      );
      state.set(actions.sideQuestion ? "ready" : "unsupported");
    } catch (problem) {
      error.set(problemText(problem));
      state.set("failed");
    }
  }
  const locked = () => state() !== "ready" || !!pending() || !draft().trim();
  async function submit() {
    if (locked()) return;
    const question = draft().trim();
    pending.set(question);
    error.set("");
    try {
      const result = await host.call(
        "sessions",
        "sideQuestion",
        { session, question: followUp(exchanges(), question) },
        { timeoutMs: 120000 },
      );
      exchanges.update((all) => [...all, { question, answer: result.answer }]);
      draft.set("");
    } catch (problem) {
      error.set(problemText(problem));
    } finally {
      pending.set("");
    }
  }
  void check();
  return { exchanges, draft, pending, error, state, check, locked, submit };
}
export type BtwThread = ReturnType<typeof createBtwThread>;

export function LeaderBtw(props: { thread: BtwThread; phone: boolean }) {
  const thread = props.thread;
  const c = colors();
  let scroll: ScrollRef | undefined;
  function Question(props: { text: string }) {
    return (
      <View
        style={{
          alignSelf: "flex-end",
          paddingHorizontal: space[12],
          paddingVertical: space[8],
          backgroundColor: c().selectedSoft,
          borderRadius: radius.md,
        }}
      >
        <Label variant="small">{props.text}</Label>
      </View>
    );
  }
  return (
    <>
      <If when={thread.state() === "unsupported"}>
        <Empty title={uiText("btwUnavailable")} />
      </If>
      <If when={thread.state() === "checking"}>
        <Empty title={uiText("waitingForAgent")} />
      </If>
      <If when={thread.state() === "ready"}>
        <SmoothScroll
          style={grow}
          ref={(node) => {
            scroll = node;
          }}
        >
          <View
            onLayout={() => scroll?.scrollToEnd({ animated: false })}
            style={{ gap: space[12], padding: space[12] }}
          >
            <If when={!thread.exchanges().length && !thread.pending()}>
              <Label variant="small" tone="muted">
                {uiText("btwEmpty")}
              </Label>
            </If>
            <Each of={thread.exchanges()}>
              {(pair) => (
                <>
                  <Question text={pair().question} />
                  <Label variant="small">{pair().answer}</Label>
                </>
              )}
            </Each>
            <If when={thread.pending()}>
              <Question text={thread.pending()} />
              <Label variant="small" tone="muted">
                {uiText("waitingForAgent")}
              </Label>
            </If>
          </View>
        </SmoothScroll>
      </If>
      <If when={thread.error()}>
        <View style={{ padding: space[12] }}>
          <Label variant="small" tone="warning" lines={3}>
            {thread.error()}
          </Label>
          <If when={thread.state() === "failed"}>
            <Button
              label={uiText("retry")}
              onPress={() => void thread.check()}
            />
          </If>
        </View>
      </If>
      <If when={thread.state() === "ready"}>
        <View
          style={{ ...row, gap: space[8], padding: space[12], flexShrink: 0 }}
        >
          <View style={{ flex: 1, minWidth: 0 }}>
            <Field
              label={uiText("btwQuestion")}
              placeholder={uiText("btwQuestion")}
              maxLength={64000}
              value={thread.pending() ? "" : thread.draft()}
              readonly={!!thread.pending()}
              onChange={thread.draft.set}
              onSubmit={() => void thread.submit()}
            />
          </View>
          <Button
            label={uiText("askSeparately")}
            tooltip={uiText("askSeparately")}
            iconOnly
            icon="arrowUp"
            size={props.phone ? control.touch : control.md}
            busy={!!thread.pending()}
            disabled={thread.locked()}
            onPress={() => void thread.submit()}
          />
        </View>
      </If>
    </>
  );
}

import type { MemberView } from "@yuki/client-contracts";
import { signal, View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  Field,
  Label,
  Modal,
  SmoothScroll,
} from "../../components";
import { control, icon, space } from "../../components/tokens";
import { localizedText as t, uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";

type Action =
  | { kind: "fork"; messageId: string; title: string }
  | { kind: "sideQuestion" | "exportVoyage" };

function title(action: Action["kind"]) {
  return uiText(action === "fork" ? "branchChat" : action);
}

/** Commands that act on one member, even when opened from the whole chat. */
export function SessionMenu(props: {
  kind: "sideQuestion" | "exportVoyage";
  members: MemberView[];
  phone: boolean;
  disabled?: boolean;
  attach?: () => void;
  resetContext?: () => void;
}) {
  const host = useHost();
  const selected = signal<string>();
  const composer = () => props.kind === "sideQuestion";
  const label = () =>
    composer() ? t("Add to chat", "添加到对话") : t("Chat actions", "对话操作");
  const targets = () => props.members.filter((m) => !!m.sessionId);
  return (
    <>
      <ActionMenu
        label={label()}
        icon={composer() ? "plus" : undefined}
        iconSize={icon.md}
        disabled={props.disabled}
        sheetTitle={label()}
        triggerStyle={{
          minWidth: props.phone ? control.lg : control.md,
          height: props.phone ? control.lg : control.md,
          paddingHorizontal: 0,
        }}
      >
        <If when={props.attach}>
          <ActionItem
            label={uiText("attachFiles")}
            onSelect={() => props.attach?.()}
          />
        </If>
        <Each of={targets()} key={(entry) => entry.sessionId!}>
          {(member) => (
            <ActionItem
              label={title(props.kind)}
              detail={
                props.members.length > 1
                  ? (host.agent(member().agentId)?.name ?? member().agentId)
                  : undefined
              }
              onSelect={() => selected.set(member().sessionId!)}
            />
          )}
        </Each>
        <If when={props.resetContext}>
          <ActionItem
            label={uiText("clearContextAction")}
            onSelect={() => props.resetContext?.()}
          />
        </If>
      </ActionMenu>
      <If
        when={
          selected() && targets().some((m) => m.sessionId === selected())
            ? selected()
            : undefined
        }
      >
        {(session) => (
          <SessionDialog
            action={{ kind: props.kind }}
            session={session()}
            phone={props.phone}
            onClose={() => selected.set(undefined)}
          />
        )}
      </If>
    </>
  );
}

export function ForkReply(props: {
  session: string;
  messageId: string;
  title: string;
  phone: boolean;
  busy: boolean;
}) {
  const open = signal(false);
  return (
    <>
      <Button
        label={uiText("branchChat")}
        tooltip={uiText("branchChat")}
        icon="gitBranch"
        iconOnly
        tone="ghost"
        size={control.sm}
        iconSize={icon.sm}
        labelTone="muted"
        disabled={props.busy}
        onPress={() => open.set(true)}
      />
      <If when={open()}>
        <SessionDialog
          action={{
            kind: "fork",
            messageId: props.messageId,
            title: props.title,
          }}
          session={props.session}
          phone={props.phone}
          onClose={() => open.set(false)}
        />
      </If>
    </>
  );
}

function SessionDialog(props: {
  action: Action;
  session: string;
  phone: boolean;
  onClose: () => void;
}) {
  const host = useHost();
  const session = props.session;
  const action = props.action;
  const exporting = action.kind === "exportVoyage";
  const fork = action.kind === "fork";
  const value = signal(
    fork ? uiText("branchChatName", { name: action.title }).slice(0, 160) : "",
  );
  const working = signal(false);
  const answer = signal("");
  const error = signal("");
  const unavailable = signal(false);
  if (action.kind === "sideQuestion" && host.can("sessions.nativeActions")) {
    working.set(true);
    void host
      .call("sessions", "nativeActions", { session }, { timeoutMs: 60000 })
      .then((result) => unavailable.set(!result.sideQuestion))
      .catch((cause) => error.set(problemText(cause)))
      .finally(() => working.set(false));
  }
  const locked = () =>
    working() || unavailable() || (!exporting && !value().trim());
  async function submit() {
    if (locked()) return;
    working.set(true);
    error.set("");
    try {
      if (action.kind === "fork") {
        const result = await host.call(
          "sessions",
          "fork",
          { session, name: value().trim(), messageId: action.messageId },
          { timeoutMs: 240000 },
        );
        answer.set(uiText("branchCreated", { name: result.name }));
      } else if (action.kind === "sideQuestion") {
        const result = await host.call(
          "sessions",
          "sideQuestion",
          { session, question: value().trim() },
          { timeoutMs: 120000 },
        );
        answer.set(result.answer);
      } else {
        const result = await host.call(
          "sessions",
          "exportVoyage",
          { session, confirmed: true },
          { timeoutMs: 120000 },
        );
        answer.set(
          uiText("voyageSaved", { count: String(result.count) }) +
            "\n" +
            result.path,
        );
      }
    } catch (cause) {
      error.set(problemText(cause));
    } finally {
      working.set(false);
    }
  }
  return (
    <Modal
      title={title(action.kind)}
      phone={props.phone}
      overPhoneNavigation
      modalFocus
      onClose={props.onClose}
    >
      <View style={{ padding: space[16], gap: space[12], flexShrink: 1 }}>
        <If when={unavailable()}>
          <Label tone="muted">
            {t(
              "This session does not support side questions.",
              "当前会话不支持临时提问。",
            )}
          </Label>
        </If>
        <If
          when={!unavailable() && (!answer() || action.kind === "sideQuestion")}
        >
          <Label variant="small" tone="muted">
            {uiText(
              exporting ? "voyageHint" : fork ? "branchHint" : "sideHint",
            )}
          </Label>
          <If when={!exporting}>
            <Field
              label={uiText(fork ? "branchNameField" : "sideQuestionField")}
              value={value()}
              maxLength={fork ? 160 : 64000}
              onChange={value.set}
              onSubmit={() => void submit()}
            />
          </If>
          <Button
            label={uiText(
              exporting
                ? "confirmVoyage"
                : fork
                  ? "createBranchChat"
                  : "askSeparately",
            )}
            tone="primary"
            disabled={locked()}
            busy={working()}
            onPress={() => void submit()}
          />
        </If>
        <If when={error()}>
          {(message) => <Label tone="warning">{message()}</Label>}
        </If>
        <If when={answer()}>
          {(text) => (
            <SmoothScroll style={{ flexShrink: 1 }}>
              <View selectable>
                <Label variant="small">{text()}</Label>
              </View>
            </SmoothScroll>
          )}
        </If>
      </View>
    </Modal>
  );
}

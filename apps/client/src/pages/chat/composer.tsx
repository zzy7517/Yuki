import { changeGoal, goalDetail, type Goal } from "./native-goal";
import { SessionMenu } from "./native-actions";
import {
  classic,
  corner,
  inputFace,
  inputFocus,
  Skin,
} from "../../components/window-style";
import { mix } from "../../components/palettes";
import type {
  ConversationResults,
  MemberView,
  MessageView,
  ProjectResults,
} from "@eta/client-contracts";
import type { DocNode } from "@eta/client-contracts/composer-doc";
import type { MenuItem } from "@eta/client-contracts/composer-menu";
import type { Outgoing } from "./composer-draft";
import { MAX_ATTACHMENTS } from "@eta/client-contracts";
import { DOC_NODES, isBlankDoc } from "@eta/client-contracts/composer-doc";
import {
  composerTarget,
  mentionLabel,
} from "@eta/client-contracts/composer-target";
import { routeMessage } from "@eta/client-contracts/routing";
import {
  computed,
  effect,
  keyboardFrame,
  signal,
  untracked,
  View,
  windowSize,
} from "nsh";
import { useFocusArea } from "../../app/focus-areas";

import {
  ActionMenu,
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  textFaces,
} from "../../components";
import { MenuRow } from "../../components/menu";
import { StatusDot } from "../../components/status-dot";
import {
  attachment,
  chatText,
  draft,
  limit,
  mention,
  quote,
  serialize,
  submitKeys,
} from "../../components/eta-editor";
import { showToast } from "../../components/toast";
import {
  border,
  control,
  icon,
  opacity,
  shadow,
  space,
  weight,
} from "../../components/tokens";
import { localizedText as t, uiText } from "../../i18n";
import { useFeatures } from "../../services/features";
import { followSession, useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import {
  drainOutbox,
  openComposerDraft,
  placeOutgoing,
  discardOutgoing,
  retryOutgoing,
} from "./composer-draft";

import { Dictation } from "./dictation";
import { ComposerRecipients } from "./composer-recipients";
import { HeldMessages } from "./held-messages";
import { activeReply } from "./member-status";

import { deliveries } from "./outbox";

interface ComposerProps {
  draft?: ReturnType<typeof openComposerDraft>;
  id: string;
  name: string;
  members: MemberView[];
  steward?: string | null;
  group: boolean;
  commandsEnabled?: boolean;
  /** The conversation's kind (`group` by default, `captain`): who a message goes to follows from it. */
  kind?: string;
  projectId?: string;
  tablet: boolean;
  writing: boolean;
  blocked?: "archived" | "empty";
  onResolveBlock?: () => void;
  phone: boolean;
  alignWithContent?: boolean;
  held: MessageView[];
  widgetDraft?: { conversationId: string; text: string } | undefined;
  /** Text the reader selected in a reply: it goes after the draft as a quote. */
  quote?: { conversationId: string; text: string } | undefined;
  /**
   * When the composer is editing a prior user message to rewind from: send calls this with the
   * message id and the new wording instead of appending a row.
   */
  onRewind?: ((messageId: string, text: string) => void) | undefined;
  /** Clears the conversation's session context (used by `/clear` and `/new`). */
  onResetContext?: () => Promise<boolean>;
}

/** Quotes already put in a draft: a composer made again (the chat opened again) skips them. */
const quoted = new WeakSet<object>();

/** The chat's composer: its outbox and queue above, the editor (`chatText.Editor`) and its bar. */
export function Composer(props: ComposerProps) {
  const host = useHost();
  const origin = host.address()!.origin;
  const store = props.draft ?? openComposerDraft(origin, props.id);
  return (
    <If when={store.ready()} else={<ComposerShell phone={props.phone} />}>
      {() => <ComposerBody {...props} store={store} origin={origin} />}
    </If>
  );
}

/** The editor's padding: with one line of body text it is 38 tall. */
const editorPad = { top: space[8], bottom: space[8], left: space[12] };
/** The foot under the editor off phones (attach, Send). */
const footHeight = space[32];
/** A phone's box is one row, the editor beside its 32px buttons. */
const phoneRowHeight = space[40];

/** The box while the saved draft loads: its outline at the empty box's height, so the layout
 * does not jump. */
function ComposerShell(props: { phone: boolean }) {
  const c = colors();
  const skin = Skin();
  const type = textFaces();
  // Match the inset field's two edges even before the draft has loaded.
  const height = () =>
    (props.phone
      ? phoneRowHeight
      : type("body").prose + editorPad.top + editorPad.bottom + footHeight) +
    2 * (skin() === "win98" ? border.thick : border.hair);
  return (
    <View
      style={{
        paddingVertical: space[12],
        paddingHorizontal: props.phone ? space[12] : space[16],
        paddingTop: space[8],
        flexShrink: 0,
      }}
    >
      <View
        style={{
          height: height(),
          borderWidth: 1,
          borderColor: c().border,
          borderRadius: corner(skin(), "lg"),
          ...inputFace(skin(), c()),
        }}
      />
    </View>
  );
}

function ComposerBody(
  props: ComposerProps & {
    store: ReturnType<typeof openComposerDraft>;
    origin: string;
  },
) {
  const host = useHost();
  const c = colors();
  const skin = Skin();
  // Desktop Windows has a white edit control above a separate command bar.
  // On a phone the editor and Send still share one field.
  const separateBar = () => !props.phone && classic(skin());
  const field = () => ({
    borderWidth: border.hair,
    borderColor: c().border,
    borderRadius: corner(skin(), "lg"),
    backgroundColor: c().input,
    ...inputFace(skin(), c()),
    ...(editor.focused() ? inputFocus(skin(), c()) : {}),
  });
  const { store, origin } = props;
  const conversationId = props.id;
  const flush = () => void drainOutbox(store, host, origin, conversationId);
  const { edit } = store;
  const offline = () => props.phone && host.disconnected();
  const blocked = () => !!props.blocked || offline();

  const members = computed(() =>
    props.members.map((member) => ({
      id: member.agentId,
      name: host.agent(member.agentId)?.name ?? member.agentId,
      busy: activeReply(member.status),
    })),
  );
  const files = signal<string[]>([]);
  let filesAsked = false;
  function askFiles() {
    if (filesAsked || !props.projectId) return;
    filesAsked = true;
    void host
      .call<ProjectResults["files"]>("projects", "files", {
        projectId: props.projectId,
      })
      .then((result) => files.set(result.files))
      .catch(() => {
        filesAsked = false;
      });
  }
  function describe(item: MenuItem) {
    if (item.kind === "task") return item.label;
    if (item.kind === "file") return uiText("projectFile");
    return uiText(item.hint ? "memberWorking" : "askForAReply");
  }

  const uploads = store.uploads(host, conversationId);
  const files$ = attachment({ uploads, blocked });
  const limits = limit();
  const out = serialize(uploads);
  const quotes = quote();
  // Upload states change without the document changing: re-read them for the Send button.
  effect(() => {
    store.states();
    out.refresh();
  });
  /** The members as `@` names them, for reading a message's mentions back. */
  const mentionRefs = () =>
    members().map((member) => ({
      id: member.id,
      label: mentionLabel(member, members()),
    }));
  // The chat's text (formatted, Markdown as you type; long pastes folded; code as code) with the
  // composer's own: the send keys, `@`, files, the draft, the length limit, quotes.
  const editor = chatText.createEditor({
    doc: untracked(() => store.value().doc),
    plugins: [
      submitKeys({
        onSubmit: () => send(),
        escape: () =>
          props.writing && out.state().blank ? stopConversation : undefined,
      }),
      // A direct chat has one member: `@` offers the project's files and `#` the tasks there,
      // not people.
      mention({
        members: props.group
          ? () =>
              members().map((member) => ({
                ...member,
                name: mentionLabel(member, members()),
              }))
          : undefined,
        files,
        onFiles: askFiles,
        tasks: () => host.tasks(),
        groupId: conversationId,
        describe,
        wide: () => props.tablet,
      }),
      files$,
      draft({ save: (doc) => edit({ doc }) }),
      limits,
      quotes,
      out,
    ],
  });
  // F6 goes here to write: the composer is one of the places the keyboard stops.
  useFocusArea({
    id: "composer",
    focus: () => editor.focus(),
    focused: () => editor.focused(),
  });
  // A chat opened again with a draft in it takes the keyboard, to go on writing.
  const resume = untracked(() => !isBlankDoc(editor.doc())) && !blocked();

  const text = computed(() => {
    editor.revision();
    return out.text();
  });
  const target = computed(() =>
    composerTarget({
      text: text(),
      members: members(),
      sticky: props.group ? store.value().sticky : undefined,
      steward: props.steward
        ? {
            id: props.steward,
            name: host.agent(props.steward)?.name ?? props.steward,
          }
        : undefined,
    }),
  );
  const names = () =>
    target()
      .ids.map((id) => host.agent(id)?.name ?? id)
      .join(", ");
  const waitsFor = () =>
    members()
      .filter((member) => member.busy && target().ids.includes(member.id))
      .map((member) => member.name)
      .join(", ");
  /** Steer unless this send was chosen to wait. The choice only matters while someone is replying. */
  const delivery = signal<"steer" | "queue">("steer");
  const joining = () => {
    const targets = routeMessage(props.kind ?? "group", {
      members: props.members.map((member) => member.agentId),
      mentions: props.group ? target().mentions : [],
      steward: props.steward ?? null,
    }).targets;
    return members().filter(
      (member) => member.busy && targets.includes(member.id),
    );
  };
  const sendMode = (): "steer" | "queue" =>
    joining().length > 0 && delivery() === "queue" ? "queue" : "steer";

  /** Markdown as blocks to put in the box. */
  const blocksOf = (doc: DocNode) => doc.content ?? [];
  /** Text put in from outside (a held message pulled back, a widget's prompt): above the draft. */
  function prepend(value: string) {
    const nodes = blocksOf(
      chatText.read({ text: value, mentions: mentionRefs() }),
    );
    if (isBlankDoc(editor.doc())) editor.insert(nodes);
    else editor.insert([...nodes, { type: DOC_NODES.paragraph }], 0);
    editor.focus();
  }
  let appliedWidgetDraft: typeof props.widgetDraft;
  effect(() => {
    const suggestion = props.widgetDraft;
    if (
      !suggestion ||
      suggestion === appliedWidgetDraft ||
      suggestion.conversationId !== conversationId
    )
      return;
    appliedWidgetDraft = suggestion;
    untracked(() => prepend(suggestion.text));
  });
  effect(() => {
    const selected = props.quote;
    if (
      props.blocked ||
      !selected ||
      quoted.has(selected) ||
      selected.conversationId !== conversationId
    )
      return;
    quoted.add(selected);
    untracked(() => quotes.append(selected.text));
  });

  function stopConversation() {
    void host.action(() =>
      host.call("conversations", "stop", { conversationId }),
    );
  }
  const state = () => out.state();
  /** A direct chat: `/clear` and `/new` stay here, and every other `/command` goes to the agent. */
  const slashHint = () =>
    (props.commandsEnabled ?? props.members.length === 1) &&
    !text().includes("\n") &&
    text().trim().startsWith("/");
  const menu = signal<ConversationResults["commands"] | undefined>(undefined);
  const page = signal(0);
  const reload = signal(0);
  let sequence = 0;
  let previous = "";
  effect(() => {
    const id = props.members[0]?.agentId;
    const agent = id ? host.agent(id) : undefined;
    const enabled =
      slashHint() &&
      (!host.state().ops.length || host.can("conversations.commands"));
    const key = enabled
      ? JSON.stringify([
          conversationId,
          props.projectId,
          id,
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
        { conversationId },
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
    slashHint() && /^\/goal(?:\s|$)/i.test(text().trim())
      ? (props.members[0]?.sessionId ?? undefined)
      : undefined;
  followSession(goalSession);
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
      editor.clear();
    } else if (!changingGoal()) {
      changingGoal.set(true);
      void host
        .action(() => changeGoal(host, session, goal, action))
        .then((title) => {
          if (!title) return;
          showToast({ title });
          if (text().trim().toLowerCase() === command) editor.clear();
        })
        .finally(() => changingGoal.set(false));
    }
    return true;
  }
  // Structured goal controls may exist even when the CLI has no slash catalog.
  const commandList = computed<ConversationResults["commands"]["commands"]>(
    () => {
      const entries = menu()?.commands ?? [];
      const member = props.members[0];
      const runtime = member && host.agent(member.agentId)?.runtime;
      if (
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
    },
  );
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
    text().trim().slice(1).split(/\s/, 1)[0]?.toLowerCase() ?? "";
  effect(() => {
    slashName();
    page.set(0);
  });
  const filtered = computed(() =>
    commandList().filter((command) =>
      command.name.toLowerCase().startsWith(slashName()),
    ),
  );
  const commandMatches = () => filtered().slice(page(), page() + 6);
  const sendable = () =>
    !limits.tooLong() &&
    !state().blank &&
    !state().uploading &&
    !state().failed &&
    !blocked() &&
    state().files <= MAX_ATTACHMENTS;
  const outgoing = () => store.value().outgoing;
  /**
   * Messages on their way that wait in the queue (every agent they go to was answering as they
   * went, or the host said so): after the held ones, until the host's rows take their place.
   */
  const queuing = computed(() =>
    deliveries({
      outgoing: outgoing(),
      landed: store.landed(),
      shown: new Set(props.held.map((message) => message.id)),
    }).filter((entry) => entry.waitsFor.length),
  );
  function removeOutgoing(id: string) {
    return outgoing().filter((item) => item.id !== id);
  }
  async function runSlashReset() {
    if (props.onResetContext) {
      const ok = await props.onResetContext();
      if (ok) {
        editor.clear();
        editor.focus();
      }
      return;
    }
    if (props.writing) {
      showToast({
        title: uiText("resetContextBusyToast"),
        tone: "warning",
      });
      return;
    }
    try {
      await host.call("conversations", "resetContext", { conversationId });
      editor.clear();
      editor.focus();
      showToast({ title: uiText("contextClearedToast") });
    } catch (problem) {
      showToast({
        title: uiText("resetContextFailed"),
        body: problemText(problem),
        tone: "red",
      });
    }
  }
  function send() {
    if (!sendable()) return;
    const rewindId = store.rewinding();
    if (rewindId && props.onRewind) {
      const sent = out.read();
      store.rewinding.set(undefined);
      store.forget(
        host,
        conversationId,
        sent.attachments.map((file) => file.id),
      );
      editor.clear();
      flush();
      props.onRewind(rewindId, sent.text);
      editor.focus();
      return;
    }
    const targetAtSend = target();
    const sent = out.read();
    const slash =
      sent.attachments.length === 0 ? sent.text.trim().toLowerCase() : "";
    if (slash && controlGoal(slash)) return;
    if (
      (slash === "/clear" || slash === "/new") &&
      (props.onResetContext ||
        (props.group &&
          (host.state().ops.length === 0 ||
            host.can("conversations.resetContext"))))
    ) {
      void runSlashReset();
      return;
    }
    store.forget(
      host,
      conversationId,
      sent.attachments.map((file) => file.id),
    );
    const mentions = props.group ? targetAtSend.mentions : undefined;
    edit({
      sticky: props.group ? targetAtSend.sticky : undefined,
      outgoing: [
        ...outgoing(),
        placeOutgoing(
          {
            id: crypto.randomUUID(),
            text: sent.text,
            blocks: sent.blocks,
            mentions,
            attachments: sent.attachments,
            at: Date.now(),
            mode: sendMode(),
          },
          {
            kind: props.kind ?? "group",
            members: props.members,
            steward: props.steward,
          },
        ),
      ],
    });
    editor.clear();
    flush();
    editor.focus();
  }
  /** A failed send back in the box to edit, above what is there. */
  function restore(message: Outgoing) {
    store.remember(message.attachments);
    // Its words as they were written (formatting, folded pastes, mentions), its files after them.
    const nodes = blocksOf(
      chatText.read({
        text: message.text,
        blocks: message.blocks,
        mentions: mentionRefs(),
      }),
    );
    if (message.attachments.length)
      nodes.push({
        type: DOC_NODES.paragraph,
        content: message.attachments.map((file) => ({
          type: DOC_NODES.file,
          attrs: {
            id: file.id,
            name: file.name,
            contentType: file.contentType,
            size: file.size,
          },
        })),
      });
    edit({ outgoing: removeOutgoing(message.id) });
    if (isBlankDoc(editor.doc()))
      editor.setDoc({ type: DOC_NODES.doc, content: nodes });
    else editor.insert(nodes, 0);
    editor.focus();
  }
  // A failed message the reader chose to edit, from its row in the transcript or the queue.
  effect(() => {
    const message = store.editing();
    if (!message) return;
    store.editing.set(undefined);
    untracked(() => restore(message));
  });
  /**
   * A tail message whose reply was stopped before producing any output: retract it back into an
   * empty composer, or leave it in the timeline without overwriting an existing draft.
   */
  async function handleRetracted(message: Outgoing) {
    const boxEmpty =
      isBlankDoc(editor.doc()) && state().files === 0 && !store.rewinding();
    const canRetract =
      host.state().ops.length === 0 || host.can("conversations.retract");
    if (!boxEmpty) {
      if (canRetract && host.state().status === "open") {
        await host
          .call("conversations", "retract", {
            conversationId,
            messageId: message.id,
            keepMessage: true,
          })
          .catch(() => {});
      }
      showToast({ title: uiText("stoppedKeptInTimeline") });
      return;
    }
    if (canRetract && host.state().status === "open") {
      try {
        const answer = await host.call<ConversationResults["retract"]>(
          "conversations",
          "retract",
          {
            conversationId,
            messageId: message.id,
          },
        );
        if (answer && answer.retracted === false) return;
      } catch {
        return;
      }
    }
    restore(message);
  }
  effect(() => {
    const message = store.retracting();
    if (!message) return;
    store.retracting.set(undefined);
    untracked(() => void handleRetracted(message));
  });
  function toggle(id: string) {
    const selected = target().ids;
    const next = selected.includes(id)
      ? selected.filter((entry) => entry !== id)
      : [...selected, id];
    edit({ sticky: next.length ? next : undefined });
  }
  /** Files go with a message where the host takes them (`conversations.attach`). */
  const takesFiles = useFeatures().attachments;
  return (
    <View
      testID="conversation-composer"
      style={{
        position: "relative",
        // design-value: order inside the conversation, so the composer's popovers draw over the transcript
        zIndex: 2,
        paddingVertical: space[12],
        paddingHorizontal: props.phone
          ? space[12]
          : props.alignWithContent
            ? 0
            : space[16],
        paddingTop: space[8],
        gap: space[8],
        flexShrink: 0,
        borderTopWidth: props.phone ? 1 : 0,
        borderColor: c().border,
        backgroundColor: c().canvas,
      }}
    >
      <If when={props.blocked}>
        <View style={{ ...row, gap: space[4] }}>
          <Label variant="small">
            {uiText(
              props.blocked === "archived"
                ? "archivedComposer"
                : "emptyComposer",
            )}
          </Label>
          <Button
            label={uiText(
              props.blocked === "archived" ? "unarchive" : "members",
            )}
            onPress={() => props.onResolveBlock?.()}
          />
        </View>
      </If>
      <If when={store.rewinding()}>
        <View
          testID="rewind-banner"
          style={{ ...row, gap: space[8], justifyContent: "space-between" }}
        >
          <Label variant="small" tone="muted" style={{ flex: 1, minWidth: 0 }}>
            {uiText("rewindEditing")}
          </Label>
          <Button
            label={uiText("cancel")}
            exit
            tone="ghost"
            size={control.sm}
            labelVariant="caption"
            onPress={() => {
              store.rewinding.set(undefined);
              editor.clear();
              flush();
            }}
          />
        </View>
      </If>
      <HeldMessages
        messages={props.held}
        sending={queuing()}
        onRetry={(id) => retryOutgoing(store, host, origin, conversationId, id)}
        onEdit={restore}
        onDiscard={(id) => discardOutgoing(store, host, conversationId, id)}
        conversationId={conversationId}
        phone={props.phone}
        onPullBack={prepend}
        onSettled={() => editor.focus()}
      />
      {/* A bot has one agent: there is no one to choose, and no one to share with. */}
      <If when={props.group && props.members.length > 1}>
        <ComposerRecipients
          conversationId={props.id}
          phone={props.phone}
          members={props.members}
          steward={props.steward}
          tablet={props.tablet}
          mentions={
            target().kind === "everyone"
              ? props.members.map((member) => member.agentId)
              : null
          }
          recipients={target().ids}
          running={members()
            .filter((member) => member.busy)
            .map((member) => member.id)}
          names={names()}
          waitsFor={waitsFor()}
          onChangeMentions={(mentions) =>
            edit({ sticky: mentions ? "everyone" : undefined })
          }
          onToggleRecipient={toggle}
        />
      </If>
      <If when={limits.tooLong()}>
        <Label tone="warning" variant="small">
          {uiText("composerTooLong")}
        </Label>
      </If>
      <If
        when={
          props.commandsEnabled &&
          !blocked() &&
          props.members.length === 1 &&
          host.agent(props.members[0]!.agentId)?.runtime === "dsh" &&
          host.can("conversations.dictation")
            ? props.members[0]?.agentId
            : undefined
        }
      >
        {(id) => (
          <Dictation
            agentId={id()}
            conversationId={conversationId}
            insert={(value) => {
              editor.insert(
                blocksOf(
                  chatText.read({ text: value, mentions: mentionRefs() }),
                ),
              );
              editor.focus();
            }}
          />
        )}
      </If>
      <If when={slashHint()}>
        <Label variant="small" tone="muted">
          {uiText("slashHint")}
        </Label>
        <If when={host.can("conversations.commands")}>
          <View style={{ ...row, gap: space[4] }}>
            <Label variant="caption" tone="muted" style={{ flex: 1 }}>
              {statusLabel()}
            </Label>
            <If when={page() > 0}>
              <Button
                tone="ghost"
                size={control.sm}
                label={t("Previous", "上一页")}
                onPress={() => page.set(page() - 6)}
              />
            </If>
            <If when={filtered().length > page() + 6}>
              <Button
                tone="ghost"
                size={control.sm}
                label={t("Next", "下一页")}
                onPress={() => page.set(page() + 6)}
              />
            </If>
            <Button
              tone="ghost"
              size={control.sm}
              label={t("Refresh", "刷新")}
              onPress={() => reload.set(reload() + 1)}
            />
          </View>
        </If>
      </If>
      <If when={slashHint() && commandMatches().length > 0}>
        <View style={{ gap: space[2] }}>
          <Each of={commandMatches()}>
            {(command) => (
              <View
                role="button"
                accessibilityLabel={`/${command().name}`}
                onPress={() => {
                  editor.clear();
                  editor.insert(
                    blocksOf(
                      chatText.read({
                        text: `/${command().name} `,
                        mentions: mentionRefs(),
                      }),
                    ),
                  );
                  editor.focus();
                }}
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
      <View
        accessibilityState={{ disabled: offline() }}
        style={{
          position: "relative",
          ...(!separateBar() ? field() : {}),
          boxShadow: classic(skin()) ? undefined : shadow().card,
          opacity: offline() ? opacity.disabled : 1,
          pointerEvents: offline() ? "none" : undefined,
        }}
      >
        <View
          style={{
            flexDirection: props.phone ? "row" : "column",
            alignItems: props.phone ? "center" : "stretch",
          }}
        >
          <chatText.Editor
            editor={editor}
            label={uiText("message")}
            placeholder={uiText("messageWithCount", { name: props.name })}
            editable={!props.blocked && !offline()}
            autoFocus={resume}
            maxHeight={
              // Of the screen above the keyboard while it is up.
              (windowSize().height - keyboardFrame().height) * 0.4
            }
            padding={{
              ...editorPad,
              right: props.phone ? space[4] : space[12],
            }}
            style={{
              flex: props.phone ? 1 : undefined,
              ...(separateBar() ? field() : {}),
            }}
          />
          <View
            style={{
              ...row,
              height: props.phone ? phoneRowHeight : footHeight,
              backgroundColor: separateBar()
                ? mix(c().input, c().canvas, 0.35)
                : undefined,
              paddingLeft: props.phone
                ? 0
                : separateBar()
                  ? space[4]
                  : space[12],
              paddingRight: space[4],
              gap: props.phone ? space[4] : space[12],
            }}
          >
            <If
              when={
                props.group &&
                props.kind !== "captain" &&
                host.can("sessions.sideQuestion") &&
                props.members.some((m) => !!m.sessionId)
              }
              else={
                <If when={takesFiles()}>
                  <View
                    role="button"
                    accessibilityLabel={uiText("attachFiles")}
                    accessibilityState={{ disabled: blocked() }}
                    onPress={() => {
                      if (!blocked())
                        void host.action(() => files$.pick(editor));
                    }}
                    hoverStyle={{ opacity: opacity.muted }}
                    focusVisibleStyle={focusRing(c())}
                    style={{
                      ...row,
                      justifyContent: "center",
                      width: props.phone ? control.lg : icon.md,
                      height: props.phone ? control.lg : icon.md,
                      flexShrink: 0,
                      opacity: blocked() ? opacity.disabled : 1,
                      cursor: blocked() ? "default" : "pointer",
                    }}
                  >
                    <Icon
                      name={separateBar() ? "clip" : "plus"}
                      size={icon.md}
                      tone="muted"
                    />
                  </View>
                </If>
              }
            >
              <SessionMenu
                kind="sideQuestion"
                members={props.members}
                phone={props.phone}
                disabled={blocked()}
                attach={
                  takesFiles()
                    ? () => void host.action(() => files$.pick(editor))
                    : undefined
                }
              />
            </If>
            <If when={joining().length > 0}>
              <SendMode
                value={delivery()}
                name={joining()
                  .map((member) => member.name)
                  .join(", ")}
                onChange={delivery.set}
              />
            </If>
            <View style={{ flex: props.phone ? 0 : 1 }} />
            <Button
              label={uiText("send")}
              icon={
                props.phone ? "arrowUp" : separateBar() ? "send" : undefined
              }
              iconOnly={props.phone || separateBar()}
              tooltip={separateBar() ? uiText("send") : undefined}
              end={props.phone || separateBar() ? undefined : "return"}
              size={props.phone ? control.lg : control.sm}
              iconSize={props.phone || separateBar() ? icon.md : undefined}
              labelWeight={weight.regular}
              style={
                props.phone || separateBar()
                  ? undefined
                  : { paddingHorizontal: space[12], gap: space[8] }
              }
              tone={separateBar() ? "plain" : "primary"}
              dimDisabled={
                separateBar() ||
                state().uploading > 0 ||
                state().failed > 0 ||
                !!props.blocked
              }
              disabled={!sendable()}
              onPress={send}
            />
          </View>
        </View>
      </View>
    </View>
  );
}

const sendModeWidth = 280;

/** Steer into the reply that is running, or hold the message for the turn after it. */
function SendMode(props: {
  value: "steer" | "queue";
  name: string;
  onChange: (next: "steer" | "queue") => void;
}) {
  const c = colors();
  const label = () =>
    uiText(props.value === "queue" ? "sendModeQueue" : "sendModeSteer");
  return (
    <ActionMenu
      label={uiText("sendModeLabel")}
      value={label}
      valueTone="muted"
      truncateValue
      sheetTitle={uiText("sendModeLabel")}
      popupWidth={sendModeWidth}
    >
      <View
        style={{
          ...row,
          gap: space[8],
          paddingHorizontal: space[12],
          paddingVertical: space[8],
        }}
      >
        <StatusDot color={c().green} running />
        <Label variant="caption" tone="muted" lines={1} style={grow}>
          {uiText("sendModeRunning", { name: props.name })}
        </Label>
      </View>
      <ModeOption
        label={uiText("sendModeSteer")}
        hint={uiText("sendModeSteerHint")}
        checked={props.value === "steer"}
        onSelect={() => props.onChange("steer")}
      />
      <ModeOption
        label={uiText("sendModeQueue")}
        hint={uiText("sendModeQueueHint")}
        checked={props.value === "queue"}
        onSelect={() => props.onChange("queue")}
      />
    </ActionMenu>
  );
}

function ModeOption(props: {
  label: string;
  hint: string;
  checked: boolean;
  onSelect: () => void;
}) {
  return (
    <MenuRow
      label={props.label}
      role="menuitemradio"
      checked={props.checked}
      style={{
        ...row,
        alignItems: "flex-start",
        gap: space[8],
        paddingHorizontal: space[12],
        paddingVertical: space[8],
      }}
      onSelect={props.onSelect}
    >
      <View style={{ flex: 1, gap: space[2] }}>
        <Label variant="small" weight={weight.medium}>
          {props.label}
        </Label>
        <Label variant="caption" tone="muted">
          {props.hint}
        </Label>
      </View>
      <If when={props.checked}>
        <Icon name="check" size={icon.sm} />
      </If>
    </MenuRow>
  );
}

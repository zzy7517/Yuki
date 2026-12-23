import { changeGoal, goalDetail, type Goal } from "./native-goal";
import { StewardMenu } from "./members";
import { rememberChatAgent } from "./last-chat-agent";
import {
  PromptComposerActions,
  AttachmentSummary,
  ComposerStatusBar,
} from "./prompt-composer";
import { ComposerSessionTray } from "./composer-session-details";
import { useSessionDetails, type SessionPillKind } from "./session-details";
import type {
  BusyView,
  ConversationResults,
  ConversationType,
  MemberView,
  MessageView,
  NativeChildView,
  ProjectResults,
  ProjectView,
} from "@yuki/client-contracts";
import type { DocNode } from "@yuki/client-contracts/composer-doc";
import type {
  MenuArtifact,
  MenuItem,
} from "@yuki/client-contracts/composer-menu";
import type { Outgoing } from "./composer-draft";
import { MAX_ATTACHMENTS } from "@yuki/client-contracts";
import { DOC_NODES, isBlankDoc } from "@yuki/client-contracts/composer-doc";
import {
  charCount,
  MAX_MESSAGE_CHARS,
} from "@yuki/client-contracts/composer-draft";
import {
  composerTarget,
  mentionLabel,
} from "@yuki/client-contracts/composer-target";
import { routeMessage } from "@yuki/client-contracts/routing";
import { isPendingMainChat } from "../../services/conversation-kind";
import {
  computed,
  effect,
  keyboardFrame,
  platform,
  signal,
  untracked,
  View,
  windowSize,
} from "nsh";
import { focus } from "nsh/base";
import { overlayShowing } from "../../ui/behaviors/dismissable";
import { useFocusArea } from "../../app/focus-areas";

import {
  ActionMenu,
  Button,
  colors,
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
} from "../../components/editor";
import { showToast } from "../../components/toast";
import {
  border,
  control,
  icon,
  opacity,
  radius,
  shadow,
  space,
  weight,
} from "../../components/tokens";
import { localizedText as t, uiText } from "../../i18n";
import { useFeatures } from "../../services/features";
import { followSession, useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";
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
import { QuickMessagesPicker } from "./quick-messages-picker";

import { artifactKindLabel, useArtifactsList } from "../../services/artifacts";
import { extractArtifactCitations } from "./artifact-annotation";
import { deliveries } from "./outbox";
import { addressedIn, type Addressing } from "./addressing";

interface ComposerProps {
  active?: boolean;
  deferFocus?: boolean;
  autoFocus?: boolean;
  hasTaskTabs?: (() => boolean) | undefined;
  agentPicker?: "leader" | "project" | "task" | "chat" | "temp" | undefined;
  /** Whether to show context usage metrics and the context-sources tray (disabled for task temporary sessions). */
  showContext?: boolean | undefined;
  taskProject?: ProjectView | undefined;
  modelOverride?: string | undefined;
  draft?: ReturnType<typeof openComposerDraft>;
  id: string;
  name: string;
  /** Who took part in this chat: their sessions, and whether each is answering here now. */
  members: MemberView[];
  /**
   * Who a message that names nobody goes to: the project's Leader, or a free chat's agent
   * (`leaderId`; `stewardId` says the same on an older host).
   */
  leader?: string | null;
  /** Other agents can be addressed in this chat. */
  group: boolean;
  commandsEnabled?: boolean;
  /** The conversation's kind (`group` by default, `captain`): who a message goes to follows from it. */
  kind?: string;
  projectId?: string;
  directoryId?: string;
  /** How the chat is placed, as the host says; an older host leaves it out. */
  type?: ConversationType;
  /**
   * Everyone `@` can name in this chat: on this version's host, every agent that runs on the
   * project's machine, whether or not it took part yet. Left out, only those who took part can be
   * named (an older host, where a chat had members).
   */
  addressable?: AddressableAgent[];
  /** The Leader is working in another chat of this project just now (as the chat's row says). */
  busy?: BusyView | null;
  tablet: boolean;
  writing: boolean;
  blocked?: "archived" | "empty";
  missingDirectory?: boolean;
  onResolveBlock?: () => void;
  phone: boolean;
  alignWithContent?: boolean;
  held: MessageView[];
  widgetDraft?: { conversationId: string; text: string } | undefined;
  /** Pin the runtime/agent picker to a specific machine (task temporary sessions). */
  workspaceMachineId?: string | undefined;
  /** Text the reader selected in a reply: it goes after the draft as a quote. */
  quote?: { conversationId: string; text: string } | undefined;
  /**
   * When the composer is editing a prior user message to rewind from: send calls this with the
   * message id and the new wording instead of appending a row.
   */
  onRewind?: ((messageId: string, text: string) => void) | undefined;
  /** Clears the conversation's session context (used by `/clear` and `/new`). */
  onResetContext?: () => Promise<boolean>;
  /**
   * For a project's main chat before its first message (`id` is `pendingMainChat(projectId)`):
   * told the chat the host made with a message, to open it. Files cannot be attached there
   * until the chat exists (`canAttach` false).
   */
  onSent?: (conversationId: string) => void;
  canAttach?: boolean;
  /** Opens a runtime-native subagent in a read-only central tab when available. */
  onOpenSubagent?:
    | ((child: NativeChildView, sessionId: string) => void)
    | undefined;
}

/** An agent `@` can name in a chat, and where else it is working just now, if it is. */
export interface AddressableAgent {
  id: string;
  name: string;
  /** The name of the other chat of this project the agent is working in. */
  busyIn?: string | undefined;
  busyTopic?: string | undefined;
}

/** Quotes already put in a draft: a composer made again (the chat opened again) skips them. */
const quoted = new WeakSet<object>();

/** The chat's composer: its outbox and queue above, the editor (`chatText.Editor`) and its bar. */
export function Composer(props: ComposerProps) {
  const host = useHost();
  const origin = hostIdentity(host.address()) ?? host.address()!.origin;
  const store = props.draft ?? openComposerDraft(origin, props.id);
  return (
    <If when={store.ready()} else={<ComposerShell phone={props.phone} />}>
      {() => <ComposerBody {...props} store={store} origin={origin} />}
    </If>
  );
}

/** The editor's padding: comfortable inset inside the floating composer card. */
const editorPad = { top: space[12], bottom: space[8], left: space[12] };
const footHeight = space[40];
/** Width below which the secondary status row folds cost & cache details into the usage tray. */
const narrowStatusAt = 520;

/** The box while the saved draft loads: its outline at the empty box's height, so the layout
 * does not jump. */
function ComposerShell(props: { phone: boolean }) {
  const c = colors();
  const type = textFaces();
  // Match the inset field's two edges even before the draft has loaded.
  const height = () =>
    type("body").prose +
    editorPad.top +
    editorPad.bottom +
    (props.phone ? control.touch : footHeight) +
    2 * border.hair;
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
          borderRadius: radius.xl,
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
  const switching = signal(false);
  const composerWidth = signal<number | undefined>(undefined);
  const narrow = () =>
    props.phone ||
    (composerWidth() !== undefined && composerWidth()! < narrowStatusAt);
  const field = () => ({
    borderWidth: border.hair,
    borderColor: editor.focused() ? c().ink : c().border,
    borderRadius: radius.xl,
    backgroundColor: c().input,
  });
  const { store, origin } = props;
  const conversationId = props.id;
  const flush = () =>
    void drainOutbox(store, host, origin, conversationId, (answer) =>
      props.onSent?.(answer.message.conversationId),
    );
  const { edit } = store;
  const offline = () => props.phone && host.disconnected();
  const blocked = () => !!props.blocked || offline();

  /** Who took part: a name, and whether each is answering in this chat now. */
  const members = computed(() =>
    props.members.map((member) => ({
      id: member.agentId,
      name: host.agentDisplay(member.agentId)?.name ?? member.agentId,
      busy: activeReply(member.status),
    })),
  );
  /**
   * Who `@` can name, as `composerTarget` and `routeMessage` read a chat's "members": everyone
   * that can work in the project on this host's version, else (an older host) whoever took part.
   */
  const addressable = computed((): AddressableAgent[] => {
    if (props.addressable) return props.addressable;
    return props.members
      .filter((member) => host.deletedAgent(member.agentId) === undefined)
      .map((member) => ({
        id: member.agentId,
        name: host.agent(member.agentId)?.name ?? member.agentId,
      }));
  });
  /** The Leader as the target's default recipient. */
  const leader = () =>
    props.leader
      ? {
          id: props.leader,
          name: host.agentDisplay(props.leader)?.name ?? props.leader,
        }
      : undefined;
  const files = signal<string[]>([]);
  const artifactsList = useArtifactsList(host, {
    subscribe: false,
    eager: false,
    limit: 40,
  });
  let filesAsked = false;
  function askFiles() {
    if (filesAsked || !props.projectId) return;
    filesAsked = true;
    void host
      .call<ProjectResults["files"]>("projects", "files", {
        projectId: props.projectId,
        ...(props.directoryId ? { directoryId: props.directoryId } : {}),
      })
      .then((result) => files.set(result.files))
      .catch(() => {
        filesAsked = false;
      });
  }
  function askArtifacts() {
    artifactsList.request();
  }
  const menuArtifacts = computed((): MenuArtifact[] => {
    if (!host.can("artifacts.list")) return [];
    return [...artifactsList.items()]
      .sort((a, b) => {
        const aLocal =
          a.conversationId === conversationId ||
          (props.projectId !== undefined && a.projectId === props.projectId)
            ? 0
            : 1;
        const bLocal =
          b.conversationId === conversationId ||
          (props.projectId !== undefined && b.projectId === props.projectId)
            ? 0
            : 1;
        return aLocal - bLocal || b.updatedAt - a.updatedAt;
      })
      .map((item) => ({
        id: item.id,
        title: item.title,
        kind: item.kind,
        version: item.currentVersion,
        filename: item.filename,
        projectId: item.projectId,
        updatedAt: item.updatedAt,
      }));
  });
  function describe(item: MenuItem) {
    if (item.kind === "task") return item.label;
    if (item.kind === "file") return uiText("projectFile");
    if (item.kind === "artifact")
      return uiText("artifactMentionHint", {
        version: item.version,
        kind: artifactKindLabel(item.artifactKind),
      });
    // Working in another chat of this project: said where it is, as the chip says it.
    const elsewhere = addressable().find(
      (agent) => agent.id === item.memberId,
    )?.busyIn;
    if (elsewhere) return uiText("busyElsewhere", { chat: elsewhere });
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
  /** The agents `@` names, for reading a message's mentions back. */
  const mentionRefs = () =>
    addressable().map((agent) => ({
      id: agent.id,
      label: mentionLabel(agent, addressable()),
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
      // Where no other agent can be addressed, `@` offers the project's files and `#` the tasks
      // there, not people.
      mention({
        members: props.group
          ? () =>
              addressable().map((agent) => ({
                id: agent.id,
                name: mentionLabel(agent, addressable()),
                busy: members().some(
                  (member) => member.id === agent.id && member.busy,
                ),
              }))
          : undefined,
        files,
        artifacts: menuArtifacts,
        onFiles: askFiles,
        onArtifacts: askArtifacts,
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
  // The page asked for the box to be emptied (a `/clear` agreed to after the host asked what it
  // would reach).
  let asks = untracked(() => store.clearing());
  effect(() => {
    if (store.clearing() === asks) return;
    asks = store.clearing();
    untracked(() => editor.clear());
  });
  // Central tabs keep their editors mounted. Only the visible one owns the
  // composer stop. A refresh or a question being answered is not a tab switch.
  const canFocus = () =>
    props.active !== false && !props.deferFocus && !blocked();
  effect(() => {
    if (props.active === false) return;
    untracked(() => {
      useFocusArea({
        id: "composer",
        focus: () => {
          if (canFocus()) editor.focus();
        },
        focused: () => editor.focused(),
      });
    });
  });
  // Choose the initial caret before mounting. A later refresh must not move it.
  const resume = untracked(() => !isBlankDoc(editor.doc()));
  const initialFocus = (props.autoFocus || resume) && canFocus();
  if (initialFocus && props.autoFocus && resume)
    editor.session.run(focus("end"));

  // Closing the last extra tab removes its focus target. Preserve roving focus
  // while any tabs remain and never summon the phone keyboard on return.
  if (props.hasTaskTabs) {
    let hadTabs = props.hasTaskTabs();
    effect(() => {
      const open = Boolean(props.hasTaskTabs?.());
      const returning = hadTabs && !open;
      hadTabs = open;
      if (!returning) return;
      const restore = () => {
        if (
          !props.hasTaskTabs?.() &&
          props.autoFocus &&
          canFocus() &&
          !overlayShowing()
        )
          editor.focus();
      };
      // In a browser the editor cannot take focus until the display change
      // has reached the DOM. Cancel a pending handoff on navigation.
      if (platform.os === "web") {
        const timer = setTimeout(restore, 0);
        return () => clearTimeout(timer);
      }
      queueMicrotask(restore);
    });
  }
  const text = computed(() => {
    editor.revision();
    return out.text();
  });
  /**
   * On this host's version of a project's chat (`addressable` given) who the draft addresses is
   * read from its document: an `@` is for the one message it is in, and what the chips keep is
   * only a chip's own choice. An older host's is read from the Markdown (`composerTarget`), as
   * before, where an `@` was kept for the next message too.
   */
  const namedOnly = () => props.group && props.addressable !== undefined;
  const addressed = computed((): Addressing | undefined => {
    editor.revision();
    return namedOnly() ? addressedIn(editor.doc(), addressable()) : undefined;
  });
  // Keep invalid selections until the person removes them. Filtering them on
  // a subscription update would turn a private choice into a default send.
  const kept = () => {
    const sticky = store.value().sticky;
    return sticky && sticky !== "everyone" ? sticky : [];
  };
  const targetOf = (doc: DocNode, rawText: string) => {
    if (props.type === "project" && !props.group)
      return {
        kind: "members" as const,
        ids: props.leader ? [props.leader] : [],
        mentions: [] as string[],
        sticky: undefined as string[] | "everyone" | undefined,
        nameless: [] as Addressing["nameless"],
      };
    const found = namedOnly() ? addressedIn(doc, addressable()) : undefined;
    if (found) {
      const hold = kept();
      const steward = leader();
      // Who goes: those the words name, for this message alone; else those the chips keep; else
      // the Leader, whom the host picks by itself (a new Leader just applies).
      const named = found.ids.length ? found.ids : hold;
      return {
        kind: "members" as const,
        ids: named.length ? named : steward ? [steward.id] : [],
        mentions: named,
        // What the chips keep is what they kept: an `@` in the words changes no choice.
        sticky: hold.length ? hold : undefined,
        nameless: found.nameless,
      };
    }
    return {
      ...composerTarget({
        text: rawText,
        members: addressable(),
        sticky: props.group ? store.value().sticky : undefined,
        steward: leader(),
      }),
      nameless: [] as Addressing["nameless"],
    };
  };
  const target = computed(() => {
    editor.revision();
    return targetOf(editor.doc(), text());
  });
  /** An `@name` in the words that names nobody: the message waits until it is fixed or taken out. */
  const nameless = () => target().nameless;
  const unavailable = computed(() =>
    namedOnly()
      ? kept().filter((id) => !addressable().some((agent) => agent.id === id))
      : [],
  );
  const occupiedFor = (ids: readonly string[]) => {
    if (!namedOnly()) return undefined;
    for (const agent of addressable()) {
      if (!ids.includes(agent.id)) continue;
      const chat =
        agent.busyIn ??
        (agent.id === props.leader ? props.busy?.name : undefined);
      if (chat !== undefined)
        return { name: agent.name, chat, topic: agent.busyTopic };
    }
    return undefined;
  };
  const occupied = computed(() => occupiedFor(target().ids));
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
  const joiningFor = (mentions: readonly string[]) => {
    const targets = routeMessage(props.kind ?? "group", {
      members: addressable().map((agent) => agent.id),
      mentions: props.group ? [...mentions] : [],
      steward: props.leader ?? null,
    }).targets;
    return members().filter(
      (member) => member.busy && targets.includes(member.id),
    );
  };
  const joining = () => joiningFor(target().mentions);
  const sendModeFor = (
    busyMembers: readonly { id: string }[],
  ): "steer" | "queue" =>
    busyMembers.length > 0 && delivery() === "queue" ? "queue" : "steer";
  const sendMode = (): "steer" | "queue" => sendModeFor(joining());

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
  /** Only a single resolved recipient can supply a session for local commands. */
  const answeringFor = (ids: readonly string[]) => {
    if (namedOnly()) {
      return ids.length === 1
        ? props.members.find((member) => member.agentId === ids[0])
        : undefined;
    }
    return (
      props.members.find((member) => member.agentId === props.leader) ??
      props.members[0]
    );
  };
  const answering = () => answeringFor(target().ids);
  const commandsAllowed = () =>
    props.commandsEnabled ?? props.members.length === 1;
  /** The page enables commands. Older hosts only have them in a chat of one. */
  const slashHint = () =>
    commandsAllowed() &&
    !text().includes("\n") &&
    text().trim().startsWith("/");
  const menu = signal<ConversationResults["commands"] | undefined>(undefined);
  const page = signal(0);
  const reload = signal(0);
  let sequence = 0;
  let previous = "";
  effect(() => {
    const id = answering()?.agentId;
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
  const goalSessionFor = (rawText: string, ids: readonly string[]) =>
    commandsAllowed() &&
    !rawText.includes("\n") &&
    /^\/goal(?:\s|$)/i.test(rawText.trim())
      ? (answeringFor(ids)?.sessionId ?? undefined)
      : undefined;
  const goalSession = () => goalSessionFor(text(), target().ids);
  followSession(goalSession);
  // Goal control acts directly on a session. Never pick a historical
  // participant or send a control command as ordinary text to another agent.
  const goalUnavailableFor = (rawText: string, ids: readonly string[]) =>
    namedOnly() &&
    /^\/goal(?:\s+(?:clear|pause|resume))?$/i.test(rawText.trim()) &&
    !goalSessionFor(rawText, ids);
  const goalUnavailable = () => goalUnavailableFor(text(), target().ids);
  const changingGoal = signal(false);
  // A live pause/clear must not queue behind the work it is meant to control.
  function controlGoal(
    command: string,
    options: { session?: string | undefined; clearDraft?: boolean } = {},
  ) {
    const session = options.session ?? goalSession();
    const clearDraft = options.clearDraft ?? true;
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
      if (clearDraft) editor.clear();
    } else if (!changingGoal()) {
      changingGoal.set(true);
      void host
        .action(() => changeGoal(host, session, goal, action))
        .then((title) => {
          if (!title) return;
          showToast({ title });
          if (clearDraft && text().trim().toLowerCase() === command)
            editor.clear();
        })
        .finally(() => changingGoal.set(false));
    }
    return true;
  }
  // Structured goal controls may exist even when the CLI has no slash catalog.
  const commandList = computed<ConversationResults["commands"]["commands"]>(
    () => {
      const entries = menu()?.commands ?? [];
      const member = answering();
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
  const chatRoutingBlocked = () =>
    switching() ||
    props.missingDirectory ||
    (props.type === "project" && !props.group && !props.leader);
  const routingBlocked = () =>
    chatRoutingBlocked() ||
    (namedOnly() && !target().ids.length) ||
    nameless().length > 0 ||
    unavailable().length > 0 ||
    !!occupied() ||
    goalUnavailable();
  const sendable = () =>
    !limits.tooLong() &&
    !state().blank &&
    !state().uploading &&
    !state().failed &&
    !blocked() &&
    !routingBlocked() &&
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
  async function runSlashReset(options: { clearDraft?: boolean } = {}) {
    const clearDraft = options.clearDraft ?? true;
    if (props.onResetContext) {
      const ok = await props.onResetContext();
      if (ok && clearDraft) {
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
      if (clearDraft) {
        editor.clear();
        editor.focus();
      }
      showToast({ title: uiText("contextClearedToast") });
    } catch (problem) {
      showToast({
        title: uiText("resetContextFailed"),
        body: problemText(problem),
        tone: "red",
      });
    }
  }
  function handleLocalSlash(
    rawText: string,
    resolvedIds: readonly string[],
    options: { clearDraft: boolean },
  ): boolean {
    const slash = rawText.trim().toLowerCase();
    if (!slash) return false;
    if (
      controlGoal(slash, {
        session: goalSessionFor(rawText, resolvedIds),
        clearDraft: options.clearDraft,
      })
    )
      return true;
    if (slash === "/clear" || slash === "/new") {
      // A main chat before its first message has no context to clear, and no chat to clear it of.
      if (isPendingMainChat(conversationId)) {
        if (options.clearDraft) {
          editor.clear();
          editor.focus();
        }
        showToast({ title: uiText("nothingToClearYet") });
        return true;
      }
      if (
        props.onResetContext ||
        (props.group &&
          (host.state().ops.length === 0 ||
            host.can("conversations.resetContext")))
      ) {
        void runSlashReset({ clearDraft: options.clearDraft });
        return true;
      }
    }
    return false;
  }
  function enqueueOutgoing(params: {
    text: string;
    blocks: Outgoing["blocks"];
    attachments: Outgoing["attachments"];
    mentions: string[] | undefined;
    mode: "steer" | "queue";
    updateSticky?: { value: string[] | "everyone" | undefined } | undefined;
  }) {
    const artifactRefs = extractArtifactCitations(
      params.text,
      artifactsList.items(),
    );
    edit({
      ...(params.updateSticky ? { sticky: params.updateSticky.value } : {}),
      outgoing: [
        ...outgoing(),
        placeOutgoing(
          {
            id: crypto.randomUUID(),
            text: params.text,
            ...((props.agentPicker === "project" ||
              props.agentPicker === "task") &&
            props.leader
              ? { expectedAgentId: props.leader }
              : {}),
            blocks: params.blocks,
            mentions: params.mentions,
            attachments: params.attachments,
            ...(artifactRefs.length > 0 ? { artifactRefs } : {}),
            at: Date.now(),
            mode: params.mode,
          },
          {
            kind: props.kind ?? "group",
            members: props.members,
            addressable: props.group
              ? addressable().map((agent) => agent.id)
              : undefined,
            steward: props.leader,
          },
        ),
      ],
    });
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
    if (
      sent.attachments.length === 0 &&
      handleLocalSlash(sent.text, targetAtSend.ids, { clearDraft: true })
    )
      return;
    store.forget(
      host,
      conversationId,
      sent.attachments.map((file) => file.id),
    );
    enqueueOutgoing({
      text: sent.text,
      blocks: sent.blocks,
      attachments: sent.attachments,
      mentions: props.group ? targetAtSend.mentions : undefined,
      mode: sendMode(),
      updateSticky: { value: props.group ? targetAtSend.sticky : undefined },
    });
    editor.clear();
    flush();
    editor.focus();
  }
  const canSendQuickNow = () =>
    !blocked() && !chatRoutingBlocked() && !store.rewinding();
  /** Insert a quick message into the editor, appending after any existing draft. */
  function insertQuickMessage(value: string) {
    if (blocked() || editor.composing()) return;
    const nodes = blocksOf(
      chatText.read({ text: value, mentions: mentionRefs() }),
    );
    if (nodes.length === 0) return;
    if (isBlankDoc(editor.doc())) {
      editor.setDoc({ type: DOC_NODES.doc, content: nodes });
    } else {
      const existing = editor.doc().content ?? [];
      editor.setDoc({
        type: DOC_NODES.doc,
        content: [...existing, ...nodes],
      });
    }
    editor.session.run(focus("end"));
    editor.focus();
  }
  /** Send a quick message immediately without disturbing any unsent draft in the editor. */
  function sendQuickMessage(value: string) {
    if (!canSendQuickNow()) return;
    if (value.trim() === "") return;
    const parsedDoc = chatText.read({ text: value, mentions: mentionRefs() });
    const resolved = targetOf(parsedDoc, value);
    // If this quick message cannot be routed cleanly on its own, insert it into the editor so the
    // composer's native warning strip explains why instead of failing silently or misrouting.
    if (
      charCount(value) > MAX_MESSAGE_CHARS ||
      resolved.nameless.length > 0 ||
      unavailable().length > 0 ||
      Boolean(occupiedFor(resolved.ids)) ||
      (namedOnly() && resolved.ids.length === 0) ||
      goalUnavailableFor(value, resolved.ids)
    ) {
      insertQuickMessage(value);
      return;
    }
    if (handleLocalSlash(value, resolved.ids, { clearDraft: false })) {
      if (!props.phone && canFocus()) editor.focus();
      return;
    }
    enqueueOutgoing({
      text: value,
      blocks: [],
      attachments: [],
      mentions: props.group ? resolved.mentions : undefined,
      mode: sendModeFor(joiningFor(resolved.mentions)),
    });
    flush();
    if (!props.phone && canFocus()) editor.focus();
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
    // On this host's version an `@` in the words is for one message and is not the chips' to
    // change: while there is one, a chip changes only what the chips keep; with none, it changes
    // who goes (the Leader, or those kept), as it always did.
    const selected =
      namedOnly() && addressed()?.ids.length ? kept() : target().ids;
    const next = selected.includes(id)
      ? selected.filter((entry) => entry !== id)
      : [...selected, id];
    edit({ sticky: next.length ? next : undefined });
  }
  const pickFiles = () => void host.action(() => files$.pick(editor));
  /** Files go with a message where the host takes them (`conversations.attach`). */
  const takesFiles = useFeatures().attachments;
  /** Single resolved agent for session metrics and details. */
  const activeAgentId = computed(() => {
    if (namedOnly()) {
      const ids = target().ids;
      if (ids.length === 1) return ids[0];
      return ids.length === 0 ? (props.leader ?? undefined) : undefined;
    }
    return props.leader ?? props.members[0]?.agentId ?? undefined;
  });
  const activeMember = computed(() => {
    const id = activeAgentId();
    if (id) return props.members.find((m) => m.agentId === id);
    return props.members.find((m) => activeReply(m.status)) ?? props.members[0];
  });
  const workingMember = computed(() =>
    props.members.find((m) => activeReply(m.status) && m.sessionId),
  );
  const contextSessionId = () => activeMember()?.sessionId ?? undefined;
  const rateSessionId = () =>
    activeMember()?.sessionId ??
    (props.writing ? workingMember()?.sessionId : undefined) ??
    undefined;
  const details = useSessionDetails(
    conversationId,
    activeAgentId,
    contextSessionId,
    () => props.showContext !== false,
  );
  const expandedDetail = signal<SessionPillKind | null>(null);
  // A status or output patch replaces the member row, not the session.
  // Keep the tray open while the child being inspected is still reporting.
  let shownAgent: string | undefined;
  let shownSession: string | undefined;
  effect(() => {
    const agent = activeAgentId();
    const session = contextSessionId();
    if (agent !== shownAgent || session !== shownSession)
      expandedDetail.set(null);
    shownAgent = agent;
    shownSession = session;
  });
  const toggleDetail = (kind: SessionPillKind) =>
    expandedDetail.set(expandedDetail() === kind ? null : kind);
  return (
    <View
      testID="conversation-composer"
      onLayout={(event) => composerWidth.set(event.bounds.size.width)}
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
      <If
        when={
          props.group &&
          (props.addressable
            ? props.addressable.length > 0
            : props.members.length > 1)
        }
      >
        <ComposerRecipients
          conversationId={props.id}
          phone={props.phone}
          agents={addressable()}
          leader={props.leader}
          occupied={occupied()}
          unavailable={!!unavailable().length || goalUnavailable()}
          tablet={props.tablet}
          everyone={
            // "Everyone" is everyone in the chat: a choice only where the chat's agents are
            // exactly those who took part (an older host).
            !props.addressable
          }
          mentions={
            target().kind === "everyone"
              ? addressable().map((agent) => agent.id)
              : null
          }
          recipients={target().ids}
          running={props.members.flatMap((member) =>
            activeReply(member.status)
              ? [{ id: member.agentId, activeReplyId: member.activeReplyId }]
              : [],
          )}
          names={names()}
          waitsFor={waitsFor()}
          onChangeMentions={(mentions) =>
            edit({ sticky: mentions ? "everyone" : undefined })
          }
          onToggleRecipient={toggle}
        />
      </If>
      <If when={unavailable().length}>
        <View role="alert" style={{ ...row, gap: space[4] }}>
          <Label
            tone="warning"
            variant="small"
            style={{ flex: 1, minWidth: 0 }}
          >
            {uiText("recipientGone", {
              names: unavailable()
                .map((id) => host.agent(id)?.name ?? id)
                .join(", "),
            })}
          </Label>
          <Button
            size={control.sm}
            tone="ghost"
            label={uiText("removeUnavailableRecipients")}
            onPress={() => {
              const remaining = kept().filter(
                (id) => !unavailable().includes(id),
              );
              edit({ sticky: remaining.length ? remaining : undefined });
            }}
          />
        </View>
      </If>
      <If when={goalUnavailable()}>
        <Label tone="warning" variant="small">
          {uiText("goalNeedsSession")}
        </Label>
      </If>
      <AttachmentSummary state={state()} />
      <If when={limits.tooLong()}>
        <Label tone="warning" variant="small">
          {uiText("composerTooLong")}
        </Label>
      </If>
      {/* An `@name` that names nobody is not dropped (the Leader would then answer as if nobody
          was named): it is said here, and the message waits. */}
      <If when={nameless().length > 0}>
        <View role="alert" testID="composer-nameless" style={{ gap: space[2] }}>
          <Each of={nameless()} key={(one) => `${one.id ?? ""}@${one.label}`}>
            {(one) => (
              <Label tone="warning" variant="small">
                {uiText(one().id ? "mentionGone" : "mentionUnknown", {
                  name: one().label,
                })}
              </Label>
            )}
          </Each>
        </View>
      </If>
      <If
        when={
          // Dictation is for a chat with the one agent that answers it.
          props.commandsEnabled &&
          !blocked() &&
          props.members.length === 1 &&
          props.type !== "project" &&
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
      <ComposerSessionTray
        details={details}
        kind={expandedDetail()}
        archived={props.blocked === "archived"}
        onClose={() => expandedDetail.set(null)}
        onOpenSubagent={props.onOpenSubagent}
      />
      <View
        accessibilityState={{ disabled: offline() }}
        style={{
          position: "relative",
          ...field(),
          boxShadow: shadow().card,
          opacity: offline() ? opacity.disabled : 1,
          pointerEvents: offline() ? "none" : undefined,
        }}
      >
        <View
          style={{
            flexDirection: "column",
            alignItems: "stretch",
          }}
        >
          <chatText.Editor
            editor={editor}
            label={uiText("message")}
            placeholder={uiText("messageWithCount", { name: props.name })}
            editable={!props.blocked && !offline()}
            autoFocus={initialFocus}
            maxHeight={
              // Of the screen above the keyboard while it is up.
              (windowSize().height - keyboardFrame().height) * 0.4
            }
            padding={{
              ...editorPad,
              right: space[12],
            }}
          />
          <PromptComposerActions
            phone={props.phone}
            height={
              props.phone && props.agentPicker ? control.touch : footHeight
            }
            blocked={blocked()}
            composing={editor.composing()}
            writing={props.writing}
            blank={state().blank && state().files === 0}
            canMention={!!props.group}
            onMention={() => {
              if (blocked() || editor.composing()) return;
              editor.focus();
              editor.insert([
                {
                  type: DOC_NODES.text,
                  text: state().blank || /\s$/.test(text()) ? "@" : " @",
                },
              ]);
            }}
            canAttach={takesFiles() && props.canAttach !== false}
            onAttach={pickFiles}
            disabled={!sendable()}
            onSend={send}
            onStop={props.writing ? stopConversation : undefined}
          >
            <QuickMessagesPicker
              phone={props.phone}
              disabled={blocked() || editor.composing()}
              canSendNow={canSendQuickNow()}
              onInsert={insertQuickMessage}
              onSendNow={sendQuickMessage}
              onRestoreFocus={() => {
                if (!props.phone && canFocus()) editor.focus();
              }}
            />
            <If when={props.agentPicker}>
              <StewardMenu
                appearance="composer"
                phone={props.phone}
                conversationId={conversationId}
                members={props.members}
                current={props.leader}
                leader={props.agentPicker === "leader"}
                projectChat={props.agentPicker === "project"}
                taskProject={props.taskProject}
                workspaceMachineId={props.workspaceMachineId}
                modelOverride={props.modelOverride}
                disabled={
                  blocked() ||
                  switching() ||
                  props.writing ||
                  !!outgoing().length
                }
                onSwitching={switching.set}
                onChosen={(id) => {
                  if (props.agentPicker === "chat") rememberChatAgent(id);
                  editor.focus();
                }}
              />
            </If>
            <If when={joining().length > 0}>
              <SendMode
                phone={props.phone}
                value={delivery()}
                name={joining()
                  .map((member) => member.name)
                  .join(", ")}
                onChange={delivery.set}
              />
            </If>
          </PromptComposerActions>
        </View>
      </View>
      <ComposerStatusBar
        editor={editor}
        details={details}
        rateSessionId={rateSessionId()}
        narrow={narrow()}
        expandedDetail={expandedDetail()}
        onToggleDetail={toggleDetail}
      />
    </View>
  );
}

const sendModeWidth = 280;

/** Steer into the reply that is running, or hold the message for the turn after it. */
function SendMode(props: {
  phone?: boolean;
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
      triggerStyle={{
        height: props.phone ? control.lg : control.md,
        borderWidth: 0,
        paddingHorizontal: space[8],
        gap: space[4],
      }}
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

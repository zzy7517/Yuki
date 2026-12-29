import {
  Button,
  colors,
  Label,
  type Layout,
  row,
  textFaces,
  StatusDot,
  border,
  control,
  radius,
  space,
} from "../../ui";
import {
  type BusyView,
  type ConversationType,
  type MemberView,
  type MessageView,
  type NativeChildView,
  type ProjectResults,
  type PromptShortcutScope,
  MAX_ATTACHMENTS,
} from "@yuki/client-contracts";
import type {
  MenuArtifact,
  MenuItem,
} from "@yuki/client-contracts/composer-menu";

import { DOC_NODES } from "@yuki/client-contracts/composer-doc";
import {
  composerTarget,
  mentionLabel,
} from "@yuki/client-contracts/composer-target";
import { routeMessage } from "@yuki/client-contracts/routing";
import { computed, effect, signal, untracked, View, type JSX } from "nsh";
import { focus } from "nsh/base";

import { chatText } from "../../components/editor";

import { uiText } from "../../i18n";
import { artifactKindLabel, useArtifactsList } from "../../services/artifacts";
import { machineOfAgent } from "../../services/agent-machine";
import { useFeatures } from "../../services/features";
import { useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";
import { overlayShowing } from "../../ui/behaviors/dismissable";
import { chatGutter } from "../tasks/reading-column";
import {
  addressedIn,
  type Addressing,
  type NamelessMention,
} from "./addressing";
import { ComposerActionBar } from "./composer-action-bar";
import { drainOutbox, openComposerDraft } from "./composer-draft";
import { RewindComposer } from "./composer-rewind";
import {
  ComposerEditorCard,
  editorPad,
  useComposerEditorHost,
} from "./composer-editor-host";
import {
  blocksOf,
  createComposerOutboxController,
} from "./composer-outbox-controller";
import {
  ComposerRecipients,
  type AddressableAgent,
} from "./composer-recipients";
import { ComposerSessionTray } from "./composer-session-details";
import {
  ComposerSlashPanel,
  type ComposerSlashState,
  type SlashEntry,
  useComposerSlash,
} from "./composer-slash";
import { Dictation } from "./dictation";
import { HeldMessages } from "./held-messages";
import { rememberChatAgent } from "./last-chat-agent";
import { activeReply } from "./member-status";
import { type AgentPicker, StewardMenu } from "./members";
import { AttachmentSummary, ComposerStatusBar } from "./prompt-composer";
import type { SubtaskTarget } from "./quick-subtask";
import { useSessionDetails, type SessionPillKind } from "./session-details";
import {
  appendReviewPrompt,
  type WorkspaceReviewDraft,
} from "./workspace-review-draft";

export interface ComposerBlock {
  reason: "archived" | "empty";
  resolve: () => void;
}

interface ComposerProps {
  focus?: {
    active?: boolean;
    deferFocus?: boolean;
    autoFocus?: boolean;
    hasTaskTabs?: () => boolean;
  };
  agentPicker?: AgentPicker;
  subtask?: SubtaskTarget | undefined;
  modelOverride?: string | undefined;
  draft?: ReturnType<typeof openComposerDraft>;
  reviewDraft?: WorkspaceReviewDraft | undefined;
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
  layout: Layout;
  writing: boolean;
  /** Independent stop eligibility (e.g. Swarm workers running while coordinator is idle). */
  stoppable?: boolean | undefined;
  onStop?: (() => void) | undefined;
  stopLabel?: string | undefined;
  stopTooltip?: string | undefined;
  latest?: MessageView | undefined;
  blocked?: ComposerBlock;
  missingDirectory?: boolean;
  held: MessageView[];
  widgetDraft?: { conversationId: string; text: string } | undefined;
  /** Text the reader selected in a reply: it goes after the draft as a quote. */
  quote?: { conversationId: string; text: string } | undefined;
  /**
   * When the composer is editing a prior user message to rewind from: send calls this with the
   * message id and the new wording instead of appending a row.
   */
  onRewind?:
    | ((message: MessageView, text: string) => Promise<boolean>)
    | undefined;
  /** Optional right-aligned status capsules rendered directly above the input card. */
  topRightSlot?: ((narrow: () => boolean) => JSX.Element) | undefined;
  /** Clears the conversation's session context (used by `/clear` and `/new`). */
  onResetContext?: () => Promise<boolean>;
  /** Opens a runtime-native subagent in a read-only central tab when available. */
  onOpenSubagent?:
    | ((child: NativeChildView, sessionId: string) => void)
    | undefined;
}

/** Quotes already put in a draft: a composer made again (the chat opened again) skips them. */
const quoted = new WeakSet<object>();
const appliedWidgets = new WeakSet<object>();

const footHeight = space[40];
/** Width below which the secondary status row folds cost & cache details into the usage tray. */
const narrowStatusAt = 520;

function sameAddressing(
  a: Addressing | undefined,
  b: Addressing | undefined,
): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  if (
    a.ids.length !== b.ids.length ||
    a.nameless.length !== b.nameless.length
  ) {
    return false;
  }
  for (let i = 0; i < a.ids.length; i++) {
    if (a.ids[i] !== b.ids[i]) {
      return false;
    }
  }
  for (let i = 0; i < a.nameless.length; i++) {
    if (
      a.nameless[i]!.label !== b.nameless[i]!.label ||
      a.nameless[i]!.id !== b.nameless[i]!.id
    ) {
      return false;
    }
  }
  return true;
}

/** The chat's composer: its outbox and queue above, the editor (`chatText.Editor`) and its bar. */
export function Composer(props: ComposerProps): JSX.Element {
  const host = useHost();
  const origin = hostIdentity(host.address()) ?? host.address()!.origin;
  const conversationId = props.id;
  const store = props.draft ?? openComposerDraft(origin, conversationId);
  async function retryRead(): Promise<void> {
    await store.retryLoad();
    await drainOutbox(store, host, origin, conversationId);
  }
  return (
    <>
      <If when={store.readFailed() || store.failedWrite()}>
        <View style={{ ...row, gap: space[8], padding: space[8] }}>
          <Label variant="small" tone="red" style={{ flex: 1 }}>
            {uiText(
              store.readFailed() ? "composerReadFailed" : "composerSaveFailed",
            )}
          </Label>
          <Button
            label={uiText("retry")}
            size={control.sm}
            onPress={() =>
              store.readFailed() ? void retryRead() : void store.retrySave()
            }
          />
        </View>
      </If>
      <If when={!store.readFailed()}>
        <If
          when={store.ready()}
          else={<ComposerShell phone={props.layout === "phone"} />}
        >
          <If
            when={store.rewinding()}
            else={<ComposerBody {...props} store={store} origin={origin} />}
          >
            {(entry) => (
              <RewindComposer
                entry={entry()}
                name={props.name}
                active={
                  props.focus?.active !== false &&
                  props.focus?.deferFocus !== true
                }
                blocked={Boolean(props.blocked || props.missingDirectory)}
                onRewind={props.onRewind}
                onClose={() => {
                  store.rewinding.set(undefined);
                  store.release();
                }}
              />
            )}
          </If>
        </If>
      </If>
    </>
  );
}

/** The box while the saved draft loads: its outline at the empty box's height, so the layout
 * does not jump. */
function ComposerShell(props: { phone: boolean }): JSX.Element {
  const c = colors();
  const type = textFaces();
  const height = (): number =>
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
): JSX.Element {
  const host = useHost();
  const c = colors();
  const { store, origin } = props;
  const conversationId = props.id;

  const phone = (): boolean => props.layout === "phone";
  const switching = signal(false);
  const composerWidth = signal<number | undefined>();
  const cardWidth = signal<number | undefined>();
  const dictationOpen = signal(false);
  const expandedDetail = signal<SessionPillKind | "usage" | null>(null);
  const delivery = signal<"steer" | "queue">("steer");

  const narrow = (): boolean =>
    phone() ||
    (composerWidth() !== undefined && composerWidth()! < narrowStatusAt);
  const offline = (): boolean => phone() && host.disconnected();
  const blocked = (): boolean => Boolean(props.blocked) || offline();

  const members = computed(() =>
    props.members.map((member) => ({
      id: member.agentId,
      name: host.agentDisplay(member.agentId)?.name ?? member.agentId,
      busy: activeReply(member.status),
    })),
  );
  const addressable = computed((): AddressableAgent[] => {
    if (props.addressable) {
      return props.addressable;
    }
    return props.members
      .filter((member) => host.deletedAgent(member.agentId) === undefined)
      .map((member) => ({
        id: member.agentId,
        name: host.agent(member.agentId)?.name ?? member.agentId,
      }));
  });
  const leader = (): { id: string; name: string } | undefined =>
    props.leader !== undefined && props.leader !== null && props.leader !== ""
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
  async function askFiles(): Promise<void> {
    if (filesAsked || props.projectId === undefined || props.projectId === "") {
      return;
    }
    filesAsked = true;
    try {
      const result = await host.call<ProjectResults["files"]>(
        "projects",
        "files",
        {
          projectId: props.projectId,
          ...(props.directoryId !== undefined && props.directoryId !== ""
            ? { directoryId: props.directoryId }
            : {}),
        },
      );
      files.set(result.files);
    } catch {
      filesAsked = false;
    }
  }
  const menuArtifacts = computed((): MenuArtifact[] => {
    if (!host.can("artifacts.list")) {
      return [];
    }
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
  function describe(item: MenuItem): string {
    if (item.kind === "task") {
      return item.label;
    }
    if (item.kind === "file") {
      return uiText("projectFile");
    }
    if (item.kind === "artifact") {
      return uiText("artifactMentionHint", {
        version: item.version,
        kind: artifactKindLabel(item.artifactKind),
      });
    }
    const elsewhere = addressable().find(
      (agent) => agent.id === item.memberId,
    )?.busyIn;
    if (elsewhere !== undefined && elsewhere !== "") {
      return uiText("busyElsewhere", { chat: elsewhere });
    }
    return uiText(item.hint ? "memberWorking" : "askForAReply");
  }

  const mentionRefs = (): { id: string; label: string }[] =>
    addressable().map((agent) => ({
      id: agent.id,
      label: mentionLabel(agent, addressable()),
    }));

  function stopConversation(): void {
    void host.action(() =>
      host.call("conversations", "stop", { conversationId }),
    );
  }
  const isStoppable = (): boolean => props.stoppable ?? props.writing;
  const runStop = (): void => {
    if (props.onStop) {
      props.onStop();
    } else {
      stopConversation();
    }
  };

  const outboxSignal = signal<
    ReturnType<typeof createComposerOutboxController> | undefined
  >();
  const slashSignal = signal<ComposerSlashState | undefined>();
  let selectSlashEntryRef: ((entry: SlashEntry) => void) | undefined;

  const editorHost = useComposerEditorHost({
    host,
    store,
    conversationId,
    active: () => props.focus?.active !== false,
    deferFocus: () => Boolean(props.focus?.deferFocus),
    autoFocus: () => Boolean(props.focus?.autoFocus),
    blocked,
    suggestionSource: () => {
      const current = outboxSignal();
      if (
        !current ||
        phone() ||
        props.writing ||
        props.held.length ||
        dictationOpen() ||
        expandedDetail() ||
        store.outgoing().length ||
        current.editingQueued() ||
        current.heldQueue.isBusy() ||
        routingBlocked()
      ) {
        return;
      }
      const reply = props.latest;
      if (
        reply?.conversationId !== conversationId ||
        reply.agentId !== activeAgentId()
      ) {
        return;
      }
      return reply;
    },
    group: () => props.group,
    tablet: () => props.layout === "tablet",
    hasTaskTabs: () => Boolean(props.focus?.hasTaskTabs?.()),
    mentionMembers: () =>
      addressable().map((agent) => ({
        id: agent.id,
        name: mentionLabel(agent, addressable()),
        busy: members().some((member) => member.id === agent.id && member.busy),
      })),
    files,
    artifacts: menuArtifacts,
    onFiles: () => void askFiles(),
    onArtifacts: () => {
      artifactsList.request();
    },
    tasks: () => host.tasks(),
    describe,
    onSubmit: () => outboxSignal()?.send(),
    escape: ({ isBlank }): (() => void) | undefined => {
      // Overlays and open trays take Escape before a queued edit, recall or stop.
      if (overlayShowing()) {
        return undefined;
      }
      if (expandedDetail()) {
        return (): void => {
          expandedDetail.set(null);
        };
      }
      if (dictationOpen()) {
        return (): void => {
          dictationOpen.set(false);
        };
      }
      const currentOutbox = outboxSignal();
      if (currentOutbox?.editingQueued()) {
        return (): void => {
          currentOutbox.cancelQueuedEdit();
        };
      }
      const boxEmpty = isBlank();
      if (boxEmpty && currentOutbox?.heldQueue.isBusy() === true) {
        // Consume repeat Escape presses while a recall RPC is in flight so they never fall through to Stop.
        return (): void => {};
      }
      if (boxEmpty && currentOutbox?.heldQueue.canPullLatest() === true) {
        return () => void currentOutbox.heldQueue.pullLatest();
      }
      if (isStoppable() && boxEmpty) {
        return runStop;
      }
      return undefined;
    },
    canPullHeld: () => Boolean(outboxSignal()?.heldQueue.canPullLatest()),
    onPullHeld: () => void outboxSignal()?.heldQueue.pullLatest(),
    slashKeys: {
      canNavigate: () => Boolean(slashSignal()?.canNavigate()),
      canEnter: () => Boolean(slashSignal()?.canInterceptEnter()),
      canTab: () => Boolean(slashSignal()?.canInterceptTab()),
      canEscape: () => Boolean(slashSignal()?.canDismiss()),
      onMove: (delta) => slashSignal()?.moveSelection(delta),
      onPick: () => {
        const entry = slashSignal()?.activeEntry();
        if (entry) {
          selectSlashEntryRef?.(entry);
        }
      },
      onEscape: () => slashSignal()?.dismiss(),
    },
  });

  const { editor, files$, limits, out, quotes, draftPlugin, typingGuard } =
    editorHost;

  const text = computed(() => {
    editor.revision();
    return out.text();
  });

  const namedOnly = (): boolean =>
    props.group && props.addressable !== undefined;
  const addressed = computed(
    (): Addressing | undefined => {
      editor.revision();
      return namedOnly() ? addressedIn(editor.doc(), addressable()) : undefined;
    },
    { equals: sameAddressing },
  );
  const kept = (): string[] => {
    const sticky = store.sticky();
    return sticky && sticky !== "everyone" ? sticky : [];
  };
  const target = computed(() => {
    if (props.type === "project" && !props.group) {
      return {
        kind: "members" as const,
        ids:
          props.leader !== undefined &&
          props.leader !== null &&
          props.leader !== ""
            ? [props.leader]
            : [],
        mentions: [],
        sticky: undefined,
        nameless: [],
      };
    }
    const found = addressed();
    if (found) {
      const hold = kept();
      const steward = leader();
      const named = found.ids.length ? found.ids : hold;
      return {
        kind: "members" as const,
        ids: named.length ? named : steward ? [steward.id] : [],
        mentions: named,
        sticky: hold.length ? hold : undefined,
        nameless: found.nameless,
      };
    }
    return {
      ...composerTarget({
        text: text(),
        members: addressable(),
        sticky: props.group ? store.sticky() : undefined,
        steward: leader(),
      }),
      nameless: [],
    };
  });

  const nameless = (): never[] | NamelessMention[] => target().nameless;
  const unavailable = computed(() =>
    namedOnly()
      ? kept().filter((id) => !addressable().some((agent) => agent.id === id))
      : [],
  );
  const occupied = computed(() => {
    if (!namedOnly()) {
      return;
    }
    for (const agent of addressable()) {
      if (!target().ids.includes(agent.id)) {
        continue;
      }
      const chat =
        agent.busyIn ??
        (agent.id === props.leader ? props.busy?.name : undefined);
      if (chat !== undefined) {
        return { name: agent.name, chat, topic: agent.busyTopic };
      }
    }
    return undefined;
  });
  const names = (): string =>
    target()
      .ids.map((id) => host.agent(id)?.name ?? id)
      .join(", ");
  const waitsFor = (): string =>
    members()
      .filter((member) => member.busy && target().ids.includes(member.id))
      .map((member) => member.name)
      .join(", ");

  const joining = (): { id: string; name: string; busy: boolean }[] => {
    const targets = routeMessage(props.kind ?? "group", {
      members: addressable().map((agent) => agent.id),
      mentions: props.group ? target().mentions : [],
      steward: props.leader ?? null,
    }).targets;
    return members().filter(
      (member) => member.busy && targets.includes(member.id),
    );
  };
  const sendMode = (): "steer" | "queue" =>
    joining().length > 0 && delivery() === "queue" ? "queue" : "steer";

  const answering = (): MemberView | undefined => {
    if (namedOnly()) {
      const ids = target().ids;
      return ids.length === 1
        ? props.members.find((member) => member.agentId === ids[0])
        : undefined;
    }
    return (
      props.members.find((member) => member.agentId === props.leader) ??
      props.members[0]
    );
  };

  const activeAgentId = computed(() => {
    if (namedOnly()) {
      const ids = target().ids;
      if (ids.length === 1) {
        return ids[0];
      }
      return ids.length === 0 ? (props.leader ?? undefined) : undefined;
    }
    return props.leader ?? props.members[0]?.agentId ?? undefined;
  });

  const picker = (): AgentPicker | undefined => {
    const selection = props.agentPicker;
    return (selection?.kind === "temp" || selection?.kind === "task") &&
      !selection.allowSwitch
      ? undefined
      : selection;
  };
  const promptScope = computed((): PromptShortcutScope => {
    const id = activeAgentId();
    const agent = id !== undefined && id !== "" ? host.agent(id) : undefined;
    const selection = props.agentPicker;
    const taskProject =
      selection?.kind === "task" ? selection.project : undefined;
    const projectId = props.projectId ?? taskProject?.id ?? null;
    const project =
      projectId !== null && projectId !== ""
        ? host.projectDisplay(projectId)
        : undefined;
    const projectMachineId =
      project && "machineId" in project ? project.machineId : undefined;
    const machineId =
      (selection?.kind === "temp" ? selection.machineId : undefined) ??
      (agent ? machineOfAgent(agent, host.primaryId()) : undefined) ??
      projectMachineId ??
      taskProject?.machineId ??
      host.primaryId() ??
      null;
    const runtime = agent?.runtime ?? null;
    return { projectId, machineId, runtime };
  });

  const slash = useComposerSlash({
    conversationId,
    projectId: () => props.projectId,
    scope: promptScope,
    commandsEnabled: () => props.commandsEnabled,
    membersCount: () => props.members.length,
    isTaskChat: () => props.agentPicker?.kind === "task",
    namedOnly,
    answering,
    text,
    onClear: editorHost.clearProgrammatically,
  });
  slashSignal.set(slash);

  function selectSlashEntry(entry: SlashEntry): void {
    if (entry.kind === "command") {
      editorHost.runProgrammaticEdit(() => {
        editor.clear();
        editor.insert(
          blocksOf(
            chatText.read({
              text: `/${entry.name} `,
              mentions: mentionRefs(),
            }),
          ),
        );
      });
      editor.focus();
      return;
    }
    if (entry.disabled) {
      return;
    }
    editorHost.setDocProgrammatically(
      chatText.read({
        text: entry.shortcut.prompt,
        mentions: mentionRefs(),
      }),
    );
    editor.session.run(focus("end"));
    editor.focus();
  }
  selectSlashEntryRef = selectSlashEntry;

  const state = (): {
    blank: boolean;
    uploading: number;
    failed: number;
    files: number;
  } => out.state();
  const routingBlocked = (): boolean =>
    switching() ||
    (props.missingDirectory ?? false) ||
    (props.type === "project" &&
      !props.group &&
      (props.leader === undefined ||
        props.leader === null ||
        props.leader === "")) ||
    (namedOnly() && !target().ids.length) ||
    nameless().length > 0 ||
    unavailable().length > 0 ||
    !!occupied() ||
    slash.goalUnavailable();
  const sendable = (): boolean =>
    !limits.tooLong() &&
    !state().blank &&
    !state().uploading &&
    !state().failed &&
    !blocked() &&
    !routingBlocked() &&
    state().files <= MAX_ATTACHMENTS;

  const outbox = createComposerOutboxController({
    host,
    store,
    origin,
    conversationId,
    active: () => props.focus?.active !== false,
    projectId: () => props.projectId,
    kind: () => props.kind ?? "group",
    group: () => props.group,
    leader: () => props.leader,
    recipientKind: () => props.agentPicker?.kind,
    members: () => props.members,
    addressableIds: () => addressable().map((agent) => agent.id),
    mentionRefs,
    held: () => props.held,
    writing: () => props.writing,
    sendable,
    sendMode,
    target,
    editor: () => editor,
    out,
    flushDraft: (immediate) => {
      draftPlugin.flush(immediate);
    },
    runProgrammaticEdit: editorHost.runProgrammaticEdit,
    clearEditorProgrammatically: editorHost.clearProgrammatically,
    setDocProgrammatically: editorHost.setDocProgrammatically,
    artifactsList,
    controlGoal: slash.controlGoal,
    onResetContext: () => props.onResetContext,
  });
  outboxSignal.set(outbox);

  props.reviewDraft?.bind({
    origin,
    conversationId,
    writable: () =>
      !blocked() &&
      props.missingDirectory !== true &&
      !store.rewinding() &&
      !outbox.editingQueued() &&
      !outbox.heldQueue.isBusy() &&
      !editor.composing(),
    append: (value) =>
      editorHost.runProgrammaticEdit(() => appendReviewPrompt(editor, value)),
  });

  // External drafts (widget suggestions, quotes, edit/retract triggers).
  effect(() => {
    const suggestion = props.widgetDraft;
    if (
      !suggestion ||
      appliedWidgets.has(suggestion) ||
      suggestion.conversationId !== conversationId
    ) {
      return;
    }
    appliedWidgets.add(suggestion);
    untracked(() => {
      outbox.prepend(suggestion.text);
    });
  });
  effect(() => {
    const selected = props.quote;
    if (
      props.blocked ||
      !selected ||
      quoted.has(selected) ||
      selected.conversationId !== conversationId
    ) {
      return;
    }
    quoted.add(selected);
    untracked(() =>
      editorHost.runProgrammaticEdit(() => quotes.append(selected.text)),
    );
  });
  effect(() => {
    const message = store.editing();
    if (!message) {
      return;
    }
    store.editing.set(undefined);
    untracked(() => {
      outbox.restore(message);
    });
  });
  effect(() => {
    const message = store.retracting();
    if (!message) {
      return;
    }
    store.retracting.set(undefined);
    untracked(() => void outbox.handleRetracted(message));
  });

  function toggleRecipient(id: string): void {
    const selected =
      namedOnly() && Boolean(addressed()?.ids.length) ? kept() : target().ids;
    const next = selected.includes(id)
      ? selected.filter((entry) => entry !== id)
      : [...selected, id];
    store.edit({ sticky: next.length ? next : undefined });
  }

  const pickFiles = () => void host.action(() => files$.pick(editor));
  const takesFiles = useFeatures().attachments;
  const dictationAgentId = (): string | undefined =>
    props.commandsEnabled === true &&
    !blocked() &&
    props.members.length === 1 &&
    props.type !== "project" &&
    host.agent(props.members[0]!.agentId)?.runtime === "dsh" &&
    host.can("conversations.dictation")
      ? props.members[0]?.agentId
      : undefined;
  effect(() => {
    if ((dictationAgentId() ?? "") === "") {
      dictationOpen.set(false);
    }
  });

  const activeMember = computed(() => {
    const id = activeAgentId();
    if (id !== undefined && id !== "") {
      return props.members.find((m) => m.agentId === id);
    }
    return props.members.find((m) => activeReply(m.status)) ?? props.members[0];
  });
  const workingMember = computed(() =>
    props.members.find((m) => activeReply(m.status) && m.sessionId),
  );
  const contextSessionId = (): string | undefined =>
    activeMember()?.sessionId ?? undefined;
  const rateSessionId = (): string | undefined =>
    activeMember()?.sessionId ??
    (props.writing ? workingMember()?.sessionId : undefined) ??
    undefined;
  const details = useSessionDetails(
    conversationId,
    activeAgentId,
    contextSessionId,
    () => props.agentPicker?.kind !== "temp",
  );
  let shownAgent: string | undefined;
  let shownSession: string | undefined;
  effect(() => {
    const agent = activeAgentId();
    const session = contextSessionId();
    if (agent !== shownAgent || session !== shownSession) {
      expandedDetail.set(null);
    }
    shownAgent = agent;
    shownSession = session;
  });
  const toggleDetail = (kind: SessionPillKind): void => {
    expandedDetail.set(expandedDetail() === kind ? null : kind);
  };

  const primaryActionDisabled = (): boolean => {
    const editing = outbox.editingQueued();
    if (!editing) {
      return !sendable();
    }
    const heldMessage = props.held.find((m) => m.id === editing.messageId);
    const hasAttachments =
      Array.isArray(heldMessage?.data.attachments) &&
      heldMessage.data.attachments.length > 0;
    return (
      outbox.savingQueuedEdit() ||
      limits.tooLong() ||
      (state().blank && !hasAttachments) ||
      blocked()
    );
  };

  return (
    <View
      testID="conversation-composer"
      onLayout={(event) => {
        composerWidth.set(event.bounds.size.width);
      }}
      style={{
        position: "relative",
        // design-value: order inside the conversation, so the composer's popovers draw over the transcript
        zIndex: 2,
        paddingVertical: space[12],
        paddingHorizontal: phone() ? space[12] : chatGutter,
        paddingTop: space[8],
        gap: space[8],
        flexShrink: 0,
        borderTopWidth: phone() ? 1 : 0,
        borderColor: c().border,
        backgroundColor: c().canvas,
      }}
    >
      <If when={props.blocked}>
        <View style={{ ...row, gap: space[4] }}>
          <Label variant="small">
            {uiText(
              props.blocked?.reason === "archived"
                ? "archivedComposer"
                : "emptyComposer",
            )}
          </Label>
          <Button
            label={uiText(
              props.blocked?.reason === "archived" ? "unarchive" : "members",
            )}
            onPress={() => props.blocked?.resolve()}
          />
        </View>
      </If>
      <If when={typingGuard.dockedNotice()}>
        <View
          testID="composer-typing-guard-notice"
          role="status"
          style={{
            ...row,
            gap: space[8],
            paddingHorizontal: space[12],
            paddingVertical: space[4],
            borderWidth: 1,
            borderColor: c().border,
            borderRadius: radius.md,
            backgroundColor: c().surface,
          }}
        >
          <StatusDot color={c().warning} />
          <Label
            variant="caption"
            tone="mutedInk"
            lines={1}
            style={{ flex: 1, minWidth: 0 }}
          >
            {uiText("typingGuardDockedNotice")}
          </Label>
        </View>
      </If>
      <If when={outbox.editingQueued()}>
        <View
          testID="queued-edit-banner"
          style={{ ...row, gap: space[8], justifyContent: "space-between" }}
        >
          <Label variant="small" tone="muted" style={{ flex: 1, minWidth: 0 }}>
            {uiText("queueEditingBanner")}
          </Label>
          <Button
            label={uiText("cancel")}
            exit
            tone="ghost"
            size={control.sm}
            labelVariant="caption"
            onPress={() => {
              outbox.cancelQueuedEdit();
            }}
          />
        </View>
      </If>
      <HeldMessages
        messages={props.held}
        sending={outbox.queuing()}
        controller={outbox.heldQueue}
        onRetry={outbox.retry}
        onEdit={outbox.restore}
        onDiscard={outbox.discard}
        conversationId={conversationId}
        phone={phone()}
        onPullBack={outbox.prepend}
        onSettled={() => {
          editor.focus();
        }}
      />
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
          phone={phone()}
          agents={addressable()}
          leader={props.leader}
          occupied={occupied()}
          unavailable={!!unavailable().length || slash.goalUnavailable()}
          tablet={props.layout === "tablet"}
          everyone={!props.addressable}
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
          sendMode={sendMode()}
          onChangeMentions={(mentions) => {
            void store.edit({ sticky: mentions ? "everyone" : undefined });
          }}
          onToggleRecipient={toggleRecipient}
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
              store.edit({ sticky: remaining.length ? remaining : undefined });
            }}
          />
        </View>
      </If>
      <If when={slash.goalUnavailable()}>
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
      <If when={nameless().length > 0}>
        <View role="alert" testID="composer-nameless" style={{ gap: space[2] }}>
          <Each of={nameless()} key={(one) => `${one.id ?? ""}@${one.label}`}>
            {(one) => (
              <Label tone="warning" variant="small">
                {uiText(
                  (one().id ?? "") !== "" ? "mentionGone" : "mentionUnknown",
                  {
                    name: one().label,
                  },
                )}
              </Label>
            )}
          </Each>
        </View>
      </If>
      <If when={dictationOpen() ? dictationAgentId() : undefined}>
        {(id) => (
          <Dictation
            agentId={id()}
            conversationId={conversationId}
            insert={(value) => {
              editorHost.runProgrammaticEdit(() => {
                editor.insert(
                  blocksOf(
                    chatText.read({ text: value, mentions: mentionRefs() }),
                  ),
                );
              });
              editor.focus();
            }}
          />
        )}
      </If>
      <ComposerSlashPanel
        slash={slash}
        canListCommands={host.can("conversations.commands")}
        onSelect={selectSlashEntry}
      />
      <ComposerSessionTray
        details={details}
        kind={expandedDetail()}
        archived={props.blocked?.reason === "archived"}
        onClose={() => {
          expandedDetail.set(null);
        }}
        onOpenSubagent={props.onOpenSubagent}
      />
      {props.topRightSlot?.(narrow)}
      <ComposerEditorCard
        editor={editor}
        suggestion={editorHost.suggestion.text()}
        name={props.name}
        editable={!props.blocked && !offline()}
        offline={offline()}
        initialFocus={editorHost.initialFocus}
        onCardWidth={cardWidth.set}
        actions={
          <ComposerActionBar
            phone={phone()}
            width={cardWidth() ?? composerWidth()}
            height={phone() && picker() ? control.touch : footHeight}
            blocked={blocked()}
            composing={editor.composing()}
            writing={isStoppable()}
            blank={state().blank && state().files === 0}
            canMention={!!props.group}
            hasAgentPicker={Boolean(picker())}
            canDictation={Boolean(dictationAgentId())}
            dictationOpen={dictationOpen()}
            onToggleDictation={() => {
              dictationOpen.set(!dictationOpen());
            }}
            sendMode={
              joining().length > 0
                ? {
                    value: delivery(),
                    name: joining()
                      .map((member) => member.name)
                      .join(", "),
                    onChange: delivery.set,
                  }
                : undefined
            }
            contextEntry={
              details.available("usage")
                ? {
                    label: uiText("chatContext"),
                    detail: details.context()?.shortLabel,
                    onSelect: () => {
                      expandedDetail.set(
                        expandedDetail() === "usage" ? null : "usage",
                      );
                    },
                  }
                : undefined
            }
            onMention={() => {
              if (blocked() || editor.composing()) {
                return;
              }
              editor.focus();
              editorHost.runProgrammaticEdit(() => {
                editor.insert([
                  {
                    type: DOC_NODES.text,
                    text: state().blank || /\s$/u.test(text()) ? "@" : " @",
                  },
                ]);
              });
            }}
            canAttach={takesFiles()}
            onAttach={pickFiles}
            editingQueued={Boolean(outbox.editingQueued())}
            disabled={primaryActionDisabled()}
            onSend={outbox.send}
            onStop={isStoppable() ? runStop : undefined}
            stopLabel={props.stopLabel}
            stopTooltip={props.stopTooltip}
          >
            <If when={picker()}>
              {(selection) => (
                <StewardMenu
                  appearance="composer"
                  phone={phone()}
                  conversationId={conversationId}
                  members={props.members}
                  current={props.leader}
                  picker={selection()}
                  modelOverride={props.modelOverride}
                  disabled={
                    blocked() ||
                    switching() ||
                    props.writing ||
                    !!outbox.outgoing().length
                  }
                  onSwitching={switching.set}
                  onChosen={(id) => {
                    if (props.agentPicker?.kind === "chat") {
                      rememberChatAgent(id);
                    }
                    editor.focus();
                  }}
                />
              )}
            </If>
          </ComposerActionBar>
        }
      />
      <ComposerStatusBar
        subtask={props.blocked || switching() ? undefined : props.subtask}
        editor={editor}
        details={details}
        rateSessionId={rateSessionId()}
        narrow={narrow()}
        expandedDetail={
          expandedDetail() === "usage"
            ? null
            : (expandedDetail() as SessionPillKind | null)
        }
        onToggleDetail={toggleDetail}
      />
    </View>
  );
}

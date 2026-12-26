import type {
  ConversationResults,
  MemberView,
  MessageView,
} from "@yuki/client-contracts";
import type { DocNode } from "@yuki/client-contracts/composer-doc";
import { DOC_NODES, isBlankDoc } from "@yuki/client-contracts/composer-doc";
import type { PasteRange } from "@yuki/client-contracts/composer-draft";
import { computed, effect, lifecycle, signal, untracked } from "nsh";
import type { EditorHandle } from "../../components/editor/editor";
import { chatText, type serialize } from "../../components/editor";
import { showToast } from "../../components/toast";
import { uiText } from "../../i18n";
import { invokePluginSlash, matchPluginSlash } from "../../plugins";
import { useArtifactsList } from "../../services/artifacts";
import { isPendingMainChat } from "../../services/conversation-kind";
import type { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import { extractArtifactCitations } from "./artifact-annotation";
import {
  discardOutgoing,
  drainOutbox,
  type openComposerDraft,
  type Outgoing,
  placeOutgoing,
  retryOutgoing,
} from "./composer-draft";
import { deliveries, type Delivery } from "./outbox";
import {
  QUEUED_EDIT_RENEW_INTERVAL_MS,
  resolveQueuedEditSaveDecision,
  shouldRenewQueuedEditLease,
  supportsInPlaceQueuedEdit,
  type QueuedEditSession,
} from "./queued-message-edit";

type Host = ReturnType<typeof useHost>;
type DraftStore = ReturnType<typeof openComposerDraft>;
type ArtifactsList = ReturnType<typeof useArtifactsList>;

export type HeldBusyKind = "pull" | "drop" | "edit" | "save";

export interface HeldQueueController {
  busyKind: (id: string) => HeldBusyKind | undefined;
  isBusy: () => boolean;
  notice: () => string;
  setNotice: (text: string) => void;
  editingId: () => string | undefined;
  supportsInPlaceEdit: () => boolean;
  take: (message: MessageView, kind: "pull" | "drop") => Promise<boolean>;
  startEdit: (message: MessageView) => Promise<boolean>;
  focusEditor: () => void;
  canPullLatest: () => boolean;
  pullLatest: () => Promise<boolean>;
}

/**
 * Shared recall/drop/in-place-edit controller for held (server-queued) messages and failed queued
 * sends. Both `HeldMessages` row controls and empty-composer `Esc` / `↑` pull-back share one
 * reactive per-message `busyMap` and error notice so rapid presses never double-recall or
 * double-lock the same row.
 */
export function createHeldQueueController(options: {
  host: Host;
  conversationId: () => string;
  held: () => readonly MessageView[];
  queuing?: () => readonly Delivery[];
  editingId?: () => string | undefined;
  onStartEdit?: (message: MessageView) => Promise<boolean>;
  onPullBack: (text: string) => void;
  onRestoreFailed?: (message: Outgoing) => void;
  onSettled: () => void;
}): HeldQueueController {
  const busyMap = signal<ReadonlyMap<string, HeldBusyKind>>(new Map());
  const notice = signal("");
  effect(() => {
    if (!notice()) return;
    const timer = setTimeout(() => notice.set(""), 6000);
    return () => clearTimeout(timer);
  });

  const supportsInPlaceEdit = () =>
    Boolean(options.onStartEdit) && supportsInPlaceQueuedEdit(options.host);

  async function take(
    message: MessageView,
    kind: "pull" | "drop",
  ): Promise<boolean> {
    if (busyMap().has(message.id)) return false;
    busyMap.update((current) => {
      const next = new Map(current);
      next.set(message.id, kind);
      return next;
    });
    notice.set("");
    try {
      const answer = await options.host.call<ConversationResults["recall"]>(
        "conversations",
        "recall",
        { conversationId: options.conversationId(), messageId: message.id },
      );
      if (!answer.recalled) {
        notice.set(
          uiText(kind === "pull" ? "queueCannotRecall" : "queueCannotDelete"),
        );
        options.onSettled();
        return false;
      }
      if (kind === "pull") options.onPullBack(message.text);
      else options.onSettled();
      return true;
    } catch (error) {
      notice.set(
        uiText(kind === "pull" ? "queuePullFailed" : "queueDropFailed", {
          reason: problemText(error),
        }),
      );
      options.onSettled();
      return false;
    } finally {
      busyMap.update((current) => {
        if (!current.has(message.id)) return current;
        const next = new Map(current);
        next.delete(message.id);
        return next;
      });
    }
  }

  async function startEdit(message: MessageView): Promise<boolean> {
    if (!supportsInPlaceEdit() || !options.onStartEdit) {
      return take(message, "pull");
    }
    if (busyMap().has(message.id)) return false;
    busyMap.update((current) => {
      const next = new Map(current);
      next.set(message.id, "edit");
      return next;
    });
    notice.set("");
    try {
      return await options.onStartEdit(message);
    } finally {
      busyMap.update((current) => {
        if (!current.has(message.id)) return current;
        const next = new Map(current);
        next.delete(message.id);
        return next;
      });
    }
  }

  const latestFailedQueued = () => {
    const entries = options.queuing?.() ?? [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      if (entry.failure) return entry;
    }
    return undefined;
  };

  const canPullLatest = () => {
    const held = options.held();
    if (held.length > 0) {
      const latest = held[held.length - 1]!;
      return !busyMap().has(latest.id);
    }
    return Boolean(options.onRestoreFailed && latestFailedQueued());
  };

  async function pullLatest(): Promise<boolean> {
    const held = options.held();
    if (held.length > 0) {
      const latest = held[held.length - 1]!;
      return supportsInPlaceEdit() ? startEdit(latest) : take(latest, "pull");
    }
    const failed = latestFailedQueued();
    if (failed && options.onRestoreFailed) {
      options.onRestoreFailed(failed.message);
      return true;
    }
    return false;
  }

  return {
    busyKind: (id) => busyMap().get(id),
    isBusy: () => busyMap().size > 0,
    notice,
    setNotice: (text) => notice.set(text),
    editingId: () => options.editingId?.(),
    supportsInPlaceEdit,
    take,
    startEdit,
    focusEditor: () => options.onSettled(),
    canPullLatest,
    pullLatest,
  };
}

/** Markdown as blocks to put in the box. */
export const blocksOf = (doc: DocNode) => doc.content ?? [];

export function createComposerOutboxController(options: {
  host: Host;
  store: DraftStore;
  origin: string;
  conversationId: string;
  active?: () => boolean;
  projectId: () => string | undefined;
  kind: () => string;
  group: () => boolean;
  leader: () => string | null | undefined;
  agentPicker: () =>
    | "leader"
    | "project"
    | "task"
    | "chat"
    | "temp"
    | undefined;
  members: () => readonly MemberView[];
  addressableIds: () => readonly string[];
  mentionRefs: () => { id: string; label: string }[];
  held: () => readonly MessageView[];
  writing: () => boolean;
  sendable: () => boolean;
  sendMode: () => "steer" | "queue";
  target: () => {
    mentions: string[];
    sticky: string[] | "everyone" | undefined;
  };
  editor: () => EditorHandle;
  out: ReturnType<typeof serialize>;
  flushDraft: (immediate?: boolean) => void;
  runProgrammaticEdit: (fn: () => void) => void;
  clearEditorProgrammatically: () => void;
  setDocProgrammatically: (doc: DocNode) => void;
  artifactsList: ArtifactsList;
  controlGoal: (command: string) => boolean;
  onResetContext?: () => (() => Promise<boolean>) | undefined;
  onRewind?: () => ((messageId: string, text: string) => void) | undefined;
  onSent?: () => ((conversationId: string) => void) | undefined;
}) {
  const { host, store, origin, conversationId } = options;
  const outgoing = () => store.outgoing();
  const editingQueued = signal<QueuedEditSession | undefined>(undefined);
  const savingQueuedEdit = signal(false);

  function cloneDoc(doc: DocNode | null | undefined): DocNode | null {
    if (!doc || isBlankDoc(doc)) return null;
    try {
      return JSON.parse(JSON.stringify(doc)) as DocNode;
    } catch {
      return null;
    }
  }

  function restoreStashedDoc(stashed: DocNode | null) {
    if (stashed && !isBlankDoc(stashed)) {
      options.setDocProgrammatically(stashed);
    } else {
      options.clearEditorProgrammatically();
    }
    options.flushDraft(true);
  }

  function keepAsOrdinaryDraftAfterSend() {
    editingQueued.set(undefined);
    options.flushDraft(true);
    heldQueue.setNotice(uiText("queueEditSentKeptDraft"));
    options.editor().focus();
  }

  async function startEditQueued(message: MessageView): Promise<boolean> {
    const current = untracked(editingQueued);
    if (current?.messageId === message.id) {
      options.editor().focus();
      return true;
    }
    try {
      const answer = await host.call<ConversationResults["editQueuedLock"]>(
        "conversations",
        "editQueuedLock",
        { conversationId, messageId: message.id },
      );
      if (!answer.locked) {
        heldQueue.setNotice(uiText("queueEditCannotLock"));
        options.editor().focus();
        return false;
      }
      // If switching from another queued row, unlock the previous one while keeping the
      // original user draft stashed from before queued editing began.
      const stashedDoc = current
        ? current.stashedDoc
        : cloneDoc(options.editor().doc());
      if (current) {
        void host
          .call("conversations", "editQueuedUnlock", {
            conversationId,
            messageId: current.messageId,
          })
          .catch(() => {});
      }
      const blocks = Array.isArray(message.data.blocks)
        ? (message.data.blocks as PasteRange[])
        : undefined;
      editingQueued.set({
        messageId: message.id,
        originalText: message.text,
        originalBlocks: blocks,
        stashedDoc,
        expiresAt: answer.expiresAt,
      });
      options.setDocProgrammatically(
        chatText.read({
          text: message.text,
          blocks,
          mentions: options.mentionRefs(),
        }),
      );
      options.editor().focus();
      return true;
    } catch (error) {
      heldQueue.setNotice(
        uiText("queuePullFailed", { reason: problemText(error) }),
      );
      options.editor().focus();
      return false;
    }
  }

  function cancelQueuedEdit(opts?: { unlock?: boolean }) {
    const session = untracked(editingQueued);
    if (!session) return;
    editingQueued.set(undefined);
    restoreStashedDoc(session.stashedDoc);
    if (opts?.unlock !== false && host.can("conversations.editQueuedUnlock")) {
      void host
        .call("conversations", "editQueuedUnlock", {
          conversationId,
          messageId: session.messageId,
        })
        .catch(() => {});
    }
    options.editor().focus();
  }

  async function saveQueuedEdit(): Promise<boolean> {
    const session = untracked(editingQueued);
    if (!session || savingQueuedEdit()) return false;
    const sent = options.out.read();
    const row = options.held().find((m) => m.id === session.messageId);
    const hasAttachments =
      Array.isArray(row?.data.attachments) && row.data.attachments.length > 0;
    const decision = resolveQueuedEditSaveDecision(session, {
      text: sent.text,
      blocks: sent.blocks,
      hasAttachments,
    });
    if (decision === "empty") return false;
    if (decision === "unchanged") {
      cancelQueuedEdit({ unlock: true });
      return true;
    }
    savingQueuedEdit.set(true);
    try {
      const answer = await host.call<ConversationResults["editQueuedSave"]>(
        "conversations",
        "editQueuedSave",
        {
          conversationId,
          messageId: session.messageId,
          text: sent.text,
          ...(sent.blocks && sent.blocks.length > 0
            ? { blocks: sent.blocks }
            : {}),
        },
      );
      if (!answer.saved) {
        // The row already ran or vanished while saving: keep edited text as an ordinary draft.
        keepAsOrdinaryDraftAfterSend();
        return false;
      }
      editingQueued.set(undefined);
      restoreStashedDoc(session.stashedDoc);
      options.editor().focus();
      return true;
    } catch (error) {
      heldQueue.setNotice(
        uiText("queueEditSaveFailed", { reason: problemText(error) }),
      );
      return false;
    } finally {
      savingQueuedEdit.set(false);
    }
  }

  // If the queued row leaves the queue while being edited (e.g. lease expired away and it ran),
  // seamlessly preserve the user's edited wording as an ordinary composer draft.
  effect(() => {
    const session = editingQueued();
    const held = options.held();
    if (!session || savingQueuedEdit()) return;
    if (!held.some((item) => item.id === session.messageId)) {
      untracked(() => keepAsOrdinaryDraftAfterSend());
    }
  });

  // Renew the editing lease only while this conversation is visible and the window is active.
  effect(() => {
    const session = editingQueued();
    const shouldRenew = shouldRenewQueuedEditLease({
      editing: Boolean(session),
      active: options.active ? options.active() : true,
      lifecycleState: lifecycle(),
    });
    if (!session || !shouldRenew || !host.can("conversations.editQueuedLock"))
      return;
    const messageId = session.messageId;
    const renew = () => {
      if (untracked(editingQueued)?.messageId !== messageId) return;
      void host
        .call<ConversationResults["editQueuedLock"]>(
          "conversations",
          "editQueuedLock",
          { conversationId, messageId },
        )
        .then((answer) => {
          if (
            !answer.locked &&
            untracked(editingQueued)?.messageId === messageId &&
            !untracked(savingQueuedEdit)
          ) {
            keepAsOrdinaryDraftAfterSend();
          }
        })
        .catch(() => {});
    };
    const timer = setInterval(renew, QUEUED_EDIT_RENEW_INTERVAL_MS);
    return () => clearInterval(timer);
  });

  const flush = () =>
    void drainOutbox(store, host, origin, conversationId, (answer) =>
      options.onSent?.()?.(answer.message.conversationId),
    );

  const queuing = computed(() =>
    deliveries({
      outgoing: outgoing(),
      landed: store.landed(),
      shown: new Set(options.held().map((message) => message.id)),
    }).filter((entry) => entry.waitsFor.length),
  );

  function removeOutgoing(id: string) {
    return outgoing().filter((item) => item.id !== id);
  }

  function prepend(value: string) {
    const editor = options.editor();
    const nodes = blocksOf(
      chatText.read({ text: value, mentions: options.mentionRefs() }),
    );
    options.runProgrammaticEdit(() => {
      if (isBlankDoc(editor.doc())) editor.insert(nodes);
      else editor.insert([...nodes, { type: DOC_NODES.paragraph }], 0);
    });
    editor.focus();
  }

  /** A failed or recalled send back in the box to edit, above what is there. */
  function restore(message: Outgoing) {
    const editor = options.editor();
    store.remember(message.attachments);
    const nodes = blocksOf(
      chatText.read({
        text: message.text,
        blocks: message.blocks,
        mentions: options.mentionRefs(),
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
    store.edit({ outgoing: removeOutgoing(message.id) });
    if (isBlankDoc(editor.doc()))
      options.setDocProgrammatically({ type: DOC_NODES.doc, content: nodes });
    else options.runProgrammaticEdit(() => editor.insert(nodes, 0));
    editor.focus();
  }

  function cancelRewind() {
    store.rewinding.set(undefined);
    options.clearEditorProgrammatically();
    options.flushDraft(true);
    flush();
  }

  async function runSlashReset() {
    const editor = options.editor();
    const onResetContext = options.onResetContext?.();
    if (onResetContext) {
      const ok = await onResetContext();
      if (ok) {
        options.clearEditorProgrammatically();
        editor.focus();
      }
      return;
    }
    if (options.writing()) {
      showToast({
        title: uiText("resetContextBusyToast"),
        tone: "warning",
      });
      return;
    }
    try {
      await host.call("conversations", "resetContext", { conversationId });
      options.clearEditorProgrammatically();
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
    if (untracked(editingQueued)) {
      void saveQueuedEdit();
      return;
    }
    if (!options.sendable()) return;
    const editor = options.editor();
    options.flushDraft();
    const rewindId = store.rewinding();
    const onRewind = options.onRewind?.();
    if (rewindId && onRewind) {
      const sent = options.out.read();
      store.rewinding.set(undefined);
      store.forget(
        host,
        conversationId,
        sent.attachments.map((file) => file.id),
      );
      options.clearEditorProgrammatically();
      options.flushDraft(true);
      flush();
      onRewind(rewindId, sent.text);
      editor.focus();
      return;
    }
    const targetAtSend = options.target();
    const sent = options.out.read();
    const slash =
      sent.attachments.length === 0 ? sent.text.trim().toLowerCase() : "";
    const isTaskChat = options.agentPicker() === "task";
    const matchedPluginSlash =
      sent.attachments.length === 0
        ? matchPluginSlash(host, sent.text, { isTaskChat })
        : undefined;
    if (matchedPluginSlash) {
      options.clearEditorProgrammatically();
      options.flushDraft(true);
      flush();
      editor.focus();
      const projectId = options.projectId();
      void invokePluginSlash(host, matchedPluginSlash.command, {
        conversationId,
        ...(projectId ? { projectId } : {}),
      });
      return;
    }
    if (slash && options.controlGoal(slash)) return;
    if (slash === "/clear" || slash === "/new") {
      if (isPendingMainChat(conversationId)) {
        options.clearEditorProgrammatically();
        options.flushDraft(true);
        editor.focus();
        showToast({ title: uiText("nothingToClearYet") });
        return;
      }
      if (
        options.onResetContext?.() ||
        (options.group() &&
          (host.ops().length === 0 || host.can("conversations.resetContext")))
      ) {
        void runSlashReset();
        return;
      }
    }
    store.forget(
      host,
      conversationId,
      sent.attachments.map((file) => file.id),
    );
    const mentions = options.group() ? targetAtSend.mentions : undefined;
    const artifactRefs = extractArtifactCitations(
      sent.text,
      options.artifactsList.items(),
    );
    const picker = options.agentPicker();
    const leader = options.leader();
    store.edit({
      sticky: options.group() ? targetAtSend.sticky : undefined,
      outgoing: [
        ...outgoing(),
        placeOutgoing(
          {
            id: crypto.randomUUID(),
            text: sent.text,
            ...((picker === "project" || picker === "task") && leader
              ? { expectedAgentId: leader }
              : {}),
            blocks: sent.blocks,
            mentions,
            attachments: sent.attachments,
            ...(artifactRefs.length > 0 ? { artifactRefs } : {}),
            at: Date.now(),
            mode: options.sendMode(),
          },
          {
            kind: options.kind(),
            members: options.members(),
            addressable: options.group() ? options.addressableIds() : undefined,
            steward: leader,
          },
        ),
      ],
    });
    options.clearEditorProgrammatically();
    options.flushDraft(true);
    flush();
    editor.focus();
  }

  /**
   * A tail message whose reply was stopped before producing any output: retract it back into an
   * empty composer, or leave it in the timeline without overwriting an existing draft.
   */
  async function handleRetracted(message: Outgoing) {
    const editor = options.editor();
    const boxEmpty =
      isBlankDoc(editor.doc()) &&
      options.out.state().files === 0 &&
      !store.rewinding();
    const canRetract =
      host.ops().length === 0 || host.can("conversations.retract");
    if (!boxEmpty) {
      if (canRetract && host.status() === "open") {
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
    if (canRetract && host.status() === "open") {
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

  const heldQueue = createHeldQueueController({
    host,
    conversationId: () => conversationId,
    held: options.held,
    queuing,
    editingId: () => editingQueued()?.messageId,
    onStartEdit: startEditQueued,
    onPullBack: prepend,
    onRestoreFailed: restore,
    onSettled: () => options.editor().focus(),
  });

  return {
    outgoing,
    queuing,
    heldQueue,
    editingQueued,
    savingQueuedEdit,
    cancelQueuedEdit,
    saveQueuedEdit,
    flush,
    prepend,
    restore,
    cancelRewind,
    send,
    handleRetracted,
    retry: (id: string) =>
      retryOutgoing(store, host, origin, conversationId, id),
    discard: (id: string) => discardOutgoing(store, host, conversationId, id),
  };
}

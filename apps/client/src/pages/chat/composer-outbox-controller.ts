import type { EditorHandle } from "../../components/editor/plugin";
import type {
  ConversationResults,
  MemberView,
  MessageView,
} from "@yuki/client-contracts";
import {
  type DocNode,
  DOC_NODES,
  isBlankDoc,
} from "@yuki/client-contracts/composer-doc";

import type { PasteRange } from "@yuki/client-contracts/composer-draft";
import { computed, effect, lifecycle, signal, untracked, cleanup } from "nsh";

import { chatText, type serialize } from "../../components/editor";
import { showToast } from "../../components/toast";
import { uiText } from "../../i18n";
import { invokePluginSlash, matchPluginSlash } from "../../plugins";
import type { useArtifactsList } from "../../services/artifacts";
import { isPendingMainChat } from "../../services/conversation-kind";
import type { useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";
import { problemText } from "../../services/problem-text";
import { extractArtifactCitations } from "./artifact-annotation";
import {
  discardOutgoing,
  drainOutbox,
  type openComposerDraft,
  retryOutgoing,
} from "./composer-draft";
import type { AgentPicker } from "./members";
import {
  deliveries,
  type Delivery,
  type Outgoing,
  placeOutgoing,
  removeOutgoing,
} from "./outbox";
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

export type HeldBusyKind = "pull" | "drop" | "edit";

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
    if (!notice()) {
      return;
    }
    const timer = setTimeout(() => {
      notice.set("");
    }, 6000);
    cleanup((): void => {
      clearTimeout(timer);
    });
  });

  const supportsInPlaceEdit = (): boolean =>
    Boolean(options.onStartEdit) && supportsInPlaceQueuedEdit(options.host);

  async function take(
    message: MessageView,
    kind: "pull" | "drop",
  ): Promise<boolean> {
    if (busyMap().has(message.id)) {
      return false;
    }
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
      if (kind === "pull") {
        options.onPullBack(message.text);
      } else {
        options.onSettled();
      }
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
        if (!current.has(message.id)) {
          return current;
        }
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
    if (busyMap().has(message.id)) {
      return false;
    }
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
        if (!current.has(message.id)) {
          return current;
        }
        const next = new Map(current);
        next.delete(message.id);
        return next;
      });
    }
  }

  const latestFailedQueued = (): Delivery | undefined => {
    const entries = options.queuing?.() ?? [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      if (entry.failure !== undefined && entry.failure !== "") {
        return entry;
      }
    }
    return undefined;
  };

  const canPullLatest = (): boolean => {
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
    setNotice: (text) => {
      notice.set(text);
    },
    editingId: () => options.editingId?.(),
    supportsInPlaceEdit,
    take,
    startEdit,
    focusEditor: () => {
      options.onSettled();
    },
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
  recipientKind: () => AgentPicker["kind"] | undefined;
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
  editor: () => Pick<EditorHandle, "doc" | "insert" | "focus">;
  out: Pick<ReturnType<typeof serialize>, "state" | "read">;
  flushDraft: (immediate?: boolean) => void;
  runProgrammaticEdit: (fn: () => void) => void;
  clearEditorProgrammatically: () => void;
  setDocProgrammatically: (doc: DocNode) => void;
  artifactsList: Pick<ArtifactsList, "items">;
  controlGoal: (command: string) => boolean;
  onResetContext?: () => (() => Promise<boolean>) | undefined;
}) {
  const { host, store, origin, conversationId } = options;
  const outgoing = (): Outgoing[] => store.outgoing();
  const editingQueued = signal<QueuedEditSession | undefined>();
  const savingQueuedEdit = signal(false);
  let disposed = false;
  let editLockSeq = 0;

  function unlockQueuedLease(messageId: string): void {
    if (
      hostIdentity(untracked(host.address)) === origin &&
      untracked(host.status) === "open" &&
      untracked(() => host.can("conversations.editQueuedUnlock"))
    ) {
      const release = async (): Promise<void> => {
        try {
          await host.call("conversations", "editQueuedUnlock", {
            conversationId,
            messageId,
          });
        } catch {
          // Best-effort lease release; server lease expires automatically if offline.
        }
      };
      void release();
    }
  }

  cleanup(() => {
    disposed = true;
    editLockSeq += 1;
    const session = untracked(editingQueued);
    if (session) {
      editingQueued.set(undefined);
      restoreStashedDoc(session.stashedDoc);
      unlockQueuedLease(session.messageId);
    }
  });

  function cloneDoc(doc: DocNode | null | undefined): DocNode | null {
    if (!doc || isBlankDoc(doc)) {
      return null;
    }
    return JSON.parse(JSON.stringify(doc)) as DocNode;
  }

  function restoreStashedDoc(stashed: DocNode | null): void {
    if (stashed && !isBlankDoc(stashed)) {
      options.setDocProgrammatically(stashed);
    } else {
      options.clearEditorProgrammatically();
    }
    options.flushDraft(true);
  }

  function keepAsOrdinaryDraftAfterSend(): void {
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
    const req = ++editLockSeq;
    try {
      const answer = await host.call<ConversationResults["editQueuedLock"]>(
        "conversations",
        "editQueuedLock",
        { conversationId, messageId: message.id },
      );
      if (
        disposed ||
        req !== editLockSeq ||
        hostIdentity(untracked(host.address)) !== origin
      ) {
        if (answer.locked) {
          unlockQueuedLease(message.id);
        }
        return false;
      }
      if (!answer.locked) {
        heldQueue.setNotice(uiText("queueEditCannotLock"));
        options.editor().focus();
        return false;
      }
      // Re-read the active session after awaiting the RPC so concurrent switches or cancels
      // never lose the original user draft or leak the previous message's lock.
      const activeSession = untracked(editingQueued);
      const stashedDoc = activeSession
        ? activeSession.stashedDoc
        : cloneDoc(options.editor().doc());
      if (activeSession && activeSession.messageId !== message.id) {
        unlockQueuedLease(activeSession.messageId);
      }
      const blocks = Array.isArray(message.data.blocks)
        ? (message.data.blocks as PasteRange[])
        : undefined;
      editingQueued.set({
        messageId: message.id,
        originalText: message.text,
        originalBlocks: blocks,
        stashedDoc,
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
      if (disposed || req !== editLockSeq) {
        return false;
      }
      heldQueue.setNotice(
        uiText("queuePullFailed", { reason: problemText(error) }),
      );
      options.editor().focus();
      return false;
    }
  }

  function cancelQueuedEdit(opts?: { unlock?: boolean }): void {
    editLockSeq += 1;
    savingQueuedEdit.set(false);
    const session = untracked(editingQueued);
    if (!session) {
      return;
    }
    editingQueued.set(undefined);
    restoreStashedDoc(session.stashedDoc);
    if (opts?.unlock !== false) {
      unlockQueuedLease(session.messageId);
    }
    if (!disposed) {
      options.editor().focus();
    }
  }

  async function saveQueuedEdit(): Promise<boolean> {
    const session = untracked(editingQueued);
    if (!session || savingQueuedEdit()) {
      return false;
    }
    const sent = options.out.read();
    const row = options.held().find((m) => m.id === session.messageId);
    const hasAttachments =
      Array.isArray(row?.data.attachments) && row.data.attachments.length > 0;
    const decision = resolveQueuedEditSaveDecision(session, {
      text: sent.text,
      blocks: sent.blocks,
      hasAttachments,
    });
    if (decision === "empty") {
      return false;
    }
    if (decision === "unchanged") {
      cancelQueuedEdit({ unlock: true });
      return true;
    }
    const saveSeq = editLockSeq;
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
      if (
        disposed ||
        saveSeq !== editLockSeq ||
        untracked(editingQueued) !== session ||
        hostIdentity(untracked(host.address)) !== origin
      ) {
        return answer.saved;
      }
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
      if (
        !disposed &&
        saveSeq === editLockSeq &&
        untracked(editingQueued) === session &&
        hostIdentity(untracked(host.address)) === origin
      ) {
        heldQueue.setNotice(
          uiText("queueEditSaveFailed", { reason: problemText(error) }),
        );
      }
      return false;
    } finally {
      if (saveSeq === editLockSeq) {
        savingQueuedEdit.set(false);
      }
    }
  }

  // If the queued row leaves the queue while being edited (e.g. lease expired away and it ran),
  // seamlessly preserve the user's edited wording as an ordinary composer draft.
  effect(() => {
    const session = editingQueued();
    const held = options.held();
    if (!session || savingQueuedEdit()) {
      return;
    }
    if (!held.some((item) => item.id === session.messageId)) {
      untracked(() => {
        keepAsOrdinaryDraftAfterSend();
      });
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
    if (!session || !shouldRenew || !host.can("conversations.editQueuedLock")) {
      return;
    }
    const messageId = session.messageId;
    const renew = (): void => {
      if (untracked(editingQueued)?.messageId !== messageId) {
        return;
      }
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
    cleanup((): void => {
      clearInterval(timer);
    });
  });

  const flush = (): void =>
    void drainOutbox(store, host, origin, conversationId);

  const queuing = computed(() =>
    deliveries({
      outgoing: outgoing(),
      landed: store.landed(),
      shown: new Set(options.held().map((message) => message.id)),
    }).filter((entry) => entry.waitsFor.length),
  );

  function prepend(value: string): void {
    const editor = options.editor();
    const nodes = blocksOf(
      chatText.read({ text: value, mentions: options.mentionRefs() }),
    );
    options.runProgrammaticEdit(() => {
      if (isBlankDoc(editor.doc())) {
        editor.insert(nodes);
      } else {
        editor.insert([...nodes, { type: DOC_NODES.paragraph }], 0);
      }
    });
    editor.focus();
  }

  /** A failed or recalled send back in the box to edit, above what is there. */
  function restore(message: Outgoing): void {
    const editor = options.editor();
    store.remember(message.attachments);
    const nodes = blocksOf(
      chatText.read({
        text: message.text,
        blocks: message.blocks,
        mentions: options.mentionRefs(),
      }),
    );
    if (message.attachments.length > 0) {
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
    }
    void store.edit({ outgoing: removeOutgoing(outgoing(), message.id) });
    if (isBlankDoc(editor.doc())) {
      options.setDocProgrammatically({ type: DOC_NODES.doc, content: nodes });
    } else {
      options.runProgrammaticEdit(() => {
        editor.insert(nodes, 0);
      });
    }
    editor.focus();
  }

  async function runSlashReset(): Promise<void> {
    const editor = options.editor();
    const onResetContext = options.onResetContext?.();
    if (onResetContext) {
      const ok = await onResetContext();
      if (disposed || hostIdentity(untracked(host.address)) !== origin) {
        return;
      }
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
      if (disposed || hostIdentity(untracked(host.address)) !== origin) {
        return;
      }
      options.clearEditorProgrammatically();
      editor.focus();
      showToast({ title: uiText("contextClearedToast") });
    } catch (problem) {
      if (disposed || hostIdentity(untracked(host.address)) !== origin) {
        return;
      }
      showToast({
        title: uiText("resetContextFailed"),
        body: problemText(problem),
        tone: "red",
      });
    }
  }

  function send(): void {
    if (store.rewinding()) {
      return;
    }
    if (untracked(editingQueued)) {
      void saveQueuedEdit();
      return;
    }
    if (!options.sendable()) {
      return;
    }
    const editor = options.editor();
    options.flushDraft();
    const targetAtSend = options.target();
    const sent = options.out.read();
    const slash =
      sent.attachments.length === 0 ? sent.text.trim().toLowerCase() : "";
    const recipient = options.recipientKind();
    const matchedPluginSlash =
      sent.attachments.length === 0
        ? matchPluginSlash(host, sent.text, {
            isTaskChat: recipient === "task",
          })
        : undefined;
    if (matchedPluginSlash) {
      options.clearEditorProgrammatically();
      options.flushDraft(true);
      flush();
      editor.focus();
      const projectId = options.projectId();
      void invokePluginSlash(host, matchedPluginSlash.command, {
        conversationId,
        ...(projectId !== undefined && projectId !== "" ? { projectId } : {}),
      });
      return;
    }
    if (slash && options.controlGoal(slash)) {
      return;
    }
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
    const leader = options.leader();
    store.edit({
      sticky: options.group() ? targetAtSend.sticky : undefined,
      outgoing: [
        ...outgoing(),
        placeOutgoing(
          {
            id: crypto.randomUUID(),
            text: sent.text,
            ...((recipient === "project" || recipient === "task") &&
            leader !== undefined &&
            leader !== null &&
            leader !== ""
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
  async function handleRetracted(message: Outgoing): Promise<void> {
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
      if (!disposed && hostIdentity(untracked(host.address)) === origin) {
        showToast({ title: uiText("stoppedKeptInTimeline") });
      }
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
        if (!answer.retracted) {
          return;
        }
      } catch {
        return;
      }
    }
    if (disposed || hostIdentity(untracked(host.address)) !== origin) {
      return;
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
    onSettled: () => {
      options.editor().focus();
    },
  });

  store.guardRewind(
    () => heldQueue.isBusy() || Boolean(editingQueued()) || savingQueuedEdit(),
  );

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
    send,
    handleRetracted,
    retry: (id: string): void => {
      retryOutgoing(store, host, origin, conversationId, id);
    },
    discard: (id: string): void => {
      discardOutgoing(store, host, conversationId, id);
    },
  };
}

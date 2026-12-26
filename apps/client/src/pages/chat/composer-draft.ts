import type {
  AttachmentView,
  ConversationResults,
  MemberView,
  MessageView,
  MessageArtifactCitation,
} from "@yuki/client-contracts";
import type { DocNode, UploadState } from "@yuki/client-contracts/composer-doc";
import type { PasteRange } from "@yuki/client-contracts/composer-draft";
import type { StickyTarget } from "@yuki/client-contracts/composer-target";
import type { Uploads } from "../../components/editor";
import type { useHost } from "../../services/host";
import {
  legacyDraftToDoc,
  isBlankDoc,
} from "@yuki/client-contracts/composer-doc";
import { WireError } from "@yuki/client-contracts/wire";
import {
  batch,
  cleanup,
  computed,
  effect,
  lifecycle,
  signal,
  type Signal,
  Storage,
  untracked,
} from "nsh";
import { showToast } from "../../components/toast";
import { uiText } from "../../i18n";
import { openChat } from "../../services/chat-opener";
import { hostIdentity } from "../../services/host-storage-key";
import { busyTitle, leaderRefusal } from "../../services/leader-refusal";
import {
  markConversationDraftAccepted,
  type ConversationDraftRef,
} from "../../services/conversation-drafts";
import { waitsForOf } from "./outbox";
import { forgetPicture } from "../../services/pictures";
import { problemText } from "../../services/problem-text";
import {
  conversationUploads,
  createUploadQueue,
} from "../../services/upload-queue";
import { readStored, storedKeys } from "../../services/stored";

export interface Outgoing {
  /** The `clientId` it is sent with, which the host makes the row's id. */
  id: string;
  text: string;
  expectedAgentId?: string;
  mentions?: string[];
  attachments: AttachmentView[];
  artifactRefs?: MessageArtifactCitation[];
  blocks?: PasteRange[];
  failure?: string;
  /** When it was sent, for its row in the transcript. */
  at?: number;
  /**
   * Where it shows until the host answers: the agents it will wait for (every agent it goes to was
   * answering as it was sent: the queue above the composer), or none (the end of the transcript).
   * Told once, as it is sent, so it does not move while it goes; a message saved from an earlier
   * run of the app has none yet and is told again when its chat opens (`outboxPlaces`).
   */
  waitsFor?: string[];
  /**
   * How it meets a turn in flight. `steer` joins it; `queue` waits for that reply to end.
   * Omitted is steer (ADR-0001).
   */
  mode?: "steer" | "queue";
}

/** A sent message the host took, until its row reaches this window. */
export interface Landed {
  message: Outgoing;
  /** The agents the host held it for (it waits in the queue), or none (it is in the transcript). */
  held: string[];
}
/** What a chat keeps between visits: the editor's document, its finished uploads, the outbox. */
interface Draft {
  /** Local choice for a main chat that does not yet exist. */
  pendingAgentId?: string;
  pendingModel?: { agentId: string; model: string };
  doc: DocNode | null;
  /** Uploaded attachments by block id (the document's attachment blocks name them). */
  uploads: Record<string, AttachmentView>;
  sticky?: StickyTarget;
  outgoing: Outgoing[];
}
const empty = (): Draft => ({ doc: null, uploads: {}, outgoing: [] });

type SavedDraft = Partial<Draft> & Parameters<typeof legacyDraftToDoc>[0];

function validNode(node: DocNode): boolean {
  return (
    typeof node?.type === "string" &&
    (node.text === undefined || typeof node.text === "string") &&
    (node.content === undefined ||
      (Array.isArray(node.content) && node.content.every(validNode)))
  );
}

function validAttachment(file: AttachmentView) {
  return typeof file?.id === "string";
}

/** Missing optional fields are compatible with older versions. Invalid storage is not an empty draft. */
function parseDraft(raw: string): SavedDraft {
  const saved = JSON.parse(raw) as SavedDraft;
  if (!saved || typeof saved !== "object" || Array.isArray(saved))
    throw new Error("Unreadable composer draft");
  const { doc, uploads, outgoing, text, prefix, attachments } = saved;
  if (
    (doc != null && (doc.type !== "doc" || !validNode(doc))) ||
    (uploads !== undefined &&
      (!uploads ||
        typeof uploads !== "object" ||
        Array.isArray(uploads) ||
        !Object.values(uploads).every(validAttachment))) ||
    (outgoing !== undefined &&
      (!Array.isArray(outgoing) ||
        outgoing.some(
          (item) =>
            typeof item?.id !== "string" ||
            typeof item.text !== "string" ||
            !Array.isArray(item.attachments) ||
            !item.attachments.every(validAttachment),
        ))) ||
    (text !== undefined && typeof text !== "string") ||
    (prefix !== undefined && !Array.isArray(prefix)) ||
    (attachments !== undefined &&
      (!Array.isArray(attachments) || !attachments.every(validAttachment)))
  )
    throw new Error("Unreadable composer draft");
  return saved;
}

type Host = ReturnType<typeof useHost>;

/** How long doc-only typing edits wait before persisting to `Storage`. */
const DRAFT_DEBOUNCE_MS = 300;

/** A text-only history edit never shares the normal editor, undo history or upload queue. */
export interface RewindDraft {
  message: MessageView;
  doc?: DocNode;
  sending: Signal<boolean>;
}

/** What one draft needs of another to take over what it kept. */
interface DraftSource {
  loaded: Promise<void>;
  ready: () => boolean;
  value: () => Draft;
  edit: (patch: Partial<Draft>) => Promise<void>;
  release: () => void;
}

const opened = new Map<string, ReturnType<typeof createDraft>>();
// Switching pages can release the composer before its last write settles.
export async function composerReadyToRestart(): Promise<boolean> {
  const writes = new Set([...opened.values()].map((draft) => draft.flushed()));
  await Promise.all(writes);
  return [...opened.values()].every(
    (draft) => writes.has(draft.flushed()) && draft.safeToRestart(),
  );
}

// The outbox scan already reads this host's drafts. Let a selected chat
// mount its editor in the same render, without a second trip to storage.
// An absent key is empty. A listed but unread key still needs the normal load.
let index:
  | { prefix: string; entries: Map<string, Draft | undefined> }
  | undefined;

function cachedDraft(key: string) {
  if (!index || !key.startsWith(index.prefix)) return undefined;
  return index.entries.has(key) ? index.entries.get(key) : empty();
}

/** Any unsaved in-memory conversation draft: keeps composer text off persistent storage until accepted. */
export interface EphemeralDraftRef {
  accepted: boolean;
}

function createDraft(
  key: string,
  legacyKey: string,
  initial?: Draft,
  workspace?: EphemeralDraftRef | ConversationDraftRef,
) {
  const pendingAgentId = signal<string | undefined>(undefined);
  const pendingModel = signal<{ agentId: string; model: string } | undefined>(
    undefined,
  );
  const doc = signal<DocNode | null>(null);
  const uploadsMap = signal<Record<string, AttachmentView>>({});
  const sticky = signal<StickyTarget | undefined>(undefined);
  const outgoing = signal<Outgoing[]>([]);
  const value = computed<Draft>(() => ({
    pendingAgentId: pendingAgentId(),
    pendingModel: pendingModel(),
    doc: doc(),
    uploads: uploadsMap(),
    sticky: sticky(),
    outgoing: outgoing(),
  }));
  const snapshotDraft = (): Draft =>
    untracked(() => ({
      pendingAgentId: pendingAgentId(),
      pendingModel: pendingModel(),
      doc: doc(),
      uploads: uploadsMap(),
      sticky: sticky(),
      outgoing: outgoing(),
    }));
  const ready = signal(false);
  /** Messages the host took whose row has not come yet: they stay where they were shown. */
  const landed = signal<Record<string, Landed>>({});
  /** A failed message the reader chose to edit: the composer takes it back into the box. */
  const editing = signal<Outgoing | undefined>(undefined);
  /**
   * A tail user message whose reply was stopped before producing any output: restored into the
   * composer when the box is empty, or left in the timeline when the user already has a draft.
   */
  const retracting = signal<Outgoing | undefined>(undefined);
  /**
   * A user message of the conversation being edited to rewind from: the next send calls
   * `conversations.rewind` with this id instead of appending a new row.
   */
  const rewinding = signal<RewindDraft | undefined>(undefined);
  // A queue lock, recall or in-place edit needs the mounted editor and its stashed draft.
  const queueOwnsEditor = signal<(() => boolean) | undefined>(undefined);
  const canRewind = () => ready() && !rewinding() && !queueOwnsEditor()?.();
  /**
   * The page asked for the box to be emptied: counted, so each ask is one (a `/clear` agreed to
   * after the host asked what it would reach).
   */
  const clearing = signal(0);
  const clear = () => clearing.update((asks) => asks + 1);
  const busy = signal(false);
  /** Upload states of this session's blocks: uploading, failed, done (the done ones persist). */
  const queue = createUploadQueue({
    onDone: (id, attachment) =>
      void edit({
        uploads: { ...untracked(uploadsMap), [id]: attachment },
      }),
    onIdle: () => release(),
  });
  const { states, uploading } = queue;
  let users = 0;
  let writes = Promise.resolve();
  let writeVersion = 0;
  let dirty = false;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  const failedWrite = signal(false);
  const readFailed = signal(false);
  let migrating = false;
  let hydrated = initial !== undefined;
  const unused = () =>
    !users &&
    !dirty &&
    debounceTimer === undefined &&
    !failedWrite() &&
    !rewinding() &&
    !busy() &&
    !uploading() &&
    // A failed upload keeps its bytes here for a retry, in this chat, while the app runs.
    (!queue.failed() || (workspace !== undefined && !workspace.accepted)) &&
    (ready() || readFailed()) &&
    !untracked(outgoing).some((item) => !item.failure);
  function release() {
    if (!unused()) return;
    const pending = writes;
    void pending.then(() => {
      if (unused() && writes === pending && opened.get(key) === entry)
        opened.delete(key);
    });
  }
  function adopt(saved: Draft) {
    batch(() => {
      pendingAgentId.set(saved.pendingAgentId);
      pendingModel.set(saved.pendingModel);
      doc.set(saved.doc);
      uploadsMap.set(saved.uploads);
      sticky.set(saved.sticky);
      outgoing.set(saved.outgoing);
      states.set(
        Object.fromEntries(
          Object.entries(saved.uploads).map(([id, attachment]) => [
            id,
            { state: "done", attachment } satisfies UploadState,
          ]),
        ),
      );
    });
  }
  /**
   * What another draft hands this one while it loads (the words kept for a project's main chat
   * before the host made it): the draft is not ready until they are in, as a composer opens on
   * its document once, as it mounts.
   */
  let handed: Promise<void> | undefined;
  if (initial) {
    adopt({ ...initial, outgoing: initial.outgoing.map(unplaced) });
    ready.set(true);
  }
  async function hydrate() {
    if (initial) return;
    const loading = index;
    const raw = await readStored(key);
    if (raw !== null) {
      const saved = parseDraft(raw);
      adopt({
        ...empty(),
        ...saved,
        outgoing: (saved.outgoing ?? []).map(unplaced),
      });
      if (loading && loading === index && key.startsWith(loading.prefix))
        loading.entries.set(key, snapshotDraft());
      return;
    }
    const old = await readStored(legacyKey);
    if (old === null) return;
    const saved = parseDraft(old);
    const { doc: legacyDoc, uploads: legacyUploads } = legacyDraftToDoc(saved);
    adopt({
      doc: legacyDoc,
      uploads: Object.fromEntries(
        Object.entries(legacyUploads).flatMap(([id, state]) =>
          state.state === "done" ? [[id, state.attachment]] : [],
        ),
      ),
      sticky: saved.sticky,
      outgoing: (saved.outgoing ?? []).map(unplaced),
    });
    migrating = true;
    dirty = true;
    await flush();
  }

  function load() {
    readFailed.set(false);
    return hydrate().then(
      () => {
        hydrated = true;
      },
      () => readFailed.set(true),
    );
  }
  let reading = load();
  async function finishLoading() {
    await reading;
    await handed;
    if (!readFailed()) ready.set(true);
    release();
  }
  let loaded = finishLoading();

  function flush(): Promise<void> {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    if (!dirty) return writes;
    dirty = false;
    // Unsent workspace drafts, including failed attempts, live only in this tab.
    if (workspace && !workspace.accepted) return writes;
    const next = snapshotDraft();
    const version = writeVersion;
    // Coalesce queued keystrokes while preserving the order of writes on native storage.
    writes = writes
      .then(async () => {
        if (writeVersion !== version) return;
        const blank = !next.doc || isBlankDoc(next.doc);
        if (
          migrating ||
          !blank ||
          Object.keys(next.uploads).length ||
          next.sticky ||
          next.pendingAgentId ||
          next.pendingModel ||
          next.outgoing.length
        ) {
          await Storage.setItem(key, JSON.stringify(next));
          // Only this completed write can retire the old key. Retry both operations on failure.
          if (migrating) {
            await Storage.removeItem(legacyKey);
            migrating = false;
          }
          if (index && key.startsWith(index.prefix))
            index.entries.set(key, next);
        } else {
          await Storage.removeItem(key);
          if (index && key.startsWith(index.prefix)) index.entries.delete(key);
        }
        failedWrite.set(false);
      })
      .catch(() => {
        failedWrite.set(true);
      })
      .finally(() => release());
    return writes;
  }
  function edit(patch: Partial<Draft>) {
    if (!hydrated) return writes;
    batch(() => {
      if ("pendingAgentId" in patch) pendingAgentId.set(patch.pendingAgentId);
      if ("pendingModel" in patch) pendingModel.set(patch.pendingModel);
      if ("doc" in patch) doc.set(patch.doc ?? null);
      if ("uploads" in patch) uploadsMap.set(patch.uploads ?? {});
      if ("sticky" in patch) sticky.set(patch.sticky);
      if ("outgoing" in patch) outgoing.set(patch.outgoing ?? []);
    });
    // Unsent workspace drafts, including failed attempts, live only in this tab.
    if (workspace && !workspace.accepted) return writes;
    writeVersion++;
    dirty = true;
    const docOnly =
      "doc" in patch &&
      !("outgoing" in patch) &&
      !("uploads" in patch) &&
      !("sticky" in patch) &&
      !("pendingAgentId" in patch) &&
      !("pendingModel" in patch);
    if (docOnly) {
      if (debounceTimer !== undefined) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = undefined;
        void flush();
      }, DRAFT_DEBOUNCE_MS);
      return writes;
    }
    return flush();
  }
  /** The attachment plugin's view of this draft's uploads, for one host and chat. */
  function uploads(host: Host, conversationId: string): Uploads {
    return queue.uploads(host, conversationUploads(host, conversationId));
  }
  const entry = {
    workspace,
    value,
    doc,
    outgoing,
    sticky,
    pendingAgentId,
    pendingModel,
    uploaded: uploadsMap,
    landed,
    editing,
    retracting,
    rewinding,
    clearing,
    clear,
    get loaded() {
      return loaded;
    },
    ready,
    readFailed,
    failedWrite,
    retrySave() {
      if (failedWrite()) dirty = true;
      return flush();
    },
    retryLoad() {
      if (readFailed()) {
        reading = load();
        loaded = finishLoading();
      }
      return loaded;
    },
    canRewind,
    guardRewind(ownsEditor: () => boolean) {
      queueOwnsEditor.set(ownsEditor);
      cleanup(() => {
        if (untracked(queueOwnsEditor) === ownsEditor)
          queueOwnsEditor.set(undefined);
      });
    },
    beginRewind(message: MessageView) {
      if (canRewind()) rewinding.set({ message, sending: signal(false) });
    },
    busy,
    uploading,
    states,
    uploads,
    release,
    flush,
    flushed: () => flush(),
    safeToRestart: () => {
      const currentDoc = untracked(doc);
      const currentOutgoing = untracked(outgoing);
      if (
        workspace &&
        !workspace.accepted &&
        ((currentDoc && !isBlankDoc(currentDoc)) || currentOutgoing.length)
      )
        return false;
      return (
        !failedWrite() &&
        !dirty &&
        debounceTimer === undefined &&
        ready() &&
        !busy() &&
        !uploading() &&
        !queue.failed() &&
        !editing() &&
        !retracting() &&
        !queueOwnsEditor()?.() &&
        !rewinding()
      );
    },
    forwardFailures: undefined as (() => Promise<void>) | undefined,
    retain() {
      users++;
      cleanup(() => {
        users--;
        void flush();
        release();
      });
    },
    edit,
    /** The rows of these landed messages have come: they show as the host's from now on. */
    settle(ids: readonly string[]) {
      const all = landed();
      if (!ids.some((id) => id in all)) return;
      const next = { ...all };
      for (const id of ids) delete next[id];
      landed.set(next);
    },
    /** Attachments of a message brought back to edit: uploaded already. */
    remember: queue.remember,
    /** Takes back uploads the sent message did not carry (blocks taken out before sending). */
    forget(host: Host, conversationId: string, kept: readonly string[]) {
      const left = Object.keys(untracked(uploadsMap)).filter(
        (id) => !kept.includes(id),
      );
      queue.clear(host, conversationUploads(host, conversationId), left);
      edit({ uploads: {} });
    },
    /**
     * Takes what `other` kept for this chat (a project's page before its first message): the
     * words not sent yet, the chips' choice and what failed to go. What is on its way from
     * `other` goes on from there. Asked for before this draft is ready, so the composer opens on
     * what was handed in.
     */
    takeFrom(other: DraftSource) {
      const move = () =>
        Promise.all([reading, other.loaded]).then(async () => {
          if (readFailed() || !other.ready()) return;
          const mine = snapshotDraft();
          const theirs = untracked(other.value);
          const failed = theirs.outgoing.filter((item) => item.failure);
          const words =
            theirs.doc && !isBlankDoc(theirs.doc) ? theirs.doc : null;
          // Nothing was kept there: no write is made for either.
          if (
            !words &&
            !failed.length &&
            theirs.sticky === undefined &&
            !theirs.pendingAgentId &&
            !theirs.pendingModel
          )
            return;
          await edit({
            doc:
              !mine.doc || isBlankDoc(mine.doc)
                ? (words ?? mine.doc)
                : mine.doc,
            outgoing: [...mine.outgoing, ...failed],
            sticky: mine.sticky ?? theirs.sticky,
          });
          if (failedWrite()) return;
          // While the target was saving, another send could have failed on the source.
          const current = untracked(other.value);
          other.edit({
            pendingAgentId: undefined,
            pendingModel: undefined,
            doc: current.doc === theirs.doc ? null : current.doc,
            outgoing: current.outgoing.filter((item) => !failed.includes(item)),
            sticky:
              current.sticky === theirs.sticky ? undefined : current.sticky,
          });
          other.release();
        });
      handed = (handed ?? Promise.resolve()).then(move);
      return handed;
    },
  };
  return entry;
}

/** How long a sent message waits for its row before it stops being shown. */
const LANDED_FOR_MS = 15_000;

/** Messages sent in this run of the app: they keep the place they were given as they went. */
const sentThisRun = new Set<string>();
/** New and restored messages use the same queue placement. */
export function placeOutgoing(
  message: Outgoing,
  chat: {
    kind: string;
    members: readonly MemberView[];
    /** Everyone the message may name, where that is more than who took part. */
    addressable?: readonly string[] | undefined;
    steward: string | null | undefined;
  },
): Outgoing {
  sentThisRun.add(message.id);
  return {
    ...message,
    at: message.at ?? Date.now(),
    waitsFor: waitsForOf({
      ...chat,
      mentions: message.mentions,
      mode: message.mode ?? "steer",
    }),
  };
}
/**
 * A message read back from storage. One from an earlier run of the app is placed again (`waitsFor`)
 * by who is busy now; one from this run, read again because its chat was opened again, stays put.
 */
function unplaced(message: Outgoing): Outgoing {
  if (sentThisRun.has(message.id)) return message;
  const { waitsFor: _waitsFor, ...rest } = message;
  return rest;
}

const storagePrefix = "yuki.composer.v2.";
const legacyPrefix = "yuki.composer.v1.";
function getDraft(
  name: string,
  opening = false,
  workspace?: EphemeralDraftRef | ConversationDraftRef,
) {
  const key = storagePrefix + name;
  let draft = opened.get(key);
  if (!draft) {
    // A handoff must still wait for takeFrom before mounting its document.
    draft = createDraft(
      key,
      legacyPrefix + name,
      workspace && !workspace.accepted
        ? empty()
        : opening
          ? cachedDraft(key)
          : undefined,
      workspace,
    );
    opened.set(key, draft);
  }
  return draft;
}

export function openComposerDraft(
  origin: string,
  conversationId: string,
  workspace?: EphemeralDraftRef | ConversationDraftRef,
) {
  const draft = getDraft(
    JSON.stringify([origin, conversationId]),
    true,
    workspace,
  );
  draft.retain();
  return draft;
}

/**
 * The chat is made that a name stood in for (a project's main chat, kept as `project:<id>` by
 * the page shown before its first message): what was kept under that name is the chat's own
 * composer's from now on, and nothing is left where no page reads it again.
 */
export function handDraft(origin: string, from: string, to: string) {
  const source = getDraft(JSON.stringify([origin, from]));
  const destination = JSON.stringify([origin, to]);
  // The old outbox owns in-flight sends until the host answers. A later failure
  // belongs in the new chat even if it has since closed and released its draft.
  source.forwardFailures = async () => {
    const target = getDraft(destination);
    await target.loaded;
    await target.takeFrom(source);
    target.release();
  };
  return getDraft(destination).takeFrom(source);
}

export async function drainOutbox(
  store: ReturnType<typeof openComposerDraft>,
  host: Host,
  origin: string,
  conversationId: string,
  /** Told each message the host took: where the main chat it made now is. */
  onSent?: (answer: ConversationResults["send"], message: Outgoing) => void,
) {
  const { busy, edit, ready, outgoing } = store;
  if (
    !ready() ||
    busy() ||
    hostIdentity(host.address()) !== origin ||
    host.status() !== "open" ||
    !outgoing().some((item) => !item.failure)
  )
    return;
  async function deliver(message: Outgoing) {
    for (let attempt = 1; ; attempt++) {
      if (hostIdentity(host.address()) !== origin) return;
      try {
        const sendArgs = {
          conversationId,
          ...(message.expectedAgentId
            ? { expectedAgentId: message.expectedAgentId }
            : {}),
          clientId: message.id,
          text: message.text,
          // ADR-0001: steer unless this message was sent as queue.
          mode: message.mode === "queue" ? "queue" : "steer",
          mentions: message.mentions,
          blocks: message.blocks,
          attachments: message.attachments.map((file) => file.id),
          ...(message.artifactRefs?.length
            ? { artifactRefs: message.artifactRefs }
            : {}),
        };
        const sent = await host.call<ConversationResults["send"]>(
          "conversations",
          "send",
          sendArgs,
        );
        if (store.workspace) store.workspace.accepted = true;
        markConversationDraftAccepted(origin, conversationId);
        // Shown where the host put it until its row comes (it may have come already).
        store.landed.update((all) => ({
          ...all,
          [message.id]: {
            message,
            held:
              sent.message.data.held === true &&
              Array.isArray(sent.message.data.woke)
                ? (sent.message.data.woke as string[])
                : [],
          },
        }));
        edit({ outgoing: outgoing().filter((item) => item.id !== message.id) });
        // A row that never comes to this window (taken back from another one) goes all the same.
        setTimeout(() => store.settle([message.id]), LANDED_FOR_MS);
        onSent?.(sent, message);
        return;
      } catch (cause) {
        if (
          cause instanceof WireError &&
          cause.code !== "server" &&
          attempt < 3
        ) {
          await new Promise((resolve) =>
            setTimeout(resolve, 1000 * 2 ** (attempt - 1)),
          );
          continue;
        }
        const failure =
          message.expectedAgentId &&
          leaderRefusal(cause)?.code === "leader_changed"
            ? uiText("projectRecipientChanged")
            : problemText(cause);
        edit({
          outgoing: outgoing().map((item) =>
            item.id === message.id ? { ...item, failure } : item,
          ),
        });
        await store.forwardFailures?.();
        sayBusyElsewhere(cause, host);
        return;
      }
    }
  }
  busy.set(true);
  try {
    while (
      hostIdentity(host.address()) === origin &&
      host.status() === "open"
    ) {
      const next = outgoing().find((item) => !item.failure);
      if (!next) break;
      await store.flushed();
      await deliver(next);
    }
  } finally {
    busy.set(false);
    store.release();
  }
}

/**
 * The host refused the message because an agent it names is at work in another topic of the
 * project (`agent_busy`): the row keeps the message, its draft and its files, and a toast says
 * where the agent is, with the way to that topic.
 */
function sayBusyElsewhere(cause: unknown, host: Host) {
  const refused = leaderRefusal(cause);
  if (refused?.code !== "agent_busy") return;
  showToast({
    title: busyTitle(cause, host.names),
    body: uiText("agentBusyBody"),
    tone: "warning",
    action: refused.conversationId
      ? {
          label: uiText("openTopic"),
          onPress: () => openChat(refused.conversationId!),
        }
      : undefined,
  });
}

/** Discarding a failed send releases only its own unattached files. Editing
 * or retrying keeps the original references, including across reconnects. */
export function discardOutgoing(
  store: ReturnType<typeof openComposerDraft>,
  host: Host,
  conversationId: string,
  id: string,
) {
  const currentOutgoing = untracked(store.outgoing);
  const currentUploads = untracked(store.uploaded);
  const message = currentOutgoing.find((item) => item.id === id);
  if (!message?.failure) return;
  const remaining = currentOutgoing.filter((item) => item.id !== id);
  store.edit({ outgoing: remaining });
  const origin = hostIdentity(host.address());
  const uploads = conversationUploads(host, conversationId);
  for (const file of message.attachments) {
    if (
      currentUploads[file.id] ||
      remaining.some((entry) =>
        entry.attachments.some((other) => other.id === file.id),
      )
    )
      continue;
    void uploads.unattach(file.id).catch(() => {});
    if (origin) forgetPicture(origin, file.id);
  }
}

/** Sends a failed message again, with the same id: the host keeps one copy whatever happened. */
export function retryOutgoing(
  store: ReturnType<typeof openComposerDraft>,
  host: Host,
  origin: string,
  conversationId: string,
  id: string,
  /** As `drainOutbox`'s: told the chat a first message of a main chat made. */
  onSent?: (answer: ConversationResults["send"], message: Outgoing) => void,
) {
  store.edit({
    outgoing: untracked(store.outgoing).map((item) =>
      item.id === id ? { ...item, failure: undefined } : item,
    ),
  });
  void drainOutbox(store, host, origin, conversationId, onSent);
}

// A queued send belongs to its conversation even when another chat is on screen.
export function resumeComposerOutbox(host: Host) {
  let wasActive = untracked(lifecycle) === "active";
  effect(() => {
    const active = lifecycle() === "active";
    if (!active && wasActive) {
      for (const draft of opened.values()) void draft.flush();
    }
    wasActive = active;
  });
  const connected = computed(() =>
    host.status() === "open" ? hostIdentity(host.address()) : undefined,
  );
  effect(() => {
    const origin = connected();
    if (!origin) return;
    const scope = `${JSON.stringify([origin]).slice(0, -1)},`;
    let current = true;
    // Another window can change storage without going through edit(). Fall
    // back to ordered reads if our snapshot no longer describes this host.
    const invalidate = () => {
      current = false;
      index = undefined;
    };
    const off = Storage.on("change", ({ key }) => {
      if (
        !key ||
        key.startsWith(storagePrefix + scope) ||
        key.startsWith(legacyPrefix + scope)
      )
        invalidate();
    });
    cleanup(() => {
      off();
      invalidate();
    });
    void storedKeys()
      .then(async (keys) => {
        const names = new Set<string>();
        for (const key of [...keys, ...opened.keys()])
          for (const prefix of [storagePrefix, legacyPrefix])
            if (key.startsWith(prefix + scope))
              names.add(key.slice(prefix.length));
        if (current)
          index = {
            prefix: storagePrefix + scope,
            entries: new Map(
              [...names].map((name) => [storagePrefix + name, undefined]),
            ),
          };
        for (const name of names) {
          if (hostIdentity(host.address()) !== origin) continue;
          let id: unknown;
          try {
            [, id] = JSON.parse(name);
          } catch {
            continue;
          }
          if (typeof id !== "string") continue;
          const store = getDraft(name);
          await store.loaded;
          await drainOutbox(store, host, origin, id);
        }
      })
      .catch(() => {});
  });
}

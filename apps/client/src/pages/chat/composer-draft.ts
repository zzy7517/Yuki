import type {
  AttachmentView,
  ConversationResults,
  MemberView,
} from "@eta/client-contracts";
import type { DocNode, UploadState } from "@eta/client-contracts/composer-doc";
import type { PasteRange } from "@eta/client-contracts/composer-draft";
import type { StickyTarget } from "@eta/client-contracts/composer-target";
import type { Uploads } from "../../components/eta-editor";
import type { useHost } from "../../services/host";
import {
  legacyDraftToDoc,
  isBlankDoc,
} from "@eta/client-contracts/composer-doc";
import { WireError } from "@eta/client-contracts/wire";
import { cleanup, computed, effect, signal, Storage } from "nsh";
import { showToast } from "../../components/toast";
import { localizedText, uiText } from "../../i18n";
import { openChat } from "../../services/chat-opener";
import {
  pendingMainChat,
  sendAddressOf,
} from "../../services/conversation-kind";
import { busyTitle, leaderRefusal } from "../../services/leader-refusal";
import { waitsForOf } from "./outbox";
import { forgetPicture } from "../../services/pictures";
import { problemText } from "../../services/problem-text";
import {
  conversationUploads,
  createUploadQueue,
} from "../../services/upload-queue";

export interface Outgoing {
  /** The `clientId` it is sent with, which the host makes the row's id. */
  id: string;
  text: string;
  expectedLeaderId?: string;
  expectedAgentId?: string;
  modelOverride?: string;
  mentions?: string[];
  attachments: AttachmentView[];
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

type Host = ReturnType<typeof useHost>;

/** What one draft needs of another to take over what it kept. */
interface DraftSource {
  loaded: Promise<void>;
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

function createDraft(key: string, legacyKey: string) {
  const value = signal<Draft>(empty());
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
  const rewinding = signal<string | undefined>(undefined);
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
      void edit({ uploads: { ...value().uploads, [id]: attachment } }),
    onIdle: () => release(),
  });
  const { states, uploading } = queue;
  let users = 0;
  let writes = Promise.resolve();
  let failedWrite = false;
  const unused = () =>
    !users &&
    !failedWrite &&
    !busy() &&
    !uploading() &&
    // A failed upload keeps its bytes here for a retry, in this chat, while the app runs.
    !queue.failed() &&
    ready() &&
    !value().outgoing.some((item) => !item.failure);
  function release() {
    if (!unused()) return;
    const pending = writes;
    void pending.then(() => {
      if (unused() && writes === pending && opened.get(key)?.value === value)
        opened.delete(key);
    });
  }
  function adopt(saved: Draft) {
    value.set(saved);
    states.set(
      Object.fromEntries(
        Object.entries(saved.uploads).map(([id, attachment]) => [
          id,
          { state: "done", attachment } satisfies UploadState,
        ]),
      ),
    );
  }
  /**
   * What another draft hands this one while it loads (the words kept for a project's main chat
   * before the host made it): the draft is not ready until they are in, as a composer opens on
   * its document once, as it mounts.
   */
  let handed: Promise<void> | undefined;
  const loaded = Storage.getItem(key)
    .then(async (raw) => {
      if (raw) {
        const saved = JSON.parse(raw) as Partial<Draft>;
        adopt({
          pendingAgentId: saved.pendingAgentId,
          pendingModel: saved.pendingModel,
          doc: saved.doc ?? null,
          uploads: saved.uploads ?? {},
          sticky: saved.sticky,
          outgoing: Array.isArray(saved.outgoing)
            ? saved.outgoing.map(unplaced)
            : [],
        });
        return;
      }
      // The composer before the editor kept `{ text, prefix, attachments }`: read it once.
      const old = await Storage.getItem(legacyKey);
      if (!old) return;
      const saved = JSON.parse(old) as Record<string, unknown>;
      const { doc, uploads } = legacyDraftToDoc(saved);
      adopt({
        doc,
        uploads: Object.fromEntries(
          Object.entries(uploads).flatMap(([id, state]) =>
            state.state === "done" ? [[id, state.attachment]] : [],
          ),
        ),
        sticky: saved.sticky as StickyTarget | undefined,
        outgoing: Array.isArray(saved.outgoing)
          ? (saved.outgoing as Outgoing[]).map(unplaced)
          : [],
      });
      await edit({});
      await Storage.removeItem(legacyKey);
    })
    .catch(() => {})
    .then(() => handed)
    .then(() => undefined)
    .finally(() => {
      ready.set(true);
      release();
    });
  function edit(patch: Partial<Draft>) {
    const next = { ...value(), ...patch };
    value.set(next);
    // Coalesce queued keystrokes while preserving the order of writes on native storage.
    writes = writes
      .then(async () => {
        if (value() !== next) return;
        const blank =
          !next.doc ||
          !JSON.stringify(next.doc).match(
            /"(text|attachment|pasteBlock|mention)"/,
          );
        if (
          !blank ||
          Object.keys(next.uploads).length ||
          next.sticky ||
          next.pendingAgentId ||
          next.pendingModel ||
          next.outgoing.length
        )
          await Storage.setItem(key, JSON.stringify(next));
        else await Storage.removeItem(key);
        failedWrite = false;
      })
      .catch(() => {
        failedWrite = true;
      });
    return writes;
  }
  /** The attachment plugin's view of this draft's uploads, for one host and chat. */
  function uploads(host: Host, conversationId: string): Uploads {
    return queue.uploads(host, conversationUploads(host, conversationId));
  }
  const entry = {
    value,
    landed,
    editing,
    retracting,
    rewinding,
    clearing,
    clear,
    loaded,
    ready,
    busy,
    uploading,
    states,
    uploads,
    release,
    flushed: () => writes,
    safeToRestart: () =>
      !failedWrite &&
      ready() &&
      !busy() &&
      !uploading() &&
      !queue.failed() &&
      !editing() &&
      !retracting() &&
      !rewinding(),
    forwardFailures: undefined as (() => Promise<void>) | undefined,
    retain() {
      users++;
      cleanup(() => {
        users--;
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
      const left = Object.keys(value().uploads).filter(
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
        other.loaded.then(() => {
          const mine = value();
          const theirs = other.value();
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
          other.edit({
            pendingAgentId: undefined,
            pendingModel: undefined,
            doc: null,
            outgoing: theirs.outgoing.filter((item) => !item.failure),
            sticky: undefined,
          });
          edit({
            doc:
              !mine.doc || isBlankDoc(mine.doc)
                ? (words ?? mine.doc)
                : mine.doc,
            outgoing: [...mine.outgoing, ...failed],
            sticky: mine.sticky ?? theirs.sticky,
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

const storagePrefix = "eta.composer.v2.";
const legacyPrefix = "eta.composer.v1.";
function getDraft(name: string) {
  const key = storagePrefix + name;
  let draft = opened.get(key);
  if (!draft) {
    draft = createDraft(key, legacyPrefix + name);
    opened.set(key, draft);
  }
  return draft;
}

export function openComposerDraft(origin: string, conversationId: string) {
  const draft = getDraft(JSON.stringify([origin, conversationId]));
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
  const { busy, edit, ready } = store;
  const outgoing = () => store.value().outgoing;
  if (
    !ready() ||
    busy() ||
    host.address()?.origin !== origin ||
    host.state().status !== "open" ||
    !outgoing().some((item) => !item.failure)
  )
    return;
  async function deliver(message: Outgoing) {
    for (let attempt = 1; ; attempt++) {
      if (host.address()?.origin !== origin) return;
      try {
        const address = sendAddressOf(conversationId);
        // Never downgrade a chosen first recipient to a send an old host
        // would silently deliver to the Leader. Retries keep both IDs.
        const chosen =
          "projectId" in address &&
          message.expectedAgentId &&
          message.expectedAgentId !== message.expectedLeaderId;
        if (
          message.modelOverride &&
          !host.can("conversations.setModelOverride")
        )
          throw new Error(
            localizedText(
              "This host cannot apply the temporary model.",
              "此主机不支持临时模型。",
            ),
          );
        const sent = await host.call<ConversationResults["send"]>(
          "conversations",
          chosen ? "sendProjectMain" : "send",
          {
            ...address,
            ...(message.modelOverride
              ? { modelOverride: message.modelOverride }
              : {}),
            ...(message.expectedAgentId
              ? { expectedAgentId: message.expectedAgentId }
              : {}),
            ...(message.expectedLeaderId
              ? { expectedLeaderId: message.expectedLeaderId }
              : {}),
            clientId: message.id,
            text: message.text,
            // ADR-0001: steer unless this message was sent as queue.
            mode: message.mode === "queue" ? "queue" : "steer",
            mentions: message.mentions,
            blocks: message.blocks,
            attachments: message.attachments.map((file) => file.id),
          },
        );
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
      host.address()?.origin === origin &&
      host.state().status === "open"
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
  const draft = store.value();
  const message = draft.outgoing.find((item) => item.id === id);
  if (!message?.failure) return;
  const remaining = draft.outgoing.filter((item) => item.id !== id);
  store.edit({ outgoing: remaining });
  const origin = host.address()?.origin;
  const uploads = conversationUploads(host, conversationId);
  for (const file of message.attachments) {
    if (
      draft.uploads[file.id] ||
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
    outgoing: store
      .value()
      .outgoing.map((item) =>
        item.id === id ? { ...item, failure: undefined } : item,
      ),
  });
  void drainOutbox(store, host, origin, conversationId, onSent);
}

// A queued send belongs to its conversation even when another chat is on screen.
export function resumeComposerOutbox(host: Host) {
  const connected = computed(() =>
    host.state().status === "open" ? host.address()?.origin : undefined,
  );
  effect(() => {
    const origin = connected();
    if (!origin) return;
    const scope = `${JSON.stringify([origin]).slice(0, -1)},`;
    void Storage.keys()
      .then(async (keys) => {
        const names = new Set<string>();
        for (const key of [...keys, ...opened.keys()])
          for (const prefix of [storagePrefix, legacyPrefix])
            if (key.startsWith(prefix + scope))
              names.add(key.slice(prefix.length));
        for (const name of names) {
          if (host.address()?.origin !== origin) continue;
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

/**
 * The choice a kept draft names for a main chat that has no chat yet; undefined when it names
 * none or cannot be read, which says nothing either way.
 */
function keptChoice(raw: string | null): string | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    const saved: Partial<Draft> = JSON.parse(raw);
    return typeof saved?.pendingAgentId === "string"
      ? saved.pendingAgentId
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The choice kept for a main chat that has no chat yet is let go of where the Leader is what it
 * chose. A draft open in this run is asked; one an earlier run kept is read where it is kept, and
 * opened only when there is something to let go of.
 */
async function letGoOfLeader(
  origin: string,
  projectId: string,
  leaderAgentId: string,
): Promise<void> {
  const name = JSON.stringify([origin, pendingMainChat(projectId)]);
  const open = opened.get(storagePrefix + name);
  if (open) {
    await open.loaded;
    if (open.value().pendingAgentId === leaderAgentId) {
      await open.edit({ pendingAgentId: undefined });
    }
    return;
  }
  let raw: string | null = null;
  try {
    raw = await Storage.getItem(storagePrefix + name);
  } catch {
    // Not readable: nothing is known of what was kept, so nothing is done.
  }
  if (keptChoice(raw) !== leaderAgentId) {
    return;
  }
  const draft = getDraft(name);
  await draft.loaded;
  try {
    if (draft.value().pendingAgentId === leaderAgentId) {
      await draft.edit({ pendingAgentId: undefined });
    }
  } finally {
    draft.release();
  }
}

/**
 * A main chat that has no chat yet may keep a choice of who answers it, apart from the project's
 * Leader (`pendingAgentId`). Once the Leader is that same agent there is nothing left to choose:
 * the page says of the chat what it says of any other and offers no way back to the Leader, as
 * there is none to go back to. The choice is let go of then, whether or not that page is open and
 * whichever run of the app kept it. Left there, it would come back as the chat's own when the
 * Leader moved on again (the project follows another home Leader, is set on its own, is given a
 * named agent), and the composer would say of the chat what the project's row no longer says of
 * its Leader.
 */
export function followLeaderChoices(host: Host): void {
  effect((): void => {
    const origin = host.address()?.origin;
    const projects = host.state().targets.projects
      ? host.projects()
      : undefined;
    if (!origin || !projects) {
      return;
    }
    for (const project of projects) {
      // A project with a main chat has no page before a first message: what it kept went to
      // the chat's own draft.
      if (
        project.leaderAgentId &&
        !project.mainConversationId &&
        project.kind !== "agent_home"
      ) {
        void letGoOfLeader(origin, project.id, project.leaderAgentId);
      }
    }
  });
}

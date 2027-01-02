import {
  type AttachmentView,
  attachmentPicturePath,
  isPictureType,
} from "@yuki/client-contracts";
import { fileSize } from "@yuki/client-contracts/composer-draft";
import { type Signal, platform, signal, untracked } from "nsh";
import type { ViewedPicture } from "../components/picture-viewer";
import { AUTHED_GET_TIMEOUTS, authedGet } from "./authed-fetch";
import { getLru, setLru } from "./bounded-lru";
import { attachmentSource, readOverWire } from "./downloads";
import { type HostAddress, useHost } from "./host";
import { hostIdentity } from "./host-storage-key";

/** Maximum decoded/blob-backed attachment pictures retained in memory across hosts. */
export const MAX_CACHED_PICTURES = 128;

/** Reactive load state for a single cached picture. */
export interface PictureState {
  src?: string;
  failed?: boolean;
}

interface PictureEntry {
  state: Signal<PictureState>;
  request?: Promise<string>;
}

/** Bounded insertion-order LRU cache of decoded/blob-backed image URLs. */
export interface PictureCache {
  read: (key: string) => PictureState;
  remember: (key: string, bytes: Uint8Array, type: string | undefined) => void;
  forget: (key: string) => void;
  load: (key: string, fetchUrl: () => Promise<string>) => void;
}

/** A Markdown image whose `src` is a host attachment (`/attachments/<id>`). */
export function attachmentIdOfSrc(src: string): string | undefined {
  try {
    const path = src.includes("://") ? new URL(src).pathname : src;
    const match = /^\/attachments\/([^/]+)$/u.exec(path);
    return match?.[1] !== undefined && match[1] !== ""
      ? decodeURIComponent(match[1])
      : undefined;
  } catch {
    return undefined;
  }
}

/** Convert raw image bytes into a displayable `blob:` (web) or `data:` (native) URL. */
export function pictureUrl(bytes: Uint8Array, type: string): string {
  if (platform.os === "web") {
    return URL.createObjectURL(new Blob([bytes], { type }));
  }
  return `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;
}

function revokeEntry(entry: PictureEntry): void {
  const src = untracked(entry.state).src;
  if (src !== undefined && src.startsWith("blob:")) {
    URL.revokeObjectURL(src);
  }
}

/**
 * Create a bounded-LRU picture cache shared by attachment and artifact previews.
 * Evictions and `forget()` read the entry signal under `untracked()` so reactive callers never
 * acquire stray subscriptions, and every in-flight fetch checks `(entries.get(key) === entry &&
 * entry.request === request)` before settling so stale/evicted loads cannot leak or clobber state.
 */
export function createPictureCache(maxEntries: number): PictureCache {
  const entries = new Map<string, PictureEntry>();

  function entryOf(key: string): PictureEntry {
    let entry = getLru(entries, key);
    if (entry === undefined) {
      entry = { state: signal<PictureState>({}) };
      setLru(entries, key, entry, maxEntries, revokeEntry);
    }
    return entry;
  }

  async function settleLoad(
    key: string,
    entry: PictureEntry,
    request: Promise<string>,
  ): Promise<void> {
    try {
      const src = await request;
      if (entries.get(key) === entry && entry.request === request) {
        entry.state.set({ src });
      } else if (src.startsWith("blob:")) {
        URL.revokeObjectURL(src);
      }
    } catch {
      if (entries.get(key) === entry && entry.request === request) {
        entry.request = undefined;
        entry.state.set({ failed: true });
      }
    }
  }

  return {
    read: (key: string): PictureState => entryOf(key).state(),
    remember: (
      key: string,
      bytes: Uint8Array,
      type: string | undefined,
    ): void => {
      if (type === undefined || !isPictureType(type)) {
        return;
      }
      const src = pictureUrl(bytes, type);
      const existing = getLru(entries, key);
      if (existing !== undefined) {
        revokeEntry(existing);
        existing.request = Promise.resolve(src);
        existing.state.set({ src });
        return;
      }
      const entry: PictureEntry = {
        state: signal<PictureState>({ src }),
        request: Promise.resolve(src),
      };
      setLru(entries, key, entry, maxEntries, revokeEntry);
    },
    forget: (key: string): void => {
      const entry = entries.get(key);
      entries.delete(key);
      if (entry !== undefined) {
        revokeEntry(entry);
      }
    },
    load: (key: string, fetchUrl: () => Promise<string>): void => {
      const entry = entryOf(key);
      if (entry.request !== undefined) {
        return;
      }
      const request = fetchUrl();
      entry.request = request;
      entry.state.set({});
      void settleLoad(key, entry, request);
    },
  };
}

// The pictures among the attachments, as something `<Image>` shows, by host and attachment id (an
// upload's id is the id of the attachment it becomes): the bytes the composer uploaded while this
// app has them, else the host's copy (`GET /attachments/<id>`), fetched once and kept up to
// `MAX_CACHED_PICTURES` LRU entries. A chip, its preview and the lightbox read the same entry, so
// a picture is fetched and decoded once.
//
// In a browser that is a `blob:` URL. The native apps' `<Image>` takes a URL and nothing else: no
// headers, so no bearer token, and `blob:` URLs there are for `fetch` only. There the picture is
// fetched with the token the socket uses and shown as a `data:` URL, as run images already are.
const attachmentPictures = createPictureCache(MAX_CACHED_PICTURES);

const keyOf = (origin: string, id: string): string => `${origin} ${id}`;

/** An attachment's size as its chip says it: shared with `@yuki/client-contracts/composer-draft`. */
export { fileSize } from "@yuki/client-contracts/composer-draft";

/** The composer uploaded `bytes` as attachment `id`: its picture is those bytes. */
export function rememberPicture(
  origin: string,
  id: string,
  bytes: Uint8Array,
  type: string | undefined,
): void {
  attachmentPictures.remember(keyOf(origin, id), bytes, type);
}

/** The attachment was taken out of the draft: its picture goes with it. */
export function forgetPicture(origin: string, id: string): void {
  attachmentPictures.forget(keyOf(origin, id));
}

/**
 * The host's copy of a picture, kept by the app rather than by whoever asked: a row recycled
 * mid-fetch leaves it to the next one. A failed fetch is not kept, so the next asks again.
 */
function load(
  address: HostAddress,
  id: string,
  host?: ReturnType<typeof useHost>,
): void {
  const key = keyOf(hostIdentity(address) ?? address.origin, id);
  attachmentPictures.load(key, async () => {
    const path = attachmentPicturePath(id);
    const timeout = AbortSignal.timeout(AUTHED_GET_TIMEOUTS.picture);
    if (
      address.relay !== undefined &&
      host !== undefined &&
      host.can("attachments.readChunk")
    ) {
      const { bytes, contentType } = await readOverWire(
        attachmentSource(host, id),
        undefined,
        timeout,
      );
      const type = contentType.split(";")[0];
      if (!isPictureType(type)) {
        throw new Error(`${path}: not a picture`);
      }
      return pictureUrl(bytes, type);
    }
    const response = await authedGet(address, path, { signal: timeout });
    if (!response.ok) {
      throw new Error(`${path}: ${response.status}`);
    }
    const type = response.headers.get("content-type")?.split(";")[0];
    if (type === undefined || !isPictureType(type)) {
      throw new Error(`${path}: not a picture`);
    }
    return pictureUrl(new Uint8Array(await response.arrayBuffer()), type);
  });
}

/** Whether an attachment is one the host shows back as a picture. */
export const isPicture = (file: Pick<AttachmentView, "contentType">): boolean =>
  isPictureType(file.contentType);

/**
 * The attachments' pictures of the connected host, as the preview and the lightbox show them.
 * `load` asks the host for one this app does not have; the transcript's rows exist only near the
 * viewport (`List`), so a chip that loads as it is made loads as it scrolls into view, not later,
 * on hover or on opening.
 */
export function useAttachmentPictures(): (
  file: Pick<AttachmentView, "id" | "name" | "size">,
) => ViewedPicture & { load: () => void } {
  const host = useHost();
  return (
    file: Pick<AttachmentView, "id" | "name" | "size">,
  ): ViewedPicture & { load: () => void } => {
    const state = (): PictureState => {
      const address = host.address();
      return address !== null
        ? attachmentPictures.read(
            keyOf(hostIdentity(address) ?? address.origin, file.id),
          )
        : {};
    };
    return {
      key: file.id,
      caption: `${file.name} · ${fileSize(file.size)}`,
      src: () => state().src,
      failed: () => state().failed === true,
      load: () => {
        const address = host.address();
        if (address !== null) {
          load(address, file.id, host);
        }
      },
    };
  };
}

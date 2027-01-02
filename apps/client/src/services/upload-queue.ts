import {
  type AttachmentView,
  type TaskDraftStatus,
  ATTACH_CHUNK_BYTES,
} from "@yuki/client-contracts";
import type { UploadState } from "@yuki/client-contracts/composer-doc";
import type { Uploads } from "../components/editor";
import type { useHost } from "./host";

import { signal } from "nsh";
import { uiText } from "../i18n";
import { hostIdentity } from "./host-storage-key";
import { forgetPicture, rememberPicture } from "./pictures";
import { problemText } from "./problem-text";

type Host = ReturnType<typeof useHost>;

/** One chunk of an upload, as `conversations.attach` and `tasks.attach` take it (less the owner). */
interface UploadChunk {
  uploadId: string;
  name: string;
  contentType: string | undefined;
  index: number;
  last: boolean;
  data: string;
}

/** Where a draft's files go: a conversation's `attach` and `unattach`, or a task's. */
interface UploadTarget {
  attach: (
    chunk: UploadChunk,
  ) => Promise<{ attachment: AttachmentView | null }>;
  unattach: (id: string) => Promise<unknown>;
}

/** A conversation's files: `conversations.attach`. */
export const conversationUploads = (
  host: Host,
  conversationId: string,
): UploadTarget => ({
  attach: (chunk) =>
    host.call("conversations", "attach", { conversationId, ...chunk }),
  unattach: (attachmentId) =>
    host.call("conversations", "unattach", { conversationId, attachmentId }),
});

/** Task description files use `tasks.attach`. Task chat files belong to the conversation. */
export const taskUploads = (host: Host, taskId: string): UploadTarget => ({
  attach: (chunk) => host.call("tasks", "attach", { taskId, ...chunk }),
  unattach: (attachmentId) =>
    host.call("tasks", "unattach", { taskId, attachmentId }),
});

/**
 * Send one file's bytes in `ATTACH_CHUNK_BYTES` chunks to `target`, optionally checking a guard
 * before each chunk and reporting progress after each chunk.
 */
async function sendFileInChunks(options: {
  target: UploadTarget;
  uploadId: string;
  file: File;
  beforeChunk?: () => void;
  onProgress?: (fraction: number) => void;
}): Promise<{ data: Uint8Array; attachment: AttachmentView | null }> {
  const { target, uploadId, file, beforeChunk, onProgress } = options;
  const data = new Uint8Array(await file.arrayBuffer());
  let attachment: AttachmentView | null = null;
  for (
    let offset = 0, index = 0;
    offset < data.length || index === 0;
    offset += ATTACH_CHUNK_BYTES, index++
  ) {
    beforeChunk?.();
    const chunk = data.subarray(offset, offset + ATTACH_CHUNK_BYTES);
    const result = await target.attach({
      uploadId,
      name: file.name,
      contentType: file.type || undefined,
      index,
      last: offset + ATTACH_CHUNK_BYTES >= data.length,
      data: Buffer.from(chunk).toString("base64"),
    });
    onProgress?.(
      data.length > 0 ? Math.min(1, (offset + chunk.length) / data.length) : 1,
    );
    if (result.attachment) {
      attachment = result.attachment;
    }
  }
  return { data, attachment };
}

/**
 * Upload files that were pasted into a new task's description before the task existed: same ids
 * the editor already used, so a following `tasks.update` can claim them onto the description.
 *
 * Each file on its own: one that cannot be sent neither takes the others with it nor stops the
 * ones after it. It is counted (`failed`), for the task is made all the same.
 */
export async function uploadTaskFiles(
  host: Host,
  taskId: string,
  files: readonly { id: string; file: File }[],
): Promise<{ uploaded: AttachmentView[]; failed: number }> {
  const target = taskUploads(host, taskId);
  const uploaded: AttachmentView[] = [];
  let failed = 0;
  for (const { id, file } of files) {
    try {
      const { attachment } = await sendFileInChunks({
        target,
        uploadId: id,
        file,
      });
      if (attachment) {
        uploaded.push(attachment);
      } else {
        failed += 1;
      }
    } catch {
      failed += 1;
    }
  }
  return { uploaded, failed };
}

/**
 * The board may start a todo immediately. Keep a new task in the backlog until the
 * same update can claim all its files and release it. A partial upload stays parked.
 */
export function prepareTaskSubmission(
  host: Host,
  description: string,
  files: readonly { id: string; file: File }[],
  requested: TaskDraftStatus,
): {
  initialStatus: TaskDraftStatus;
  finish: (taskId: string) => Promise<number>;
} {
  const initialStatus: TaskDraftStatus =
    files.length > 0 ? "backlog" : requested;
  async function finish(taskId: string): Promise<number> {
    if (files.length === 0) {
      return 0;
    }
    const { uploaded, failed } = await uploadTaskFiles(host, taskId, files);
    if (uploaded.length === 0) {
      return files.length;
    }
    try {
      await host.call("tasks", "update", {
        taskId,
        description,
        attachments: uploaded.map((file) => file.id),
        initialAttachments: true,
        ...(failed === 0 && requested === "todo" ? { status: "todo" } : {}),
      });
      return failed;
    } catch {
      return files.length;
    }
  }
  return { initialStatus, finish };
}

class UploadClearedError extends Error {
  constructor() {
    super("upload_cleared");
    this.name = "UploadClearedError";
  }
}

/**
 * A draft's uploads: each file's state by its block id (uploading, failed, done), the files in
 * chunks one after another, a picture's thumbnail from its own bytes while the app has them. The
 * composer keeps one queue per draft. `onDone` is where a draft keeps
 * the finished ones, `onIdle` tells it the last upload ended.
 */
export function createUploadQueue(
  options: {
    onDone?: (id: string, attachment: AttachmentView) => void;
    onIdle?: () => void;
  } = {},
) {
  const states = signal<Record<string, UploadState>>({});
  const progresses = signal<Record<string, number>>({});
  const uploading = signal(false);
  const bytes = new Map<string, File>();
  const thumbnails = new Map<string, string>();
  let jobs: Promise<void> = Promise.resolve();
  let count = 0;
  let generation = 0;
  function clearProgress(id: string): void {
    progresses.update((all) => {
      if (!(id in all)) {
        return all;
      }
      const { [id]: _, ...rest } = all;
      return rest;
    });
  }
  function setState(id: string, state: UploadState): void {
    states.update((all) => ({ ...all, [id]: state }));
    if (state.state !== "uploading") {
      clearProgress(id);
    }
    if (state.state === "done") {
      options.onDone?.(id, state.attachment);
    }
  }
  async function loadThumbnail(
    mine: number,
    id: string,
    file: File,
  ): Promise<void> {
    try {
      const data = await file.arrayBuffer();
      if (mine !== generation || bytes.get(id) !== file) {
        return;
      }
      thumbnails.set(
        id,
        `data:${file.type};base64,${Buffer.from(new Uint8Array(data)).toString("base64")}`,
      );
      // The block reads its thumbnail with its state: tell it.
      states.update((all) => ({ ...all }));
    } catch {
      // Ignore thumbnail read errors; chunk upload reports file read failures.
    }
  }
  /** Uploads one file in chunks as the attachment `id`, after the uploads before it. */
  function queue(
    id: string,
    file: File,
    host: Host,
    target: UploadTarget,
  ): void {
    const origin = hostIdentity(host.address());
    const mine = generation;
    count++;
    uploading.set(true);
    progresses.update((all) => ({ ...all, [id]: 0 }));
    setState(id, { state: "uploading" });
    const previous = jobs;
    const run = async (): Promise<void> => {
      await previous;
      if (mine !== generation) {
        return;
      }
      try {
        const { data, attachment } = await sendFileInChunks({
          target,
          uploadId: id,
          file,
          beforeChunk: () => {
            if (mine !== generation) {
              throw new UploadClearedError();
            }
            if (hostIdentity(host.address()) !== origin) {
              throw new Error(uiText("connectionLostReconnecting"));
            }
          },
          onProgress: (fraction) => {
            if (mine === generation) {
              progresses.update((all) => ({ ...all, [id]: fraction }));
            }
          },
        });
        if (mine !== generation) {
          if (hostIdentity(host.address()) === origin) {
            await target.unattach(attachment?.id ?? id).catch(() => {});
          }
          return;
        }
        if (!attachment) {
          throw new Error("upload_incomplete");
        }
        // The draft shows the picture from the bytes it sent, not the host's copy (#735).
        if (origin !== undefined && origin !== "") {
          rememberPicture(origin, attachment.id, data, attachment.contentType);
        }
        setState(id, { state: "done", attachment });
      } catch (error) {
        if (hostIdentity(host.address()) === origin) {
          await target.unattach(id).catch(() => {});
        }
        if (mine !== generation || error instanceof UploadClearedError) {
          return;
        }
        setState(id, {
          state: "failed",
          error: problemText(error),
          retry: true,
        });
      } finally {
        if (mine === generation && --count === 0) {
          uploading.set(false);
          options.onIdle?.();
        }
      }
    };
    jobs = run();
  }
  return {
    states,
    uploading,
    setState,
    /** Whether an upload failed (its bytes are kept here for a retry, while the app runs). */
    failed: () =>
      Object.values(states()).some((upload) => upload.state === "failed"),
    /** The attachment plugin's view of these uploads, for one host and owner. */
    uploads(host: Host, target: UploadTarget): Uploads {
      return {
        state: (id) => states()[id],
        progress: (id) => progresses()[id],
        thumbnail: (id) => {
          // Read with the states: a thumbnail made later shows on the block.
          states();
          return thumbnails.get(id);
        },
        start(id, file, error) {
          if (error !== undefined && error !== "") {
            setState(id, { state: "failed", error });
            return;
          }
          const mine = generation;
          bytes.set(id, file);
          if (file.type.startsWith("image/") && file.size <= 4 * 1024 * 1024) {
            void loadThumbnail(mine, id, file);
          }
          queue(id, file, host, target);
        },
        retry(id) {
          const file = bytes.get(id);
          if (!file) {
            return false;
          }
          queue(id, file, host, target);
          return true;
        },
      };
    },
    /** Files uploaded already (a draft read back, a message brought back to edit). */
    remember(attachments: readonly AttachmentView[]): void {
      for (const attachment of attachments) {
        setState(attachment.id, { state: "done", attachment });
      }
    },
    /**
     * The draft went: the uploads it did not carry (`left`) are taken back from the host and
     * their pictures forgotten, and the queue starts empty.
     */
    clear(host: Host, target: UploadTarget, left: readonly string[]): void {
      generation += 1;
      count = 0;
      uploading.set(false);
      const origin = hostIdentity(host.address());
      for (const id of left) {
        void target.unattach(id).catch(() => {});
        // A picture taken out of the draft goes with it (#735).
        if (origin !== undefined && origin !== "") {
          forgetPicture(origin, id);
        }
      }
      states.set({});
      progresses.set({});
      bytes.clear();
      thumbnails.clear();
    },
  };
}

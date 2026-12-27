import { isRecord } from "@yuki/json";

export interface AttachmentReadChunkArgs {
  attachmentId: string;
  offset?: number;
  length?: number;
}

export interface AttachmentReadChunkResult {
  id: string;
  name: string;
  contentType: string;
  size: number;
  offset: number;
  data: string;
  done: boolean;
}

/** A file attached to a message (`data.attachments` of the user's row lists them). */
export interface AttachmentView {
  id: string;
  name: string;
  contentType: string;
  size: number;
}

/** Each file is decoded independently so a damaged entry cannot hide its siblings. */
export function isAttachmentView(value: unknown): value is AttachmentView {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.contentType === "string" &&
    typeof value.size === "number"
  );
}

/**
 * The attachments the host gives back as pictures, at `attachmentPicturePath`: the image formats
 * a browser draws as pictures and nothing that could run as a page (an SVG is a file like any other).
 */
const PICTURE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

const PICTURE_EXTENSIONS: ReadonlySet<string> = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
]);

/** Whether the host shows an attachment of this type back as a picture. */
export const isPictureType = (contentType: string | undefined): boolean =>
  PICTURE_TYPES.has(
    (contentType?.split(";", 1).at(0) ?? "").trim().toLowerCase(),
  );

/** Whether a file extension (with or without leading dot) is one of the supported picture formats. */
export const isPictureExtension = (ext: string | undefined): boolean =>
  PICTURE_EXTENSIONS.has((ext ?? "").replace(/^\./u, "").toLowerCase());

/** Whether a file name ends with a supported picture extension. */
export const isPictureFileName = (name: string): boolean => {
  const dot = name.lastIndexOf(".");
  return dot !== -1 && isPictureExtension(name.slice(dot + 1));
};

/** Where the host serves an attached file's bytes (`GET`, behind the normal access): a picture
 * as itself, any other file as bytes to save. */
export const attachmentPicturePath = (id: string): string =>
  `/attachments/${encodeURIComponent(id)}`;

/** A file at most this large, and a message at most this many files. */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;
/** The most file bytes one `attach` call carries. */
export const ATTACH_CHUNK_BYTES = 384 * 1024;

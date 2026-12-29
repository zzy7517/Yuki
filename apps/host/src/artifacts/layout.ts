import type { ArtifactFile } from "@yuki/client-contracts";
import { Refusal } from "@yuki/host-core/wire";

export const MAX_COMPANIONS = 255;
export const MAX_VERSION_BYTES = 64 * 1024 * 1024;
export const MAX_PART_PATH_BYTES = 512;
export const MAX_PART_SEGMENT_BYTES = 255;

export type PartPathError = "invalid_part_path";
export type LayoutError =
  | "too_many_companions"
  | "invalid_part_path"
  | "conflicting_paths"
  | "file_as_folder";

const FORBIDDEN_PATH_CHARS = /[\p{Cc}<>:"\\|?*#%\p{Cs}]/u;
const RESERVED_PATH_PREFIX =
  /^(?:_api|_blob|_libs|(?:artifacts|a)\/(?:_libs|_blob))(?:\/|$)/iu;
const WINDOWS_DEVICE_NAME =
  /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;

/** Compute the valid prefix byte length after dropping any trailing incomplete UTF-8 codepoint. */
export function trimIncompleteUtf8Length(bytes: Uint8Array): number {
  if (bytes.length === 0) {
    return 0;
  }
  let index = bytes.length - 1;
  let continuations = 0;
  while (index > 0 && continuations < 3) {
    const current = bytes[index];
    if (current === undefined || (current & 0b1100_0000) !== 0b1000_0000) {
      break;
    }
    index -= 1;
    continuations += 1;
  }
  const lead = bytes[index];
  if (lead === undefined) {
    return bytes.length;
  }
  let expected = 1;
  if ((lead & 0b1000_0000) === 0) {
    expected = 1;
  } else if ((lead & 0b1110_0000) === 0b1100_0000) {
    expected = 2;
  } else if ((lead & 0b1111_0000) === 0b1110_0000) {
    expected = 3;
  } else if ((lead & 0b1111_1000) === 0b1111_0000) {
    expected = 4;
  }
  return bytes.length - index < expected ? index : bytes.length;
}

/** Trim any incomplete trailing UTF-8 multi-byte codepoint so slicing never emits U+FFFD. */
export function trimIncompleteUtf8(buf: Buffer): Buffer {
  const length = trimIncompleteUtf8Length(buf);
  return length === buf.length ? buf : buf.subarray(0, length);
}

/** Pure path check for companion resources, HTTP paths, and editor tabs. */
export function checkPartPath(path: unknown): PartPathError | null {
  if (
    typeof path !== "string" ||
    Buffer.byteLength(path) > MAX_PART_PATH_BYTES ||
    FORBIDDEN_PATH_CHARS.test(path) ||
    RESERVED_PATH_PREFIX.test(path) ||
    path
      .split("/")
      .some(
        (part) =>
          part === "" ||
          part.startsWith(".") ||
          part.trim() !== part ||
          part.endsWith(".") ||
          Buffer.byteLength(part) > MAX_PART_SEGMENT_BYTES ||
          WINDOWS_DEVICE_NAME.test(part),
      )
  ) {
    return "invalid_part_path";
  }
  return null;
}

/** One portable representation for stored names, HTTP resources and editor tabs. */
export function validatePartPath(path: unknown): void {
  if (checkPartPath(path) !== null) {
    throw new Refusal("bad_path", "expected a safe relative artifact path");
  }
}

/** Pure layout validation: companion count, safe relative companion paths, and case/NFC collisions. */
export function checkLayout(
  entry: string,
  files: readonly Pick<ArtifactFile, "path">[],
): LayoutError | null {
  if (files.length > MAX_COMPANIONS) {
    return "too_many_companions";
  }
  for (const file of files) {
    if (checkPartPath(file.path) !== null) {
      return "invalid_part_path";
    }
  }
  const names = new Set<string>();
  const folders = new Set<string>();
  for (const path of [entry, ...files.map((file) => file.path)]) {
    const name = path.normalize("NFC").toLowerCase();
    if (names.has(name) || folders.has(name)) {
      return "conflicting_paths";
    }
    for (
      let index = name.indexOf("/");
      index >= 0;
      index = name.indexOf("/", index + 1)
    ) {
      const prefix = name.slice(0, index);
      if (names.has(prefix)) {
        return "file_as_folder";
      }
      folders.add(prefix);
    }
    names.add(name);
  }
  return null;
}

export function validateLayout(
  entry: string,
  files: readonly Pick<ArtifactFile, "path">[],
): void {
  const error = checkLayout(entry, files);
  if (error === null) {
    return;
  }
  switch (error) {
    case "too_many_companions": {
      throw new Refusal("artifact_too_large", "at most 255 companion files");
    }
    case "invalid_part_path": {
      throw new Refusal("bad_path", "expected a safe relative artifact path");
    }
    case "conflicting_paths": {
      throw new Refusal("bad_path", "conflicting artifact paths");
    }
    case "file_as_folder": {
      throw new Refusal("bad_path", "a file cannot be a folder");
    }
  }
}

/** Pure budget check for the file-change count in a single write request (entry + companions). */
export function checkFileChangeCount(
  changeCount: number,
): "ok" | "too_many_changes" {
  return changeCount > MAX_COMPANIONS + 1 ? "too_many_changes" : "ok";
}

/** Pure total-byte budget check for an artifact version (entry + companions). */
export function checkVersionBudget(
  entrySize: number,
  files: readonly Pick<ArtifactFile, "size">[],
  maxBytes = MAX_VERSION_BYTES,
): "ok" | "budget_exceeded" {
  let total = entrySize;
  if (total > maxBytes) {
    return "budget_exceeded";
  }
  for (const file of files) {
    total += file.size;
    if (total > maxBytes) {
      return "budget_exceeded";
    }
  }
  return "ok";
}

export function validateVersionBudget(
  entrySize: number,
  files: readonly Pick<ArtifactFile, "size">[],
  maxBytes = MAX_VERSION_BYTES,
): void {
  if (checkVersionBudget(entrySize, files, maxBytes) !== "ok") {
    throw new Refusal("artifact_too_large", "package exceeds 64 MiB");
  }
}

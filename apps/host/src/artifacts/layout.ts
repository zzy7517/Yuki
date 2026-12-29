import type { ArtifactFile } from "@yuki/client-contracts";
import { Refusal } from "@yuki/host-core/wire";
import {
  artifactLayout,
  artifactPartPath,
  trimIncompleteUtf8Length,
  type ArtifactLayoutError,
} from "@yuki/native";

export const MAX_COMPANIONS = 255;
export const MAX_VERSION_BYTES = 64 * 1024 * 1024;
export const MAX_PART_PATH_BYTES = 512;
export const MAX_PART_SEGMENT_BYTES = 255;

export type PartPathError = "invalid_part_path";
export type LayoutError = ArtifactLayoutError;

export { trimIncompleteUtf8Length } from "@yuki/native";

/** Trim any incomplete trailing UTF-8 multi-byte codepoint so slicing never emits U+FFFD. */
export function trimIncompleteUtf8(buf: Buffer): Buffer {
  const length = trimIncompleteUtf8Length(buf);
  return length === buf.length ? buf : buf.subarray(0, length);
}

/** Pure path check for companion resources, HTTP paths, and editor tabs. */
export function checkPartPath(path: unknown): PartPathError | null {
  return artifactPartPath(path) ? null : "invalid_part_path";
}

/** One portable representation for stored names, HTTP resources and editor tabs. */
export function validatePartPath(path: unknown): void {
  if (!artifactPartPath(path)) {
    throw new Refusal("bad_path", "expected a safe relative artifact path");
  }
}

/** Pure layout validation: companion count, safe relative companion paths, and case/NFC collisions. */
export function checkLayout(
  entry: string,
  files: readonly Pick<ArtifactFile, "path">[],
): LayoutError | null {
  return artifactLayout(
    entry,
    files.map((file) => file.path),
  );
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

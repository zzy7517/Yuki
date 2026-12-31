const LAYOUT_ERRORS = [
  null,
  "too_many_companions",
  "invalid_part_path",
  "conflicting_paths",
  "file_as_folder",
];

export function createArtifactLayout({ shared, withBuffer, scratch }) {
  let utf8Tail = null;
  let pathScratch = null;
  let pathBuf = null;

  function ensureUtf8Tail() {
    utf8Tail ??= scratch(Uint8Array, 4);
    return utf8Tail();
  }

  function ensurePathBuf() {
    pathScratch ??= scratch(Uint8Array, 1024);
    const view = pathScratch();
    if (
      pathBuf === null ||
      pathBuf.buffer !== view.buffer ||
      pathBuf.byteOffset !== view.byteOffset ||
      !pathBuf.byteLength
    ) {
      pathBuf = Buffer.from(view.buffer, view.byteOffset, 1024);
    }
    return pathBuf;
  }

  function trimIncompleteUtf8Length(bytes) {
    const length = bytes.length;
    if (length === 0) {
      return 0;
    }
    // At most 3 trailing continuation bytes can follow a lead byte, so the
    // boundary decision depends only on the final 4 bytes.
    const tailLength = Math.min(length, 4);
    const tailStart = length - tailLength;
    const view = ensureUtf8Tail();
    for (let index = 0; index < tailLength; index += 1) {
      view[index] = bytes[tailStart + index];
    }
    const kept =
      shared.yuki_trim_incomplete_utf8(view.byteOffset, tailLength) >>> 0;
    if (kept > tailLength) {
      throw new RangeError(
        `Unexpected yuki_trim_incomplete_utf8 length: ${String(kept)}`,
      );
    }
    return tailStart + kept;
  }

  function artifactPartPath(path) {
    if (typeof path !== "string" || path.length === 0 || path.length > 512) {
      return false;
    }
    const buf = ensurePathBuf();
    buf.write(path, "utf16le");
    const code =
      shared.yuki_artifact_part_path(buf.byteOffset, path.length) >>> 0;
    if (code === 0) {
      return true;
    }
    if (code === 1) {
      return false;
    }
    throw new RangeError(
      `Unexpected yuki_artifact_part_path code: ${String(code)}`,
    );
  }

  function artifactLayout(entry, paths) {
    const fileCount = paths.length;
    if (fileCount > 255) {
      return "too_many_companions";
    }

    for (let index = 0; index < fileCount; index += 1) {
      const path = paths[index];
      if (typeof path !== "string" || path.length > 512) {
        return "invalid_part_path";
      }
    }

    const rawJoined = paths.join("");
    const normalized = [entry.normalize("NFC").toLowerCase()];
    for (let index = 0; index < fileCount; index += 1) {
      normalized.push(paths[index].normalize("NFC").toLowerCase());
    }
    const normJoined = normalized.join("");

    const rawSpanWords = fileCount * 2;
    const normSpanWords = (fileCount + 1) * 2;
    const rawSpansBytes = rawSpanWords * 4;
    const normSpansBytes = normSpanWords * 4;
    const rawUnitsBytes = rawJoined.length * 2;
    const normUnitsBytes = normJoined.length * 2;
    const totalBytes =
      rawSpansBytes + normSpansBytes + rawUnitsBytes + normUnitsBytes;

    const code = withBuffer(Math.max(4, totalBytes), (api, ptr) => {
      const rawSpansPtr = ptr;
      const normSpansPtr = rawSpansPtr + rawSpansBytes;
      const rawUnitsPtr = normSpansPtr + normSpansBytes;
      const normUnitsPtr = rawUnitsPtr + rawUnitsBytes;

      const rawSpans = new Uint32Array(
        api.memory.buffer,
        rawSpansPtr,
        rawSpanWords,
      );
      let rawCursor = 0;
      for (let index = 0; index < fileCount; index += 1) {
        rawSpans[index * 2] = rawCursor;
        rawCursor += paths[index].length;
        rawSpans[index * 2 + 1] = rawCursor;
      }
      if (rawUnitsBytes > 0) {
        Buffer.from(api.memory.buffer, rawUnitsPtr, rawUnitsBytes).write(
          rawJoined,
          "utf16le",
        );
      }

      const normSpans = new Uint32Array(
        api.memory.buffer,
        normSpansPtr,
        normSpanWords,
      );
      let normCursor = 0;
      for (let index = 0; index <= fileCount; index += 1) {
        normSpans[index * 2] = normCursor;
        normCursor += normalized[index].length;
        normSpans[index * 2 + 1] = normCursor;
      }
      if (normUnitsBytes > 0) {
        Buffer.from(api.memory.buffer, normUnitsPtr, normUnitsBytes).write(
          normJoined,
          "utf16le",
        );
      }

      return (
        api.yuki_artifact_layout(
          rawUnitsPtr,
          rawJoined.length,
          rawSpansPtr,
          rawSpanWords,
          normUnitsPtr,
          normJoined.length,
          normSpansPtr,
          normSpanWords,
          fileCount,
        ) >>> 0
      );
    });

    if (code >= 0 && code < LAYOUT_ERRORS.length) {
      return LAYOUT_ERRORS[code];
    }
    throw new RangeError(
      `Unexpected yuki_artifact_layout code: ${String(code)}`,
    );
  }

  return {
    trimIncompleteUtf8Length,
    artifactPartPath,
    artifactLayout,
  };
}

import { isAbsolute } from "node:path";
import { isRecord, isStringArray, parseJson } from "@yuki/json";
import { nativeBinary } from "@yuki/native";

import { runCommand } from "./commands";

interface ScanRequest {
  root: string;
  skip: string[];
  limit: number;
  depth: number;
  budget: number;
  discover: boolean;
  confined: boolean;
  search: boolean;
}

/** The helper only reads. Discard a failed or invalid result in full before the JS retry. */
export async function nativeScan(
  request: ScanRequest,
): Promise<{ paths: string[]; truncated: boolean } | undefined> {
  const file = nativeBinary("reposcan");
  if (
    file === undefined ||
    !isAbsolute(request.root) ||
    !Number.isSafeInteger(request.limit)
  ) {
    return undefined;
  }
  try {
    const { stdout } = await runCommand(file, [JSON.stringify(request)], {
      timeout: 10_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    const value = parseJson(stdout);
    if (
      isRecord(value) &&
      typeof value.truncated === "boolean" &&
      isStringArray(value.paths) &&
      value.paths.length <= request.limit &&
      value.paths.every(
        (path) =>
          !path.includes("\0") &&
          path
            .split("/")
            .every((part) => part !== "" && part !== "." && part !== ".."),
      )
    ) {
      return { paths: value.paths, truncated: value.truncated };
    }
  } catch {
    // Unsupported names, I/O failures, timeouts and stale builds all use the original walk.
  }
  return undefined;
}

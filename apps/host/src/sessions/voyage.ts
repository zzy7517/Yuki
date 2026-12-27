import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { openVoyage, type Session } from "@botiverse/oar";
import { redactRecord } from "@botiverse/oar/observe";
import type { SessionRecord } from "./record";

/** Snapshot only the records retained at the instant of the request. */
export async function exportVoyage(
  root: string,
  source: SessionRecord,
  session: Session,
): Promise<{ path: string; count: number }> {
  const records = session.records().slice();
  const dir = join(root, "voyages");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const capture = mkdtempSync(join(dir, "capture-"));
  const path = join(capture, "session.jsonl");
  try {
    const recorder = openVoyage(path, {
      runtime: source.runtime,
      cwd: source.cwd,
      ...(source.model !== null && source.model !== ""
        ? { model: source.model }
        : {}),
      sessionId: session.id,
      startedAt: source.createdAt,
      recorder: "Yuki",
    });
    try {
      chmodSync(path, 0o600);
      let count = 0;
      for (const record of records) {
        recorder.record(redactRecord(record));
        if (++count % 128 === 0) {
          await setImmediate();
        }
      }
    } finally {
      recorder.end("snapshot");
    }
    return { path, count: records.length };
  } catch (error) {
    rmSync(capture, { recursive: true, force: true });
    throw error;
  }
}

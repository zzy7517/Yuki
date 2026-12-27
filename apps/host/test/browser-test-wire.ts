import type { EventFrame } from "@yuki/client-wire-proto";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerBrowserOps } from "../src/pipe/browser-ops";
import type { TaskBrowsers } from "../src/tasks/browser";

export function browserTestWire() {
  const tempDir = mkdtempSync(join(tmpdir(), "yuki-browser-unit-"));
  const wire = createWire();
  const events: { socketId: number | undefined; frame: EventFrame }[] = [];
  wire.attachSink(({ frame, socketId }) => {
    if (frame.type === "event") {
      events.push({ socketId, frame });
    }
  });

  return {
    tempDir,
    wire,
    events,
    path: (leaf: string): string => join(tempDir, leaf),
    register(browsers: TaskBrowsers): () => Promise<void> {
      const unregister = registerBrowserOps(wire, browsers);
      return async (): Promise<void> => {
        unregister();
        try {
          await browsers.dispose();
        } finally {
          wire.dispose();
          rmSync(tempDir, { recursive: true, force: true });
        }
      };
    },
  };
}

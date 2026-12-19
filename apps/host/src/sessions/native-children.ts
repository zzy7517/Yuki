import type { Event } from "@botiverse/oar";
import type { NativeChildView } from "@eta/client-contracts";

interface Entry {
  task: NativeChildView;
  address: string;
  call?: string;
  message?: string;
  terminalOutput?: boolean;
}

const address = (
  session: string,
  path: readonly string[],
  suffix?: string,
): string =>
  JSON.stringify([session, ...path, ...(suffix === undefined ? [] : [suffix])]);

function preview(text: string): string {
  return text.length > 4096 ? "…" + text.slice(-4095) : text;
}

/** The most recent native agent tasks remain observable between parent turns.
 * Match exact paths or explicitly declared child session ids. Never infer a
 * child from assistant prose or treat a foreign thread as the root. */
export class NativeChildren {
  readonly #entries = new Map<string, Entry>();

  view(): {
    id: string;
    name: string;
    status:
      | "pending"
      | "running"
      | "paused"
      | "completed"
      | "failed"
      | "stopped";
    background?: boolean;
    model?: string;
    output?: string;
    summary?: string;
  }[] {
    return Array.from(this.#entries.values(), (entry) => ({ ...entry.task }));
  }

  see(event: Event, root: string): boolean {
    if (event.kind === "task_started") {
      if (event.taskType !== "agent" || event.ambient) {
        return false;
      }
      if (event.sessionId !== root && !this.#at(address(event.sessionId, []))) {
        return false;
      }
      const id = address(event.sessionId, event.agentPath, event.taskId);
      const call = address(
        event.sessionId,
        event.agentPath,
        event.toolCallId ?? event.taskId,
      );
      this.#entries.delete(id);
      this.#entries.set(id, {
        task: {
          id,
          name: preview(
            event.description?.trim() || event.nativeType || event.taskId,
          ),
          status: "running",
          ...(event.background === undefined
            ? {}
            : { background: event.background }),
          ...(event.model ? { model: event.model } : {}),
        },
        address: event.childSessionId
          ? address(event.childSessionId, [])
          : call,
        ...(event.toolCallId ? { call } : {}),
      });
      if (this.#entries.size > 24) {
        this.#entries.delete(this.#entries.keys().next().value!);
      }
      return true;
    }
    if (!this.#entries.size) {
      return false;
    }
    if (event.kind === "task_ended" || event.kind === "task_updated") {
      const entry = this.#entries.get(
        address(event.sessionId, event.agentPath, event.taskId),
      );
      if (!entry) {
        return false;
      }
      const task = entry.task;
      if (event.kind === "task_updated") {
        if (
          event.status === "running" &&
          ["completed", "failed", "stopped"].includes(task.status)
        ) {
          delete task.output;
          delete task.summary;
          delete entry.message;
          delete entry.terminalOutput;
        }
        if (event.status) {
          task.status = event.status;
        }
        if (event.background !== undefined) {
          task.background = event.background;
        }
        if (event.description?.trim()) {
          task.name = preview(event.description);
        }
        if (event.error) {
          task.summary = preview(event.error);
        }
      } else {
        task.status = event.status;
        if (event.output) {
          task.output = preview(event.output);
          entry.terminalOutput = true;
        }
        if (event.summary) {
          task.summary = preview(event.summary);
        }
      }
      return true;
    }
    if (event.kind === "tool_call_ended" && event.content) {
      const call = address(event.sessionId, event.agentPath, event.callId);
      for (const entry of this.#entries.values()) {
        if (entry.call !== call || entry.task.background || entry.task.output) {
          continue;
        }
        const text = event.content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n");
        if (!text) {
          return false;
        }
        entry.task.output = preview(text);
        return true;
      }
    }
    if (event.kind !== "model" && event.kind !== "text_delta") {
      return false;
    }
    const entry = this.#at(address(event.sessionId, event.agentPath));
    if (!entry) {
      return false;
    }
    if (event.kind === "model") {
      entry.task.model = event.model;
    } else {
      if (entry.terminalOutput || !event.text) {
        return false;
      }
      const previous =
        event.messageId && event.messageId !== entry.message
          ? ""
          : (entry.task.output ?? "");
      if (event.messageId) {
        entry.message = event.messageId;
      }
      entry.task.output = preview(previous + event.text);
    }
    return true;
  }

  #at(key: string): Entry | undefined {
    for (const entry of this.#entries.values()) {
      if (entry.address === key) return entry;
    }
    return undefined;
  }
}

/** One native child's sanitized step history. sourceSeq belongs to the
 * transport and may reset on reconnect; seq here tracks visible changes. */
import type { Event } from "@botiverse/oar";
import type {
  NativeChildStep,
  NativeChildTruncationReason,
  NativeChildView,
} from "@yuki/client-contracts";
import { redactJsonValue, sanitizeSecretText } from "../redact";

export const DEFAULT_STEP_LIMITS = {
  maxSteps: 200,
  maxStepTextChars: 8_000,
  maxToolInputChars: 4_000,
  maxToolOutputChars: 4_000,
  maxTotalBytes: 128 * 1024,
};

export type NativeChildStepLimits = Readonly<typeof DEFAULT_STEP_LIMITS>;

function sanitizeToolInput(
  raw: string | undefined,
  maxChars: number,
): { value: unknown; truncated: boolean } | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    const cleaned = redactJsonValue(parsed, {
      maxDepth: 8,
      maxArrayLength: 64,
    });
    const serialized = JSON.stringify(cleaned);
    if (serialized.length <= maxChars) {
      return { value: cleaned, truncated: false };
    }
    return {
      value: {
        input: `${serialized.slice(0, maxChars - 1)}…`,
        truncated: true,
      },
      truncated: true,
    };
  } catch {
    const cleaned = sanitizeSecretText(raw);
    if (cleaned.length <= maxChars) {
      return { value: cleaned, truncated: false };
    }
    return {
      value: `${cleaned.slice(0, maxChars - 1)}…`,
      truncated: true,
    };
  }
}

function utf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export class NativeChildSteps {
  readonly #rawToolInputs = new Map<string, string>();
  #approxBytes: number;
  readonly steps: NativeChildStep[];
  readonly truncationReasons: Set<NativeChildTruncationReason>;
  seq: number;
  rounds: number;

  constructor(
    private readonly limits: NativeChildStepLimits,
    snapshot?: Pick<NativeChildSteps, "seq" | "rounds"> & {
      readonly steps: readonly NativeChildStep[];
      readonly truncationReasons: readonly NativeChildTruncationReason[];
    },
  ) {
    this.steps = snapshot?.steps.map((step) => ({ ...step })) ?? [];
    this.rounds = snapshot?.rounds ?? 1;
    this.seq = snapshot?.seq ?? 1;
    this.truncationReasons = new Set(snapshot?.truncationReasons);
    this.#approxBytes = utf8Bytes(this.steps);
  }

  clearToolInputs(): void {
    this.#rawToolInputs.clear();
  }

  truncate(reason: NativeChildTruncationReason): boolean {
    if (this.truncationReasons.has(reason)) return false;
    this.truncationReasons.add(reason);
    this.seq += 1;
    return true;
  }

  #tryPushStep(step: NativeChildStep): boolean {
    if (this.steps.length >= this.limits.maxSteps) {
      this.truncate("step_limit");
      return false;
    }
    const cost = utf8Bytes(step) + 1;
    if (this.#approxBytes + cost > this.limits.maxTotalBytes) {
      this.truncate("size_limit");
      return false;
    }
    this.steps.push(step);
    this.#approxBytes += cost;
    return true;
  }

  appendStatus(
    status: NativeChildView["status"],
    at: number,
    summary?: string,
    model?: string,
  ): void {
    this.seq += 1;
    const step: Extract<NativeChildStep, { kind: "status" }> = {
      seq: this.seq,
      round: this.rounds,
      at,
      kind: "status",
      status,
      ...(summary ? { summary } : {}),
      ...(model ? { model } : {}),
    };
    this.#tryPushStep(step);
  }

  lastText(): Extract<NativeChildStep, { kind: "text" }> | undefined {
    const last = this.steps[this.steps.length - 1];
    if (last?.kind === "text" && last.round === this.rounds) return last;
    return undefined;
  }

  appendText(text: string, at: number, mergeWithLast: boolean): void {
    const last = mergeWithLast ? this.lastText() : undefined;
    if (last !== undefined) {
      const beforeBytes = utf8Bytes(last);
      const remainingChars = Math.max(
        0,
        this.limits.maxStepTextChars - last.text.length,
      );
      const remainingBytes = Math.max(
        0,
        this.limits.maxTotalBytes - this.#approxBytes,
      );
      if (remainingChars === 0 || remainingBytes <= 4) {
        const hitBudget = remainingBytes <= 4;
        if (!last.truncated) {
          last.truncated = true;
          this.seq += 1;
          last.seq = this.seq;
          const afterBytes = utf8Bytes(last);
          this.#approxBytes += Math.max(0, afterBytes - beforeBytes);
        }
        if (hitBudget) this.truncate("size_limit");
        return;
      }
      let slice =
        text.length > remainingChars ? text.slice(0, remainingChars) : text;
      const clippedByStep = text.length > remainingChars;
      let clippedByBudget = false;
      while (
        slice.length > 0 &&
        Buffer.byteLength(slice, "utf8") > remainingBytes
      ) {
        slice = slice.slice(0, Math.floor(slice.length / 2));
        clippedByBudget = true;
      }
      const clipped = clippedByStep || clippedByBudget;
      if (slice.length > 0 || (clipped && !last.truncated)) {
        last.text += slice;
        if (clipped) last.truncated = true;
        this.seq += 1;
        last.seq = this.seq;
        const afterBytes = utf8Bytes(last);
        this.#approxBytes += Math.max(0, afterBytes - beforeBytes);
      }
      if (clippedByBudget) this.truncate("size_limit");
      return;
    }

    let body = text;
    let clippedByStep = false;
    let clippedByBudget = false;
    if (body.length > this.limits.maxStepTextChars) {
      body = body.slice(0, this.limits.maxStepTextChars);
      clippedByStep = true;
    }
    const remainingBytes = Math.max(
      0,
      this.limits.maxTotalBytes - this.#approxBytes - 96,
    );
    if (remainingBytes <= 0) {
      this.truncate("size_limit");
      return;
    }
    while (
      body.length > 0 &&
      Buffer.byteLength(body, "utf8") > remainingBytes
    ) {
      body = body.slice(0, Math.floor(body.length / 2));
      clippedByBudget = true;
    }
    if (body.length === 0) {
      this.truncate("size_limit");
      return;
    }
    const clipped = clippedByStep || clippedByBudget;
    this.seq += 1;
    const step: Extract<NativeChildStep, { kind: "text" }> = {
      seq: this.seq,
      round: this.rounds,
      at,
      kind: "text",
      text: body,
      ...(clipped ? { truncated: true } : {}),
    };
    const pushed = this.#tryPushStep(step);
    if (pushed && clippedByBudget) this.truncate("size_limit");
  }

  #findToolStep(
    callId: string,
  ): Extract<NativeChildStep, { kind: "tool" }> | undefined {
    for (let i = this.steps.length - 1; i >= 0; i--) {
      const step = this.steps[i]!;
      if (
        step.kind === "tool" &&
        step.callId === callId &&
        step.round === this.rounds
      ) {
        return step;
      }
    }
    return undefined;
  }

  observeTool(
    event: Extract<
      Event,
      {
        kind:
          | "tool_call_started"
          | "tool_call_input"
          | "tool_call_input_delta"
          | "tool_call_ended";
      }
    >,
    at: number,
  ): void {
    switch (event.kind) {
      case "tool_call_started": {
        if (event.input !== undefined) {
          this.#rawToolInputs.set(event.callId, event.input);
        }
        const sanitized = sanitizeToolInput(
          event.input,
          this.limits.maxToolInputChars,
        );
        this.seq += 1;
        const step: Extract<NativeChildStep, { kind: "tool" }> = {
          seq: this.seq,
          round: this.rounds,
          at,
          kind: "tool",
          callId: event.callId,
          name: event.tool,
          ...(sanitized === undefined ? {} : { input: sanitized.value }),
          status: "running",
        };
        this.#tryPushStep(step);
        return;
      }
      case "tool_call_input": {
        const cappedRaw =
          event.input.length > this.limits.maxToolInputChars * 2
            ? event.input.slice(0, this.limits.maxToolInputChars * 2)
            : event.input;
        this.#rawToolInputs.set(event.callId, cappedRaw);
        const step = this.#findToolStep(event.callId);
        if (step !== undefined) {
          this.#applyToolInput(step, event.input);
        }
        return;
      }
      case "tool_call_input_delta": {
        const prevRaw = this.#rawToolInputs.get(event.callId) ?? "";
        const nextRaw =
          prevRaw.length >= this.limits.maxToolInputChars * 2
            ? prevRaw
            : prevRaw + event.delta;
        this.#rawToolInputs.set(event.callId, nextRaw);
        const step = this.#findToolStep(event.callId);
        if (step !== undefined) {
          this.#applyToolInput(step, nextRaw);
        }
        return;
      }
      case "tool_call_ended": {
        this.#rawToolInputs.delete(event.callId);
        let step = this.#findToolStep(event.callId);
        const beforeBytes = step === undefined ? 0 : utf8Bytes(step);
        const rawOutput = (event.content ?? [])
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n");
        let output = rawOutput === "" ? "" : sanitizeSecretText(rawOutput);
        let outputTruncated = false;
        let hitTotalBudget = false;
        if (output.length > this.limits.maxToolOutputChars) {
          output = output.slice(0, this.limits.maxToolOutputChars);
          outputTruncated = true;
        }
        const remainingBytes = Math.max(
          0,
          this.limits.maxTotalBytes - (this.#approxBytes - beforeBytes) - 256,
        );
        if (
          output.length > 0 &&
          Buffer.byteLength(output, "utf8") > remainingBytes
        ) {
          outputTruncated = true;
          hitTotalBudget = true;
          while (
            output.length > 0 &&
            Buffer.byteLength(output, "utf8") > remainingBytes
          ) {
            output = output.slice(0, Math.floor(output.length / 2));
          }
        }
        const status: "completed" | "failed" =
          event.result === "failed" ? "failed" : "completed";
        if (step === undefined) {
          this.seq += 1;
          step = {
            seq: this.seq,
            round: this.rounds,
            at,
            kind: "tool",
            callId: event.callId,
            name: event.callId,
            status,
            ...(output !== "" ? { output } : {}),
            ...(outputTruncated ? { outputTruncated: true } : {}),
            ...(event.exitCode === undefined
              ? {}
              : { exitCode: event.exitCode }),
          };
          this.#tryPushStep(step);
        } else {
          step.status = status;
          if (output !== "") step.output = output;
          if (outputTruncated) step.outputTruncated = true;
          if (event.exitCode !== undefined) step.exitCode = event.exitCode;
          this.seq += 1;
          step.seq = this.seq;
          const afterBytes = utf8Bytes(step);
          this.#approxBytes = Math.max(
            0,
            this.#approxBytes + (afterBytes - beforeBytes),
          );
        }
        if (hitTotalBudget) this.truncate("size_limit");
        return;
      }
    }
  }

  #applyToolInput(
    step: Extract<NativeChildStep, { kind: "tool" }>,
    rawInput: string,
  ): void {
    const beforeBytes = utf8Bytes(step);
    const baseBytes = Math.max(0, this.#approxBytes - beforeBytes);
    const sanitized = sanitizeToolInput(
      rawInput,
      this.limits.maxToolInputChars,
    );
    let hitTotalBudget = false;
    if (sanitized !== undefined) {
      const candidate: Extract<NativeChildStep, { kind: "tool" }> = {
        ...step,
        input: sanitized.value,
      };
      if (baseBytes + utf8Bytes(candidate) <= this.limits.maxTotalBytes) {
        step.input = sanitized.value;
      } else {
        hitTotalBudget = true;
        const serialized =
          typeof sanitized.value === "string"
            ? sanitized.value
            : JSON.stringify(sanitized.value);
        let clipped = serialized;
        while (
          clipped.length > 0 &&
          baseBytes +
            utf8Bytes({
              ...step,
              input: { input: `${clipped}…`, truncated: true },
            }) >
            this.limits.maxTotalBytes
        ) {
          clipped = clipped.slice(0, Math.floor(clipped.length / 2));
        }
        if (clipped.length > 0) {
          step.input = { input: `${clipped}…`, truncated: true };
        }
      }
    }
    this.seq += 1;
    step.seq = this.seq;
    this.#approxBytes = Math.max(0, baseBytes + utf8Bytes(step));
    if (hitTotalBudget) this.truncate("size_limit");
  }
}

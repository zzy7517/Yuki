/** One native child's sanitized step history. sourceSeq belongs to the
 * transport and may reset on reconnect; seq here tracks visible changes. */
import type { Event } from "./runtime-contracts";
import type {
  NativeChildStep,
  NativeChildTruncationReason,
  NativeChildView,
} from "@yuki/client-contracts";
import { redactJsonValue, sanitizeSecretText } from "../redact";

export const DEFAULT_STEP_LIMITS = {
  maxSteps: 200,
  maxStepTextChars: 8000,
  maxToolInputChars: 4000,
  maxToolOutputChars: 4000,
  maxTotalBytes: 128 * 1024,
};

export type NativeChildStepLimits = Readonly<typeof DEFAULT_STEP_LIMITS>;

function sanitizeToolInput(
  raw: string | undefined,
  maxChars: number,
): { value: unknown; truncated: boolean } | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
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
  readonly #limits: NativeChildStepLimits;
  readonly #rawToolInputs = new Map<string, string>();
  #approxBytes: number;
  readonly steps: NativeChildStep[];
  readonly truncationReasons: Set<NativeChildTruncationReason>;
  seq: number;
  rounds: number;

  constructor(
    limits: NativeChildStepLimits,
    snapshot?: Pick<NativeChildSteps, "seq" | "rounds"> & {
      readonly steps: readonly NativeChildStep[];
      readonly truncationReasons: readonly NativeChildTruncationReason[];
    },
  ) {
    this.#limits = limits;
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
    if (this.truncationReasons.has(reason)) {
      return false;
    }
    this.truncationReasons.add(reason);
    this.seq += 1;
    return true;
  }

  #maxFittingLength(
    maxLength: number,
    fits: (length: number) => boolean,
  ): number {
    if (maxLength < 0 || !fits(0)) {
      return -1;
    }
    let lo = 0;
    let hi = maxLength;
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      if (fits(mid)) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo;
  }

  #tryPushStep(step: NativeChildStep): boolean {
    if (this.steps.length >= this.#limits.maxSteps) {
      this.truncate("step_limit");
      return false;
    }
    const cost = utf8Bytes(step) + (this.steps.length === 0 ? 0 : 1);
    if (this.#approxBytes + cost > this.#limits.maxTotalBytes) {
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
      ...(summary !== undefined && summary !== "" ? { summary } : {}),
      ...(model !== undefined && model !== "" ? { model } : {}),
    };
    this.#tryPushStep(step);
  }

  lastText(): Extract<NativeChildStep, { kind: "text" }> | undefined {
    const last = this.steps[this.steps.length - 1];
    if (last?.kind === "text" && last.round === this.rounds) {
      return last;
    }
    return undefined;
  }

  appendText(text: string, at: number, mergeWithLast: boolean): void {
    if (text.length === 0) {
      return;
    }
    const last = mergeWithLast ? this.lastText() : undefined;
    if (last !== undefined) {
      const beforeBytes = utf8Bytes(last);
      const baseBytes = Math.max(0, this.#approxBytes - beforeBytes);
      const nextSeq = this.seq + 1;
      const remainingChars = Math.max(
        0,
        this.#limits.maxStepTextChars - last.text.length,
      );
      const maxSlice =
        text.length > remainingChars ? text.slice(0, remainingChars) : text;
      const clippedByStep = text.length > remainingChars;
      const candidateFor = (
        slice: string,
        truncated: boolean,
      ): Extract<NativeChildStep, { kind: "text" }> => ({
        ...last,
        seq: nextSeq,
        text: last.text + slice,
        ...(truncated || last.truncated === true ? { truncated: true } : {}),
      });
      const fits = (slice: string, truncated: boolean): boolean =>
        baseBytes + utf8Bytes(candidateFor(slice, truncated)) <=
        this.#limits.maxTotalBytes;

      if (maxSlice.length === 0) {
        if (last.truncated !== true) {
          if (fits("", true)) {
            last.truncated = true;
            this.seq = nextSeq;
            last.seq = nextSeq;
            this.#approxBytes = baseBytes + utf8Bytes(last);
          } else {
            this.truncate("size_limit");
          }
        }
        return;
      }

      if (fits(maxSlice, clippedByStep)) {
        last.text += maxSlice;
        if (clippedByStep) {
          last.truncated = true;
        }
        this.seq = nextSeq;
        last.seq = nextSeq;
        this.#approxBytes = baseBytes + utf8Bytes(last);
        return;
      }

      const fittedLen = this.#maxFittingLength(maxSlice.length - 1, (len) =>
        fits(maxSlice.slice(0, len), true),
      );
      if (fittedLen > 0) {
        last.text += maxSlice.slice(0, fittedLen);
        last.truncated = true;
        this.seq = nextSeq;
        last.seq = nextSeq;
        this.#approxBytes = baseBytes + utf8Bytes(last);
      } else if (fittedLen === 0 && last.truncated !== true) {
        last.truncated = true;
        this.seq = nextSeq;
        last.seq = nextSeq;
        this.#approxBytes = baseBytes + utf8Bytes(last);
      }
      this.truncate("size_limit");
      return;
    }

    if (this.steps.length >= this.#limits.maxSteps) {
      this.truncate("step_limit");
      return;
    }
    const maxBody =
      text.length > this.#limits.maxStepTextChars
        ? text.slice(0, this.#limits.maxStepTextChars)
        : text;
    const clippedByStep = text.length > this.#limits.maxStepTextChars;
    const commaCost = this.steps.length === 0 ? 0 : 1;
    const nextSeq = this.seq + 1;
    const stepFor = (
      body: string,
      truncated: boolean,
    ): Extract<NativeChildStep, { kind: "text" }> => ({
      seq: nextSeq,
      round: this.rounds,
      at,
      kind: "text",
      text: body,
      ...(truncated ? { truncated: true } : {}),
    });
    const fitsNew = (body: string, truncated: boolean): boolean =>
      this.#approxBytes + commaCost + utf8Bytes(stepFor(body, truncated)) <=
      this.#limits.maxTotalBytes;

    let body = maxBody;
    let clippedByBudget = false;
    if (!fitsNew(maxBody, clippedByStep)) {
      const fittedLen = this.#maxFittingLength(maxBody.length - 1, (len) =>
        fitsNew(maxBody.slice(0, len), true),
      );
      if (fittedLen <= 0) {
        this.truncate("size_limit");
        return;
      }
      body = maxBody.slice(0, fittedLen);
      clippedByBudget = true;
    }
    this.seq = nextSeq;
    const pushed = this.#tryPushStep(
      stepFor(body, clippedByStep || clippedByBudget),
    );
    if (pushed && clippedByBudget) {
      this.truncate("size_limit");
    }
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
          this.#limits.maxToolInputChars,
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
          event.input.length > this.#limits.maxToolInputChars * 2
            ? event.input.slice(0, this.#limits.maxToolInputChars * 2)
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
          prevRaw.length >= this.#limits.maxToolInputChars * 2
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
        const existing = this.#findToolStep(event.callId);
        const rawOutput = (event.content ?? [])
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n");
        let output = rawOutput === "" ? "" : sanitizeSecretText(rawOutput);
        let outputTruncated = false;
        let hitTotalBudget = false;
        if (output.length > this.#limits.maxToolOutputChars) {
          output = output.slice(0, this.#limits.maxToolOutputChars);
          outputTruncated = true;
        }
        const status: "completed" | "failed" =
          event.result === "failed" ? "failed" : "completed";

        if (existing === undefined) {
          if (this.steps.length >= this.#limits.maxSteps) {
            this.truncate("step_limit");
            return;
          }
          const commaCost = this.steps.length === 0 ? 0 : 1;
          const nextSeq = this.seq + 1;
          const stepFor = (
            out: string,
            outTrunc: boolean,
          ): Extract<NativeChildStep, { kind: "tool" }> => ({
            seq: nextSeq,
            round: this.rounds,
            at,
            kind: "tool",
            callId: event.callId,
            name: event.callId,
            status,
            ...(out !== "" ? { output: out } : {}),
            ...(outTrunc ? { outputTruncated: true } : {}),
            ...(event.exitCode === undefined
              ? {}
              : { exitCode: event.exitCode }),
          });
          const fitsNew = (out: string, outTrunc: boolean): boolean =>
            this.#approxBytes + commaCost + utf8Bytes(stepFor(out, outTrunc)) <=
            this.#limits.maxTotalBytes;
          if (!fitsNew(output, outputTruncated) && output.length > 0) {
            hitTotalBudget = true;
            const fittedLen = this.#maxFittingLength(output.length - 1, (len) =>
              fitsNew(output.slice(0, len), true),
            );
            if (fittedLen > 0) {
              output = output.slice(0, fittedLen);
              outputTruncated = true;
            } else if (fittedLen === 0) {
              output = "";
              outputTruncated = true;
            } else {
              output = "";
              outputTruncated = false;
            }
          }
          this.seq = nextSeq;
          const pushed = this.#tryPushStep(stepFor(output, outputTruncated));
          if (pushed && hitTotalBudget) {
            this.truncate("size_limit");
          }
          return;
        }

        const beforeBytes = utf8Bytes(existing);
        const baseBytes = Math.max(0, this.#approxBytes - beforeBytes);
        const nextSeq = this.seq + 1;
        const candidateFor = (
          out: string,
          outTrunc: boolean,
        ): Extract<NativeChildStep, { kind: "tool" }> => ({
          ...existing,
          seq: nextSeq,
          status,
          ...(out !== "" ? { output: out } : {}),
          ...(outTrunc ? { outputTruncated: true } : {}),
          ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
        });
        const fitsUpdate = (out: string, outTrunc: boolean): boolean =>
          baseBytes + utf8Bytes(candidateFor(out, outTrunc)) <=
          this.#limits.maxTotalBytes;

        if (!fitsUpdate(output, outputTruncated) && output.length > 0) {
          hitTotalBudget = true;
          const fittedLen = this.#maxFittingLength(output.length - 1, (len) =>
            fitsUpdate(output.slice(0, len), true),
          );
          if (fittedLen > 0) {
            output = output.slice(0, fittedLen);
            outputTruncated = true;
          } else if (fittedLen === 0) {
            output = "";
            outputTruncated = true;
          } else {
            output = "";
            outputTruncated = false;
          }
        }
        existing.status = status;
        if (output !== "") {
          existing.output = output;
        }
        if (outputTruncated) {
          existing.outputTruncated = true;
        }
        if (event.exitCode !== undefined) {
          existing.exitCode = event.exitCode;
        }
        this.seq = nextSeq;
        existing.seq = nextSeq;
        this.#approxBytes = Math.max(0, baseBytes + utf8Bytes(existing));
        if (hitTotalBudget) {
          this.truncate("size_limit");
        }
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
    const nextSeq = this.seq + 1;
    const sanitized = sanitizeToolInput(
      rawInput,
      this.#limits.maxToolInputChars,
    );
    let hitTotalBudget = false;
    if (sanitized !== undefined) {
      const candidate: Extract<NativeChildStep, { kind: "tool" }> = {
        ...step,
        seq: nextSeq,
        input: sanitized.value,
      };
      if (baseBytes + utf8Bytes(candidate) <= this.#limits.maxTotalBytes) {
        step.input = sanitized.value;
      } else {
        hitTotalBudget = true;
        const serialized =
          typeof sanitized.value === "string"
            ? sanitized.value
            : JSON.stringify(sanitized.value);
        const fittedLen = this.#maxFittingLength(
          serialized.length,
          (len) =>
            len === 0 ||
            baseBytes +
              utf8Bytes({
                ...step,
                seq: nextSeq,
                input: {
                  input: `${serialized.slice(0, len)}…`,
                  truncated: true,
                },
              }) <=
              this.#limits.maxTotalBytes,
        );
        if (fittedLen > 0) {
          step.input = {
            input: `${serialized.slice(0, fittedLen)}…`,
            truncated: true,
          };
        }
      }
    }
    this.seq = nextSeq;
    step.seq = nextSeq;
    this.#approxBytes = Math.max(0, baseBytes + utf8Bytes(step));
    if (hitTotalBudget) {
      this.truncate("size_limit");
    }
  }
}

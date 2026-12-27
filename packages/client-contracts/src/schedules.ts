/**
 * Schedules: user-configured recurring independent sessions, and their run history.
 *
 * Each schedule targets a project directory on either the local machine or an SSH remote machine.
 * Local schedules run on the host; SSH-machine schedules sync to that machine's remote daemon so
 * they fire independently even while the local host is offline, and sync their runs back into
 * standalone conversations and the Inbox on reconnect.
 */

export const SCHEDULE_STATUSES = ["active", "paused", "completed"] as const;
export type ScheduleStatus = (typeof SCHEDULE_STATUSES)[number];

export const SCHEDULE_ISOLATIONS = ["local", "worktree"] as const;
export type ScheduleIsolation = (typeof SCHEDULE_ISOLATIONS)[number];

export const SCHEDULE_RUN_STATUSES = [
  "running",
  "succeeded",
  "failed",
] as const;
export type ScheduleRunStatus = (typeof SCHEDULE_RUN_STATUSES)[number];

export const SCHEDULE_RUN_TRIGGERS = ["schedule", "manual"] as const;
export type ScheduleRunTrigger = (typeof SCHEDULE_RUN_TRIGGERS)[number];

export const SCHEDULE_CREATOR_KINDS = ["user", "agent"] as const;
export type ScheduleCreatorKind = (typeof SCHEDULE_CREATOR_KINDS)[number];

export interface ScheduleCronPreset {
  readonly id: string;
  readonly cron: string;
}

export const SCHEDULE_CRON_PRESETS: readonly ScheduleCronPreset[] = [
  { id: "everyMinute", cron: "* * * * *" },
  { id: "everyHour", cron: "0 * * * *" },
  { id: "dailyAtNine", cron: "0 9 * * *" },
  { id: "weekdaysAtNine", cron: "0 9 * * 1-5" },
  { id: "mondaysAtNine", cron: "0 9 * * 1" },
];

export interface ScheduleView {
  id: string;
  name: string;
  prompt: string;
  projectId: string;
  directoryId: string;
  machineId: string;
  cwd: string;
  agentId: string | null;
  runtimeId: string | null;
  model: string | null;
  thinkingLevel: string | null;
  cron: string;
  timezone: string;
  isolation: ScheduleIsolation;
  archiveOnFinish: boolean;
  maxRuns: number | null;
  status: ScheduleStatus;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastRunStatus: ScheduleRunStatus | null;
  runCount: number;
  pausedAt: number | null;
  lastError: string | null;
  remoteSyncedAt: number | null;
  createdByKind?: ScheduleCreatorKind;
  createdByAgentId?: string | null;
  createdByConversationId?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ScheduleRunView {
  id: string;
  scheduleId: string;
  trigger: ScheduleRunTrigger;
  scheduledFor: number;
  startedAt: number;
  finishedAt: number | null;
  status: ScheduleRunStatus;
  conversationId: string | null;
  agentId: string | null;
  runtimeId: string | null;
  cwd: string | null;
  output: string | null;
  error: string | null;
}

export interface ScheduleCreateInput {
  name?: string;
  prompt: string;
  projectId: string;
  directoryId?: string;
  agentId?: string | null;
  runtimeId?: string | null;
  model?: string | null;
  thinkingLevel?: string | null;
  cron: string;
  timezone?: string;
  isolation?: ScheduleIsolation;
  archiveOnFinish?: boolean;
  maxRuns?: number | null;
}

export interface ScheduleUpdateInput {
  id: string;
  name?: string;
  prompt?: string;
  projectId?: string;
  directoryId?: string;
  agentId?: string | null;
  runtimeId?: string | null;
  model?: string | null;
  thinkingLevel?: string | null;
  cron?: string;
  timezone?: string;
  isolation?: ScheduleIsolation;
  archiveOnFinish?: boolean;
  maxRuns?: number | null;
}

export interface ScheduleArgs {
  create: ScheduleCreateInput;
  update: ScheduleUpdateInput;
  pause: { id: string };
  resume: { id: string };
  delete: { id: string };
  runNow: { id: string };
  runs: { id: string; limit?: number };
}

export interface ScheduleResults {
  create: { schedule: ScheduleView };
  update: { schedule: ScheduleView };
  pause: { schedule: ScheduleView };
  resume: { schedule: ScheduleView };
  delete: { deleted: boolean };
  runNow: { schedule: ScheduleView; run: ScheduleRunView | null };
  runs: { runs: ScheduleRunView[] };
}

export interface ScheduleSections {
  list: ScheduleView[];
}

/** Schedule definition synced to an SSH remote daemon for independent triggering. */
export interface RemoteScheduleSpec {
  /** Stable host identifiers for attributing a late result, absent on older hosts. */
  owner?: { projectId: string; directoryId: string; agentId: string | null };
  id: string;
  name: string;
  prompt: string;
  cwd: string;
  runtimeId: string;
  model: string | null;
  thinkingLevel: string | null;
  /** Optional isolated account profile reference for the scheduled runtime. */
  profile?: {
    readonly id: string;
    readonly sharedHostAssets?: boolean;
  } | null;
  cron: string;
  timezone: string;
  isolation: ScheduleIsolation;
  archiveOnFinish: boolean;
  maxRuns: number | null;
  status: ScheduleStatus;
  nextRunAt: number | null;
  runCount: number;
  updatedAt: number;
}

/** Run record produced independently by an SSH remote daemon and pulled by the host. */
export interface RemoteScheduleRun {
  /** Account used at claim time. Null means default, absent on old daemons. */
  readonly profileId?: string | null;
  /** Immutable claim-time fields. Older daemons omit the snapshot. */
  definition?: Pick<
    RemoteScheduleSpec,
    | "name"
    | "prompt"
    | "cwd"
    | "cron"
    | "timezone"
    | "maxRuns"
    | "archiveOnFinish"
    | "owner"
  >;
  id: string;
  scheduleId: string;
  trigger: ScheduleRunTrigger;
  scheduledFor: number;
  startedAt: number;
  finishedAt: number | null;
  status: ScheduleRunStatus;
  runtimeId: string;
  cwd: string;
  nativeSessionId: string | null;
  output: string | null;
  error: string | null;
  targetGone: boolean;
  nextRunAt: number | null;
  scheduleStatus: ScheduleStatus;
  runCount: number;
}

/* ------------------------------------------------------------------ cron engine */

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const FALLBACK_LOOKBACK_MS = 2 * 60 * MINUTE_MS;
const GREGORIAN_CYCLE_DAYS = 146_097;

export interface ParsedCronField {
  readonly isWildcard: boolean;
  readonly values: ReadonlySet<number>;
}

export interface ParsedCronExpression {
  readonly minute: ParsedCronField;
  readonly hour: ParsedCronField;
  readonly dayOfMonth: ParsedCronField;
  readonly month: ParsedCronField;
  readonly dayOfWeek: ParsedCronField;
}

const FIELD_BOUNDS: readonly {
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly wrapSeven?: boolean;
}[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day-of-week", min: 0, max: 7, wrapSeven: true },
];

function parseNonNegativeInt(raw: string): number | null {
  if (!/^\d+$/u.test(raw)) {
    return null;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) ? value : null;
}

function parseField(
  raw: string,
  bounds: {
    readonly name: string;
    readonly min: number;
    readonly max: number;
    readonly wrapSeven?: boolean;
  },
): ParsedCronField | string {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return `Empty ${bounds.name} field`;
  }
  const values = new Set<number>();
  const isWildcard = trimmed === "*";
  const parts = trimmed.split(",");

  for (const part of parts) {
    if (part === "") {
      return `Empty list entry in ${bounds.name} field`;
    }
    const slashParts = part.split("/");
    if (slashParts.length > 2) {
      return `Invalid step syntax '${part}' in ${bounds.name} field`;
    }

    const base = slashParts[0]!;
    let step = 1;
    if (slashParts.length === 2) {
      const parsedStep = parseNonNegativeInt(slashParts[1]!);
      if (parsedStep === null || parsedStep <= 0) {
        return `Invalid step '${slashParts[1]!}' in ${bounds.name} field`;
      }
      step = parsedStep;
    }

    let start: number;
    let end: number;
    if (base === "*") {
      start = bounds.min;
      end = bounds.wrapSeven === true ? 6 : bounds.max;
    } else if (base.includes("-")) {
      const rangeParts = base.split("-");
      if (rangeParts.length !== 2) {
        return `Invalid range '${base}' in ${bounds.name} field`;
      }
      const lo = parseNonNegativeInt(rangeParts[0]!);
      const hi = parseNonNegativeInt(rangeParts[1]!);
      if (
        lo === null ||
        hi === null ||
        lo < bounds.min ||
        hi > bounds.max ||
        lo > hi
      ) {
        return `Range '${base}' out of bounds in ${bounds.name} field`;
      }
      start = lo;
      end = hi;
    } else {
      if (slashParts.length === 2) {
        return `Step '${part}' requires '*' or a range in ${bounds.name} field`;
      }
      const single = parseNonNegativeInt(base);
      if (single === null || single < bounds.min || single > bounds.max) {
        return `Value '${base}' out of bounds in ${bounds.name} field`;
      }
      start = single;
      end = single;
    }

    for (let current = start; current <= end; current += step) {
      values.add(bounds.wrapSeven === true && current === 7 ? 0 : current);
    }
  }

  if (values.size === 0) {
    return `No matching values in ${bounds.name} field`;
  }
  return { isWildcard, values };
}

export function parseCronExpression(expression: string): ParsedCronExpression {
  const tokens = expression.trim().split(/\s+/u);
  if (tokens.length !== 5) {
    throw new Error(
      `Cron expression must have 5 fields (got ${String(tokens.length)})`,
    );
  }
  const fields: ParsedCronField[] = [];
  for (let index = 0; index < 5; index++) {
    const parsed = parseField(tokens[index]!, FIELD_BOUNDS[index]!);
    if (typeof parsed === "string") {
      throw new TypeError(parsed);
    }
    fields.push(parsed);
  }
  return {
    minute: fields[0]!,
    hour: fields[1]!,
    dayOfMonth: fields[2]!,
    month: fields[3]!,
    dayOfWeek: fields[4]!,
  };
}

export function validateCronExpression(expression: string): string | null {
  try {
    parseCronExpression(expression);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export function validateScheduleTimezone(timezone: string): string | null {
  const trimmed = timezone.trim();
  if (trimmed === "") {
    return "Timezone is required";
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed }).format(new Date(0));
    return null;
  } catch {
    return `Invalid timezone: ${trimmed}`;
  }
}

function createOffsetReader(timeZone: string): (timeMs: number) => number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    timeZoneName: "longOffset",
  });
  return (timeMs: number): number => {
    const part = formatter
      .formatToParts(timeMs)
      .find((entry) => entry.type === "timeZoneName");
    const zone = part?.value ?? "GMT";
    if (zone === "GMT" || zone === "UTC") {
      return 0;
    }
    const sign = zone[3] === "-" ? -1 : 1;
    const segments = zone.slice(4).split(":").map(Number);
    const hours = segments[0] ?? 0;
    const minutes = segments[1] ?? 0;
    const seconds = segments[2] ?? 0;
    return Math.floor(sign * (hours * 60 + minutes + seconds / 60)) * MINUTE_MS;
  };
}

function findOffsetChange(
  start: number,
  end: number,
  offset: number,
  readOffset: (timeMs: number) => number,
): number {
  let lo = start;
  let hi = end;
  while (hi - lo > MINUTE_MS) {
    const mid = Math.floor((lo + hi) / (2 * MINUTE_MS)) * MINUTE_MS;
    if (readOffset(mid) === offset) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return hi;
}

function matchingMinutesOfDay(cron: ParsedCronExpression): number[] {
  const minutes: number[] = [];
  for (let hour = 0; hour < 24; hour++) {
    if (!cron.hour.values.has(hour)) {
      continue;
    }
    for (let minute = 0; minute < 60; minute++) {
      if (cron.minute.values.has(minute)) {
        minutes.push((hour * 60 + minute) * MINUTE_MS);
      }
    }
  }
  return minutes;
}

/**
 * Computes the next UTC epoch millisecond strictly after `afterMs` matching `expression` in
 * `timezone`. Skips spring-forward DST gaps and fires fall-back repeated wall-clock times once
 * at their first occurrence. Returns null if no occurrence exists within a 400-year cycle.
 */
export function computeNextCronRunAt(
  expression: string,
  timezone: string,
  afterMs: number,
): number | null {
  const tzError = validateScheduleTimezone(timezone);
  if (tzError !== null) {
    throw new Error(tzError);
  }

  const cron = parseCronExpression(expression);
  const wildcardDay = cron.dayOfMonth.isWildcard || cron.dayOfWeek.isWildcard;
  const matchesDate = (
    month: number,
    dayOfMonth: number,
    dayOfWeek: number,
  ): boolean => {
    const domMatch = cron.dayOfMonth.values.has(dayOfMonth);
    const dowMatch = cron.dayOfWeek.values.has(dayOfWeek);
    const dayMatch = wildcardDay ? domMatch && dowMatch : domMatch || dowMatch;
    return cron.month.values.has(month) && dayMatch;
  };
  const matchesUtcDate = (timeMs: number): boolean => {
    const date = new Date(timeMs);
    return matchesDate(
      date.getUTCMonth() + 1,
      date.getUTCDate(),
      date.getUTCDay(),
    );
  };

  const firstMinute = (Math.floor(afterMs / MINUTE_MS) + 1) * MINUTE_MS;
  const firstDay = Math.floor(firstMinute / DAY_MS) * DAY_MS;
  const limit = firstDay + (GREGORIAN_CYCLE_DAYS + 2) * DAY_MS;
  const normalizedTz = timezone.trim();
  const readOffset =
    normalizedTz === "UTC" || normalizedTz === "Etc/UTC"
      ? undefined
      : createOffsetReader(normalizedTz);
  const matchingMinutes = matchingMinutesOfDay(cron);
  if (matchingMinutes.length === 0) {
    return null;
  }

  const findInSegment = (
    segStart: number,
    segEnd: number,
    offset: number,
    skipLocalBefore?: number,
  ): number | null => {
    const localStart = Math.max(
      segStart + offset,
      skipLocalBefore ?? Number.NEGATIVE_INFINITY,
    );
    const localEnd = segEnd + offset;
    if (localStart >= localEnd) {
      return null;
    }
    for (
      let day = Math.floor(localStart / DAY_MS) * DAY_MS;
      day < localEnd;
      day += DAY_MS
    ) {
      if (!matchesUtcDate(day)) {
        continue;
      }
      const minuteOffset = matchingMinutes.find(
        (value) => day + value >= localStart,
      );
      if (minuteOffset !== undefined && day + minuteOffset < localEnd) {
        return day + minuteOffset - offset;
      }
    }
    return null;
  };

  for (let day = firstDay; day < limit; day += DAY_MS) {
    if (
      !matchesUtcDate(day) &&
      (!readOffset ||
        (!matchesUtcDate(day - DAY_MS) && !matchesUtcDate(day + DAY_MS)))
    ) {
      continue;
    }

    const start = Math.max(day, firstMinute);
    const end = day + DAY_MS;
    const startOffset = readOffset?.(start) ?? 0;
    const endOffset = readOffset?.(end - MINUTE_MS) ?? 0;
    // Look back 2h before `start` so fall-back transitions occurring right before `start`
    // (including across the UTC midnight boundary) still skip their repeated local wall-clock hour.
    const lookbackStart = start - FALLBACK_LOOKBACK_MS;
    const lookbackOffset = readOffset?.(lookbackStart) ?? startOffset;
    const firstSkipLocalBefore =
      readOffset && lookbackOffset > startOffset
        ? findOffsetChange(lookbackStart, start, lookbackOffset, readOffset) +
          lookbackOffset
        : undefined;
    const change =
      readOffset && startOffset !== endOffset
        ? findOffsetChange(start, end - MINUTE_MS, startOffset, readOffset)
        : end;

    const first = findInSegment(
      start,
      change,
      startOffset,
      firstSkipLocalBefore,
    );
    if (first !== null) {
      return first;
    }

    if (change < end) {
      // On a fall-back transition (startOffset > endOffset), local times in
      // [change + endOffset, change + startOffset) already occurred before `change`.
      // Skip the repeated wall-clock window so each local schedule fires once.
      const skipLocalBefore =
        startOffset > endOffset ? change + startOffset : undefined;
      const second = findInSegment(change, end, endOffset, skipLocalBefore);
      if (second !== null) {
        return second;
      }
    }
  }

  return null;
}

/** Fast-forwards `nextRunAt` strictly past `nowMs` without replaying missed slots. */
export function advanceCronRunPast(
  expression: string,
  timezone: string,
  currentNextRunAt: number,
  nowMs: number,
): number | null {
  if (currentNextRunAt > nowMs) {
    return currentNextRunAt;
  }
  return computeNextCronRunAt(expression, timezone, nowMs);
}

/**
 * Computes up to `count` upcoming UTC epoch millisecond fire times strictly after `afterMs`.
 */
export function previewNextCronRuns(
  expression: string,
  timezone: string,
  afterMs: number,
  count = 5,
): number[] {
  const limit = Math.max(0, Math.min(20, Math.floor(count)));
  const out: number[] = [];
  let cursor = afterMs;
  for (let i = 0; i < limit; i++) {
    const next = computeNextCronRunAt(expression, timezone, cursor);
    if (next === null) {
      break;
    }
    out.push(next);
    cursor = next;
  }
  return out;
}

const GREGORIAN_EPOCH_MS = Date.UTC(2000, 0, 1);

/**
 * Computes the exact minimum interval (in wall-clock minutes) between any two consecutive
 * occurrences of a 5-field Cron expression across a full 400-year Gregorian cycle.
 * Returns `null` if the expression never matches any calendar date (e.g. Feb 30).
 */
export function minCronIntervalMinutes(expression: string): number | null {
  const cron = parseCronExpression(expression);
  const minutesOfDay: number[] = [];
  for (let hour = 0; hour < 24; hour++) {
    if (!cron.hour.values.has(hour)) {
      continue;
    }
    for (let minute = 0; minute < 60; minute++) {
      if (cron.minute.values.has(minute)) {
        minutesOfDay.push(hour * 60 + minute);
      }
    }
  }
  if (minutesOfDay.length === 0) {
    return null;
  }

  const wildcardDay = cron.dayOfMonth.isWildcard || cron.dayOfWeek.isWildcard;
  const matchesDate = (dayIndex: number): boolean => {
    const date = new Date(GREGORIAN_EPOCH_MS + dayIndex * DAY_MS);
    const month = date.getUTCMonth() + 1;
    if (!cron.month.values.has(month)) {
      return false;
    }
    const domMatch = cron.dayOfMonth.values.has(date.getUTCDate());
    const dowMatch = cron.dayOfWeek.values.has(date.getUTCDay());
    return wildcardDay ? domMatch && dowMatch : domMatch || dowMatch;
  };

  let firstMatchDay: number | null = null;
  let prevMatchDay: number | null = null;
  let minDayGap = Number.POSITIVE_INFINITY;
  for (let day = 0; day < GREGORIAN_CYCLE_DAYS; day++) {
    if (!matchesDate(day)) {
      continue;
    }
    if (firstMatchDay === null) {
      firstMatchDay = day;
    } else if (prevMatchDay !== null) {
      const gap = day - prevMatchDay;
      if (gap < minDayGap) {
        minDayGap = gap;
      }
      if (minDayGap === 1) {
        break;
      }
    }
    prevMatchDay = day;
  }
  if (firstMatchDay === null || prevMatchDay === null) {
    return null;
  }

  const cycleWrapDays = GREGORIAN_CYCLE_DAYS - prevMatchDay + firstMatchDay;
  if (cycleWrapDays < minDayGap) {
    minDayGap = cycleWrapDays;
  }

  let minGap = Number.POSITIVE_INFINITY;
  for (let i = 1; i < minutesOfDay.length; i++) {
    const gap = minutesOfDay[i]! - minutesOfDay[i - 1]!;
    if (gap < minGap) {
      minGap = gap;
    }
  }
  const crossDayGap =
    minDayGap * 1440 -
    minutesOfDay[minutesOfDay.length - 1]! +
    minutesOfDay[0]!;
  if (crossDayGap < minGap) {
    minGap = crossDayGap;
  }
  return Number.isFinite(minGap) ? minGap : null;
}

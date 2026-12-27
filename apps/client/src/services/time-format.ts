import { formatLocale } from "../i18n";

/** Local clock time (`HH:MM`) in the active app language. */
export function clock(at: number): string {
  return new Date(at).toLocaleTimeString(formatLocale(), {
    hour: "numeric",
    minute: "2-digit",
  });
}

/** 24-hour clock time (`HH:MM`) in the active app language. */
export function clock24(at: number): string {
  return new Date(at).toLocaleTimeString(formatLocale(), {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

/** Short localized month and day (`Jan 3` / `1月3日`) in the active app language. */
export function shortDate(at: number): string {
  return new Date(at).toLocaleDateString(formatLocale(), {
    month: "short",
    day: "numeric",
  });
}

/** Local start time: clock alone on the same local day as `now`, otherwise `shortDate + clock`. */
export function startedAtTime(at: number, now = Date.now()): string {
  const time = clock(at);
  return new Date(at).toDateString() === new Date(now).toDateString()
    ? time
    : `${shortDate(at)} ${time}`;
}

/** Compact relative timestamp (`now` / `5m` / `2h` / `Jan 3`) in the active app language. */
export function relativeTime(at: number): string {
  const locale = formatLocale();
  const minutes = Math.floor(Math.abs(Date.now() - at) / 60_000);
  const chinese = locale === "zh-CN";
  if (minutes < 1) {
    return chinese ? "刚刚" : "now";
  }
  if (minutes < 60) {
    return `${minutes}${chinese ? " 分钟" : "m"}`;
  }
  if (minutes < 1440) {
    return `${Math.floor(minutes / 60)}${chinese ? " 小时" : "h"}`;
  }
  return shortDate(at);
}

/** Numeric month-day (`MM-DD`) for compact task timestamps. */
export function shortMonthDay(at: number): string {
  const date = new Date(at);
  return `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** Short date + clock (`M/D HH:MM`) in the active app language. */
export function shortDateTime(value: number | string | null): string {
  if (value === null) {
    return "";
  }
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) {
    return "";
  }
  return at.toLocaleString(formatLocale(), {
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** Full localized date and time in the active app language (never the OS locale). */
export function localizedDateTime(at: number): string {
  return new Date(at).toLocaleString(formatLocale());
}

/** Elapsed `m:ss` duration between two timestamps. */
export function elapsedMinutesSeconds(from: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - from) / 1000));
  const rest = seconds % 60;
  return `${Math.floor(seconds / 60)}:${rest < 10 ? "0" : ""}${rest}`;
}

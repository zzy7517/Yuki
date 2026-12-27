/** Format binary byte counts (`B` through `TiB`). */
export function formatBytes(
  bytes: number,
  options?: { readonly compact?: boolean },
): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  const units = ["B", "KiB", "MiB", "GiB", "TiB"] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) {
    return `${Math.round(value)} B`;
  }
  if (options?.compact === true) {
    const formatted =
      value >= 100
        ? String(Math.round(value))
        : value.toFixed(1).replace(/\.0$/u, "");
    return `${formatted} ${units[unit]!}`;
  }
  return `${value.toFixed(1)} ${units[unit]!}`;
}

/** Keep the exchange's decimal precision, including sub-cent contracts. */
export function marketPrice(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 12 });
}

export function marketChange(fraction: number): string {
  const sign = fraction > 0 ? "+" : "";
  return `${sign}${(fraction * 100).toFixed(2)}%`;
}

export function changeTone(fraction: number): "red" | "green" | "muted" {
  return fraction < 0 ? "red" : fraction > 0 ? "green" : "muted";
}

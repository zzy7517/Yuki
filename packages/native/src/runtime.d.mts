import type { Buffer } from "node:buffer";

export function searchLines(
  lines: readonly string[],
  query: string,
  symbols: boolean,
  visit: (row: number, column: number) => "accept" | "skip" | "stop",
): void;
export function frameHeader(
  type: number,
  id: number,
  ack: number,
  length: number,
): Buffer | undefined;
export function frameSize(
  bytes: Buffer,
  offset: number,
  available: number,
  fields: Uint32Array,
): number;
export function readLines(
  chunk: Buffer,
  state: Uint32Array,
  limit: number,
  consume: (bytes: Buffer, status: number, payload: number) => void,
): void;
interface Counts {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cacheWrite1h?: number | null | undefined;
}
interface Priced {
  readonly cost: number;
  readonly cacheSavings: number;
  readonly priceKnown: boolean;
}
export function usageTier(
  tiers: readonly { readonly above: number }[] | undefined,
  input: number,
  read: number,
  write: number,
): number;
export function quoteUsage(
  tokens: Counts,
  rates: Counts | undefined,
  reported?: number,
): Priced;
export function addUsage(
  totals: Float64Array,
  row: Counts & {
    readonly reasoning: number | null;
    readonly total: number;
    readonly source: string;
    readonly parent: string | null;
    readonly status: string;
    readonly cacheReported: boolean;
  },
  priced: Priced & { readonly providerCost: number },
): void;
export function sessionCounters(
  data: BigUint64Array,
  daemon: number,
  count: number,
): BigUint64Array;
export function cpuCores(
  busy: number,
  total: number,
  logical: number,
): number | null;
export function walkStep(
  state: Uint32Array,
  kind: number,
  depth: number,
): number;
export function ptyStep(
  state: Uint32Array,
  event: number,
  a?: number,
  b?: number,
): number;
export function cell(value: number, low: number, high: number): number;
export function pathOrder(
  names: readonly string[],
  fold?: boolean,
): Uint32Array;
export function pressure(used: number, psi: number): 0 | 1 | 2;
export function eventPayloads(raw: string): string[];

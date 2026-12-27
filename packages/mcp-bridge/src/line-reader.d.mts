/** Public Node stream framing shared by the standalone shim and TypeScript callers. */
export declare const MAX_STDIO_LINE_BYTES: number;
export interface BoundedLineReaderOptions {
  readonly maxLineBytes?: number | undefined;
  readonly onLine: (line: string) => void;
  readonly onOverflow: (byteLength: number) => void;
}

export interface BoundedLineReader {
  push(chunk: Buffer): void;
  flush(): void;
  reset(): void;
}

export function createBoundedLineReader(
  options: BoundedLineReaderOptions,
): BoundedLineReader;

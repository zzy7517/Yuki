/* ------------------------------------------------------------------ agents */

/** Read one remote library, optionally applying a catalog operation before taking its snapshot. */
export interface LibraryRequest {
  machineId: string;
  target: "mcp" | "skills";
  action?: string;
  input?: unknown;
}
export interface LibraryReply {
  sequence: number;
  sections: Record<string, unknown>;
  result?: unknown;
}

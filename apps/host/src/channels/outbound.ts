/**
 * One reply going back to a platform: the rendered pieces, in order, and the
 * files that go with them. `source` is the markdown a piece was cut from, so a
 * platform that refuses the rendered form can send that instead.
 */

export interface OutboundPiece {
  source: string;
  body: string;
}

export interface OutboundFile {
  name: string;
  contentType: string;
  bytes: Buffer;
}

export interface Outbound {
  replyTo: string;
  /** The platform message this hangs on, when that platform can quote. */
  quoteId?: string | undefined;
  pieces: OutboundPiece[];
  files: OutboundFile[];
}

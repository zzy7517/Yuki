/** Check that the header matches a supported binary media type. */
export function validMediaHeader(bytes: Buffer, contentType: string): boolean {
  const magic = (s: string, offset = 0): boolean =>
    bytes.toString("latin1", offset, offset + s.length) === s;
  switch (contentType) {
    case "image/png":
      return magic("\u0089PNG\r\n\u001A\n");
    case "image/jpeg":
      return magic("\u00FF\u00D8\u00FF");
    case "image/gif":
      return magic("GIF87a") || magic("GIF89a");
    case "image/webp":
      return magic("RIFF") && magic("WEBP", 8);
    case "image/avif":
      return magic("ftypavif", 4) || magic("ftypavis", 4);
    case "audio/mp4":
    case "video/mp4":
      return magic("ftyp", 4);
    case "video/webm":
      return magic("\u001A\u0045\u00DF\u00A3");
    case "audio/wav":
      return magic("RIFF") && magic("WAVE", 8);
    case "audio/ogg":
      return magic("OggS");
    case "audio/flac":
      return magic("fLaC");
    case "audio/mpeg":
      return (
        magic("ID3") ||
        (bytes[0] === 0b1111_1111 &&
          ((bytes[1] ?? 0) & 0b1110_0000) === 0b1110_0000)
      );
    case "audio/aac":
      return (
        bytes[0] === 0b1111_1111 &&
        ((bytes[1] ?? 0) & 0b1111_0110) === 0b1111_0000
      );
    case "application/pdf":
      return magic("%PDF-");
    default:
      return false;
  }
}

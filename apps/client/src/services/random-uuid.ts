/*
 * `crypto.randomUUID`, wherever the app runs.
 *
 * A page has it only in a secure context (https, or localhost): one opened over plain http at
 * another address — a host on the LAN, reached by its name or its number — does not, while it has
 * `crypto.getRandomValues`. A message's `clientId` is made with it, so on such a page a message
 * could not be sent at all (the call threw, and the composer kept the words). Installed once as
 * the app starts; where the call works, nothing is touched.
 *
 * Checked by calling it, not by looking for it: under nsh what the app sees may be its own
 * stand-in for `crypto`, whose method is there and only fails inside.
 */
export function installRandomUUID(): void {
  try {
    if (typeof crypto.randomUUID() === "string") {
      return;
    }
  } catch {
    // Not to be had here: it is made below.
  }
  const uuid = (): string => {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    // The two nibbles that say "version 4" and "variant 1", as the browser's own does.
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
  Object.defineProperty(crypto, "randomUUID", {
    value: uuid,
    writable: true,
    configurable: true,
  });
}

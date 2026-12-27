/**
 * One request to a platform. The token never goes into the error: a URL that carries it
 * (Telegram's) would otherwise be the message a log keeps.
 *
 * A request is given the channel's `signal` (`init.signal`), and is called off with it: that
 * is answered as an `AbortError`, which is not the platform failing to answer. Nothing else
 * bounds a request: it has the time the runtime's own fetch gives it.
 */
import { ChannelAuthError, ChannelError } from "./parse";

export async function platformFetch(
  url: string,
  init: RequestInit,
  token: string,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch {
    // Called off: said as that. The platform was not asked to the end.
    if (init.signal?.aborted === true) {
      throw called();
    }
    throw new ChannelError("the platform could not be reached");
  }
  if (response.status === 401 || response.status === 403) {
    throw new ChannelAuthError();
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    throw new ChannelError(`the platform answered ${response.status}`);
  }
  if (told(body, token)) {
    throw new ChannelAuthError();
  }
  return body;
}

/** A request that was called off, as the runtime names it. */
export const called = (): DOMException =>
  new DOMException("aborted", "AbortError");

/**
 * The bytes of one file. A failure is nothing: the caller says the file could
 * not be fetched, and the URL (which may carry a token) is never the error.
 * More than `max` bytes is the same as a failure, so a huge file is not kept.
 * Called off (`init.signal`), it is nothing too: nothing more is asked for.
 */
export async function platformBytes(
  url: string,
  init: RequestInit,
  max: number,
): Promise<Buffer | undefined> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch {
    return undefined;
  }
  if (!response.ok || response.body === null) {
    return undefined;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) {
        break;
      }
      size += step.value.byteLength;
      if (size > max) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(Buffer.from(step.value));
    }
  } catch {
    return undefined;
  }
  return Buffer.concat(chunks);
}

function told(body: unknown, token: string): boolean {
  const description = (
    body as { description?: unknown; error?: unknown } | null
  )?.description;
  const error = (body as { ok?: unknown; error?: unknown } | null)?.error;
  if (typeof description === "string" && /unauthorized/iu.test(description)) {
    return true;
  }
  if (body && token !== "" && JSON.stringify(body).includes(token)) {
    return true;
  }
  return error === "invalid_auth" || error === "not_authed";
}

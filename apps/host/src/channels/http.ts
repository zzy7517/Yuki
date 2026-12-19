/**
 * One request to a platform. The token never goes into the error: a URL that carries it
 * (Telegram's) would otherwise be the message a log keeps.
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

/**
 * The bytes of one file. A failure is nothing: the caller says the file could
 * not be fetched, and the URL (which may carry a token) is never the error.
 * More than `max` bytes is the same as a failure, so a huge file is not kept.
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
  if (typeof description === "string" && /unauthorized/i.test(description)) {
    return true;
  }
  if (body && token !== "" && JSON.stringify(body).includes(token)) {
    return true;
  }
  return error === "invalid_auth" || error === "not_authed";
}

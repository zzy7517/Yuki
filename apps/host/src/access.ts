/*
 * Who may reach the host. Ported from eta's `access.ts` (0xfe-project/eta, MIT; see VENDORED.md):
 * two independent checks, both run before any route and before the WebSocket upgrade — the pipe
 * runs commands and reads files as this user, so it is the one thing that must never be
 * reachable by accident.
 *
 * **Origin.** A browser attaches the page's origin to a WebSocket handshake and a page cannot
 * forge it, so a handshake from a page that is not ours is a random website trying to drive the
 * host through the user's browser. A handshake with no `Origin` is not a browser (a script, the
 * nsh app on a phone) and passes this check. A page is ours when its origin is the origin it
 * asked for, or one the host was told about (`allowOrigins`: in development the page is served
 * by the client's dev server on another port). "The origin it asked" is only trusted without the
 * token gate when the name asked for is loopback too: a rebound DNS name pointed at 127.0.0.1
 * would otherwise be "its own origin".
 *
 * **Token gate.** On when a token file is given or the host listens beyond loopback, because then
 * anything that can route to the port can use it. Everything but `/up` needs the token: as
 * `Authorization: Bearer …` (a script), as `X-Eta-Token` (the header eta's phone app sends; kept
 * so a client lifted from eta needs no change there), or as a cookie (a browser), which
 * `/?token=…` trades the token for once. The cookie holds a hash of the token, never the token,
 * and is `SameSite=Strict` so another site's request does not carry it.
 *
 * Only the socket is refused by its origin: a page may be read from anywhere that passes the gate.
 * A page that may open the socket is told so on the port's other answers too (`Access-Control-
 * Allow-Origin`), so a client served by its own dev server on another port reads `/up` as the
 * host's own page does.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const COOKIE = "yuki_session";
/** The same cookie over https, under a name of its own: a `Secure` cookie is not sent to the
 * plain http address of the same name. */
const SECURE_COOKIE = "__Secure-yuki_session";
/** Thirty days: a browser that was let in once should not be asked again on Monday. */
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60;
const MIN_TOKEN_LENGTH = 16;

interface AccessOptions {
  /** The interface the host listens on: a non-loopback one turns the token gate on. */
  hostname: string;
  dataDir: string;
  /** The token file. Giving one turns the gate on; it is created (0600) when missing. */
  tokenFile?: string | undefined;
  /** Other origins that may open the socket (the dev page's). */
  allowOrigins?: readonly string[] | undefined;
}

export interface Access {
  /** A `Response` refuses, `undefined` lets the request in. */
  authorize: (request: Request) => Response | undefined;
  /**
   * The origin of the page a request comes from, when it is one that may open the socket (the
   * host's own page, or a dev page it was told of): what the port answers is then readable by
   * that page. `undefined` for a request that is not from a browser page or from another site's.
   */
  allowedOrigin: (request: Request) => string | undefined;
  /** The token file in use, or `undefined` when the gate is off. */
  readonly tokenFile: string | undefined;
  /** The token itself, or `undefined` when the gate is off. */
  readonly token: string | undefined;
}

/** Whether an interface or `Host` name can only be reached from this machine. */
export function isLoopback(hostname: string): boolean {
  const name = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    name === "localhost" ||
    name === "::1" ||
    name === "::ffff:127.0.0.1" ||
    /^127(?:\.\d{1,3}){3}$/.test(name)
  );
}

/** Read the token, creating the file the first time (it is a secret: 0600, in a 0700 directory). */
function loadToken(path: string): string {
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${randomBytes(24).toString("base64url")}\n`, {
      mode: 0o600,
    });
  }
  chmodSync(path, 0o600);
  const token = readFileSync(path, "utf8").trim();
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`${path}: the token is shorter than ${MIN_TOKEN_LENGTH}`);
  }
  return token;
}

const digest = (value: string): Buffer =>
  createHash("sha256").update(value).digest();

/** Compare the hashes, not the strings: the comparison time then says nothing about the token. */
function matches(
  candidate: string | null | undefined,
  expected: Buffer,
): boolean {
  return (
    candidate !== null &&
    candidate !== undefined &&
    timingSafeEqual(digest(candidate), expected)
  );
}

function cookieOf(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) {
      return rest.join("=");
    }
  }
  return undefined;
}

/** The `Host` a request asked for, as `hostname:port`, and the scheme the browser used for it. */
function askedFor(request: Request): { host: string; origin: string } {
  const url = new URL(request.url);
  const host = request.headers.get("host") ?? url.host;
  // A TLS-terminating proxy in front says which scheme the browser saw.
  const scheme =
    request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ||
    url.protocol.replace(":", "");
  return { host, origin: `${scheme}://${host}` };
}

const refuse = (status: number, message: string): Response =>
  new Response(message, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });

export function createAccess(options: AccessOptions): Access {
  const allowed = new Set(options.allowOrigins ?? []);
  const gated =
    options.tokenFile !== undefined || !isLoopback(options.hostname);
  const tokenFile = gated
    ? (options.tokenFile ?? join(options.dataDir, "access-token"))
    : undefined;
  const token = tokenFile === undefined ? undefined : loadToken(tokenFile);
  const gate =
    token === undefined
      ? undefined
      : ((): {
          token: Buffer<ArrayBufferLike>;
          cookie: string;
          cookieDigest: Buffer<ArrayBufferLike>;
        } => {
          // What the cookie holds: derived from the token, so a leaked cookie is not the token.
          const cookie = createHash("sha256")
            .update(`yuki-cookie:${token}`)
            .digest("base64url");
          return { token: digest(token), cookie, cookieDigest: digest(cookie) };
        })();

  function originAllowed(request: Request): boolean {
    const origin = request.headers.get("origin");
    if (origin === null) {
      return true;
    }
    if (allowed.has(origin)) {
      return true;
    }
    const asked = askedFor(request);
    if (origin !== asked.origin) {
      return false;
    }
    if (gated) {
      return true;
    }
    try {
      return isLoopback(new URL(`http://${asked.host}`).hostname);
    } catch {
      // A Host header that is no host at all.
      return false;
    }
  }

  return {
    tokenFile,
    token,
    allowedOrigin(request) {
      const origin = request.headers.get("origin");
      return origin !== null && originAllowed(request) ? origin : undefined;
    },
    authorize(request) {
      const url = new URL(request.url);
      if (url.pathname === "/up") {
        return undefined;
      }
      // The browser fetches the install manifest without the session cookie.
      if (url.pathname === "/manifest.webmanifest") {
        return undefined;
      }
      if (url.pathname === "/ws" && !originAllowed(request)) {
        return refuse(403, "origin not allowed");
      }
      if (gate === undefined) {
        return undefined;
      }

      // `/?token=…`: trade the token for the cookie and leave a URL without it behind. A socket
      // cannot follow a redirect, so this is for pages.
      const offered = url.searchParams.get("token");
      if (offered !== null && url.pathname !== "/ws") {
        if (!matches(offered, gate.token)) {
          return refuse(401, "unauthorized");
        }
        url.searchParams.delete("token");
        const secure = askedFor(request).origin.startsWith("https:");
        return new Response(null, {
          status: 303,
          headers: {
            // One leading slash: `//host` would be a redirect to another site.
            location: `/${url.pathname.replace(/^\/+/, "")}${url.search}`,
            "set-cookie": `${secure ? SECURE_COOKIE : COOKIE}=${gate.cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${COOKIE_MAX_AGE}${secure ? "; Secure" : ""}`,
            "cache-control": "no-store",
          },
        });
      }

      const bearer = request.headers
        .get("authorization")
        ?.replace(/^Bearer\s+/i, "");
      if (
        matches(bearer, gate.token) ||
        matches(cookieOf(request, COOKIE), gate.cookieDigest) ||
        matches(cookieOf(request, SECURE_COOKIE), gate.cookieDigest)
      ) {
        return undefined;
      }
      return refuse(
        401,
        "unauthorized: open /?token=<token> once, or send Authorization: Bearer <token>",
      );
    },
  };
}

/**
 * OAuth for a URL server, once, on the host. The access token is written on the catalog row and
 * nowhere else: the settings view and the session's MCP entry never receive it. A session calls
 * the server through the router, which attaches the token.
 *
 * The browser is sent to the sign-in page and comes back to this host: a listener on the
 * loopback address, on a port of its own for each sign-in, takes the answer (`/callback`) and
 * finishes the sign-in without the page doing anything. Where the browser cannot reach this
 * host's loopback address, the address it lands on holds the same answer: pasted into the page
 * (`finish`), it finishes the sign-in the same way.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { McpSignIn } from "@yuki/client-contracts";
import type { Catalog, McpRow, OAuthTokens } from "./catalog";

/** How long the listener waits for the browser to come back. */
const WAIT_MS = 5 * 60_000;

interface Pending {
  serverId: string;
  verifier: string;
  state: string;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  resource: string;
  /** Where the browser is told to come back to. */
  redirect: string;
  exchanging: boolean;
  listener?: { close(): void } | undefined;
  timer?: NodeJS.Timeout | undefined;
}

/** A page for the tab the sign-in came back to: it says how the sign-in went, and nothing else. */
function landed(ok: boolean): string {
  const title = ok ? "Signed in" : "The sign-in did not complete";
  const line = ok
    ? "You can close this tab and go back to Yuki."
    : "Go back to Yuki and start the sign-in again.";
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font-family:system-ui,sans-serif;padding:40px;color:#111"><h1 style="font-size:20px">${title}</h1><p>${line}</p><p lang="zh">${ok ? "已登录，可以关掉这个页面回到 Yuki。" : "没有登录成功，回到 Yuki 重新登录一次。"}</p></body></html>`;
}

function base64url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

async function readJson(
  res: Response,
): Promise<Record<string, unknown> | undefined> {
  try {
    const body: unknown = await res.json();
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      return body as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function getJson(
  fetchImpl: typeof fetch,
  url: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    const res = await fetchImpl(url, {
      headers: { accept: "application/json" },
    });
    if (!res.ok) {
      return undefined;
    }
    return await readJson(res);
  } catch {
    return undefined;
  }
}

function metadataFromHeader(header: string | null): string | undefined {
  if (header === null) {
    return undefined;
  }
  const quoted = /resource_metadata="([^"]+)"/iu.exec(header);
  if (quoted?.[1] !== undefined) {
    return quoted[1];
  }
  const bare = /resource_metadata=([^\s,]+)/iu.exec(header);
  return bare?.[1];
}

function resourceMetadataUrls(
  resource: string,
  header: string | null,
): string[] {
  const named = metadataFromHeader(header);
  const url = new URL(resource);
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/u, "");
  return [
    ...(named === undefined ? [] : [named]),
    `${url.origin}/.well-known/oauth-protected-resource${path}`,
    `${url.origin}/.well-known/oauth-protected-resource`,
  ];
}

function issuerUrls(issuer: string): string[] {
  const url = new URL(issuer);
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/u, "");
  return [
    `${url.origin}/.well-known/oauth-authorization-server${path}`,
    `${url.origin}/.well-known/openid-configuration${path}`,
    `${url.origin}${path}/.well-known/openid-configuration`,
    `${url.origin}${path}/.well-known/oauth-authorization-server`,
  ];
}

function stringField(
  body: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = body[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

export class OAuth {
  readonly #pending = new Map<string, Pending>();
  /** How the sign-in of each server stands while one is under way, or was just refused. */
  readonly #stood = new Map<string, McpSignIn>();
  /** Single-flight refresh promises keyed by server id. */
  readonly #refreshing = new Map<string, Promise<string | null>>();
  /** Monotonic auth epoch per server id to guard async token writes against logout/re-login races. */
  readonly #epoch = new Map<string, number>();

  constructor(
    private readonly fetchImpl: typeof fetch,
    private readonly now: () => number = Date.now,
    private readonly waitMs: number = WAIT_MS,
  ) {}

  #epochOf(serverId: string): number {
    return this.#epoch.get(serverId) ?? 0;
  }

  #bumpEpoch(serverId: string): number {
    const next = this.#epochOf(serverId) + 1;
    this.#epoch.set(serverId, next);
    return next;
  }

  /** Says the page is to be sent the list again: a sign-in began, ended or was refused. */
  moved: () => void = () => undefined;

  /** A sign-in under way for the server, or one that was refused; null when neither. */
  signInOf(serverId: string): McpSignIn | null {
    return this.#stood.get(serverId) ?? null;
  }

  /** Stop waiting for every browser: the host is going away. */
  close(): void {
    for (const pending of this.#pending.values()) {
      this.#quiet(pending);
    }
    this.#pending.clear();
  }

  #stoodSet(serverId: string, signIn: McpSignIn | null): void {
    if (signIn === null) {
      this.#stood.delete(serverId);
    } else {
      this.#stood.set(serverId, signIn);
    }
    this.moved();
  }

  /** End a sign-in's listener and its wait. */
  #quiet(pending: Pending): void {
    pending.listener?.close();
    pending.listener = undefined;
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer);
    }
    pending.timer = undefined;
  }

  async begin(
    catalog: Catalog,
    serverId: string,
  ): Promise<{ pendingId: string; authorizationUrl: string }> {
    const row = catalog.require(serverId);
    if (row.transport === "stdio" || row.url === null) {
      throw new Error("only a URL server signs in");
    }
    const probe = await this.fetchImpl(row.url, {
      method: "GET",
      redirect: "manual",
    });
    const challenged = probe.status === 401;
    let metadata: Record<string, unknown> | undefined;
    for (const url of resourceMetadataUrls(
      row.url,
      probe.headers.get("www-authenticate"),
    )) {
      metadata = await getJson(this.fetchImpl, url);
      if (
        metadata !== undefined &&
        Array.isArray(metadata.authorization_servers)
      ) {
        break;
      }
      metadata = undefined;
    }
    const servers = metadata?.authorization_servers;
    const issuer = Array.isArray(servers)
      ? servers.find((item): item is string => typeof item === "string")
      : undefined;
    if (issuer === undefined) {
      if (challenged) {
        await catalog.setAuth(serverId, null, true);
      }
      throw new Error(
        challenged
          ? "this server asked for a sign-in but did not say where"
          : "this server did not ask for a sign-in",
      );
    }
    let asMeta: Record<string, unknown> | undefined;
    for (const url of issuerUrls(issuer)) {
      const found = await getJson(this.fetchImpl, url);
      if (
        found !== undefined &&
        stringField(found, "authorization_endpoint") !== undefined &&
        stringField(found, "token_endpoint") !== undefined
      ) {
        asMeta = found;
        break;
      }
    }
    if (asMeta === undefined) {
      throw new Error("the sign-in server did not answer");
    }
    const authorizationEndpoint = stringField(
      asMeta,
      "authorization_endpoint",
    )!;
    const tokenEndpoint = stringField(asMeta, "token_endpoint")!;
    // The browser comes back to this host: a listener of this sign-in's own takes the answer,
    // and its address is the one the sign-in server is told to send it to.
    const back = await this.#listen(catalog, serverId);
    let clientId = "yuki";
    let clientSecret: string | undefined;
    const registration = stringField(asMeta, "registration_endpoint");
    if (registration !== undefined) {
      let res: Response;
      try {
        res = await this.fetchImpl(registration, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({
            client_name: "Yuki",
            redirect_uris: [back.redirect],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
        });
      } catch (error) {
        back.quiet();
        throw error;
      }
      const registered = await readJson(res);
      const id =
        registered === undefined
          ? undefined
          : stringField(registered, "client_id");
      // Nothing waits for an answer that will not be asked for.
      if (!res.ok || id === undefined) {
        back.quiet();
        throw new Error("the sign-in server refused to register");
      }
      clientId = id;
      clientSecret = stringField(registered ?? {}, "client_secret");
    }
    if (back.timedOut()) {
      back.quiet();
      throw new Error("the sign-in timed out");
    }
    const prior = this.#pending.get(serverId);
    if (prior !== undefined) {
      this.#settle(prior);
    }
    const verifier = base64url(randomBytes(32));
    const challenge = base64url(createHash("sha256").update(verifier).digest());
    const state = base64url(randomBytes(16));
    const pendingId = base64url(randomBytes(16));
    const nextPending: Pending = {
      serverId,
      verifier,
      state,
      tokenEndpoint,
      clientId,
      ...(clientSecret === undefined ? {} : { clientSecret }),
      resource: row.url,
      redirect: back.redirect,
      exchanging: false,
      ...(back.listener === undefined
        ? {}
        : { listener: back.listener, timer: back.timer }),
    };
    this.#pending.set(serverId, nextPending);
    // Remembered so a second begin still has a pending under the id we hand back.
    this.#pending.set(pendingId, nextPending);
    await catalog.setAuth(serverId, row.auth, true);
    const authorize = new URL(authorizationEndpoint);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", clientId);
    authorize.searchParams.set("redirect_uri", back.redirect);
    authorize.searchParams.set("code_challenge", challenge);
    authorize.searchParams.set("code_challenge_method", "S256");
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("resource", row.url);
    this.#stoodSet(serverId, { state: "waiting" });
    return { pendingId, authorizationUrl: authorize.toString() };
  }

  /**
   * A listener on the loopback address for one sign-in, and the address it answers: a port of
   * its own, so two sign-ins never take each other's answer. It waits five minutes and no
   * longer. Where none can be listened for, the address has no port of its own and the answer
   * is pasted into the page instead.
   */
  #listen(
    catalog: Catalog,
    serverId: string,
  ): Promise<{
    redirect: string;
    listener?: { close(): void };
    timer?: NodeJS.Timeout;
    quiet(): void;
    timedOut(): boolean;
  }> {
    return new Promise((resolve) => {
      let settled = false;
      let expired = false;
      const server = createServer((req, res) => {
        void this.#answer(catalog, serverId, req.url ?? "/").then((done) => {
          res.writeHead(done ? 200 : 400, {
            "content-type": "text/html; charset=utf-8",
          });
          res.end(landed(done));
        });
      });
      server.on("error", () => {
        if (settled) {
          return;
        }
        settled = true;
        resolve({
          redirect: "http://127.0.0.1/callback",
          quiet: () => undefined,
          timedOut: () => false,
        });
      });
      server.listen(0, "127.0.0.1", () => {
        if (settled) {
          server.close();
          return;
        }
        settled = true;
        const { port } = server.address() as AddressInfo;
        const timer = setTimeout(() => {
          expired = true;
          server.close();
          const current = this.#pending.get(serverId);
          if (
            current !== undefined &&
            current.timer === timer &&
            !current.exchanging
          ) {
            this.#settle(current);
            this.#stoodSet(serverId, {
              state: "failed",
              detail: "the sign-in timed out",
            });
          }
        }, this.waitMs);
        timer.unref?.();
        resolve({
          redirect: `http://127.0.0.1:${port}/callback`,
          listener: {
            close: () => {
              server.close();
            },
          },
          timer,
          quiet: () => {
            clearTimeout(timer);
            server.close();
          },
          timedOut: () => expired,
        });
      });
    });
  }

  /**
   * The browser came back with something on this sign-in's listener. The answer this host
   * started is taken and the sign-in is finished; anything else (another sign-in's answer, a
   * page guessing) is left alone and the listener waits on.
   */
  async #answer(
    catalog: Catalog,
    serverId: string,
    url: string,
  ): Promise<boolean> {
    const pending = this.#pending.get(serverId);
    if (pending === undefined) {
      return false;
    }
    const came = new URL(url, "http://127.0.0.1");
    if (came.pathname !== "/callback") {
      return false;
    }
    // Not this sign-in's answer: nothing is said of it, and the listener waits on for the real one.
    if (came.searchParams.get("state") !== pending.state) {
      return new Promise<boolean>(() => {});
    }
    return this.#complete(
      catalog,
      pending,
      `${pending.redirect}${came.search}`,
    );
  }

  /** The answer pasted into the page, where the browser could not reach this host. */
  async finish(
    catalog: Catalog,
    serverId: string,
    callback: string,
  ): Promise<void> {
    const pending = this.#pending.get(serverId);
    if (pending === undefined) {
      // Signed in already, by the browser coming back: nothing is left to finish.
      if (catalog.require(serverId).auth !== null) {
        return;
      }
      throw new Error("start the sign-in again");
    }
    const done = await this.#complete(catalog, pending, callback);
    if (!done) {
      throw new Error("the sign-in did not complete: start it again");
    }
  }

  /**
   * Take the answer: the code in it is exchanged for the tokens, which are written on the
   * row. Says whether the sign-in is done. An answer that is not this sign-in's says so and
   * leaves it waiting.
   */
  async #complete(
    catalog: Catalog,
    pending: Pending,
    callback: string,
  ): Promise<boolean> {
    const { serverId } = pending;
    if (this.#pending.get(serverId) !== pending || pending.exchanging) {
      return false;
    }
    let code: string;
    try {
      code = codeOf(callback, pending.state);
    } catch (error) {
      // Not this sign-in's answer (another state): it goes on waiting for its own.
      if (/not the one this host started/u.test(String(error))) {
        return false;
      }
      this.#settle(pending);
      await catalog.setAuth(serverId, catalog.require(serverId).auth, true);
      this.#stoodSet(serverId, {
        state: "failed",
        detail:
          error instanceof Error
            ? error.message
            : "the sign-in did not complete",
      });
      return false;
    }
    pending.exchanging = true;
    this.#quiet(pending);
    try {
      const tokens = await this.#exchange(pending, {
        grant_type: "authorization_code",
        code,
        redirect_uri: pending.redirect,
        code_verifier: pending.verifier,
      });
      if (this.#pending.get(serverId) !== pending) {
        return false;
      }
      this.#settle(pending);
      this.#bumpEpoch(serverId);
      await catalog.setAuth(serverId, tokens, false);
      this.#stoodSet(serverId, null);
      return true;
    } catch (error) {
      if (this.#pending.get(serverId) !== pending) {
        return false;
      }
      this.#settle(pending);
      await catalog.setAuth(serverId, catalog.require(serverId).auth, true);
      this.#stoodSet(serverId, {
        state: "failed",
        detail:
          error instanceof Error
            ? error.message
            : "the sign-in did not complete",
      });
      return false;
    }
  }

  /** A sign-in is over, one way or the other: its listener and its wait go, and it is forgotten. */
  #settle(pending: Pending): void {
    this.#quiet(pending);
    for (const [key, one] of this.#pending) {
      if (one === pending) this.#pending.delete(key);
    }
  }

  async logout(catalog: Catalog, serverId: string): Promise<void> {
    const row = catalog.require(serverId);
    this.#bumpEpoch(serverId);
    const pending = this.#pending.get(serverId);
    if (pending !== undefined) {
      this.#settle(pending);
    }
    this.#stoodSet(serverId, null);
    if (row.transport === "stdio") {
      return;
    }
    await catalog.setAuth(
      serverId,
      null,
      row.auth !== null || row.authRequired,
    );
  }

  /** The access token to send, refreshed when it is about to lapse. Null when nobody has signed in. */
  async token(catalog: Catalog, row: McpRow): Promise<string | null> {
    const latest = catalog.get(row.id);
    const auth = latest === undefined ? row.auth : latest.auth;
    if (auth === null) {
      return null;
    }
    if (auth.expiresAt === undefined || auth.expiresAt > this.now() + 60_000) {
      return auth.accessToken;
    }
    const inflight = this.#refreshing.get(row.id);
    if (inflight !== undefined) {
      return inflight;
    }
    if (auth.refreshToken === undefined) {
      this.#bumpEpoch(row.id);
      await catalog.setAuth(row.id, null, true);
      return null;
    }
    const startEpoch = this.#epochOf(row.id);
    const refreshToken = auth.refreshToken;
    const task = (async (): Promise<string | null> => {
      try {
        const tokens = await this.#exchange(
          {
            tokenEndpoint: auth.tokenEndpoint,
            clientId: auth.clientId,
            ...(auth.clientSecret === undefined
              ? {}
              : { clientSecret: auth.clientSecret }),
            resource: auth.resource,
          },
          { grant_type: "refresh_token", refresh_token: refreshToken },
        );
        if (this.#epochOf(row.id) !== startEpoch) {
          return catalog.get(row.id)?.auth?.accessToken ?? null;
        }
        this.#bumpEpoch(row.id);
        await catalog.setAuth(
          row.id,
          { ...tokens, refreshToken: tokens.refreshToken ?? refreshToken },
          false,
        );
        return tokens.accessToken;
      } catch {
        if (this.#epochOf(row.id) === startEpoch) {
          this.#bumpEpoch(row.id);
          await catalog.setAuth(row.id, null, true);
        }
        return null;
      }
    })();
    this.#refreshing.set(row.id, task);
    try {
      return await task;
    } finally {
      if (this.#refreshing.get(row.id) === task) {
        this.#refreshing.delete(row.id);
      }
    }
  }

  /** A call was refused: the saved token is no longer good, and the view says so. */
  async rejected(catalog: Catalog, serverId: string): Promise<void> {
    this.#bumpEpoch(serverId);
    await catalog.setAuth(serverId, null, true);
  }

  async #exchange(
    pending: {
      tokenEndpoint: string;
      clientId: string;
      clientSecret?: string | undefined;
      resource: string;
    },
    fields: Record<string, string>,
  ): Promise<OAuthTokens> {
    const body = new URLSearchParams({
      ...fields,
      client_id: pending.clientId,
      resource: pending.resource,
    });
    if (pending.clientSecret !== undefined) {
      body.set("client_secret", pending.clientSecret);
    }
    const res = await this.fetchImpl(pending.tokenEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: body.toString(),
    });
    const parsed = await readJson(res);
    const accessToken =
      parsed === undefined ? undefined : stringField(parsed, "access_token");
    if (!res.ok || accessToken === undefined) {
      throw new Error("the sign-in did not complete");
    }
    const expiresIn = parsed === undefined ? undefined : parsed.expires_in;
    return {
      accessToken,
      ...(typeof parsed?.refresh_token === "string"
        ? { refreshToken: parsed.refresh_token }
        : {}),
      ...(typeof expiresIn === "number"
        ? { expiresAt: this.now() + expiresIn * 1000 }
        : {}),
      tokenEndpoint: pending.tokenEndpoint,
      clientId: pending.clientId,
      ...(pending.clientSecret === undefined
        ? {}
        : { clientSecret: pending.clientSecret }),
      resource: pending.resource,
    };
  }
}

function codeOf(callback: string, state: string): string {
  const text = callback.trim();
  const url =
    text.startsWith("http://") || text.startsWith("https://")
      ? new URL(text)
      : new URL(
          `http://127.0.0.1/callback${text.startsWith("?") ? text : `?${text}`}`,
        );
  if (url.searchParams.get("error") !== null) {
    throw new Error("the sign-in was refused");
  }
  if (url.searchParams.get("state") !== state) {
    throw new Error("the sign-in answer was not the one this host started");
  }
  const code = url.searchParams.get("code");
  if (code === null || code === "") {
    throw new Error("the sign-in answer has no code");
  }
  return code;
}

/**
 * OAuth for a URL server, once, on the host. The access token is written on the catalog row and
 * nowhere else: the settings view and the session's MCP entry never receive it. A session calls
 * the server through the router, which attaches the token.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Catalog, McpRow, OAuthTokens } from "./catalog";

export type FetchLike = typeof fetch;

const REDIRECT = "http://127.0.0.1/callback";

interface Pending {
  serverId: string;
  verifier: string;
  state: string;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  resource: string;
}

function base64url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

async function readJson(
  res: Response,
): Promise<Record<string, unknown> | undefined> {
  try {
    const body: unknown = await res.json();
    if (typeof body === "object" && body !== null && !Array.isArray(body))
      return body as Record<string, unknown>;
  } catch {
    return undefined;
  }
  return undefined;
}

async function getJson(
  fetchImpl: FetchLike,
  url: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    const res = await fetchImpl(url, {
      headers: { accept: "application/json" },
    });
    if (!res.ok) return undefined;
    return await readJson(res);
  } catch {
    return undefined;
  }
}

function metadataFromHeader(header: string | null): string | undefined {
  if (header === null) return undefined;
  const quoted = /resource_metadata="([^"]+)"/i.exec(header);
  if (quoted?.[1] !== undefined) return quoted[1];
  const bare = /resource_metadata=([^\s,]+)/i.exec(header);
  return bare?.[1];
}

function resourceMetadataUrls(
  resource: string,
  header: string | null,
): string[] {
  const named = metadataFromHeader(header);
  const url = new URL(resource);
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  return [
    ...(named === undefined ? [] : [named]),
    `${url.origin}/.well-known/oauth-protected-resource${path}`,
    `${url.origin}/.well-known/oauth-protected-resource`,
  ];
}

function issuerUrls(issuer: string): string[] {
  const url = new URL(issuer);
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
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

  constructor(
    private readonly fetchImpl: FetchLike,
    private readonly now: () => number = Date.now,
  ) {}

  async begin(
    catalog: Catalog,
    serverId: string,
  ): Promise<{ pendingId: string; authorizationUrl: string }> {
    const row = catalog.require(serverId);
    if (row.transport === "stdio" || row.url === null)
      throw new Error("only a URL server signs in");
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
      )
        break;
      metadata = undefined;
    }
    const servers = metadata?.authorization_servers;
    const issuer = Array.isArray(servers)
      ? servers.find((item): item is string => typeof item === "string")
      : undefined;
    if (issuer === undefined) {
      if (challenged) catalog.setAuth(serverId, null, true);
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
    if (asMeta === undefined)
      throw new Error("the sign-in server did not answer");
    const authorizationEndpoint = stringField(
      asMeta,
      "authorization_endpoint",
    )!;
    const tokenEndpoint = stringField(asMeta, "token_endpoint")!;
    let clientId = "yuki";
    let clientSecret: string | undefined;
    const registration = stringField(asMeta, "registration_endpoint");
    if (registration !== undefined) {
      const res = await this.fetchImpl(registration, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          client_name: "Yuki",
          redirect_uris: [REDIRECT],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      });
      const registered = await readJson(res);
      const id =
        registered === undefined
          ? undefined
          : stringField(registered, "client_id");
      if (!res.ok || id === undefined)
        throw new Error("the sign-in server refused to register");
      clientId = id;
      clientSecret = stringField(registered ?? {}, "client_secret");
    }
    const verifier = base64url(randomBytes(32));
    const challenge = base64url(createHash("sha256").update(verifier).digest());
    const state = base64url(randomBytes(16));
    const pendingId = base64url(randomBytes(16));
    this.#pending.set(serverId, {
      serverId,
      verifier,
      state,
      tokenEndpoint,
      clientId,
      ...(clientSecret === undefined ? {} : { clientSecret }),
      resource: row.url,
    });
    // Remembered so a second begin still has a pending under the id we hand back.
    this.#pending.set(pendingId, this.#pending.get(serverId)!);
    catalog.setAuth(serverId, row.auth, true);
    const authorize = new URL(authorizationEndpoint);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", clientId);
    authorize.searchParams.set("redirect_uri", REDIRECT);
    authorize.searchParams.set("code_challenge", challenge);
    authorize.searchParams.set("code_challenge_method", "S256");
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("resource", row.url);
    return { pendingId, authorizationUrl: authorize.toString() };
  }

  async finish(
    catalog: Catalog,
    serverId: string,
    callback: string,
  ): Promise<void> {
    const pending = this.#pending.get(serverId);
    if (pending === undefined) throw new Error("start the sign-in again");
    const code = codeOf(callback, pending.state);
    const tokens = await this.#exchange(pending, {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      code_verifier: pending.verifier,
    });
    catalog.setAuth(serverId, tokens, false);
    this.#pending.delete(serverId);
  }

  logout(catalog: Catalog, serverId: string): void {
    const row = catalog.require(serverId);
    this.#pending.delete(serverId);
    if (row.transport === "stdio") return;
    catalog.setAuth(serverId, null, row.auth !== null || row.authRequired);
  }

  /** The access token to send, refreshed when it is about to lapse. Null when nobody has signed in. */
  async token(catalog: Catalog, row: McpRow): Promise<string | null> {
    const auth = row.auth;
    if (auth === null) return null;
    if (auth.expiresAt === undefined || auth.expiresAt > this.now() + 60_000)
      return auth.accessToken;
    if (auth.refreshToken === undefined) {
      catalog.setAuth(row.id, null, true);
      return null;
    }
    try {
      const tokens = await this.#exchange(
        {
          serverId: row.id,
          verifier: "",
          state: "",
          tokenEndpoint: auth.tokenEndpoint,
          clientId: auth.clientId,
          ...(auth.clientSecret === undefined
            ? {}
            : { clientSecret: auth.clientSecret }),
          resource: auth.resource,
        },
        { grant_type: "refresh_token", refresh_token: auth.refreshToken },
      );
      catalog.setAuth(
        row.id,
        { ...tokens, refreshToken: tokens.refreshToken ?? auth.refreshToken },
        false,
      );
      return tokens.accessToken;
    } catch {
      catalog.setAuth(row.id, null, true);
      return null;
    }
  }

  /** A call was refused: the saved token is no longer good, and the view says so. */
  rejected(catalog: Catalog, serverId: string): void {
    catalog.setAuth(serverId, null, true);
  }

  async #exchange(
    pending: Pending,
    fields: Record<string, string>,
  ): Promise<OAuthTokens> {
    const body = new URLSearchParams({
      ...fields,
      client_id: pending.clientId,
      resource: pending.resource,
    });
    if (pending.clientSecret !== undefined)
      body.set("client_secret", pending.clientSecret);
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
    if (!res.ok || accessToken === undefined)
      throw new Error("the sign-in did not complete");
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
      : new URL(`${REDIRECT}${text.startsWith("?") ? text : `?${text}`}`);
  if (url.searchParams.get("error") !== null)
    throw new Error("the sign-in was refused");
  if (url.searchParams.get("state") !== state)
    throw new Error("the sign-in answer was not the one this host started");
  const code = url.searchParams.get("code");
  if (code === null || code === "")
    throw new Error("the sign-in answer has no code");
  return code;
}

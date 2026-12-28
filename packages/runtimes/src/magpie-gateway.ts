/** Magpie writes gateway.json while serving. Only contact that machine's loopback
 * listener, without proxy, redirects, credentials or a CLI launch. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { isList, isRecord, parseJson } from "@yuki/json";

type Card = Record<string, unknown>;

export function cardId(card: Card): string {
  // Keep the account, key fingerprint and refresh selector on the owning machine.
  const identity = [
    card.provider,
    card.key ?? card.signInKey ?? card.user ?? "",
  ];
  return createHash("sha256")
    .update(JSON.stringify(identity))
    .digest("hex")
    .slice(0, 24);
}

async function cardsAt(
  port: number,
  selector?: URLSearchParams,
): Promise<Card[]> {
  const path =
    selector === undefined ? "cards" : `refresh?${selector.toString()}`;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        agent: false,
        method: selector === undefined ? "GET" : "POST",
        path: `/v1/magpie/quotas/${path}`,
        signal: AbortSignal.timeout(selector === undefined ? 1500 : 30_000),
      },
      resolve,
    );
    req.on("error", reject);
    req.end();
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error("Magpie unavailable");
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response) {
    if (!Buffer.isBuffer(chunk) || bytes + chunk.length > 4 * 1024 * 1024) {
      throw new Error("Invalid Magpie response");
    }
    bytes += chunk.length;
    chunks.push(chunk);
  }
  const body = parseJson(Buffer.concat(chunks).toString("utf8"));
  if (!isRecord(body) || !isList(body.data) || !body.data.every(isRecord)) {
    throw new Error("Invalid Magpie cards");
  }
  return body.data;
}

export async function gatewayCards(
  file: string,
  refreshId?: string,
): Promise<Card[]> {
  const record = parseJson(await readFile(file, "utf8"));
  const addr =
    isRecord(record) && typeof record.addr === "string" ? record.addr : "";
  const port = Number(
    /^(?:127\.0\.0\.1|0\.0\.0\.0|\[::\]|localhost):(\d{1,5})$/u.exec(addr)?.[1],
  );
  if (!(port > 0 && port <= 65_535)) {
    throw new Error("Invalid gateway port");
  }
  const cards = await cardsAt(port);
  if (refreshId === undefined) {
    return cards;
  }
  // Never accept a provider or an account from the wire. An empty provider
  // would refresh every vendor, including accounts the user didn't select.
  const card = cards.find((row) => cardId(row) === refreshId);
  if (!card || typeof card.provider !== "string" || !card.provider.trim()) {
    return cards;
  }
  const provider = card.provider.toLowerCase();
  const user = typeof card.user === "string" ? card.user : "";
  // RefreshUsage compares names case-insensitively. Do not refresh an ambiguous match.
  if (
    cards.some(
      (other) =>
        other !== card &&
        typeof other.provider === "string" &&
        other.provider.toLowerCase() === provider &&
        (user === "" ||
          (typeof other.user === "string" &&
            other.user.toLowerCase() === user.toLowerCase())),
    )
  ) {
    return cards;
  }
  const selector = new URLSearchParams({ provider: card.provider });
  if (user !== "") {
    selector.set("user", user);
  }
  return cardsAt(port, selector);
}

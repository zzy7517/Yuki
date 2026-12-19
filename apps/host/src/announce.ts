/*
 * What the host says of itself once it listens: where it is, and how a browser is let in when it
 * needs a token. Kept apart from `main.ts`, which only prints it, so that it can be read in a test.
 */
import { networkInterfaces } from "node:os";

/** An address other machines reach this one on, and the network interface it belongs to. */
interface LanAddress {
  name: string;
  address: string;
}

/** The addresses other machines reach this one on: one for each network it is on. */
export function lanAddresses(
  found: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): LanAddress[] {
  return Object.entries(found).flatMap(([name, list]) =>
    (list ?? [])
      .filter((item) => item.family === "IPv4" && !item.internal)
      .map((item) => ({ name, address: item.address })),
  );
}

/** What the host knows of itself once it listens. */
export interface Started {
  version: string;
  /** The commit of the checkout running, shortly written; left out where there is none. */
  commit?: string | undefined;
  /** Where a browser on this machine opens it. */
  url: string;
  port: number;
  dataDir: string;
  /** It listens on every interface: other machines reach it on this machine's own addresses. */
  everywhere: boolean;
  /** A built web client is served at `/`. */
  webClient: boolean;
  token?: string | undefined;
  tokenFile?: string | undefined;
}

/**
 * The lines printed once the host listens. With a token there is one link for each address a
 * browser can open: a link holds the token, which lets a browser in once and is traded for a cookie.
 */
export function startupLines(
  started: Started,
  addresses: readonly LanAddress[] = lanAddresses(),
): string[] {
  const lines = [
    `Yuki ${started.version}${started.commit === undefined ? "" : ` (${started.commit})`} is on ${started.url}${started.everywhere ? " and on every interface" : ""}   (data: ${started.dataDir})`,
  ];
  if (!started.webClient) {
    lines.push(
      "No web client is built here: open the dev client (`pnpm dev:client`), or build one (`pnpm build:web`).",
    );
  }
  if (started.token !== undefined) {
    // The first link is for this machine; then one for each network it is on, with the name of
    // the interface, so a person recognizes the network their own machine is on.
    const links = [
      { origin: started.url, name: undefined },
      ...(started.everywhere
        ? addresses.map(({ name, address }) => ({
            origin: `http://${address}:${started.port}`,
            name,
          }))
        : []),
    ];
    lines.push(
      "This address needs a token. Open it once in the browser to be let in:",
      ...links.map(
        ({ origin, name }) =>
          `  ${origin}/?token=${started.token}${name === undefined ? "" : `   (${name})`}`,
      ),
      started.everywhere
        ? `(the first is for this machine, the others for the networks it is on; the token is kept in ${started.tokenFile})`
        : `(it is kept in ${started.tokenFile})`,
    );
  }
  return lines;
}

/**
 * What the client imports and git does not keep: three assets copied out of node_modules, and
 * the icons `apps/client/nsh.json` names, written from the logo (`assets/Yuki-Logo.svg`).
 *
 * Ported to Node from eta's `scripts/client-icons.ts` and the asset copies in its
 * `scripts/nsh-client.ts` (0xfe-project/eta, MIT; see VENDORED.md). The logo it reads is
 * Yuki's own; eta's stayed with eta.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { initWasm, Resvg } from "@resvg/resvg-wasm";

const size = 1024;
const inset = 824;
const logo = "Yuki-Logo.svg";

/**
 * - The web, Windows, Linux and Android draw the icon file as it is: the logo (its plate's
 *   corners rounded, the rest transparent), written beside the vector as a 1024-pixel PNG.
 * - macOS draws its icons inset on a transparent canvas, 824 of 1024 pixels: the logo's rounded
 *   square at the size of every other app's in the Dock.
 * - iOS masks a full square itself and takes no alpha channel: the logo with its plate squared
 *   off to fill the canvas, written as RGB. It is drawn at its own 2000 pixels first, where its
 *   shapes meet on whole pixels.
 */
async function writeIcons(client) {
  const assets = join(client, "assets");
  const out = join(client, ".nsh", "icons");
  const macos = join(out, "macos.png");
  const ios = join(out, "ios.png");
  const square = join(assets, "Yuki-Logo.png");
  const platePath = join(assets, logo);
  // A logo that changed after the icons were written has to be drawn again. The
  // files being present is not enough: the Dock icon is this PNG, not the SVG.
  const older = (file, than) =>
    !existsSync(file) || statSync(file).mtimeMs < statSync(than).mtimeMs;
  if (
    existsSync(square) &&
    existsSync(macos) &&
    existsSync(ios) &&
    !older(macos, platePath) &&
    !older(macos, square) &&
    !older(ios, platePath) &&
    !older(ios, square)
  ) {
    return;
  }
  await initWasm(
    readFileSync(
      createRequire(import.meta.url).resolve("@resvg/resvg-wasm/index_bg.wasm"),
    ),
  );
  const render = (svg, width = size) =>
    new Resvg(svg, {
      fitTo: { mode: "width", value: width },
      font: { loadSystemFonts: false },
    }).render();
  const image = (png, at, side) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><image href="data:image/png;base64,${Buffer.from(png).toString("base64")}" x="${at}" y="${at}" width="${side}" height="${side}"/></svg>`;
  const offset = (size - inset) / 2;
  mkdirSync(out, { recursive: true });
  const plate = readFileSync(platePath, "utf8");
  if (!existsSync(square)) {
    writeFileSync(square, render(plate).asPng());
  }
  if (older(macos, square)) {
    writeFileSync(
      macos,
      render(image(readFileSync(square), offset, inset)).asPng(),
    );
  }
  // The plate's own corner radius, as the logo says it.
  const radius = /<rect[^>]*\brx="(\d+)"/.exec(plate)?.[1];
  if (older(ios, square)) {
    writeFileSync(
      ios,
      opaque(
        render(
          image(
            render(
              radius === undefined
                ? plate
                : plate.replace(`rx="${radius}"`, 'rx="0"'),
              2000,
            ).asPng(),
            0,
            size,
          ),
        ).pixels,
      ),
    );
  }
}

// An 8-bit RGB PNG of `size`² RGBA pixels, their alpha dropped.
function opaque(rgba) {
  const row = size * 3 + 1;
  const raw = new Uint8Array(row * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const from = (y * size + x) * 4;
      raw.set(rgba.subarray(from, from + 3), y * row + 1 + x * 3);
    }
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const check = Buffer.alloc(4);
    check.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, check]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array()),
  ]);
}

/** Writes the assets and the icons of the client at `root/apps/client`. */
export async function writeAssets(root) {
  const client = join(root, "apps", "client");
  const assets = join(client, "assets");
  const fromClient = createRequire(join(client, "package.json"));
  const copied = [[fromClient.resolve("jsqr"), "qr-decoder.txt"]];
  for (const [from, name] of copied) {
    copyFileSync(from, join(assets, name));
  }
  await writeIcons(client);
}

import { crc32, deflateSync } from "node:zlib";

const sizes = [192, 512];

export function manifest(title: string, home: string): string {
  return JSON.stringify({
    id: home,
    name: title,
    short_name: Array.from(title).slice(0, 24).join(""),
    start_url: home,
    scope: home,
    display: "standalone",
    background_color: "#ffffff",
    icons: sizes.map((size) => ({
      src: `${home}icon-${size}.png`,
      sizes: `${size}x${size}`,
      type: "image/png",
    })),
  });
}

// No cached previews or credentials. Only a failed window navigation gets the offline notice.
export const worker = `
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.destination !== "document" || request.mode !== "navigate") return;
  event.respondWith(fetch(request).catch(() => new Response(
    "<!doctype html><meta charset=utf-8><meta http-equiv=refresh content=5><title>Yuki</title>Open Yuki to view this app. The page will retry automatically.",
    {status:503, headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"}}
  )));
});`;

function chunk(type: string, data: Buffer): Buffer<ArrayBuffer> {
  const output = Buffer.alloc(data.length + 12);
  output.writeUInt32BE(data.length);
  output.write(type, 4, "ascii");
  data.copy(output, 8);
  output.writeUInt32BE(crc32(output.subarray(4, -4)), output.length - 4);
  return output;
}

// A single page glyph. Only these two fixed dimensions are ever allocated.
const icons = new Map<number, Buffer>();

export function appIcon(name: string): Buffer | undefined {
  const size = sizes.find((s) => name === `icon-${s}.png`);
  if (size === undefined || !Boolean(size)) {
    return;
  }
  const hit = icons.get(size);
  if (hit) {
    return hit;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // grayscale
  const image = Buffer.alloc((size + 1) * size);
  const unit = size / 16;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const col = Math.floor(x / unit),
        row = Math.floor(y / unit);
      const page =
        col >= 3 && col < 13 && row >= 2 && row < 14 && col - row < 8;
      const text =
        col >= 5 && col < (row === 10 ? 9 : 11) && [6, 8, 10].includes(row);
      image[y * (size + 1) + x + 1] = page && !text ? 250 : 25;
    }
  }
  const png = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(image)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  icons.set(size, png);
  return png;
}

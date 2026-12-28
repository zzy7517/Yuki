import { crc32, deflateSync } from "node:zlib";

function chunk(name, data) {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length);
  bytes.write(name, 4, "ascii");
  bytes.set(data, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

// A palette prefix ends on a Base64 boundary, so the app only concatenates
// strings. No rasterization, PNG codec or per-pixel work on the client.
function prefix(side, colors, alpha) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side);
  header.writeUInt32BE(side, 4);
  header.set([8, 3], 8);
  const bytes = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("PLTE", Buffer.from(colors)),
    chunk("tRNS", Buffer.from(alpha)),
  ]);
  if (bytes.length % 3 !== 0) {
    throw new Error("Unaligned PNG prefix");
  }
  return bytes.toString("base64");
}

function pixels(side, indices) {
  const rows = Buffer.alloc(side * (side + 1));
  for (let y = 0; y < side; y++) {
    rows.set(indices.subarray(y * side, (y + 1) * side), y * (side + 1) + 1);
  }
  return Buffer.concat([
    chunk("IDAT", deflateSync(rows, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

// Preserve the original flat PNGs byte for byte, including their 33 levels
// of transparency and 33 shades from the body color to white.
export function flatPalette(side, hex) {
  const rgb = Buffer.from(hex.slice(1), "hex");
  const colors = [];
  const alpha = [];
  for (let i = 0; i <= 32; i++) {
    colors.push(...rgb);
    alpha.push(Math.round((255 * i) / 32));
  }
  for (let i = 0; i <= 32; i++) {
    for (const channel of rgb) {
      colors.push(Math.round(channel + ((255 - channel) * i) / 32));
    }
  }
  return prefix(side, colors, alpha);
}

export function flatPixels(side, rgba) {
  const indices = Buffer.alloc(side * side);
  for (let i = 0; i < indices.length; i++) {
    const alpha = rgba[i * 4 + 3];
    const white = rgba[i * 4];
    indices[i] =
      alpha < 255 || white === 0
        ? Math.round((alpha * 32) / 255)
        : 33 + Math.round((white * 32) / 255);
  }
  return pixels(side, indices);
}

// Joint color quantization. A pixel at the same position in all 11 swatches
// must get one common index. Split along the channel with the greatest range
// across all swatches. Each leaf records its average RGBA for each palette.
export function textured(side, images, swatches) {
  const area = side * side;
  const count = images.length * area;
  const planes = Array.from({ length: swatches.length * 4 }, () =>
    Buffer.alloc(count),
  );
  const indices = Buffer.alloc(count);
  const visible = [];
  for (const [index, image] of images.entries()) {
    for (let i = 0; i < area; i++) {
      const pos = index * area + i;
      if (image[0][i * 4 + 3] === 0) {
        continue;
      }
      visible.push(pos);
      for (const [channel, plane] of planes.entries()) {
        plane[pos] = image[Math.floor(channel / 4)][i * 4 + (channel % 4)];
      }
    }
  }
  // Entry zero is fully transparent. Padding to a multiple of three keeps
  // the PNG prefix aligned even when a material uses fewer than 255 entries.
  const tables = planes.map(() => Buffer.alloc(255));
  let next = 1;
  function partition(points, budget) {
    let spread = 0;
    let channel = planes[0];
    let middle = 0;
    for (const plane of planes) {
      let low = 255;
      let high = 0;
      for (const pos of points) {
        low = Math.min(low, plane[pos]);
        high = Math.max(high, plane[pos]);
      }
      if (high - low > spread) {
        spread = high - low;
        channel = plane;
        middle = (high + low) / 2;
      }
    }
    if (budget > 1 && spread > 0) {
      const left = [];
      const right = [];
      for (const pos of points) {
        (channel[pos] <= middle ? left : right).push(pos);
      }
      const half = Math.floor(budget / 2);
      partition(left, half);
      partition(right, budget - half);
      return;
    }
    for (const pos of points) {
      indices[pos] = next;
    }
    for (const [i, plane] of planes.entries()) {
      let sum = 0;
      for (const pos of points) {
        sum += plane[pos];
      }
      tables[i][next] = Math.round(sum / points.length);
    }
    next++;
  }
  partition(visible, 254);
  const palettes = Object.fromEntries(
    swatches.map((name, i) => {
      const [r, g, b, a] = tables.slice(i * 4, i * 4 + 4);
      const rgb = [];
      for (let j = 0; j < a.length; j++) {
        rgb.push(r[j], g[j], b[j]);
      }
      return [name, prefix(side, rgb, a)];
    }),
  );
  const bodies = images.map((_, i) =>
    pixels(side, indices.subarray(i * area, (i + 1) * area)),
  );
  return { palettes, bodies };
}

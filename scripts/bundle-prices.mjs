// pnpm exec node scripts/bundle-prices.mjs [~/.cache/magpie/models.json]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const source = process.argv[2];
const data = source
  ? JSON.parse(readFileSync(source, "utf8"))
  : await (await fetch("https://models.dev/api.json")).json();
const catalog = {};
for (const [id, provider] of Object.entries(data)) {
  const models = {};
  for (const [key, { id, cost, canonical_model_id }] of Object.entries(
    provider.models ?? {},
  )) {
    if (cost) {
      models[key] = { id, cost, canonical_model_id };
    }
  }
  if (Object.keys(models).length > 0) {
    catalog[id] = { id, models };
  }
}
if (Object.keys(catalog).length === 0) {
  throw new Error("No model prices found");
}
const outputPath = fileURLToPath(
  new URL("../native/server/assets/bundled-prices.json.gz", import.meta.url),
);
mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, gzipSync(JSON.stringify(catalog), { level: 9 }));

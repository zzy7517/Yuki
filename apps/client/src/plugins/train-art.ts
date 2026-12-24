import cabin from "../../assets/train/cabin.webp";
import station from "../../assets/train/station.webp";
import lake from "../../assets/train/lake.webp";
import fields from "../../assets/train/fields.webp";
import peaks from "../../assets/train/peaks.webp";
import coast from "../../assets/train/coast.webp";
import valley from "../../assets/train/valley.webp";

export { cabin };
export const scenery = {
  trainStation: station,
  trainLake: lake,
  trainFields: fields,
  trainPeaks: peaks,
  trainCoast: coast,
  trainValley: valley,
};

const route = [
  "trainLake",
  "trainFields",
  "trainPeaks",
  "trainCoast",
  "trainValley",
] as const;

export function stopFor(today: number) {
  if (!today) return "trainStation";
  return route[(today - 1) % route.length] ?? "trainLake";
}

function drawing(content: string) {
  return (
    "data:image/svg+xml," +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="2172" height="724" viewBox="0 0 2172 724" preserveAspectRatio="none">${content}</svg>`,
    )
  );
}

// Light falls on the two brass sconces in the cabin plate.
export const lights = drawing(`<defs>
  <radialGradient id="glow"><stop stop-color="#ffc462"/><stop offset="1" stop-color="#ffb235" stop-opacity="0"/></radialGradient>
  <linearGradient id="glass"><stop stop-color="#f4aa51"/><stop offset=".5" stop-color="#fff9cc"/><stop offset="1" stop-color="#f4aa51"/></linearGradient>
  </defs>${[96, 2077]
    .map(
      (
        x,
      ) => `<circle cx="${x}" cy="109" r="172" fill="url(#glow)" opacity=".78"/>
    <rect x="${x - 29}" y="72" width="58" height="74" rx="6" fill="url(#glass)"/>`,
    )
    .join("")}`);

// Dust drifting in the light, far behind the trackside trees.
export const motes = drawing(`<g fill="#fff3cd">
  ${Array.from({ length: 32 }, (_, i) => `<circle cx="${((i * 569) % 2156) + 8}" cy="${((i * i * 41) % 710) + 7}" r="${2 + (i % 4)}" opacity="${0.35 + (i % 5) / 10}"/>`).join("")}</g>`);

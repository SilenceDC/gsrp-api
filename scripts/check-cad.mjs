import { readFile } from "node:fs/promises";

const html = await readFile(new URL("../public/cad/index.html", import.meta.url), "utf8");
const scriptBlocks = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];

if (scriptBlocks.length === 0) {
  throw new Error("CAD page does not contain its application script.");
}

for (const [index, match] of scriptBlocks.entries()) {
  // Compile without executing browser code; this catches JavaScript syntax errors.
  new Function(match[1]);
  console.log(`CAD script block ${index + 1}: syntax OK`);
}

const requiredFeatures = [
  'data-view="overview"',
  'data-view="map"',
  'data-view="calls"',
  'data-view="units"',
  'data-view="personnel"',
  'data-view="agencies"',
  'data-view="activity"',
  'id="new-call-btn"',
  'id="map-preview"',
  'id="incident-detail"',
  'id="map-image-select"',
  'data-official-map',
  '/api/v1/map-images',
  'OFFICIAL ER:LC MAP'
];

const missing = requiredFeatures.filter((feature) => !html.includes(feature));
if (missing.length > 0) {
  throw new Error(`CAD page is missing required demo features: ${missing.join(", ")}`);
}

console.log("CAD demo structure check passed.");

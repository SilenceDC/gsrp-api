import { readFile } from "node:fs/promises";

const response = await fetch("https://api.erlc.gg/maps/snow_postals.png", {
  headers: { accept: "image/png" },
  signal: AbortSignal.timeout(15000)
});
if (!response.ok) throw new Error("ER:LC official postal map returned HTTP " + response.status);
const bytes = Buffer.from(await response.arrayBuffer());
if (bytes.length < 24 || bytes.subarray(1, 4).toString("ascii") !== "PNG") {
  throw new Error("ER:LC official postal map was not a valid PNG.");
}
const width = bytes.readUInt32BE(16);
const height = bytes.readUInt32BE(20);
if (width !== 5355 || height !== 5355) {
  throw new Error("Current api.erlc.gg/maps/snow_postals.png returned unexpected dimensions: " + width + "x" + height + "; expected 5355x5355.");
}

// Convert current live API map-space coordinates into the official 5355px raster.
const cad = await readFile(new URL("../public/cad/index.html", import.meta.url), "utf8");
for (const required of [
  "const ERLC_MAP_PIXELS = 5355;",
  "const ERLC_MAP_SOURCE_PIXELS = 29700;",
  "const ERLC_API_COORDINATE_SCALE = 5.5;",
  "const ERLC_MAP_X_OFFSET = 125.9;",
  "const ERLC_MAP_Z_OFFSET = 126.9;"
]) {
  if (!cad.includes(required)) throw new Error("CAD coordinate calibration is missing: " + required);
}
const exampleCoordinate = { x: 1551.425, z: 3725.917 };
const examplePosition = {
  x: (exampleCoordinate.x * 5.5 + 125.9) / 29700 * 100,
  y: (exampleCoordinate.z * 5.5 + 126.9) / 29700 * 100
};
if (examplePosition.x < 0 || examplePosition.x > 100 || examplePosition.y < 0 || examplePosition.y > 100) {
  throw new Error("Calibrated live API example falls outside the 5355px map.");
}
console.log("Verified live upstream snow_postals.png: " + width + "x" + height + "px.");
console.log("Live API example coordinate (" + exampleCoordinate.x + ", " + exampleCoordinate.z +
  ") maps to " + examplePosition.x.toFixed(2) + "%, " + examplePosition.y.toFixed(2) + "%.");

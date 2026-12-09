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

// ER:LC's documented coordinate space spans 3121 units; the current map raster is 5355px.
// Convert each world unit to raster pixels using the measured image width.
const cad = await readFile(new URL("../public/cad/index.html", import.meta.url), "utf8");
if (!cad.includes("const ERLC_WORLD_COORDINATE_SPAN = 3121;")) {
  throw new Error("CAD does not use ER:LC’s documented 3121-unit world span.");
}
const coordinateScale = width / 3121;
const exampleCoordinate = { x: 1084.965, z: 2302.28 };
const examplePosition = {
  x: (exampleCoordinate.x * coordinateScale / width) * 100,
  y: (exampleCoordinate.z * coordinateScale / height) * 100
};
console.log("Verified live upstream snow_postals.png: " + width + "x" + height + "px.");
console.log("ER:LC example coordinate (" + exampleCoordinate.x + ", " + exampleCoordinate.z +
  ") maps to " + examplePosition.x.toFixed(2) + "%, " + examplePosition.y.toFixed(2) + "%." );

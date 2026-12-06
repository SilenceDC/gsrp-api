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

const cad = await readFile(new URL("../public/cad/index.html", import.meta.url), "utf8");
if (!cad.includes("const ERLC_WORLD_COORDINATE_SPAN = 2048;")) {
  throw new Error("CAD does not use the calibrated 2048-unit ER:LC world span.");
}
const coordinateScale = width / 2048;
const postal403 = {
  x: ((width / 2 - 420 * coordinateScale) / width) * 100,
  y: ((height / 2 + 275 * coordinateScale) / height) * 100
};
if (Math.abs(postal403.x - 29.5) > 0.1 || Math.abs(postal403.y - 63.4) > 0.1) {
  throw new Error("Documented postal 403 calibration anchor moved unexpectedly: " + JSON.stringify(postal403));
}
console.log("Verified live upstream snow_postals.png: " + width + "x" + height + "px.");
console.log("Calibrated documented (-420, 275) / postal 403 anchor: " +
  postal403.x.toFixed(2) + "%, " + postal403.y.toFixed(2) + "%.");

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

// The projection lives in public/cad/cad-core.js. The shipped default scale is unchanged and
// unverified: this guards against it moving by accident, not against it being right.
const coreSource = await readFile(new URL("../public/cad/cad-core.js", import.meta.url), "utf8");
if (!coreSource.includes("const DEFAULT_WORLD_SPAN = 2048;") || !coreSource.includes("const MAP_PIXELS = 5355;")) {
  throw new Error("CAD core no longer uses the documented 5355px map with the shipped 2048-unit default span.");
}
// cad-core.js is a classic browser script, so evaluate it rather than require() it (package type is "module").
const coreModule = { exports: {} };
new Function("module", "exports", coreSource)(coreModule, coreModule.exports);
const core = coreModule.exports;
const centre = core.project(core.defaultTransform(), 0, 0);
if (Math.abs(centre.x - 50) > 1e-6 || Math.abs(centre.y - 50) > 1e-6) throw new Error("The ER:LC origin must be the centre of the map.");
if (!(core.project(core.defaultTransform(), 100, 0).x > 50 && core.project(core.defaultTransform(), 0, 100).y > 50)) {
  throw new Error("Positive X must go right and positive Z must go down.");
}
const postal403 = core.project(core.defaultTransform(), -420, 275);
if (Math.abs(postal403.x - 29.5) > 0.1 || Math.abs(postal403.y - 63.4) > 0.1) {
  throw new Error("Documented postal 403 anchor moved unexpectedly under the default scale: " + JSON.stringify(postal403));
}
console.log("Verified live upstream snow_postals.png: " + width + "x" + height + "px.");
console.log("Default (unverified) scale places (-420, 275) / postal 403 at " + postal403.x.toFixed(2) + "%, " + postal403.y.toFixed(2) + "%.");

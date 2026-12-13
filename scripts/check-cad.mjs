import { readFile } from "node:fs/promises";

const html = await readFile(new URL("../public/cad/index.html", import.meta.url), "utf8");
const api = await readFile(new URL("../src/index.ts", import.meta.url), "utf8");
const scriptBlocks = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];

if (scriptBlocks.length === 0) throw new Error("CAD page does not contain its application script.");
for (const [index, match] of scriptBlocks.entries()) {
  new Function(match[1]);
  console.log("CAD script block " + (index + 1) + ": syntax OK");
}

const required = [
  'data-view="overview"',
  'data-view="map"',
  'data-view="players"',
  'data-view="calls"',
  '/api/v1/erlc/live',
  '/api/v1/map-image',
  'nextRefreshAt:0',
  'function parseRetryAfter(response,payload)',
  'if(!document.hidden&&Date.now()>=state.nextRefreshAt)refresh();',
  'payload.refreshAfterSeconds',
  'setInterval(()=>{if(!document.hidden)loadIncidents();},30000)',
  'setInterval(()=>{if(!document.hidden)checkCadAccess();},120000)',
  'document.addEventListener("visibilitychange"',
  'function bindMap(',
  'target.addEventListener("wheel",e=>',
  '/api/v1/cad/incidents',
  'Close incident',
  'postalCode',
  'streetName',
  'if(!incident.postalCode&&!incident.streetName&&(!Number.isFinite(incident.coordinateX)||!Number.isFinite(incident.coordinateZ)))',
  'Add a postal code, street name, or map location.',
  'id="duty-controls"',
  'data-duty-status="available"',
  'data-duty-status="unavailable"',
  'data-duty-status="busy"',
  'data-duty-status="enroute"',
  'data-duty-status="on-scene"',
  'const labels={available:"Available",unavailable:"Unavailable",busy:"Busy",enroute:"Enroute","on-scene":"On-scene"};',
  'id="quick-traffic-stop"',
  '$("server-name").textContent="Georgia State Roleplay";',
  'async function saveDutyStatus(status)',
  'id="close-incident"',
  'ERLC_MAP_PIXELS = 5355',
  'ERLC_MAP_SOURCE_PIXELS = 29700',
  'ERLC_API_COORDINATE_SCALE = 5.5',
  'ERLC_MAP_X_OFFSET = 125.9',
  'ERLC_MAP_Z_OFFSET = 126.9',
  'target.addEventListener("dragstart",e=>{e.preventDefault();return false;},true)',
  'target.addEventListener("pointerdown",e=>',
  'target.addEventListener("pointermove",e=>',
  'target.setPointerCapture(e.pointerId)',
  'function setCameraZoom(nextZoom,anchorX=0.5,anchorY=0.5)',
  'function applyMapTransform(target)',
  'data-map-action="in"',
  'img.draggable=false',
  'loadMap();refresh();'
];
const forbidden = [
  'DEMO ENVIRONMENT',
  'DEMO MODE',
  'DEMONSTRATION BUILD',
  'map-image-select',
  'selectedOfficialMap',
  'DEMO ADMINISTRATOR',
  'Illustrative',
  'illustrative',
  'sample records',
  'Georgia State Patrol',
  'Atlanta Police',
  'OFFICIAL ER:LC MAP',
  '5355×5355 OFFICIAL MAP',
  'Connected to the GSRP ER:LC private server API',
  'Player and emergency-call positions from ER:LC',
  'class="map-legend"'
];
const missing = required.filter(value => !html.includes(value));
if (!api.includes("https://api.erlc.gg/maps/snow_postals.png")) missing.push("API uses official snow_postals.png");
if (!api.includes("const LIVE_CACHE_SECONDS = 5;") ||
    !api.includes("const LIVE_MAX_STALE_SECONDS = 45;") ||
    !api.includes('response.status === 429 || response.headers.has("retry-after")')) {
  missing.push("API uses adaptive ER:LC refresh and respects cooldowns");
}
if (!api.includes("postal_code") || !api.includes("street_name") || !api.includes("coordinate_x") || !api.includes("coordinate_z")) missing.push("API persists incident postal, street and world-coordinate fields");
if (!api.includes("incident_type") || !api.includes("CAD_INCIDENT_TYPES")) missing.push("API stores and validates incident types");
if (!api.includes("async function cadUnitStatus")) missing.push("API stores verified unit availability in KV");
if (!api.includes('const CAD_UNIT_STATUSES = new Set(["available", "unavailable", "busy", "enroute", "on-scene"]);')) missing.push("API accepts all five CAD duty statuses");
const present = forbidden.filter(value => html.includes(value));
if (missing.length) throw new Error("CAD is missing required live features: " + missing.join(", "));
if (present.length) throw new Error("CAD still contains removed demo/selector content: " + present.join(", "));
console.log("GSRP live CAD checks passed.");

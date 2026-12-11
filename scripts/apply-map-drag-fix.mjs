// Applies the CAD map drag/pan fix to public/cad/index.html.
//
//   node scripts/apply-map-drag-fix.mjs            (from the repo root)
//   node apply-map-drag-fix.mjs path/to/index.html
//
// Every change is an exact-text replacement. If any anchor is missing the script
// stops without writing anything, so it can never half-apply. Running it twice is safe.

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const target = process.argv[2]
  ? process.argv[2]
  : fileURLToPath(new URL("../public/cad/index.html", import.meta.url));

let html = await readFile(target, "utf8");
const eol = html.includes("\r\n") ? "\r\n" : "\n";
const n = (s) => s.replace(/\n/g, eol);

if (html.includes("function cameraLimits(target)")) {
  console.log("Map drag fix is already applied. Nothing to do.");
  process.exit(0);
}

const edits = [];
const edit = (name, oldText, newText) => edits.push({ name, oldText: n(oldText), newText: n(newText) });

// 1. CSS: let the zoomed map travel across the whole map frame, not just an invisible square.
edit(
  "css: map may pan across the full frame",
  `\n</style>\n</head>`,
  `
/* Let the zoomed map travel across the whole frame instead of stopping at an invisible square.
   The frame (.map-frame, overflow:hidden) still clips it, so it cannot cover nearby panels. */
.map-frame .map-stage{overflow:visible}
</style>
</head>`
);

// 2. JS: camera limits that follow the real viewport (the frame), plus a clamp that uses them.
edit(
  "js: clampCamera uses the real viewport",
  `function clampCamera(){
 const maxCamera=Math.max(0,(state.zoom-1)/(2*state.zoom));
 state.cameraX=Math.max(-maxCamera,Math.min(maxCamera,state.cameraX));
 state.cameraY=Math.max(-maxCamera,Math.min(maxCamera,state.cameraY));
}`,
  `function visibleMap(){
 for(const id of ["map-full","map-incidents","map-preview"]){
  const el=$(id);
  if(el&&el.offsetWidth>0&&el.offsetHeight>0&&el.querySelector(".map-stage"))return el;
 }
 return null;
}
function cameraLimits(target){
 // How far the camera may move (as a fraction of the map) before the map edge would
 // pull away from the edge of the frame. An axis the map does not overflow stays centred.
 const stage=target&&target.querySelector(".map-stage");
 if(!stage)return null;
 const frame=target.getBoundingClientRect(),box=stage.getBoundingClientRect();
 // The map plane fills the stage inside its 1px side borders, so measure that inner square.
 const side=box.width-(stage.offsetWidth-stage.clientWidth);
 if(!frame.width||!frame.height||!(side>0))return null;
 const plane=side*state.zoom;
 return{x:Math.max(0,(plane-frame.width)/(2*plane)),y:Math.max(0,(plane-frame.height)/(2*plane))};
}
function clampCamera(){
 const limits=cameraLimits(visibleMap());
 const fallback=Math.max(0,(state.zoom-1)/(2*state.zoom));
 const maxX=limits?limits.x:fallback,maxY=limits?limits.y:fallback;
 state.cameraX=Math.max(-maxX,Math.min(maxX,state.cameraX));
 state.cameraY=Math.max(-maxY,Math.min(maxY,state.cameraY));
}`
);

// 3. JS: each map clamps the shared camera to its own frame when it draws.
edit(
  "js: applyMapTransform clamps per map",
  ` if(plane){
  plane.style.width=(state.zoom*100)+"%";
  plane.style.height=(state.zoom*100)+"%";
  plane.style.transform="translate(-50%,-50%) translate("+(-state.cameraX*100)+"%, "+(-state.cameraY*100)+"%)";
 }`,
  ` if(plane){
  const limits=cameraLimits(target);
  const camX=limits?Math.max(-limits.x,Math.min(limits.x,state.cameraX)):state.cameraX;
  const camY=limits?Math.max(-limits.y,Math.min(limits.y,state.cameraY)):state.cameraY;
  plane.style.width=(state.zoom*100)+"%";
  plane.style.height=(state.zoom*100)+"%";
  plane.style.transform="translate(-50%,-50%) translate("+(-camX*100)+"%, "+(-camY*100)+"%)";
 }`
);

// 4. JS: a drag may start on a marker (only the zoom buttons block it).
edit(
  "js: drag can start on markers",
  `const isMapControl=e=>e.target instanceof Element&&e.target.closest(".map-controls,.player-marker,.call-marker,.incident-marker");`,
  `const isMapControl=e=>e.target instanceof Element&&e.target.closest(".map-controls");`
);

// 5. JS: a second finger must not hijack the drag in progress.
edit(
  "js: ignore extra pointers while dragging",
  `  if(isMapControl(e))return;
`,
  `  if(isMapControl(e))return;
  if(activePointer!==null)return;
`
);

// 6. JS: clamp while dragging with the same limits the maps draw with.
edit(
  "js: pointermove uses camera limits",
  `  const maxCamera=Math.max(0,(state.zoom-1)/(2*state.zoom));
  state.cameraX=Math.max(-maxCamera,Math.min(maxCamera,originX+dx/(bounds.width*state.zoom)));
  state.cameraY=Math.max(-maxCamera,Math.min(maxCamera,originY+dy/(bounds.height*state.zoom)));
  applyAllMapTransforms();`,
  `  const fallback=Math.max(0,(state.zoom-1)/(2*state.zoom));
  const limits=cameraLimits(target)||{x:fallback,y:fallback};
  state.cameraX=Math.max(-limits.x,Math.min(limits.x,originX+dx/(bounds.width*state.zoom)));
  state.cameraY=Math.max(-limits.y,Math.min(limits.y,originY+dy/(bounds.height*state.zoom)));
  applyAllMapTransforms();`
);

// 7. JS: zoom buttons keep working after the map is rebuilt (delegated click instead of per-button listeners).
edit(
  "js: delegated zoom button clicks",
  ` target.querySelectorAll("[data-map-action]").forEach(button=>button.addEventListener("click",()=>{
  const action=button.dataset.mapAction;
  if(action==="in")setCameraZoom(state.zoom*1.25);
  else if(action==="out")setCameraZoom(state.zoom/1.25);
  else resetCamera();
 }));`,
  ` target.addEventListener("click",e=>{
  const button=e.target instanceof Element?e.target.closest("[data-map-action]"):null;
  if(!button||!target.contains(button))return;
  const action=button.dataset.mapAction;
  if(action==="in")setCameraZoom(state.zoom*1.25);
  else if(action==="out")setCameraZoom(state.zoom/1.25);
  else resetCamera();
 });`
);

// 8. JS: re-fit the camera when switching views and when the window is resized.
edit(
  "js: refit camera on view change",
  `window.scrollTo({top:0,behavior:"smooth"});}`,
  `window.scrollTo({top:0,behavior:"smooth"});requestAnimationFrame(()=>{clampCamera();applyAllMapTransforms();});}`
);
edit(
  "js: refit camera on resize",
  `setView("overview");loadMap();refresh();checkCadAccess();`,
  `window.addEventListener("resize",()=>{clampCamera();applyAllMapTransforms();});
setView("overview");loadMap();refresh();checkCadAccess();`
);

// Make sure every anchor exists exactly once before touching anything.
const problems = [];
for (const { name, oldText } of edits) {
  const count = html.split(oldText).length - 1;
  if (count !== 1) problems.push(`${name}: expected 1 match, found ${count}`);
}
if (problems.length) {
  console.error("Not applied. The file does not match what this script expects:\n - " + problems.join("\n - "));
  process.exit(1);
}

for (const { oldText, newText } of edits) html = html.replace(oldText, () => newText);
await writeFile(target, html);
console.log(`Applied ${edits.length} edits to ${target}`);

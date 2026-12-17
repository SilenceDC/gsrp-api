export const PERMISSIONS = [
  "dispatch.view", "dispatch.manage", "dispatch.self", "records.read", "records.write",
  "warrants.manage", "radio.use", "radio.manage", "bodycam.view",
  "agency.shouts"
] as const;
export type Permission = typeof PERMISSIONS[number];
export const SCOPED_PERMISSIONS = ["records.read", "records.write", "warrants.manage", "agency.shouts"] as const;
export function permissionScopes(p:Set<string>,...keys:string[]):string[] {
  return [...p].flatMap(value=>{const at=value.indexOf("@");return at>0&&keys.includes(value.slice(0,at))?[value.slice(at+1)]:[];});
}
export function scopedPermission(p:Set<string>,key:string,agency:string):boolean {
  return p.has("*")||p.has(key)||!!agency&&p.has(key+"@"+agency);
}
export type Point = { x: number; z: number };
export type DispatchUnit = Point & { id: string; callsign: string; team: string; status: string };
export type DispatchCall = Point & { id: string; team: string; priority: number };
export const KINDS = ["civilian", "vehicle", "license", "police", "fire", "medical", "warrant"] as const;
export type RecordKind = typeof KINDS[number];
export const DEFAULT_SETTINGS = {
  autoDispatch: false, selfDispatch: false, showCallCode: true, requireClock: false,
  requireBodycam: false, autoCharacters: false, autoRegistration: false,
  characterLimit: 3, unitsPerCall: 1, aiEnabled: false,
  sequenceFormat: "YYYYMMDD-####", shoutChannels: {} as Record<string, { guildId: string; channelId: string }>
};
export type Settings = typeof DEFAULT_SETTINGS;
export function settingsFrom(value: unknown): Settings {
  const v = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const result = { ...DEFAULT_SETTINGS, shoutChannels: {} } as Settings;
  for (const key of ["autoDispatch","selfDispatch","showCallCode","requireClock","requireBodycam","autoCharacters","autoRegistration","aiEnabled"] as const) {
    if (typeof v[key] === "boolean") result[key] = v[key] as boolean;
  }
  for (const [key, max] of [["characterLimit", 20], ["unitsPerCall", 5]] as const) {
    const n = Number(v[key]);
    if (Number.isInteger(n) && n >= 1 && n <= max) result[key] = n;
  }
  if (typeof v.sequenceFormat === "string" && validSequence(v.sequenceFormat)) result.sequenceFormat = v.sequenceFormat;
  if (v.shoutChannels && typeof v.shoutChannels === "object") {
    for (const [agency, item] of Object.entries(v.shoutChannels)) {
      if (!/^[\w-]{1,80}$/.test(agency) || !item || typeof item !== "object") continue;
      const c = item as Record<string, unknown>;
      if (/^\d{17,20}$/.test(String(c.guildId)) && /^\d{17,20}$/.test(String(c.channelId)))
        result.shoutChannels[agency] = { guildId: String(c.guildId), channelId: String(c.channelId) };
    }
  }
  return result;
}
export function validSequence(format: string): boolean {
  return format.length <= 60 && /#{1,8}/.test(format) &&
    /^(?:YYYY|MM|DD|#+|[-_/])*$/.test(format) && (format.match(/#+/g) ?? []).length === 1 &&
    ["YYYY","MM","DD"].every(t=>format.split(t).length<=2) &&
    (!format.includes("DD")||(format.includes("MM")&&format.includes("YYYY"))) &&
    (!format.includes("MM")||format.includes("YYYY"));
}
export function sequenceNumber(format: string, date: Date, count: number): string {
  if (!validSequence(format) || !Number.isSafeInteger(count) || count < 1) throw new Error("Invalid sequence.");
  const pad = (n: number) => String(n).padStart(2, "0");
  return format.replace("YYYY", String(date.getUTCFullYear())).replace("MM", pad(date.getUTCMonth()+1))
    .replace("DD", pad(date.getUTCDate())).replace(/#+/, part => String(count).padStart(part.length, "0"));
}
// Highest priority calls are considered first. A unit can only be chosen once.
// Teams must match when a call specifies a team.
export function planDispatch(calls: DispatchCall[], units: DispatchUnit[], busy: Set<string>, limit: number):
  { callId: string; unit: DispatchUnit }[] {
  const used = new Set(busy);
  const result: { callId: string; unit: DispatchUnit }[] = [];
  for (const call of [...calls].sort((a,b) => a.priority-b.priority || a.id.localeCompare(b.id))) {
    const candidates = units.filter(u => !used.has(u.id) && u.status === "available" &&
      Number.isFinite(u.x) && Number.isFinite(u.z) &&
      (!call.team || u.team.toLowerCase() === call.team.toLowerCase()))
      .sort((a,b) => Math.hypot(a.x-call.x,a.z-call.z)-Math.hypot(b.x-call.x,b.z-call.z) || a.id.localeCompare(b.id));
    for (const unit of candidates.slice(0, Math.max(0, limit))) {
      used.add(unit.id);
      result.push({ callId: call.id, unit });
    }
  }
  return result;
}
export function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value === "string") { try { return parseObject(JSON.parse(value)); } catch { return {}; } }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
export function textValue(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}
export function finitePoint(x: unknown, z: unknown): Point | null {
  if (x === null || x === undefined || z === null || z === undefined || x === "" || z === "") return null;
  const a = Number(x), b = Number(z);
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a) < 100000 && Math.abs(b) < 100000 ? { x:a, z:b } : null;
}

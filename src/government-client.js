import * as Y from "yjs";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import * as syncProtocol from "y-protocols/sync";
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate
} from "y-protocols/awareness";

const $ = (id) => document.getElementById(id);
const state = {
  user: null,
  verified: false,
  platformAdmin: false,
  platformOwner: false,
  platformPermissions: [],
  platformRoleGuildId: "",
  agencies: [],
  agencyRoles: [],
  agencyMembers: [],
  selectedAgency: "",
  documents: [],
  applicationQuestions: [],
  applicationForms: [],
  applicationAgencyId: "",
  selectedApplicationFormId: "",
  currentApplicationForm: null,
  activeDocument: null,
  activeTab: "overview",
  doc: null,
  text: null,
  awareness: null,
  socket: null,
  reconnectTimer: null,
  reconnectAttempt: 0,
  shouldReconnect: false,
  saveTimer: null,
  savedText: "",
  initialText: "",
  synced: false,
  applyingRemote: false,
  editorGeneration: 0
};
let documentPreviewMode = false;

const platformPermissionChoices = [
  ["agencies.read", "View all departments"],
  ["agencies.create", "Create departments"],
  ["agencies.manage", "Edit, archive and restore departments"],
  ["documents.read", "View government documents"],
  ["documents.create", "Create government documents"],
  ["documents.edit", "Edit government document drafts"],
  ["documents.submit", "Submit documents for review"],
  ["documents.approve", "Approve documents"],
  ["documents.publish", "Publish documents"],
  ["documents.delete", "Delete draft documents"]
];
const hasPlatformPermission = permission => state.platformOwner || state.platformPermissions.includes(permission);
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[char]));
const json = (value) => JSON.stringify(value);
const docText = (content) => {
  if (typeof content === "string") return content;
  if (content && typeof content.text === "string") return content.text;
  return "";
};

async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  headers.set("accept", "application/json");
  const method = String(options.method || "GET").toUpperCase();
  let response;
  let lastError;
  for (let attempt = 0; attempt < (method === "GET" ? 2 : 1); attempt += 1) {
    try {
      response = await fetch(path, {
        credentials: "same-origin",
        cache: "no-store",
        ...options,
        headers,
        signal: options.signal || AbortSignal.timeout(10000)
      });
      if (method === "GET" && attempt === 0 &&
          [408, 429, 500, 502, 503, 504].includes(response.status)) {
        try { await response.body?.cancel(); } catch {}
        await new Promise(resolve => setTimeout(resolve, 200));
        continue;
      }
      break;
    } catch (error) {
      lastError = error;
      if (method !== "GET" || attempt > 0) throw error;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  }
  if (!response) throw lastError || new Error("The API request failed.");
  let payload = {};
  try { payload = await response.json(); } catch {}
  if (!response.ok || payload.ok === false) {
    const error = new Error(payload.error || ("Request failed with HTTP " + response.status));
    error.status = response.status;
    throw error;
  }
  return payload;
}

function notify(message, type = "info") {
  const el = $("notice");
  el.textContent = message;
  el.dataset.type = type;
  el.classList.add("visible");
  clearTimeout(notify.timer);
  notify.timer = setTimeout(() => el.classList.remove("visible"), 4500);
}

function setTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll("[data-tab]").forEach((el) => el.classList.toggle("active", el.dataset.tab === tab));
  renderMain();
}

function selectedAgency() {
  return state.agencies.find((agency) => String(agency.id) === state.selectedAgency) || null;
}

async function loadAgencies() {
  const result = await api("/api/v1/government/agencies");
  state.agencies = Array.isArray(result.agencies) ? result.agencies : [];
  if (!state.selectedAgency && state.agencies.length) state.selectedAgency = String(state.agencies[0].id);
  if (!state.agencies.some((agency) => String(agency.id) === state.selectedAgency)) {
    state.selectedAgency = state.agencies.length ? String(state.agencies[0].id) : "";
  }
}

async function loadDocuments() {
  try {
    const result = await api("/api/v1/government/documents");
    state.documents = Array.isArray(result.documents) ? result.documents : [];
  } catch (error) {
    state.documents = [];
    notify(error.message, "error");
  }
}

function statusPill(status) {
  const safe = String(status || "draft").toLowerCase().replace(/[^a-z_]/g, "");
  return '<span class="pill pill-' + safe + '">' + esc(String(status || "draft").replaceAll("_", " ")) + "</span>";
}

function documentCard(doc) {
  return '<button class="doc-card" type="button" data-open-document="' + esc(doc.id) + '">' +
    '<span class="doc-type">' + esc(String(doc.document_type || "official_document").replaceAll("_", " ").toUpperCase()) + "</span>" +
    "<strong>" + esc(doc.title) + "</strong>" +
    '<span class="doc-summary">' + esc(doc.summary || "No summary provided.") + "</span>" +
    '<span class="doc-card-footer">' + statusPill(doc.document_status) +
    '<span>' + esc(doc.document_number || "Unnumbered") + "</span></span></button>";
}

async function clearTestData(event) {
  if (!state.platformOwner) return;
  if (!confirm("This clears all Traffic Stop CAD incidents and all government documents, including bills. This cannot be undone.")) return;
  const confirmation = prompt("Type CLEAR TRAFFIC INCIDENTS AND DOCUMENTS to continue.");
  if (confirmation !== "CLEAR TRAFFIC INCIDENTS AND DOCUMENTS") return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const result = await api("/api/v1/government/platform/test-data", {
      method: "POST",
      body: json({ confirmation })
    });
    await loadDocuments();
    renderMain();
    notify("Cleared " + result.deleted.trafficIncidents + " traffic incidents and " + result.deleted.documents + " documents.", "success");
  } catch (error) {
    notify(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

function renderOverview() {
  const published = state.documents.filter((doc) => doc.document_status === "published").length;
  const draft = state.documents.filter((doc) => ["draft", "under_review"].includes(doc.document_status)).length;
  return '<div class="page-heading"><div><div class="eyebrow">GSRP GOVERNMENT</div><h1>Government workspace</h1><p>Agencies, legislation, applications and official records in one place.</p></div>' +
    '<div class="page-actions"><button class="button button-primary" data-action="new-document">＋ New document</button>' + (state.platformOwner ? '<button class="button button-danger" data-action="clear-test-data">Clear test incidents & documents</button>' : "") + '</div></div>' +
    '<div class="stats-grid"><div class="stat"><span>Agencies available</span><strong>' + state.agencies.length + '</strong></div>' +
    '<div class="stat"><span>Published documents</span><strong>' + published + '</strong></div>' +
    '<div class="stat"><span>Drafts and reviews</span><strong>' + draft + '</strong></div></div>' +
    '<section class="section-block"><div class="section-title"><div><h2>Recent government documents</h2><p>Approved and published records, plus documents available to your agency.</p></div><button class="button button-quiet" data-tab="legislation">View all</button></div>' +
    (state.documents.length ? '<div class="doc-grid">' + state.documents.slice(0, 6).map(documentCard).join("") + "</div>" :
      '<div class="empty-state"><strong>No documents yet</strong><span>Published legislation and agency documents will appear here.</span></div>') +
    '</section><section class="section-block"><div class="section-title"><div><h2>Agencies</h2><p>Choose an agency to manage its applications and personnel records.</p></div><button class="button button-quiet" data-tab="agencies">Open agencies</button></div>' +
    '<div class="agency-grid">' + state.agencies.slice(0, 6).map((agency) =>
      '<button class="agency-card" data-select-agency="' + esc(agency.id) + '" data-tab="agencies"><span class="agency-icon">⌂</span><strong>' + esc(agency.name) + '</strong><small>' + esc(agency.code) + '</small></button>'
    ).join("") + '</div></section>';
}

function renderLegislation() {
  return '<div class="page-heading"><div><div class="eyebrow">PUBLIC RECORDS & INTERNAL DRAFTS</div><h1>Legislation & documents</h1><p>Bills, laws, executive orders, policies and official documents.</p></div>' +
    '<button class="button button-primary" data-action="new-document">＋ Create document</button></div>' +
    '<div class="filter-row"><input id="document-search" class="field search-field" placeholder="Search title, number or summary"><select id="document-filter" class="field"><option value="">All document types</option><option value="bill">Bills</option><option value="law">Laws</option><option value="executive_order">Executive orders</option><option value="policy">Policies</option><option value="official_document">Official documents</option></select></div>' +
    '<div id="document-list" class="doc-grid">' + (state.documents.length ? state.documents.map(documentCard).join("") :
      '<div class="empty-state"><strong>No documents available</strong><span>Published records appear here. Agency drafts are visible to permitted members.</span></div>') + "</div>";
}

function agencyOptions() {
  return state.agencies.map((agency) =>
    '<option value="' + esc(agency.id) + '"' + (String(agency.id) === state.selectedAgency ? " selected" : "") + ">" + esc(agency.name) + "</option>"
  ).join("");
}

const agencyRolePermissionSets = [
  ["Agency access", [["agency.members.read","View agency roster"],["agency.members.manage","Add, update and remove members"],["agency.roles.manage","Create and edit ranks"]]],
  ["Personnel", [["personnel.read","View personnel records"],["personnel.read_self","View own records"],["personnel.write","Create any personnel action"],["personnel.promote","Promote members"],["personnel.demote","Demote members"],["personnel.infraction","Record infractions"],["personnel.strike","Record strikes"],["personnel.suspension","Record suspensions"],["personnel.commendation","Record commendations"],["personnel.terminate","End membership"],["personnel.resignation","Record resignations"],["personnel.leave_of_absence","Record leave of absence"],["personnel.transfer","Record transfers"],["personnel.appeals.review","Review appeals"]]],
  ["Applications", [["applications.manage","Configure application form"],["applications.review","Review applications"]]],
  ["Documents", [["documents.read","View agency documents"],["documents.create","Create documents"],["documents.edit","Edit drafts"],["documents.submit","Submit for approval"],["documents.approve","Approve documents"],["documents.publish","Publish documents"],["documents.delete","Delete drafts"]]]
];
const discordPermissionSets = [
  ["Agency access", [["agency.members.read","View agency roster"],["agency.members.manage","Manage roster members"],["agency.roles.manage","Manage ranks and Discord setup"]]],
  ["Personnel", [["personnel.read","View personnel records"],["personnel.read_self","View own records"],["personnel.write","Create any personnel action"],["personnel.promote","Promote members"],["personnel.demote","Demote members"],["personnel.infraction","Record infractions"],["personnel.strike","Record strikes"],["personnel.suspension","Record suspensions"],["personnel.commendation","Record commendations"],["personnel.terminate","End membership"],["personnel.resignation","Record resignations"],["personnel.leave_of_absence","Record leave of absence"],["personnel.transfer","Record transfers"],["personnel.appeals.review","Review appeals"]]],
  ["Applications", [["applications.manage","Configure application form"],["applications.review","Review applications"]]],
  ["Documents", [["documents.read","View agency documents"],["documents.create","Create documents"],["documents.edit","Edit drafts"],["documents.submit","Submit for approval"],["documents.approve","Approve documents"],["documents.publish","Publish documents"],["documents.delete","Delete drafts"]]]
];
function agencyPermissionGroup(title, permissions, selected, inputName) {
  const values = Array.isArray(selected) ? selected.map(String) : [];
  const name = inputName || "permissions";
  return '<fieldset class="permission-group"><legend>' + esc(title) + '</legend><div class="permission-options">' +
    permissions.map(([key,label]) => '<label class="permission-option"><input type="checkbox" name="' + esc(name) + '" value="' + esc(key) + '"' + (values.includes(key) ? " checked" : "") + '><span><strong>' + esc(label) + '</strong><small>' + esc(key) + '</small></span></label>').join("") +
    '</div></fieldset>';
}
function permissionGroupsHtml(groups, selected, inputName) {
  return groups.map(([title,permissions]) => agencyPermissionGroup(title, permissions, selected, inputName)).join("");
}
function permissionLabel(permission) {
  const labels = {"agency.members.read":"View roster","agency.members.manage":"Manage members","agency.roles.manage":"Manage ranks","documents.read":"View documents","documents.create":"Create documents","documents.edit":"Edit drafts","documents.submit":"Submit documents","documents.approve":"Approve documents","documents.publish":"Publish documents","documents.delete":"Delete drafts","applications.manage":"Configure applications","applications.review":"Review applications","personnel.read":"View personnel records","personnel.read_self":"View own records","personnel.write":"All personnel actions","personnel.promote":"Promotions","personnel.demote":"Demotions","personnel.infraction":"Infractions","personnel.strike":"Strikes","personnel.suspension":"Suspensions","personnel.commendation":"Commendations","personnel.terminate":"End membership","personnel.resignation":"Resignations","personnel.leave_of_absence":"Leave of absence","personnel.transfer":"Transfers","personnel.appeals.review":"Review appeals"};
  return labels[permission] || permission;
}
function roleEditorForm(role) {
  const permissions = role ? role.permissions || [] : [];
  const roleId = role ? String(role.id) : "";
  const unrestricted = role && state.platformAdmin ? agencyPermissionGroup("Administrator", [["*","All agency permissions"]], permissions, "permissions") : "";
  return '<form class="agency-role-form role-edit-form" data-role-edit="' + esc(roleId) + '" hidden><strong>Edit rank</strong><div class="form-grid">' +
    '<label>Rank name<input class="field" name="name" required maxlength="60" value="' + esc(role ? role.name : "") + '"></label>' +
    '<input type="hidden" name="key" value="' + esc(role ? role.key : "") + '">' +
    '<label>Rank level<input class="field" type="number" name="level" min="0" max="99" required value="' + esc(role ? role.level : 0) + '"><small>Higher numbers appear higher in the roster.</small></label></div>' +
    permissionGroupsHtml(agencyRolePermissionSets, permissions, "permissions") + unrestricted +
    '<div class="form-actions"><button class="button button-primary">Save rank</button><button type="button" class="button button-quiet" data-cancel-role-edit>Cancel</button></div></form>';
}
function renderPlatformRoleConfig(config) {
  const guilds = Array.isArray(config.guilds) ? config.guilds : [];
  const roles = Array.isArray(config.roles) ? config.roles : [];
  const selectedPermissions = new Map((config.rolePermissions || []).map(entry => [String(entry.roleId), new Set(entry.permissions || [])]));
  const notice = config.optionsError ? '<div class="form-status">' + esc(config.optionsError) + '</div>' : "";
  if (!guilds.length) return notice || '<div class="empty-state"><strong>No confirmed Government Discord server</strong><span>Confirm a server in the department Discord settings first.</span></div>';
  const roleCards = roles.map(role => {
    const chosen = selectedPermissions.get(String(role.id)) || new Set();
    return '<details class="platform-role-permission-card" data-platform-role="' + esc(role.id) + '"><summary><strong>' + esc(role.name) + '</strong></summary><div class="platform-permission-grid">' +
      platformPermissionChoices.map(([key, label]) => '<label><input type="checkbox" data-platform-permission="' + esc(key) + '"' + (chosen.has(key) ? ' checked' : '') + '> ' + esc(label) + '</label>').join("") +
      '</div></details>';
  }).join("");
  return notice + '<form id="platform-role-permission-form" class="platform-role-permission-form"><label>Government Discord server<select class="field" id="platform-role-guild">' +
    guilds.map(guild => '<option value="' + esc(guild.id) + '"' + (String(guild.id) === String(config.guildId) ? ' selected' : '') + '>' + esc(guild.name) + '</option>').join("") +
    '</select></label><p class="form-hint">Only the platform owner can assign these permissions. Members receive them when they hold the selected role in this confirmed server.</p>' +
    '<div class="platform-role-permission-list">' + (roleCards || '<div class="empty-state"><strong>No assignable Discord roles</strong><span>Check that the bot can read roles in this server.</span></div>') + '</div>' +
    '<div class="form-actions"><button class="button button-primary"' + (roles.length ? '' : ' disabled') + '>Save Government role access</button></div></form>';
}
async function loadPlatformRoleConfig(requestedGuildId) {
  const host = $("platform-role-config");
  if (!host || !state.platformOwner) return;
  host.innerHTML = '<div class="loading">Loading confirmed Discord roles…</div>';
  try {
    const guildId = requestedGuildId || state.platformRoleGuildId;
    const suffix = guildId ? "?guildId=" + encodeURIComponent(guildId) : "";
    const config = await api("/api/v1/government/platform/roles" + suffix);
    state.platformRoleGuildId = String(config.guildId || "");
    host.innerHTML = renderPlatformRoleConfig(config);
    const guildSelect = $("platform-role-guild");
    if (guildSelect) guildSelect.addEventListener("change", event => loadPlatformRoleConfig(event.currentTarget.value));
    const form = $("platform-role-permission-form");
    if (form) form.addEventListener("submit", async event => {
      event.preventDefault();
      const rolePermissions = [...form.querySelectorAll("[data-platform-role]")].map(card => ({
        roleId: card.dataset.platformRole,
        permissions: [...card.querySelectorAll("[data-platform-permission]:checked")].map(input => input.dataset.platformPermission)
      }));
      try {
        await api("/api/v1/government/platform/roles", { method: "PUT", body: json({ guildId: state.platformRoleGuildId, rolePermissions }) });
        notify("Government role permissions saved.", "success");
        await loadPlatformRoleConfig(state.platformRoleGuildId);
      } catch (error) { notify(error.message, "error"); }
    });
  } catch (error) {
    host.innerHTML = '<div class="form-status">' + esc(error.message) + '</div>';
  }
}
function renderPlatformRoleSettings() {
  return '<section class="panel platform-role-settings"><div class="panel-heading"><div><h2>Government role permissions</h2><p>Only you can change these grants. They apply across Government documents and departments.</p></div><span class="pill">OWNER ONLY</span></div><div id="platform-role-config"><div class="loading">Loading confirmed Discord roles…</div></div></section>';
}
function renderAgencies() {
  const agency = selectedAgency();
  const canCreateDepartment = hasPlatformPermission("agencies.create");
  const canManageDepartments = hasPlatformPermission("agencies.manage");
  let admin = "";
  if (canCreateDepartment) {
    admin += '<section class="panel"><div class="panel-heading"><div><h2>Create a department</h2><p>Add a department and its Discord invite.</p></div></div>' +
      '<form id="create-agency-form" class="form-grid"><label>Department name<input class="field" name="name" required maxlength="80" placeholder="Georgia State Patrol"></label>' +
      '<label>Department category<select class="field" name="agencyType"><option value="law_enforcement">Law enforcement</option><option value="fire_rescue">Fire and Rescue</option><option value="medical">EMS</option><option value="security">Security</option><option value="federal">Federal</option><option value="government">Government</option><option value="other">Other</option></select></label>' +
      '<label>Visibility<select class="field" name="visibility"><option value="private">Private</option><option value="invite_only">Invite only</option><option value="public">Public</option></select></label>' +
      '<label class="full">Discord invite code or link<input class="field" name="discordInviteUrl" maxlength="120" placeholder="discord.gg/example"></label>' +
      '<div class="form-actions full"><button class="button button-primary">Create department</button></div></form></section>';
  }
  if (state.platformOwner) admin += renderPlatformRoleSettings();
  if (!agency) return '<div class="page-heading"><div><div class="eyebrow">ORGANISATION</div><h1>Departments</h1><p>Manage department rosters, rank structure and personnel actions.</p></div></div>' + admin +
    '<div class="empty-state"><strong>No departments are configured</strong><span>A platform administrator can create the first department.</span></div>';
  const settings = canManageDepartments
    ? '<section class="panel"><div class="panel-heading"><div><h2>Department settings</h2><p>Update the department name and invitation link.</p></div><span class="pill">' + esc(agency.agency_status || "active") + '</span></div>' +
      '<form id="agency-settings-form" class="form-grid"><label>Department name<input class="field" name="name" required maxlength="80" value="' + esc(agency.name) + '"></label>' +
      '<label>Discord invite code or link<input class="field" name="discordInviteUrl" maxlength="120" value="' + esc(agency.discord_invite_url || "") + '" placeholder="discord.gg/example"></label>' +
      '<label>Status<select class="field" name="agencyStatus"><option value="active"' + (agency.agency_status === "active" ? " selected" : "") + '>Active</option><option value="archived"' + (agency.agency_status === "archived" ? " selected" : "") + '>Archived</option></select></label>' +
      '<div class="form-actions"><button class="button button-secondary">Save settings</button>' +
      (agency.agency_status === "archived" ? '<button type="button" class="button button-primary" data-restore-agency="' + esc(agency.id) + '">Restore department</button><button type="button" class="button button-danger" data-permanent-delete-agency="' + esc(agency.id) + '">Delete empty department</button>' : '<button type="button" class="button button-danger" data-delete-agency="' + esc(agency.id) + '">Archive department</button>') +
      '</div></form></section>'
    : "";
  return '<div class="page-heading agency-page-heading"><div><div class="eyebrow">DEPARTMENT WORKSPACE</div><h1>' + esc(agency.name) + '</h1><p>Manage the roster, rank hierarchy and department records.</p></div><select id="agency-selector" class="field agency-select">' + agencyOptions() + '</select></div>' + admin + settings +
    '<section class="panel agency-roster-panel"><div class="panel-heading"><div><h2>Department roster</h2><p>Rank visibility is limited to this department workspace.</p></div><span class="pill" id="roster-status">Loading roster…</span></div>' +
    '<div class="agency-stat-grid"><div class="agency-stat"><span>Active members</span><strong id="agency-active-count">—</strong></div><div class="agency-stat"><span>Other status</span><strong id="agency-other-count">—</strong></div><div class="agency-stat"><span>Ranks</span><strong id="agency-role-count">—</strong></div></div>' +
    '<div id="agency-members" class="agency-roster-groups"><div class="loading">Loading roster…</div></div></section>' +
    '<section class="panel"><div class="panel-heading"><div><h2>Applications</h2><p>Build several application forms, assign a review channel to each one, and publish a separate Discord panel to a channel you choose for each form.</p></div><button class="button button-secondary" data-tab="applications">Manage applications</button></div><div class="agency-stat">Up to five forms per department · up to twenty questions per form · each panel and review channel can be configured separately</div></section>' +
    '<div class="agency-management-grid"><section class="panel"><div class="panel-heading"><div><h2>Rank hierarchy</h2><p>Set custom rank names, order and permissions for each department role.</p></div></div><div id="agency-roles" class="agency-role-list"><div class="loading">Loading ranks…</div></div>' +
    '<form id="create-role-form" class="agency-role-form"><strong>Add a rank</strong><div class="form-grid"><label>Rank name<input class="field" name="name" required maxlength="60" placeholder="Sergeant"></label><label>Rank level<input class="field" type="number" name="level" min="0" max="99" value="10" required><small>Higher numbers appear higher in the roster.</small></label></div>' +
    permissionGroupsHtml(agencyRolePermissionSets, [], "permissions") +
    '<div class="form-actions"><button class="button button-primary">Create rank</button></div></form></section>' +
    '<section class="panel"><div class="panel-heading"><div><h2>Add a member</h2><p>Verified Discord accounts can be assigned a rank and roster details.</p></div></div>' +
    '<form id="add-member-form" class="compact-form"><label>Discord ID<input class="field" name="discordId" required inputmode="numeric" pattern="[0-9]{17,20}" placeholder="Verified Discord user ID"></label><label>Department rank<select class="field" name="roleId" id="member-role-select" required><option value="">Loading ranks…</option></select></label><label>Callsign<input class="field" name="callsign" maxlength="40" placeholder="e.g. 5F-403"></label><label>Badge number<input class="field" name="badgeNumber" maxlength="40" placeholder="Optional"></label><button class="button button-secondary">Add to roster</button></form></section></div>' +
    '<section class="panel agency-discord-settings" id="agency-discord-panel" hidden><div class="panel-heading"><div><h2>Discord roles and activity channels</h2><p>Link server roles to department ranks and choose where department activity is posted.</p></div></div><div id="agency-discord-config"><div class="loading">Loading confirmed Discord servers…</div></div></section>';
}
function renderApplications() {
  const agency = selectedAgency();
  if (!agency) return '<div class="page-heading"><div><div class="eyebrow">RECRUITMENT</div><h1>Applications</h1><p>Configurable agency application forms and review workflows.</p></div></div><div class="empty-state"><strong>Select an agency first</strong></div>';
  return '<div class="page-heading agency-page-heading"><div><div class="eyebrow">DEPARTMENT WORKSPACE</div><h1>Applications</h1><p>Create forms, publish a Discord panel and review submissions for ' + esc(agency.name) + '.</p></div><select id="agency-selector" class="field agency-select">' + agencyOptions() + '</select></div>' +
    '<div class="application-workspace"><section class="panel application-manager-panel"><div class="panel-heading"><div><h2>Application forms</h2><p>Each form has its own questions, review rules and Discord panel.</p></div><span class="pill" id="application-form-total">Loading…</span></div><div id="application-form-status" class="loading">Loading forms…</div></section>' +
    '<div class="application-side-stack"><section class="panel"><div class="panel-heading"><div><h2>Submitted applications</h2><p>Review applications and record decisions.</p></div><span class="pill" id="application-review-total">—</span></div><div id="application-review-list" class="stack application-review-list"><div class="loading">Loading applications…</div></div></section>' +
    '<section class="panel"><div class="panel-heading"><div><h2>My applications</h2><p>Track your submissions and department decisions.</p></div></div><div id="my-applications" class="stack"><div class="loading">Loading your applications…</div></div></section></div></div>';
}

function personnelDisplayName(discordId) {
  if (String(discordId) === String(state.user?.discordId || "")) return "You";
  const member = state.agencyMembers.find(item => String(item.discord_id) === String(discordId));
  return member ? "@" + String(member.discord_name || member.roblox_username || member.callsign || "Verified member") : "Verified official";
}

function renderPersonnel() {
  const agency = selectedAgency();
  if (!agency) return '<div class="page-heading"><div><div class="eyebrow">RECORDS</div><h1>Personnel</h1><p>Auditable agency personnel history.</p></div></div><div class="empty-state"><strong>Select an agency first</strong></div>';
  return '<div class="page-heading"><div><div class="eyebrow">RECORDS & OVERSIGHT</div><h1>Personnel records</h1><p>Promotions, demotions, infractions, commendations and official actions for ' + esc(agency.name) + '.</p></div><select id="agency-selector" class="field agency-select">' + agencyOptions() + '</select></div>' +
    '<section class="panel"><div class="panel-heading"><div><h2>Record a personnel action</h2><p>Promotions and demotions can update the member’s assigned agency rank.</p></div></div>' +
    '<form id="personnel-form" class="form-grid"><label>Person<select class="field" name="targetDiscordId" id="personnel-target" required><option value="">Loading verified members…</option></select><small>Select the member by their Discord name or callsign; their account ID stays behind the scenes.</small></label>' +
    '<label>Action type<select class="field" name="actionType" id="personnel-action-type"><option value="promotion">Promotion</option><option value="demotion">Demotion</option><option value="infraction">Infraction</option><option value="strike">Strike</option><option value="suspension">Suspension</option><option value="commendation">Commendation</option><option value="resignation">Resignation</option><option value="leave_of_absence">Leave of absence</option><option value="transfer">Transfer</option><option value="termination">Termination</option><option value="note">Other note</option></select></label>' +
    '<label class="full" id="personnel-transfer-fields" hidden>Destination department<select class="field" name="transferTargetAgencyId" id="personnel-transfer-target"><option value="">Choose a destination</option>' + state.agencies.filter(item => String(item.id) !== String(agency.id) && item.agency_status !== "archived").map(item => '<option value="' + esc(item.id) + '">' + esc(item.name) + '</option>').join("") + '</select><small>When configured, transfer notices go to both departments’ Transfer channels.</small></label>' +
    '<div id="personnel-rank-fields" class="personnel-rank-fields full"><label>Assign agency rank<select class="field" name="newRankRoleId" id="personnel-new-rank-role"><option value="">Record action without changing roster role</option></select><small>Selecting a roster role saves its name in the record and updates the member’s current rank.</small></label><label>Previous rank, if not already in roster<input class="field" name="previousRank" maxlength="80"></label><label>New rank label for record<input class="field" name="newRank" maxlength="80" placeholder="Optional manual rank text"></label></div>' +
    '<label class="full">Reason<textarea class="field" name="reason" required rows="3" maxlength="2000"></textarea></label>' +
    '<label class="full">Evidence links (one URL per line)<textarea class="field" name="evidence" rows="2" placeholder="https://..."></textarea></label>' +
    '<div class="form-actions full"><button class="button button-primary">Create personnel record</button></div></form></section>' +
    '<section class="panel"><div class="panel-heading"><div><h2>Personnel history</h2><p>Latest 200 records for this agency.</p></div></div><div id="personnel-list" class="stack"><div class="loading">Loading records…</div></div></section>';
}
function syncPersonnelRankControls() {
  const action = $("personnel-action-type");
  const fields = $("personnel-rank-fields");
  const transferFields = $("personnel-transfer-fields");
  if (action && fields) fields.hidden = !["promotion", "demotion"].includes(action.value);
  if (action && transferFields) transferFields.hidden = action.value !== "transfer";
}

function renderMain() {
  const root = $("main");
  if (state.activeTab === "overview") root.innerHTML = renderOverview();
  else if (state.activeTab === "legislation") root.innerHTML = renderLegislation();
  else if (state.activeTab === "agencies") root.innerHTML = renderAgencies();
  else if (state.activeTab === "applications") root.innerHTML = renderApplications();
  else if (state.activeTab === "personnel") root.innerHTML = renderPersonnel();
  bindViewEvents();
  if (state.activeTab === "agencies" && state.selectedAgency) loadAgencyDetails();
  if (state.activeTab === "applications" && state.selectedAgency) loadApplications();
  if (state.activeTab === "personnel" && state.selectedAgency) loadPersonnel();
  if (state.activeTab === "legislation") bindDocumentFilters();
}

function bindViewEvents() {
  document.querySelectorAll("[data-open-document]").forEach((button) => {
    button.addEventListener("click", () => openDocument(button.dataset.openDocument));
  });
  document.querySelectorAll("[data-select-agency]").forEach((button) => {
    button.addEventListener("click", () => {
      state.selectedAgency = button.dataset.selectAgency;
      setTab(button.dataset.tab || "agencies");
    });
  });
  document.querySelectorAll('[data-action="new-document"]').forEach((button) => button.addEventListener("click", showNewDocument));
  document.querySelectorAll('[data-action="clear-test-data"]').forEach((button) => button.addEventListener("click", clearTestData));
  const selector = $("agency-selector");
  if (selector) selector.addEventListener("change", () => {
    state.selectedAgency = selector.value;
    renderMain();
  });
  const createAgency = $("create-agency-form");
  if (createAgency) createAgency.addEventListener("submit", createAgencySubmit);
  if ($("platform-role-config")) loadPlatformRoleConfig();
  const createRole = $("create-role-form");
  if (createRole) createRole.addEventListener("submit", createRoleSubmit);
  const addMember = $("add-member-form");
  if (addMember) addMember.addEventListener("submit", addMemberSubmit);
  const personnel = $("personnel-form");
  if (personnel) personnel.addEventListener("submit", createPersonnelSubmit);
  const personnelAction = $("personnel-action-type");
  if (personnelAction) personnelAction.addEventListener("change", syncPersonnelRankControls);
  syncPersonnelRankControls();
}

function bindDocumentFilters() {
  const search = $("document-search"), filter = $("document-filter");
  const apply = () => {
    const query = search.value.trim().toLowerCase(), type = filter.value;
    const docs = state.documents.filter((doc) =>
      (!type || doc.document_type === type) &&
      (!query || [doc.title, doc.document_number, doc.summary].join(" ").toLowerCase().includes(query))
    );
    $("document-list").innerHTML = docs.map(documentCard).join("") || '<div class="empty-state"><strong>No matching documents</strong></div>';
    $("document-list").querySelectorAll("[data-open-document]").forEach((button) =>
      button.addEventListener("click", () => openDocument(button.dataset.openDocument))
    );
  };
  search.addEventListener("input", apply);
  filter.addEventListener("change", apply);
}


async function loadAgencyDetails() {
  const agencyId = state.selectedAgency;
  try {
    const [roles, members] = await Promise.all([
      api("/api/v1/government/agencies/" + encodeURIComponent(agencyId) + "/roles"),
      api("/api/v1/government/agencies/" + encodeURIComponent(agencyId) + "/members")
    ]);
    if (state.selectedAgency !== agencyId) return;
    state.agencyRoles = Array.isArray(roles.roles) ? roles.roles : [];
    state.agencyMembers = Array.isArray(members.members) ? members.members : [];
    $("agency-role-count").textContent = String(state.agencyRoles.length);
    $("agency-active-count").textContent = String(state.agencyMembers.filter(member => member.membership_status === "active").length);
    $("agency-other-count").textContent = String(state.agencyMembers.filter(member => member.membership_status !== "active").length);
    $("roster-status").textContent = state.agencyMembers.length + " total";
    const canManageRoles = Boolean(roles.canManageRoles);
    $("agency-roles").innerHTML = state.agencyRoles.length ? state.agencyRoles.map(role => {
      const permissions = (role.permissions || []).map(permission => '<span class="permission-chip">' + esc(permissionLabel(String(permission))) + '</span>').join("");
      const canEditRole = canManageRoles && (!((role.permissions || []).includes("*")) || state.platformAdmin);
      const edit = canEditRole
        ? '<button type="button" class="button button-small" data-edit-role="' + esc(role.id) + '">Edit rank</button>' +
          roleEditorForm(role)
        : "";
      return '<article class="agency-role-card"><div class="agency-role-title"><div><strong>' + esc(role.name) + '</strong></div><div class="agency-role-rank"><span class="rank-level">LEVEL ' + esc(role.level) + '</span>' + edit + '</div></div><div class="role-permission-chips">' + (permissions || '<span class="permission-chip muted">No permissions assigned</span>') + '</div></article>';
    }).join("") : '<div class="empty-state"><strong>No ranks configured</strong><span>Add ranks below to build the department roster.</span></div>';
    $("member-role-select").innerHTML = state.agencyRoles.map(role => '<option value="' + esc(role.id) + '">' + esc(role.name) + ' · level ' + esc(role.level) + '</option>').join("") || '<option value="">Create a rank first</option>';
    const canManageMembers = Boolean(roles.canManageMembers);
    const createRoleForm = $("create-role-form");
    const addMemberForm = $("add-member-form");
    const settingsForm = $("agency-settings-form");
    const discordPanel = $("agency-discord-panel");
    if (createRoleForm) createRoleForm.hidden = !canManageRoles;
    if (addMemberForm) addMemberForm.hidden = !canManageMembers;
    if (settingsForm) settingsForm.hidden = !hasPlatformPermission("agencies.manage");
    if (discordPanel) discordPanel.hidden = !canManageRoles;
    if (canManageRoles) loadAgencyDiscordConfig(agencyId);
    if (settingsForm) settingsForm.addEventListener("submit", saveAgencySettingsSubmit);
    const deleteDepartment = document.querySelector("[data-delete-agency]");
    if (deleteDepartment) deleteDepartment.addEventListener("click", () => changeAgencyStatus(agencyId, "archived"));
    const restoreDepartment = document.querySelector("[data-restore-agency]");
    if (restoreDepartment) restoreDepartment.addEventListener("click", () => changeAgencyStatus(agencyId, "active"));
    const permanentlyDeleteDepartment = document.querySelector("[data-permanent-delete-agency]");
    if (permanentlyDeleteDepartment) permanentlyDeleteDepartment.addEventListener("click", () => deleteAgencyPermanently(agencyId));
    $("agency-roles").querySelectorAll("[data-edit-role]").forEach(button => button.addEventListener("click", () => {
      const form = $("agency-roles").querySelector('[data-role-edit="' + button.dataset.editRole + '"]');
      if (form) form.hidden = !form.hidden;
    }));
    $("agency-roles").querySelectorAll("[data-cancel-role-edit]").forEach(button => button.addEventListener("click", () => {
      const form = button.closest("[data-role-edit]");
      if (form) form.hidden = true;
    }));
    $("agency-roles").querySelectorAll("[data-role-edit]").forEach(form => form.addEventListener("submit", saveAgencyRoleSubmit));
    const grouped = state.agencyRoles.map(role => ({role,members:state.agencyMembers.filter(member => String(member.role_id) === String(role.id))})).filter(group => group.members.length);
    const ungrouped = state.agencyMembers.filter(member => !state.agencyRoles.some(role => String(role.id) === String(member.role_id)));
    const groups = grouped.map(group => ({title:group.role.name,level:group.role.level,members:group.members}));
    if (ungrouped.length) groups.push({title:"Unassigned or legacy rank",level:null,members:ungrouped});
    $("agency-members").innerHTML = groups.length ? groups.map(group =>
      '<section class="roster-rank-group"><div class="roster-group-heading"><div><strong>' + esc(group.title) + '</strong>' + (group.level === null ? "" : '<small>Rank level ' + esc(group.level) + '</small>') + '</div><span>' + group.members.length + (group.members.length === 1 ? ' member' : ' members') + '</span></div><div class="roster-member-list">' +
      group.members.map(member => {
        const primary = member.callsign || member.badge_number || member.discord_name || "Verified member";
        const joined = member.joined_at ? new Date(member.joined_at).toLocaleDateString() : "Date unavailable";
        const status = String(member.membership_status || "active");
        const controls = canManageMembers
          ? '<div class="roster-controls"><label>Rank<select class="field" data-member-role="' + esc(member.discord_id) + '">' + state.agencyRoles.map(role => '<option value="' + esc(role.id) + '"' + (String(role.id) === String(member.role_id) ? " selected" : "") + '>' + esc(role.name) + '</option>').join("") + '</select></label><label>Callsign<input class="field" data-member-callsign="' + esc(member.discord_id) + '" maxlength="40" value="' + esc(member.callsign || "") + '" placeholder="Callsign"></label><label>Badge<input class="field" data-member-badge="' + esc(member.discord_id) + '" maxlength="40" value="' + esc(member.badge_number || "") + '" placeholder="Badge"></label><label>Status<select class="field" data-member-status="' + esc(member.discord_id) + '"><option value="active"' + (status === "active" ? " selected" : "") + '>Active</option><option value="suspended"' + (status === "suspended" ? " selected" : "") + '>Suspended</option><option value="pending"' + (status === "pending" ? " selected" : "") + '>Pending</option></select></label><div class="inline-actions"><button class="button button-small" data-member-save="' + esc(member.discord_id) + '">Save changes</button><button class="button button-small" data-member-remove="' + esc(member.discord_id) + '">Remove</button></div></div>'
          : "";
        return '<article class="roster-member"><div class="roster-member-main"><span class="roster-avatar" aria-hidden="true">' + esc(String(primary).slice(0,1).toUpperCase()) + '</span><div><strong>' + esc(primary) + '</strong><small>' + esc(member.badge_number ? 'Badge ' + member.badge_number + ' · ' : '') + esc(member.discord_name ? '@' + member.discord_name : 'Verified member') + '</small><small>Member since ' + esc(joined) + '</small></div><span class="member-status status-' + esc(status) + '">' + esc(status) + '</span></div>' + controls + '</article>';
      }).join("") + '</div></section>'
    ).join("") : '<div class="empty-state"><strong>No agency members yet</strong><span>Verify an account, then add it to this roster.</span></div>';
    $("agency-members").querySelectorAll("[data-member-save]").forEach(button => button.addEventListener("click", async () => {
      const discordId = button.dataset.memberSave;
      const row = button.closest(".roster-member");
      try {
        await api("/api/v1/government/agencies/" + encodeURIComponent(agencyId) + "/members/" + encodeURIComponent(discordId), {
          method: "PATCH",
          body: json({
            roleId: row.querySelector('[data-member-role="' + discordId + '"]').value,
            callsign: row.querySelector('[data-member-callsign="' + discordId + '"]').value,
            badgeNumber: row.querySelector('[data-member-badge="' + discordId + '"]').value,
            membershipStatus: row.querySelector('[data-member-status="' + discordId + '"]').value
          })
        });
        notify("Roster member updated.", "success");
        await loadAgencyDetails();
      } catch (error) { notify(error.message, "error"); }
    }));
    $("agency-members").querySelectorAll("[data-member-remove]").forEach(button => button.addEventListener("click", async () => {
      const discordId = button.dataset.memberRemove;
      if (!confirm("Remove this official from the agency roster?")) return;
      try {
        await api("/api/v1/government/agencies/" + encodeURIComponent(agencyId) + "/members/" + encodeURIComponent(discordId), { method: "DELETE" });
        notify("Agency membership removed.", "success");
        await loadAgencyDetails();
      } catch (error) { notify(error.message, "error"); }
    }));
  } catch (error) {
    $("agency-roles").innerHTML = '<div class="empty-state">' + esc(error.message) + "</div>";
    $("agency-members").innerHTML = '<div class="empty-state">' + esc(error.message) + "</div>";
  }
}


async function saveAgencySettingsSubmit(event) {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.currentTarget).entries());
  try {
    await api("/api/v1/government/agencies/" + encodeURIComponent(state.selectedAgency), { method: "PATCH", body: json(data) });
    await loadAgencies();
    renderMain();
    notify("Department settings saved.", "success");
  } catch (error) { notify(error.message, "error"); }
}
async function changeAgencyStatus(agencyId, status) {
  const agency = state.agencies.find(item => String(item.id) === String(agencyId));
  const label = agency ? agency.name : "this department";
  if (status === "archived" && !confirm("Delete " + label + " from active department lists? Existing records will be preserved and the department can be restored.")) return;
  try {
    if (status === "archived") {
      await api("/api/v1/government/agencies/" + encodeURIComponent(agencyId), { method: "DELETE" });
    } else {
      await api("/api/v1/government/agencies/" + encodeURIComponent(agencyId), { method: "PATCH", body: json({ agencyStatus: "active" }) });
    }
    await loadAgencies();
    renderMain();
    notify(status === "archived" ? "Department deleted from active lists." : "Department restored.", "success");
  } catch (error) { notify(error.message, "error"); }
}
async function deleteAgencyPermanently(agencyId) {
  const agency = state.agencies.find(item => String(item.id) === String(agencyId));
  const label = agency ? agency.name : "this department";
  if (!confirm("Permanently delete the empty department " + label + "? Departments with history must stay archived so their records are preserved.")) return;
  try {
    await api("/api/v1/government/agencies/" + encodeURIComponent(agencyId) + "?permanent=true", { method: "DELETE" });
    await loadAgencies();
    renderMain();
    notify("Empty department deleted.", "success");
  } catch (error) { notify(error.message, "error"); }
}
async function saveAgencyRoleSubmit(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const data = new FormData(form);
  const roleId = form.dataset.roleEdit;
  const payload = {
    name: String(data.get("name") || ""),
    key: String(data.get("key") || "").trim().toLowerCase().replace(/\s+/g, "_"),
    level: Number(data.get("level") || 0),
    permissions: data.getAll("permissions").map(String)
  };
  try {
    await api("/api/v1/government/agencies/" + encodeURIComponent(state.selectedAgency) + "/roles/" + encodeURIComponent(roleId), { method: "PATCH", body: json(payload) });
    await loadAgencyDetails();
    notify("Department rank updated.", "success");
  } catch (error) { notify(error.message, "error"); }
}
function discordChannelSelect(eventType, label, config) {
  const isPanel = eventType === "application_panel";
  const selected = isPanel ? (config.applicationPanelChannelId || "") : (config.channelMap || {})[eventType] || "";
  const dataAttribute = isPanel ? 'data-discord-panel-channel' : 'data-discord-channel="' + esc(eventType) + '"';
  return '<label class="discord-channel-row"><span>' + esc(label) + '</span><select class="field" ' + dataAttribute + '><option value="">Not configured</option>' +
    (config.channels || []).map(channel => '<option value="' + esc(channel.id) + '"' + (String(channel.id) === String(selected) ? " selected" : "") + '># ' + esc(channel.name) + '</option>').join("") + '</select></label>';
}
async function loadAgencyDiscordConfig(agencyId, requestedGuildId) {
  const host = $("agency-discord-config");
  if (!host) return;
  try {
    const suffix = requestedGuildId ? "?guildId=" + encodeURIComponent(requestedGuildId) : "";
    const config = await api("/api/v1/government/agencies/" + encodeURIComponent(agencyId) + "/discord-config" + suffix);
    if (state.selectedAgency !== agencyId || !$("agency-discord-config")) return;
    if (!config.guilds.length) {
      host.innerHTML = '<div class="empty-state"><strong>No confirmed Discord server</strong><span>Ask the platform administrator to confirm the department server in the owner dashboard.</span></div>';
      return;
    }
    const selectedGuild = config.guildId || config.guilds[0].id;
    const channelEvents = [
      ["application","Application review and decisions"],["application_panel","Application panel message"],["promotion","Promotions"],["demotion","Demotions"],
      ["infraction","Infractions"],["strike","Strikes"],["suspension","Suspensions"],
      ["commendation","Commendations"],["termination","Terminations"],["resignation","Resignations"],
      ["leave_of_absence","Leave of absence"],["appeal","Appeals"],["transfer","Transfers"],["note","Other personnel notes"]
    ];
    const savedPermissions = new Map((config.rolePermissions || []).map(entry => [String(entry.roleId), entry.permissions || []]));
    const savedRanks = new Map((config.rankMappings || []).map(entry => [String(entry.roleId), String(entry.agencyRoleId)]));
    host.innerHTML = (config.optionsError ? '<div class="form-status">' + esc(config.optionsError) + '</div>' : "") +
      '<form id="agency-discord-form" class="agency-discord-form"><label>Confirmed Discord server<select class="field" name="guildId" id="agency-discord-guild">' +
      config.guilds.map(guild => '<option value="' + esc(guild.id) + '"' + (String(guild.id) === String(selectedGuild) ? " selected" : "") + '>' + esc(guild.name) + '</option>').join("") +
      '</select></label><div class="discord-settings-columns"><section><h3>Activity channels</h3><p>Choose where each type of department update is posted.</p><div class="discord-channel-list">' +
      channelEvents.map(item => discordChannelSelect(item[0],item[1],config)).join("") +
      '</div></section><section><h3>Discord role access and rank links</h3><p>Choose permissions for each server role and link a role to a department rank.</p><div class="discord-role-list">' +
      ((config.roles || []).length ? config.roles.map(role => {
        const selected = savedPermissions.get(String(role.id)) || [];
        const mappedRank = savedRanks.get(String(role.id)) || "";
        return '<details class="discord-role-card"><summary><span>' + esc(role.name) + '</span></summary><label>CAD rank<select class="field" data-rank-for-role="' + esc(role.id) + '"><option value="">No automatic rank</option>' +
          state.agencyRoles.map(agencyRole => '<option value="' + esc(agencyRole.id) + '"' + (mappedRank === String(agencyRole.id) ? " selected" : "") + '>' + esc(agencyRole.name) + ' · level ' + esc(agencyRole.level) + '</option>').join("") +
          '</select></label>' + permissionGroupsHtml(discordPermissionSets, selected, "discordPermissions") + '<input type="hidden" data-config-role="' + esc(role.id) + '"></details>';
      }).join("") : '<div class="empty-state"><strong>No Discord roles found</strong><span>Check that the bot can read roles in this server.</span></div>') +
      '</div></section></div><div class="form-actions"><button class="button button-primary">Save Discord settings</button></div></form>';
    const form = $("agency-discord-form");
    form.querySelector("#agency-discord-guild").addEventListener("change", event => loadAgencyDiscordConfig(agencyId, event.currentTarget.value));
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const channels = {};
      form.querySelectorAll("[data-discord-channel]").forEach(select => { channels[select.dataset.discordChannel] = select.value; });
      const applicationPanelChannelId = form.querySelector("[data-discord-panel-channel]")?.value || "";
      const rolePermissions = [], rankMappings = [];
      form.querySelectorAll("[data-config-role]").forEach(marker => {
        const roleId = marker.dataset.configRole;
        const card = marker.closest(".discord-role-card");
        const permissions = [...card.querySelectorAll('input[name="discordPermissions"]:checked')].map(input => input.value);
        rolePermissions.push({ roleId, permissions });
        const agencyRoleId = card.querySelector("[data-rank-for-role]").value;
        if (agencyRoleId) rankMappings.push({ roleId, agencyRoleId });
      });
      try {
        await api("/api/v1/government/agencies/" + encodeURIComponent(agencyId) + "/discord-config", {
          method: "PUT", body: json({ guildId: selectedGuild, channels, applicationPanelChannelId, rolePermissions, rankMappings })
        });
        notify("Discord roles and activity channels saved.", "success");
        await loadAgencyDiscordConfig(agencyId, selectedGuild);
      } catch (error) { notify(error.message, "error"); }
    });
  } catch (error) {
    if (state.selectedAgency === agencyId && host) host.innerHTML = '<div class="empty-state">' + esc(error.message) + '</div>';
  }
}

async function createAgencySubmit(event) {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.currentTarget).entries());
  try {
    await api("/api/v1/government/agencies", { method: "POST", body: json(data) });
    await loadAgencies();
    renderMain();
    notify("Agency created.", "success");
  } catch (error) { notify(error.message, "error"); }
}

async function createRoleSubmit(event) {
  event.preventDefault();
  const data = new FormData(event.currentTarget);
  const payload = {
    name: String(data.get("name") || ""),
    key: String(data.get("key") || "").trim().toLowerCase().replace(/\s+/g, "_"),
    level: Number(data.get("level") || 0),
    permissions: data.getAll("permissions").map(value => String(value))
  };
  try {
    await api("/api/v1/government/agencies/" + encodeURIComponent(state.selectedAgency) + "/roles", {
      method: "POST", body: json(payload)
    });
    event.currentTarget.reset();
    await loadAgencyDetails();
    notify("Agency role created.", "success");
  } catch (error) { notify(error.message, "error"); }
}

async function addMemberSubmit(event) {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.currentTarget).entries());
  try {
    await api("/api/v1/government/agencies/" + encodeURIComponent(state.selectedAgency) + "/members", {
      method: "POST", body: json(data)
    });
    event.currentTarget.reset();
    await loadAgencyDetails();
    notify("Agency membership saved.", "success");
  } catch (error) { notify(error.message, "error"); }
}

function renderApplicantForm(form) {
  const questions = Array.isArray(form.questions) ? form.questions : [];
  state.applicationQuestions = questions;
  if (!questions.length) return '<div class="empty-state"><strong>Application form is not ready</strong><span>Contact the agency for information.</span></div>';
  const fields = questions.map((question) => {
    const required = question.required ? " required" : "";
    if (question.type === "yes_no") {
      return '<label class="application-question">' + esc(question.label) + '<select class="field" data-answer="' + esc(question.id) + '"' + required + '><option value="">Select…</option><option value="Yes">Yes</option><option value="No">No</option></select></label>';
    }
    if (question.type === "choice") {
      return '<label class="application-question">' + esc(question.label) + '<select class="field" data-answer="' + esc(question.id) + '"' + required + '><option value="">Select…</option>' +
        (question.options || []).map((option) => '<option value="' + esc(option) + '">' + esc(option) + "</option>").join("") + "</select></label>";
    }
    if (question.type === "long_text") {
      return '<label class="application-question">' + esc(question.label) + '<textarea class="field" data-answer="' + esc(question.id) + '" rows="3"' + required + '></textarea></label>';
    }
    return '<label class="application-question">' + esc(question.label) + '<input class="field" data-answer="' + esc(question.id) + '" maxlength="1000"' + required + '></label>';
  }).join("");
  return '<form id="submit-application-form" class="compact-form" data-form-id="' + esc(form.id) + '"><strong>' + esc(form.title || "Apply to this agency") + '</strong><p>' + esc(form.description || "Answer the questions below. Optional questions can be skipped.") + '</p>' + fields +
    '<button class="button button-primary">Submit application</button></form>';
}

async function loadApplications() {
  const agencyId = state.selectedAgency;
  const formEl = $("application-form-status");
  const listEl = $("application-review-list");
  if (!formEl || !listEl) return;
  if (state.applicationAgencyId !== agencyId) { state.applicationAgencyId = agencyId; state.selectedApplicationFormId = ""; }
  let canManage = false, canReview = false, forms = [], config = null, form = null;
  try {
    const result = await api("/api/v1/government/agencies/" + encodeURIComponent(agencyId) + "/application-forms");
    if (state.selectedAgency !== agencyId || !$("application-form-status")) return;
    forms = Array.isArray(result.forms) ? result.forms : [];
    canManage = Boolean(result.canManage);
    canReview = Boolean(result.canReview);
    state.applicationForms = forms;
    form = forms.find(item => String(item.id) === state.selectedApplicationFormId) || forms[0] || null;
    state.selectedApplicationFormId = form ? String(form.id) : "";
    state.currentApplicationForm = form;
  } catch (error) {
      formEl.innerHTML = '<div class="empty-state">' + esc(error.message) + "</div>";
      return;
  }

  if (canManage) {
    try {
      const guildId = form?.review_guild_id || form?.panel_guild_id || "";
      config = await api("/api/v1/government/agencies/" + encodeURIComponent(agencyId) + "/discord-config" + (guildId ? "?guildId=" + encodeURIComponent(guildId) : ""));
    } catch (error) { config = { guilds: [], channels: [], optionsError: error.message }; }
  }
  const selectedGuild = String(form?.review_guild_id || form?.panel_guild_id || config?.guildId || "");
  if (canManage && selectedGuild && selectedGuild !== String(config?.guildId || "")) {
    try { config = await api("/api/v1/government/agencies/" + encodeURIComponent(agencyId) + "/discord-config?guildId=" + encodeURIComponent(selectedGuild)); }
    catch (error) { config = { ...(config || {}), channels: [], optionsError: error.message }; }
  }

  let formHtml = "";
  if (canManage) {
    const questions = Array.isArray(form?.questions) ? form.questions : [];
    const guilds = config?.guilds || [];
    const guildValue = String(form?.review_guild_id || form?.panel_guild_id || config?.guildId || "");
    const channels = config?.channels || [];
    let discordRoles = config?.roles || [];
    const roleSelect = (label, key, hint) => '<label class="application-role-select">' + esc(label) + '<select class="field" multiple size="4" data-app-role="' + esc(key) + '">' + discordRoles.map(role => '<option value="' + esc(role.id) + '"' + ((form?.[key] || []).map(String).includes(String(role.id)) ? ' selected' : '') + '>' + esc(role.name) + '</option>').join("") + '</select><small>' + esc(hint || "Hold Ctrl or Command to select more than one role.") + '</small></label>';
    const roleMatch = (label, key, value) => '<label class="application-role-select">' + esc(label) + '<select class="field" data-app-role-match="' + esc(key) + '"><option value="all"' + (String(value || "all") === "all" ? " selected" : "") + '>Has all selected roles</option><option value="any"' + (String(value || "all") === "any" ? " selected" : "") + '>Has any selected role</option></select><small>Controls how the selected roles are checked.</small></label>';
    const channelSettings = '<div class="application-discord-settings"><div class="form-grid"><label>Discord server<select class="field" data-application-guild><option value="">Choose a confirmed server</option>' +
      guilds.map(guild => '<option value="' + esc(guild.id) + '"' + (String(guild.id) === guildValue ? " selected" : "") + '>' + esc(guild.name) + '</option>').join("") +
      '</select></label><label>Review channel<select class="field" data-application-review-channel><option value="">Choose a channel</option>' +
      channels.map(channel => '<option value="' + esc(channel.id) + '"' + (String(channel.id) === String(form?.review_channel_id || "") ? " selected" : "") + '># ' + esc(channel.name) + '</option>').join("") +
      '</select><small>New submissions waiting for review.</small></label><label>Accepted submissions channel<select class="field" data-application-accepted-channel><option value="">Use the review channel</option>' +
      channels.map(channel => '<option value="' + esc(channel.id) + '"' + (String(channel.id) === String(form?.accepted_channel_id || "") ? " selected" : "") + '># ' + esc(channel.name) + '</option>').join("") +
      '</select><small>Optional destination for accepted application records.</small></label><label>Denied submissions channel<select class="field" data-application-denied-channel><option value="">Use the review channel</option>' +
      channels.map(channel => '<option value="' + esc(channel.id) + '"' + (String(channel.id) === String(form?.denied_channel_id || "") ? " selected" : "") + '># ' + esc(channel.name) + '</option>').join("") +
      '</select><small>Optional destination for denied application records.</small></label><label>Panel channel<select class="field" data-application-panel-channel><option value="">Choose a channel</option>' +
      channels.map(channel => '<option value="' + esc(channel.id) + '"' + (String(channel.id) === String(form?.panel_channel_id || "") ? " selected" : "") + '># ' + esc(channel.name) + '</option>').join("") +
      '</select><small>This form has its own embed and Start application button. Choose the announcement channel for this department form.</small></label></div>' +
      '<details class="application-settings"><summary>Applicant roles and review access</summary><p>Choose who may review this form and which Discord roles change as an application is submitted and decided.</p>' +
      '<div class="application-role-grid">' + roleSelect("Application managers", "manager_roles", "Members with these roles may review this form.") +
      roleSelect("Required roles", "required_roles", "Applicants must have the selected role or roles to apply.") +
      roleMatch("Required role rule", "required_roles_match", form?.required_roles_match) +
      roleSelect("Restricted roles", "restricted_roles", "Applicants with these role combinations cannot apply.") +
      roleMatch("Restriction rule", "restricted_roles_match", form?.restricted_roles_match) +
      roleSelect("Ping on submission", "ping_roles", "Mention these roles when an application reaches the review channel.") +
      roleSelect("Pending roles", "pending_roles", "Added while the application awaits a decision.") +
      roleSelect("Accepted roles", "accepted_roles", "Added when the application is accepted.") +
      roleSelect("Denied roles", "denied_roles", "Added when the application is denied.") +
      roleSelect("Accepted removal roles", "accepted_removal_roles", "Removed when the application is accepted.") +
      roleSelect("Denied removal roles", "denied_removal_roles", "Removed when the application is denied.") +
      roleSelect("Remove roles on submit", "remove_roles_on_submit", "Removed as soon as the application is submitted.") + '</div>' +
      '<div class="application-flow-options"><label class="toggle"><input type="checkbox" name="joinDepartmentOnAccept"' + (form?.join_department_on_accept ? ' checked' : '') + '> Add accepted applicants to the department roster</label>' +
      '<label>Reapply cooldown (days)<input class="field" type="number" name="cooldownDays" min="0" max="365" step="1" value="' + esc(form?.cooldown_days || 0) + '"><small>0 means applicants can reapply immediately after a decision.</small></label></div></details></div>' +
      (config?.optionsError ? '<small class="form-hint">' + esc(config.optionsError) + '</small>' : "");
    formHtml += '<div class="application-form-toolbar"><div class="application-form-tabs" role="tablist" aria-label="Department application forms">' +
      forms.map(item => '<button class="application-form-tab' + (String(item.id) === String(form?.id) ? ' active' : '') + '" type="button" role="tab" aria-selected="' + (String(item.id) === String(form?.id)) + '" data-application-form="' + esc(item.id) + '"><strong>' + esc(item.title || 'Application form') + '</strong><small class="' + (Number(item.is_open) === 1 ? 'open-status' : '') + '">' + (Number(item.is_open) === 1 ? '● Accepting applications' : '○ Closed') + '</small></button>').join("") +
      '</div><button class="button button-secondary" id="add-application-form" type="button"' + (forms.length >= 5 ? " disabled" : "") + '>＋ New application <span class="form-count">' + forms.length + '/5</span></button></div>';
    if (form) {
      formHtml += '<form id="application-config" class="compact-form" data-form-id="' + esc(form.id) + '"><div class="application-config-heading"><div><strong>Configure application</strong><small>Give members a clear path to apply. They will answer each question in a private Discord DM.</small></div><span class="pill ' + (Number(form.is_open) === 1 ? 'pill-open' : 'pill-closed') + '">' + (Number(form.is_open) === 1 ? 'Accepting' : 'Closed') + '</span></div>' +
        '<div class="application-config-grid"><div class="application-form-settings-grid"><label>Application name<input class="field" name="title" maxlength="100" value="' + esc(form.title || "Agency application") + '" required></label>' +
        '<label class="application-description-field">Panel and applicant instructions<textarea class="field" name="description" rows="3" maxlength="1000" placeholder="Shown in the panel and before the first DM question">' + esc(form.description || "") + '</textarea><small>This text appears in the Discord embed and is repeated in the private application DM.</small></label></div>' + channelSettings + '</div>' +
        '<div class="application-question-builder"><div class="panel-heading"><div><strong>Questions <span id="application-question-count">' + questions.length + '/20</span></strong><p>Drag the grip to reorder. Mark only essential questions as required.</p></div><button class="button button-small" type="button" id="add-application-question">＋ Add question</button></div><div id="application-question-list">' + (questions.length ? questions : [{ type: "short_text", required: false }]).map((question,index) => renderApplicationQuestionEditor(question, discordRoles,index)).join("") + '</div></div>' +
        '<label class="toggle application-open-toggle"><input type="checkbox" name="isOpen"' + (Number(form.is_open) === 1 ? " checked" : "") + '> Accept applications <small>When closed, the Discord panel remains visible but cannot start new applications.</small></label>' +
        '<div class="form-actions"><button class="button button-secondary">Save form</button><button class="button button-primary" type="button" id="publish-application-panel"' + (Number(form.is_open) !== 1 ? " disabled" : "") + '>Post/update Discord panel</button>' +
        '<button class="button button-danger" type="button" id="delete-application-form"' + (Number(form.submission_count || 0) ? " disabled title=\"Forms with submissions are retained for review history.\"" : "") + '>Delete form</button></div></form>';
    } else {
      formHtml += '<div class="empty-state"><strong>No forms yet</strong><span>Create an application form for this department.</span></div>';
    }
  }

  const openForms = forms.filter(item => Number(item.is_open) === 1);
  if (openForms.length) {
    formHtml += '<div class="application-flow-card"><strong>How applicants apply</strong><p>They click the application button in the selected Discord channel. The bot privately DMs one question at a time, then sends their answers to this form’s review channel.</p><span>' + openForms.length + ' form' + (openForms.length === 1 ? '' : 's') + ' currently open</span></div>';
  } else if (!canManage) {
    formHtml += '<div class="empty-state"><strong>No application forms are open</strong><span>This department is not accepting applications right now.</span></div>';
  } else if (canManage && !form) {
    formHtml += '<div class="empty-state"><strong>No application form is selected</strong></div>';
  }
  formEl.innerHTML = formHtml || '<div class="empty-state"><strong>No application forms are available</strong></div>';
  const formTotal = $("application-form-total");
  if (formTotal) formTotal.textContent = forms.length + " / 5 forms";

  loadMyApplications();
  formEl.querySelectorAll("[data-application-form]").forEach(button => button.addEventListener("click", () => { state.selectedApplicationFormId = button.dataset.applicationForm; loadApplications(); }));
  const addButton = $("add-application-form");
  if (addButton) addButton.addEventListener("click", () => showNewApplicationForm(agencyId));
  const configForm = $("application-config");
  if (configForm) {
    configForm.addEventListener("submit", saveApplicationForm);
    bindApplicationQuestionEditor(configForm, () => discordRoles);
    $("publish-application-panel")?.addEventListener("click", publishApplicationPanel);
    $("delete-application-form")?.addEventListener("click", async () => {
      if (!confirm("Delete this application form? Forms with submissions are kept for review history.")) return;
      try {
        await api("/api/v1/government/agencies/" + encodeURIComponent(agencyId) + "/application-forms/" + encodeURIComponent(form.id), { method: "DELETE" });
        state.selectedApplicationFormId = "";
        notify("Application form deleted.", "success");
        loadApplications();
      } catch (error) { notify(error.message, "error"); }
    });
    const guildSelect = configForm.querySelector("[data-application-guild]");
    const channelSelect = configForm.querySelector("[data-application-review-channel]");
    if (guildSelect && channelSelect) guildSelect.addEventListener("change", async () => {
      const panelChannelSelect = configForm.querySelector("[data-application-panel-channel]");
      const acceptedChannelSelect = configForm.querySelector("[data-application-accepted-channel]");
      const deniedChannelSelect = configForm.querySelector("[data-application-denied-channel]");
      channelSelect.innerHTML = '<option value="">Loading channels…</option>';
      if (panelChannelSelect) panelChannelSelect.innerHTML = '<option value="">Loading channels…</option>';
      if (acceptedChannelSelect) acceptedChannelSelect.innerHTML = '<option value="">Loading channels…</option>';
      if (deniedChannelSelect) deniedChannelSelect.innerHTML = '<option value="">Loading channels…</option>';
      if (!guildSelect.value) {
        discordRoles = [];
        channelSelect.innerHTML = '<option value="">Choose a channel</option>';
        if (panelChannelSelect) panelChannelSelect.innerHTML = '<option value="">Choose a channel</option>';
        if (acceptedChannelSelect) acceptedChannelSelect.innerHTML = '<option value="">Use the review channel</option>';
        if (deniedChannelSelect) deniedChannelSelect.innerHTML = '<option value="">Use the review channel</option>';
        configForm.querySelectorAll("[data-app-role], [data-question-options]").forEach(select => { if (select.tagName === "SELECT") select.innerHTML = ""; });
        return;
      }
      try {
        const options = await api("/api/v1/government/agencies/" + encodeURIComponent(agencyId) + "/discord-config?guildId=" + encodeURIComponent(guildSelect.value));
        discordRoles = options.roles || [];
        const channelOptions = '<option value="">Choose a channel</option>' + (options.channels || []).map(channel => '<option value="' + esc(channel.id) + '"># ' + esc(channel.name) + '</option>').join("");
        channelSelect.innerHTML = channelOptions;
        if (panelChannelSelect) panelChannelSelect.innerHTML = channelOptions;
        if (acceptedChannelSelect) acceptedChannelSelect.innerHTML = '<option value="">Use the review channel</option>' + (options.channels || []).map(channel => '<option value="' + esc(channel.id) + '"># ' + esc(channel.name) + '</option>').join("");
        if (deniedChannelSelect) deniedChannelSelect.innerHTML = '<option value="">Use the review channel</option>' + (options.channels || []).map(channel => '<option value="' + esc(channel.id) + '"># ' + esc(channel.name) + '</option>').join("");
        configForm.querySelectorAll("[data-app-role]").forEach(select => { select.innerHTML = discordRoles.map(role => '<option value="' + esc(role.id) + '">' + esc(role.name) + '</option>').join(""); });
        configForm.querySelectorAll("[data-question]").forEach(card => {
          if (card.querySelector("[data-question-type]").value !== "role_select") return;
          const roleSelect = card.querySelector("[data-question-options]");
          const previouslySelected = new Set([...roleSelect.selectedOptions].map(option => option.value));
          roleSelect.innerHTML = (options.roles || []).map(role => '<option value="' + esc(role.id) + '"' + (previouslySelected.has(String(role.id)) ? ' selected' : '') + '>' + esc(role.name) + '</option>').join("");
        });
      } catch (error) {
        discordRoles = [];
        channelSelect.innerHTML = '<option value="">' + esc(error.message) + '</option>';
        if (panelChannelSelect) panelChannelSelect.innerHTML = '<option value="">' + esc(error.message) + '</option>';
        if (acceptedChannelSelect) acceptedChannelSelect.innerHTML = '<option value="">' + esc(error.message) + '</option>';
        if (deniedChannelSelect) deniedChannelSelect.innerHTML = '<option value="">' + esc(error.message) + '</option>';
        configForm.querySelectorAll("[data-app-role]").forEach(select => { select.innerHTML = ""; });
      }
    });
  }
  try {
    const applications = await api("/api/v1/government/applications?agencyId=" + encodeURIComponent(agencyId));
    const reviewTotal = $("application-review-total");
    if (reviewTotal) reviewTotal.textContent = String((applications.applications || []).length) + " submitted";
    listEl.innerHTML = applications.applications.length ? applications.applications.map((app) => {
      let answers = {}, questions = [], questionLabelsById = new Map();
      try { answers = JSON.parse(String(app.answers_json || "{}")); } catch {}
      try { questions = JSON.parse(String(app.questions_json || "[]")); } catch {}
      questions.forEach(question => questionLabelsById.set(question.id, question.label));
      return '<div class="application-row"><div class="application-head"><div><strong>' + esc(app.applicant_roblox_username || app.applicant_discord_id) + '</strong><small>' + esc(app.form_title || "Application") + '</small></div>' + statusPill(app.application_status) + '</div><div class="answer-list">' +
        Object.entries(answers).map(([key, value]) => "<p><b>" + esc(questionLabelsById.get(key) || key) + ":</b> " + esc(value || "No response") + "</p>").join("") +
        '</div><small>' + esc(app.applicant_discord_id) + " · " + new Date(app.submitted_at).toLocaleString() + "</small>" +
        '<textarea class="field" data-review-note="' + esc(app.id) + '" rows="2" placeholder="Review note">' + esc(app.review_note || "") + "</textarea>" +
        '<div class="inline-actions"><select class="field" data-review-status="' + esc(app.id) + '"><option value="under_review">Under review</option><option value="accepted">Accept</option><option value="rejected">Reject</option></select><button class="button button-small" data-review-application="' + esc(app.id) + '">Save review</button></div></div>';
    }).join("") : '<div class="empty-state"><strong>No applications yet</strong><span>New submissions will appear here.</span></div>';
    listEl.querySelectorAll("[data-review-application]").forEach((button) => button.addEventListener("click", async () => {
      const id = button.dataset.reviewApplication;
      try {
        const result = await api("/api/v1/government/applications/" + encodeURIComponent(id), {
          method: "PATCH",
          body: json({ status: listEl.querySelector('[data-review-status="' + id + '"]').value, note: listEl.querySelector('[data-review-note="' + id + '"]').value })
        });
        if (result.discordRolesSynced === false) notify("Review saved, but Discord roles could not be updated. Check that the bot has Manage Roles and sits above those roles.", "error");
        else if (result.joinDepartmentRequested && !result.joinedDepartment) notify("Application accepted, but no department rank was available for automatic roster entry.", "error");
        else notify(result.discordLogged ? "Application review saved and logged in Discord." : "Application review saved. Its Discord channel is not configured or could not be reached.", "success");
        loadApplications();
      } catch (error) { notify(error.message, "error"); }
    }));
  } catch (error) {
    const reviewTotal = $("application-review-total");
    if (reviewTotal) reviewTotal.textContent = "Unavailable";
    listEl.innerHTML = '<div class="empty-state"><strong>Review access restricted</strong><span>' + esc(error.message) + "</span></div>";
  }
}

function showNewApplicationForm(agencyId) {
  if (!state.verified) { notify("Sign in and verify your Roblox account to create an application form.", "error"); return; }
  const modal = $("modal");
  modal.innerHTML = '<div class="modal-card application-create-card" role="document"><button type="button" class="modal-close" data-close-modal aria-label="Close">×</button><div class="eyebrow">NEW APPLICATION</div><h2>Give your application a name</h2><p>Set up a form for this department. You can add questions and choose its Discord channels next.</p><form id="new-application-form"><label>Application name<input class="field" name="title" required maxlength="100" placeholder="e.g. Georgia State Patrol Application"></label><div class="form-actions"><button type="button" class="button button-secondary" data-close-modal>Cancel</button><button type="submit" class="button button-primary">Create application</button></div></form></div>';
  modal.classList.add("visible");
  modal.querySelectorAll("[data-close-modal]").forEach(button => button.addEventListener("click", closeModal));
  const form = $("new-application-form");
  form.elements.title.focus();
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const submit = form.querySelector('[type="submit"]');
    const title = String(new FormData(form).get("title") || "").trim();
    if (!title) return;
    submit.disabled = true;
    submit.textContent = "Creating…";
    try {
      const result = await api("/api/v1/government/agencies/" + encodeURIComponent(agencyId) + "/application-forms", { method: "POST", body: json({ title }) });
      state.selectedApplicationFormId = String(result.form.id);
      closeModal();
      await loadApplications();
      notify("Application form created. Add its questions and publish the Discord panel when ready.", "success");
    } catch (error) {
      notify(error.message, "error");
      submit.disabled = false;
      submit.textContent = "Create application";
    }
  });
}

async function publishApplicationPanel(event) {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const result = await api("/api/v1/government/agencies/" + encodeURIComponent(state.selectedAgency) + "/application-panel", { method: "POST", body: json({ formId: button.closest("form")?.dataset.formId || state.selectedApplicationFormId }) });
    notify("Application panel posted or updated in the selected Discord channel.", "success");
  } catch (error) { notify(error.message, "error"); }
  finally { button.disabled = false; }
}

function renderApplicationQuestionEditor(question = {}, discordRoles = [], index = 0) {
  const type = ["short_text", "long_text", "yes_no", "choice", "role_select"].includes(question.type) ? question.type : "short_text";
  const options = Array.isArray(question.options) ? question.options : [];
  const optionField = type === "role_select"
    ? '<label class="application-role-select">Roles applicants may choose<select class="field" data-question-options multiple size="4">' + discordRoles.map(role => '<option value="' + esc(role.id) + '"' + (options.map(String).includes(String(role.id)) ? ' selected' : '') + '>' + esc(role.name) + '</option>').join("") + '</select><small>Hold Ctrl or Command to select allowed roles. Choose the Discord server above first.</small></label>'
    : '<textarea class="field" data-question-options rows="2" placeholder="One answer choice per line"' + (type === "choice" ? "" : " hidden") + '>' + esc(options.join("\n")) + '</textarea>';
  return '<fieldset class="application-question-config" data-question><div class="application-question-top"><span class="question-grip" draggable="true" data-question-drag title="Drag to reorder" aria-label="Drag to reorder">⠿</span><strong data-question-heading>Question ' + (index + 1) + '</strong><select class="field" data-question-type aria-label="Question type"><option value="short_text"' + (type === "short_text" ? " selected" : "") + '>Text</option><option value="long_text"' + (type === "long_text" ? " selected" : "") + '>Long text</option><option value="yes_no"' + (type === "yes_no" ? " selected" : "") + '>Yes / no</option><option value="choice"' + (type === "choice" ? " selected" : "") + '>Multiple choice</option><option value="role_select"' + (type === "role_select" ? " selected" : "") + '>Role select</option></select><button class="button button-small button-danger" type="button" data-remove-question aria-label="Delete question">×</button></div>' +
    '<input class="field" data-question-label maxlength="200" placeholder="Question text" value="' + esc(question.label || "") + '" required>' +
    optionField +
    '<label class="toggle"><input type="checkbox" data-question-required' + (question.required ? " checked" : "") + '> Required</label></fieldset>';
}

function bindApplicationQuestionEditor(form, discordRolesSource = []) {
  const getDiscordRoles = () => typeof discordRolesSource === "function" ? discordRolesSource() : discordRolesSource;
  const list = form.querySelector("#application-question-list");
  const count = form.querySelector("#application-question-count");
  let draggedQuestion = null;
  const refresh = () => {
    const cards = [...list.querySelectorAll("[data-question]")];
    count.textContent = cards.length + "/20";
    form.querySelector("#add-application-question").disabled = cards.length >= 20;
    cards.forEach((card,index) => { const options = card.querySelector("[data-question-options]"); options.hidden = options.tagName !== "SELECT" && card.querySelector("[data-question-type]").value !== "choice"; card.querySelector("[data-question-heading]").textContent="Question "+(index+1); });
  };
  form.querySelector("#add-application-question").addEventListener("click", () => {
    if (list.querySelectorAll("[data-question]").length >= 20) return;
    list.insertAdjacentHTML("beforeend", renderApplicationQuestionEditor({ type: "short_text", required: false }, getDiscordRoles(),list.querySelectorAll("[data-question]").length));
    refresh();
  });
  list.addEventListener("dragstart",event=>{const grip=event.target.closest("[data-question-drag]");if(!grip)return;draggedQuestion=grip.closest("[data-question]");if(!draggedQuestion)return;draggedQuestion.classList.add("dragging");event.dataTransfer.effectAllowed="move";event.dataTransfer.setData("text/plain","question");});
  list.addEventListener("dragover",event=>{if(!draggedQuestion)return;event.preventDefault();const target=event.target.closest("[data-question]");if(!target||target===draggedQuestion)return;const rect=target.getBoundingClientRect();list.insertBefore(draggedQuestion,event.clientY<rect.top+rect.height/2?target:target.nextSibling);});
  list.addEventListener("dragend",()=>{draggedQuestion?.classList.remove("dragging");draggedQuestion=null;refresh();});
  list.addEventListener("click", (event) => {
    const button = event.target.closest("[data-remove-question]");
    if (button && list.querySelectorAll("[data-question]").length > 1) { button.closest("[data-question]").remove(); refresh(); }
  });
  list.addEventListener("change", (event) => {
    const typeSelect = event.target.closest("[data-question-type]");
    if (typeSelect) {
      const card = typeSelect.closest("[data-question]");
      const optionInput = card.querySelector("[data-question-options]");
      const options = optionInput.tagName === "SELECT" ? [...optionInput.selectedOptions].map(option => option.value) : optionInput.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
      card.outerHTML = renderApplicationQuestionEditor({ label: card.querySelector("[data-question-label]").value, type: typeSelect.value, required: card.querySelector("[data-question-required]").checked, options }, getDiscordRoles(),[...list.querySelectorAll("[data-question]")].indexOf(card));
    }
    refresh();
  });
  refresh();
}

async function loadMyApplications() {
  const el = $("my-applications");
  if (!el) return;
  if (!state.verified) {
    el.innerHTML = '<div class="empty-state">Sign in and verify to track your applications.</div>';
    return;
  }
  try {
    const result = await api("/api/v1/government/my-applications");
    el.innerHTML = result.applications.length ? result.applications.map((app) =>
      '<div class="record-row"><div><strong>' + esc(app.agency_name) + '</strong>' + (app.form_title ? '<small>' + esc(app.form_title) + '</small>' : "") + '<small>Submitted ' + new Date(app.submitted_at).toLocaleString() + '</small>' +
      (app.review_note ? '<p>' + esc(app.review_note) + '</p>' : "") +
      '</div><div class="record-meta">' + statusPill(app.application_status) +
      (["submitted", "under_review"].includes(app.application_status) ? '<button class="button button-small" data-withdraw-application="' + esc(app.id) + '">Withdraw</button>' : "") + '</div></div>'
    ).join("") : '<div class="empty-state"><strong>No applications submitted</strong><span>When you apply to an agency, your status will appear here.</span></div>';
    el.querySelectorAll("[data-withdraw-application]").forEach(button => button.addEventListener("click", async () => {
      const id = button.dataset.withdrawApplication;
      if (!confirm("Withdraw this application?")) return;
      try {
        await api("/api/v1/government/applications/" + encodeURIComponent(id) + "/withdraw", { method: "POST" });
        notify("Application withdrawn.", "success");
        loadMyApplications();
      } catch (error) { notify(error.message, "error"); }
    }));
  } catch (error) {
    el.innerHTML = '<div class="empty-state">' + esc(error.message) + "</div>";
  }
}

async function submitApplication(event) {
  event.preventDefault();
  const answers = {};
  for (const question of state.applicationQuestions) {
    const input = event.currentTarget.querySelector('[data-answer="' + question.id + '"]');
    answers[question.id] = input ? input.value.trim() : "";
  }
  try {
    const result = await api("/api/v1/government/agencies/" + encodeURIComponent(state.selectedAgency) + "/applications", {
      method: "POST",
      body: json({ formId: event.currentTarget.dataset.formId, answers })
    });
    event.currentTarget.reset();
    if (result.discordRolesSynced === false) notify("Application submitted, but Discord roles could not be updated. Check that the bot has Manage Roles and sits above those roles.", "error");
    else notify(result.discordLogged ? "Application submitted and logged in Discord." : "Application submitted. Its Discord review channel is not configured or could not be reached.", "success");
    loadMyApplications();
  } catch (error) { notify(error.message, "error"); }
}

async function saveApplicationForm(event) {
  event.preventDefault();
  const data = new FormData(event.currentTarget);
  const questions = [...event.currentTarget.querySelectorAll("[data-question]")].map((card, index) => ({
    id: "question_" + (index + 1),
    label: card.querySelector("[data-question-label]").value.trim(),
    type: card.querySelector("[data-question-type]").value,
    required: card.querySelector("[data-question-required]").checked,
    options: card.querySelector("[data-question-options]").tagName === "SELECT" ? [...card.querySelector("[data-question-options]").selectedOptions].map(option => option.value) : card.querySelector("[data-question-options]").value.split(/\r?\n/).map((value) => value.trim()).filter(Boolean)
  })).filter((question) => question.label);
  if (!questions.length) { notify("Add at least one question before saving this application.", "error"); return; }
  if (questions.length > 20) { notify("Applications can have up to 20 questions.", "error"); return; }
  if (questions.some(question => question.type === "role_select" && question.options.length > 20)) { notify("A role selection question can have up to 20 choices.", "error"); return; }
  const selectedRoles = key => [...(event.currentTarget.querySelector('[data-app-role="' + key + '"]')?.selectedOptions || [])].map(option => option.value);
  const cooldownDays = Number(data.get("cooldownDays") || 0);
  if (!Number.isInteger(cooldownDays) || cooldownDays < 0 || cooldownDays > 365) { notify("Cooldown must be a whole number between 0 and 365 days.", "error"); return; }
  try {
    await api("/api/v1/government/agencies/" + encodeURIComponent(state.selectedAgency) + "/application-forms/" + encodeURIComponent(event.currentTarget.dataset.formId), {
      method: "PUT",
      body: json({ title: data.get("title"), description: data.get("description"), questions, isOpen: data.get("isOpen") === "on", discordGuildId: event.currentTarget.querySelector("[data-application-guild]")?.value || "", reviewChannelId: event.currentTarget.querySelector("[data-application-review-channel]")?.value || "", acceptedChannelId:event.currentTarget.querySelector("[data-application-accepted-channel]")?.value || "", deniedChannelId:event.currentTarget.querySelector("[data-application-denied-channel]")?.value || "", panelChannelId: event.currentTarget.querySelector("[data-application-panel-channel]")?.value || "",managerRoles:selectedRoles("manager_roles"),requiredRoles:selectedRoles("required_roles"),restrictedRoles:selectedRoles("restricted_roles"),pingRoles:selectedRoles("ping_roles"),requiredRolesMatch:event.currentTarget.querySelector('[data-app-role-match="required_roles_match"]')?.value || "all",restrictedRolesMatch:event.currentTarget.querySelector('[data-app-role-match="restricted_roles_match"]')?.value || "all",pendingRoles:selectedRoles("pending_roles"),acceptedRoles:selectedRoles("accepted_roles"),deniedRoles:selectedRoles("denied_roles"),acceptedRemovalRoles:selectedRoles("accepted_removal_roles"),deniedRemovalRoles:selectedRoles("denied_removal_roles"),removeRolesOnSubmit:selectedRoles("remove_roles_on_submit"),joinDepartmentOnAccept:data.get("joinDepartmentOnAccept")==="on",cooldownDays })
    });
    notify("Application form saved.", "success");
    loadApplications();
  } catch (error) { notify(error.message, "error"); }
}

async function createPersonnelSubmit(event) {
  event.preventDefault();
  const data = new FormData(event.currentTarget);
  const evidence = String(data.get("evidence") || "").split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  const actionType = String(data.get("actionType") || "");
  try {
    const result = await api("/api/v1/government/agencies/" + encodeURIComponent(state.selectedAgency) + "/personnel", {
      method: "POST",
      body: json({
        targetDiscordId: data.get("targetDiscordId"),
        actionType,
        previousRank: data.get("previousRank"),
        newRank: data.get("newRank"),
        newRankRoleId: ["promotion", "demotion"].includes(actionType) ? data.get("newRankRoleId") : "",
        transferTargetAgencyId: actionType === "transfer" ? data.get("transferTargetAgencyId") : "",
        reason: data.get("reason"),
        evidence
      })
    });
    event.currentTarget.reset();
    syncPersonnelRankControls();
    if (actionType === "transfer" && result.transferNotifications) {
      const sent = Number(result.transferNotifications.source) + Number(result.transferNotifications.destination);
      notify(sent === 2 ? "Transfer recorded and sent to both departments." : sent === 1 ? "Transfer recorded. Only one department has a configured Transfer channel." : "Transfer recorded. Neither department has a configured Transfer channel.", "success");
    } else {
      notify(result.discordLogged ? "Personnel record created and logged in Discord." : "Personnel record created. Its Discord channel is not configured or could not be reached.", "success");
    }
    loadPersonnel();
    if (state.activeTab === "agencies") loadAgencyDetails();
  } catch (error) { notify(error.message, "error"); }
}

async function loadPersonnel() {
  const el = $("personnel-list");
  try {
    const [rolesResult, membersResult] = await Promise.allSettled([
      api("/api/v1/government/agencies/" + encodeURIComponent(state.selectedAgency) + "/roles"),
      api("/api/v1/government/agencies/" + encodeURIComponent(state.selectedAgency) + "/members")
    ]);
    const roles = rolesResult.status === "fulfilled" ? rolesResult.value.roles || [] : [];
    const members = membersResult.status === "fulfilled" ? membersResult.value.members || [] : [];
    state.agencyRoles = roles;
    state.agencyMembers = members;
    const rankSelect = $("personnel-new-rank-role");
    if (rankSelect) rankSelect.innerHTML = '<option value="">Record action without changing roster role</option>' + roles.map(role =>
      '<option value="' + esc(role.id) + '">' + esc(role.name) + ' · level ' + esc(role.level) + '</option>'
    ).join("");
    const targetSelect = $("personnel-target");
    if (targetSelect) {
      const activeMembers = members.filter(member => member.membership_status === "active");
      targetSelect.innerHTML = '<option value="">Choose an agency member</option>' + activeMembers.map(member => {
        const name = member.discord_name || member.roblox_username || "Verified member";
        const detail = [member.callsign, member.role_name].filter(Boolean).join(" · ");
        return '<option value="' + esc(member.discord_id) + '">@' + esc(name) + (detail ? ' · ' + esc(detail) : '') + '</option>';
      }).join("");
      if (!activeMembers.length) targetSelect.innerHTML = '<option value="">No visible active members</option>';
    }
    let result;
    try {
      result = await api("/api/v1/government/agencies/" + encodeURIComponent(state.selectedAgency) + "/personnel");
    } catch (error) {
      if (!state.user?.discordId) throw error;
      result = await api("/api/v1/government/agencies/" + encodeURIComponent(state.selectedAgency) + "/personnel?targetDiscordId=" + encodeURIComponent(state.user.discordId));
    }
    el.innerHTML = result.records.length ? result.records.map((record) => {
      const own = state.user?.discordId && String(record.target_discord_id) === String(state.user.discordId);
      const appealAction = own && record.appeal_status === "not_appealed"
        ? '<form class="compact-form" data-appeal-form="' + esc(record.id) + '"><textarea class="field" rows="2" name="note" required maxlength="2000" placeholder="Explain why this record should be appealed"></textarea><button class="button button-small">Submit appeal</button></form>'
        : "";
      const reviewAction = record.appeal_status === "pending" && !own
        ? '<div class="compact-form"><textarea class="field" rows="2" data-appeal-review-note="' + esc(record.id) + '" placeholder="Review note"></textarea><div class="inline-actions"><button class="button button-small" data-appeal-review="' + esc(record.id) + '" data-decision="upheld">Uphold</button><button class="button button-small" data-appeal-review="' + esc(record.id) + '" data-decision="overturned">Overturn</button></div></div>'
        : "";
      return '<div class="record-row personnel-record"><div><strong>' + esc(record.action_label || record.action_type.replaceAll("_", " ")) + " · " + esc(personnelDisplayName(record.target_discord_id)) + '</strong><p>' + esc(record.reason) + '</p><small>' + esc(record.previous_rank || "—") + " → " + esc(record.new_rank || "—") + " · " + new Date(record.created_at).toLocaleString() + '</small>' +
        (record.appeal_note ? '<p><b>Appeal:</b> ' + esc(record.appeal_note) + '</p>' : "") +
        (record.appeal_review_note ? '<p><b>Decision:</b> ' + esc(record.appeal_review_note) + '</p>' : "") + appealAction + reviewAction + '</div><div class="record-meta"><span>' + esc(record.appeal_status) + '</span><small>By ' + esc(personnelDisplayName(record.created_by_discord_id)) + "</small></div></div>";
    }).join("") : '<div class="empty-state"><strong>No personnel records</strong><span>Actions created for this agency will appear here.</span></div>';
    el.querySelectorAll("[data-appeal-form]").forEach((form) => form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const id = form.dataset.appealForm;
      const note = new FormData(form).get("note");
      try {
        await api("/api/v1/government/personnel/records/" + encodeURIComponent(id) + "/appeal", {
          method: "POST", body: json({ note })
        });
        notify("Personnel appeal submitted.", "success");
        loadPersonnel();
      } catch (error) { notify(error.message, "error"); }
    }));
    el.querySelectorAll("[data-appeal-review]").forEach((button) => button.addEventListener("click", async () => {
      const id = button.dataset.appealReview;
      const note = el.querySelector('[data-appeal-review-note="' + id + '"]').value;
      try {
        const result = await api("/api/v1/government/personnel/records/" + encodeURIComponent(id) + "/appeal/review", {
          method: "PATCH", body: json({ decision: button.dataset.decision, note })
        });
        notify(result.discordLogged ? "Appeal decision saved and logged in Discord." : "Appeal decision saved. Its Discord channel is not configured or could not be reached.", "success");
        loadPersonnel();
      } catch (error) { notify(error.message, "error"); }
    }));
  } catch (error) { el.innerHTML = '<div class="empty-state">' + esc(error.message) + "</div>"; }
}

function showNewDocument() {
  if (!state.verified) { notify("Sign in and verify your Roblox account to create government documents.", "error"); return; }
  const agencyOptionsHtml = '<option value="">Government-wide (platform administrator only)</option>' + agencyOptions();
  $("modal").innerHTML = '<div class="modal-card"><button class="modal-close" data-close-modal>×</button><div class="eyebrow">NEW RECORD</div><h2>Create a government document</h2><p>Create a bill, law, executive order, policy or official document.</p>' +
    '<form id="new-document-form" class="form-grid"><label class="full">Title<input class="field" name="title" required maxlength="180"></label>' +
    '<label>Document type<select class="field" name="documentType"><option value="bill">Bill</option><option value="law">Law</option><option value="executive_order">Executive order</option><option value="policy">Policy</option><option value="official_document">Official document</option></select></label>' +
    '<label>Agency<select class="field" name="agencyId">' + agencyOptionsHtml + '</select></label>' +
    '<label class="full">Summary<textarea class="field" name="summary" rows="2" maxlength="2000"></textarea></label>' +
    '<div class="form-actions full"><button class="button button-primary">Create draft</button></div></form></div>';
  $("modal").classList.add("visible");
  $("modal").querySelector("[data-close-modal]").addEventListener("click", closeModal);
  $("new-document-form").addEventListener("submit", createDocumentSubmit);
}

function closeModal() { $("modal").classList.remove("visible"); $("modal").innerHTML = ""; }

async function createDocumentSubmit(event) {
  event.preventDefault();
  const data = new FormData(event.currentTarget);
  try {
    const result = await api("/api/v1/government/documents", {
      method: "POST",
      body: json({
        title: data.get("title"),
        documentType: data.get("documentType"),
        agencyId: data.get("agencyId"),
        summary: data.get("summary"),
        content: { text: "" }
      })
    });
    closeModal();
    await loadDocuments();
    setTab("legislation");
    openDocument(result.document.id);
  } catch (error) { notify(error.message, "error"); }
}

async function openDocument(id) {
  closeCollaboration();
  try {
    const result = await api("/api/v1/government/documents/" + encodeURIComponent(id));
    const permissions = await api("/api/v1/government/documents/" + encodeURIComponent(id) + "/access");
    if (!permissions.canRead) throw new Error("You do not have permission to view this document.");
    state.activeDocument = { ...result.document, ...permissions };
    renderEditor();
    if (state.activeDocument.canEdit) connectCollaboration(state.activeDocument);
  } catch (error) { notify(error.message, "error"); }
}

function markdownInline(value) {
  return esc(value)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\*(.+?)\*/g, "<em>$1</em>")
    .replace(/_(.+?)_/g, "<em>$1</em>");
}

function documentMarkdownHtml(markdown) {
  const lines = String(markdown || "").replace(/\r/g, "").split("\n");
  const output = [];
  let listType = "";
  let section = 0;
  const closeList = () => {
    if (listType) output.push("</" + listType + ">");
    listType = "";
  };
  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) { closeList(); continue; }
    if (/^---+$/.test(line)) { closeList(); output.push("<hr>"); continue; }
    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      closeList();
      section += 1;
      const level = Math.min(3, heading[1].length);
      output.push("<h" + level + ' id="document-section-' + section + '">' + markdownInline(heading[2]) + "</h" + level + ">");
      continue;
    }
    const bullet = line.match(/^\s*[-*]\s+(.+)$/);
    const number = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (bullet || number) {
      const type = bullet ? "ul" : "ol";
      if (listType && listType !== type) closeList();
      if (!listType) { listType = type; output.push("<" + type + ">"); }
      output.push("<li>" + markdownInline((bullet || number)[1]) + "</li>");
      continue;
    }
    closeList();
    const quote = line.match(/^>\s?(.*)$/);
    output.push(quote ? "<blockquote>" + markdownInline(quote[1]) + "</blockquote>" : "<p>" + markdownInline(line) + "</p>");
  }
  closeList();
  return output.join("\n") || '<p class="muted">Nothing to preview yet.</p>';
}

function updateDocumentPreview() {
  const editor = $("editor-content");
  const preview = $("editor-preview");
  const toggle = $("editor-preview-toggle");
  if (!editor || !preview || !toggle) return;
  const content = editor.value || "";
  preview.innerHTML = documentMarkdownHtml(content);
  editor.classList.toggle("hidden", documentPreviewMode);
  preview.classList.toggle("hidden", !documentPreviewMode);
  toggle.textContent = documentPreviewMode ? "Edit" : "Preview";
  const headings = [...content.matchAll(/^#{1,3}\s+(.+)$/gm)].map(match => match[1]);
  const outline = $("editor-outline");
  if (outline) {
    outline.innerHTML = headings.length
      ? headings.map((title, index) => '<button type="button" data-outline-index="' + (index + 1) + '">' + esc(title) + '</button>').join("")
      : '<span class="muted">Add headings to build an outline.</span>';
    outline.querySelectorAll("[data-outline-index]").forEach(button => button.addEventListener("click", () => {
      const sectionIndex = button.dataset.outlineIndex;
      documentPreviewMode = true;
      updateDocumentPreview();
      const heading = preview.querySelector("#document-section-" + sectionIndex);
      heading?.scrollIntoView({ behavior: "smooth", block: "start" });
    }));
  }
}

function applyDocumentFormat(format) {
  const editor = $("editor-content");
  if (!editor || editor.readOnly) return;
  documentPreviewMode = false;
  updateDocumentPreview();
  const start = editor.selectionStart;
  const end = editor.selectionEnd;
  const selected = editor.value.slice(start, end);
  let replacement = selected;
  let selectStart = start;
  let selectEnd = end;
  if (format === "bold" || format === "italic") {
    const marker = format === "bold" ? "**" : "_";
    const text = selected || (format === "bold" ? "bold text" : "italic text");
    replacement = marker + text + marker;
    selectStart = start + marker.length;
    selectEnd = selectStart + text.length;
  } else if (format === "heading") {
    const text = selected || "Section heading";
    replacement = text.split("\n").map(line => "## " + line).join("\n");
    selectStart = start;
    selectEnd = start + replacement.length;
  } else if (format === "subdocument") {
    const title = selected.trim() || "New subdocument";
    replacement = "\n\n## " + title + "\n\n";
    selectStart = start + replacement.length;
    selectEnd = selectStart;
  } else if (format === "bullet" || format === "number" || format === "quote") {
    const prefix = format === "bullet" ? "- " : format === "number" ? "1. " : "> ";
    const lines = (selected || "List item").split("\n");
    replacement = lines.map(line => prefix + line).join("\n");
    selectStart = start;
    selectEnd = start + replacement.length;
  } else if (format === "divider") {
    replacement = (selected ? selected + "\n\n" : "") + "---\n\n";
    selectStart = start + replacement.length;
    selectEnd = selectStart;
  }
  editor.value = editor.value.slice(0, start) + replacement + editor.value.slice(end);
  editor.focus();
  editor.setSelectionRange(Math.min(selectStart, editor.value.length), Math.min(selectEnd, editor.value.length));
  editor.dispatchEvent(new Event("input", { bubbles: true }));
}

function renderEditor() {
  const doc = state.activeDocument;
  if (!doc) return;
  const agency = state.agencies.find((item) => String(item.id) === String(doc.agency_id));
  $("editor-title").textContent = doc.title;
  $("editor-meta").textContent = [String(doc.document_type).replaceAll("_", " "), doc.document_number || "Unnumbered", agency ? agency.name : "Government-wide"].join(" · ");
  $("editor-status").innerHTML = statusPill(doc.document_status);
  $("editor").classList.add("visible");
  $("editor-document-title").value = doc.title;
  $("editor-summary").value = doc.summary || "";
  documentPreviewMode = false;
  $("editor-content").value = docText(doc.content);
  $("editor-save-state").textContent = "Connecting…";
  $("editor-presence").innerHTML = "";
  $("editor-comments").innerHTML = '<div class="loading">Loading comments…</div>';
  $("editor-versions").innerHTML = '<div class="loading">Loading versions…</div>';
  $("editor-close").onclick = closeEditor;
  $("editor-content").readOnly = !doc.canEdit;
  document.querySelectorAll("#editor-toolbar [data-format]").forEach(button => {
    button.classList.toggle("hidden", !doc.canEdit);
    button.onclick = () => applyDocumentFormat(button.dataset.format);
  });
  $("editor-preview-toggle").onclick = () => { documentPreviewMode = !documentPreviewMode; updateDocumentPreview(); };
  updateDocumentPreview();
  $("editor-document-title").readOnly = !doc.canEdit;
  $("editor-summary").readOnly = !doc.canEdit;
  $("editor-save").classList.toggle("hidden", !doc.canEdit);
  $("editor-submit").classList.toggle("hidden", !doc.canSubmit);
  $("editor-approve").classList.toggle("hidden", !doc.canApprove);
  $("editor-reject").classList.toggle("hidden", !doc.canApprove);
  $("editor-publish").classList.toggle("hidden", !doc.canPublish);
  $("editor-delete").classList.toggle("hidden", !doc.canDelete);
  $("editor-save-state").textContent = doc.canEdit ? "Connecting…" : "Read-only official record";
  $("editor-save").onclick = () => saveDocument(true);
  $("editor-submit").onclick = () => documentAction("submit");
  $("editor-approve").onclick = () => documentAction("approve", "approved");
  $("editor-reject").onclick = () => documentAction("approve", "rejected");
  $("editor-publish").onclick = () => documentAction("publish");
  $("editor-delete").onclick = deleteDocument;
  $("editor-comment-form").classList.toggle("hidden", !state.verified);
  $("editor-comment-form").onsubmit = postComment;
  loadDocumentSubresources(doc.id);
}

async function loadDocumentSubresources(id) {
  try {
    const [comments, versions] = await Promise.all([
      api("/api/v1/government/documents/" + encodeURIComponent(id) + "/comments"),
      api("/api/v1/government/documents/" + encodeURIComponent(id) + "/versions")
    ]);
    $("editor-comments").innerHTML = comments.comments.length ? comments.comments.map((item) =>
      '<div class="comment"><p>' + esc(item.comment_text) + '</p><small>' + esc(item.author_discord_id) + " · " + new Date(item.created_at).toLocaleString() + "</small></div>"
    ).join("") : '<div class="empty-state small-empty">No comments yet.</div>';
    $("editor-versions").innerHTML = versions.versions.length ? versions.versions.map((item) =>
      '<div class="version-row"><div><strong>Version ' + item.version_number + '</strong><small>' + esc(item.change_note) + " · " + new Date(item.created_at).toLocaleString() + "</small></div>" +
      (state.activeDocument?.canEdit ? '<button class="button button-small" data-restore-version="' + item.version_number + '">Restore</button>' : "") + "</div>"
    ).join("") : '<div class="empty-state small-empty">No saved versions.</div>';
    $("editor-versions").querySelectorAll("[data-restore-version]").forEach((button) => button.addEventListener("click", async () => {
      const version = Number(button.dataset.restoreVersion);
      if (!confirm("Restore version " + version + "? The current content will be kept as a new version.")) return;
      try {
        await api("/api/v1/government/documents/" + encodeURIComponent(id) + "/versions/" + version + "/restore", { method: "POST" });
        const refreshed = await api("/api/v1/government/documents/" + encodeURIComponent(id));
        const access = await api("/api/v1/government/documents/" + encodeURIComponent(id) + "/access");
        closeCollaboration();
        state.activeDocument = { ...refreshed.document, ...access };
        renderEditor();
        if (state.activeDocument.canEdit) connectCollaboration(state.activeDocument);
        notify("Version " + version + " restored.", "success");
      } catch (error) { notify(error.message, "error"); }
    }));
  } catch (error) {
    $("editor-comments").innerHTML = '<div class="empty-state">' + esc(error.message) + "</div>";
    $("editor-versions").innerHTML = "";
  }
}

function connectCollaboration(doc) {
  const generation = ++state.editorGeneration;
  state.doc = new Y.Doc();
  state.text = state.doc.getText("content");
  state.awareness = new Awareness(state.doc);
  state.initialText = docText(doc.content);
  state.savedText = state.initialText;
  state.synced = false;
  const userName = state.user?.account?.roblox_username || ("Official " + (state.user?.discordId || ""));
  const colors = ["#7ab9f3", "#9d8df1", "#57c6a5", "#e7a65a", "#e6819b"];
  const color = colors[Math.floor(Math.random() * colors.length)];
  state.awareness.setLocalStateField("user", { name: userName, color });
  const url = new URL("/api/v1/documents/" + encodeURIComponent(doc.id) + "/collaboration", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  state.shouldReconnect = true;
  state.reconnectAttempt = 0;

  state.doc.on("update", (update, origin) => {
    if (origin === state.socket) return;
    const socket = state.socket;
    if (socket && socket.readyState === WebSocket.OPEN) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, 0);
      syncProtocol.writeUpdate(encoder, update);
      socket.send(encoding.toUint8Array(encoder));
    }
  });
  state.text.observe(() => {
    const value = state.text.toString();
    const editor = $("editor-content");
    if (editor && editor.value !== value) {
      const old = editor.value;
      const caret = editor.selectionStart;
      editor.value = value;
      if (document.activeElement === editor) {
        const delta = value.length - old.length;
        const position = Math.max(0, Math.min(value.length, caret + delta));
        editor.setSelectionRange(position, position);
      }
    }
    updateDocumentPreview();
    scheduleDocumentSave();
  });
  state.awareness.on("update", ({ added, updated, removed }, origin) => {
    const socket = state.socket;
    if (origin === socket || !socket || socket.readyState !== WebSocket.OPEN) return;
    const changed = [...added, ...updated, ...removed];
    if (!changed.length) return;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 1);
    encoding.writeVarUint8Array(encoder, encodeAwarenessUpdate(state.awareness, changed));
    socket.send(encoding.toUint8Array(encoder));
  });
  state.awareness.on("change", renderPresence);

  function connect() {
    if (!state.shouldReconnect || generation !== state.editorGeneration) return;
    const socket = new WebSocket(url);
    state.socket = socket;
    socket.onopen = () => {
      if (generation !== state.editorGeneration) return socket.close();
      state.reconnectAttempt = 0;
      $("editor-save-state").textContent = "Live collaboration connected";
      const update = encoding.createEncoder();
      encoding.writeVarUint(update, 1);
      encoding.writeVarUint8Array(update, encodeAwarenessUpdate(state.awareness, [state.doc.clientID]));
      socket.send(encoding.toUint8Array(update));
    };
    socket.onmessage = (event) => {
      if (generation !== state.editorGeneration) return;
      if (!(event.data instanceof ArrayBuffer)) return;
      try {
        const bytes = new Uint8Array(event.data);
        const decoder = decoding.createDecoder(bytes);
        const messageType = decoding.readVarUint(decoder);
        if (messageType === 0) {
          const probe = decoding.createDecoder(bytes);
          decoding.readVarUint(probe);
          const syncType = decoding.readVarUint(probe);
          const encoder = encoding.createEncoder();
          encoding.writeVarUint(encoder, 0);
          syncProtocol.readSyncMessage(decoder, encoder, state.doc, socket);
          if (encoding.length(encoder) > 1) socket.send(encoding.toUint8Array(encoder));
          if (syncType === 1 && !state.synced) {
            state.synced = true;
            if (state.text.length === 0 && state.initialText) {
              const seed = encoding.createEncoder();
              encoding.writeVarUint(seed, 2);
              encoding.writeVarString(seed, state.initialText.slice(0, 100000));
              socket.send(encoding.toUint8Array(seed));
            } else {
              state.savedText = state.text.toString();
              if (state.savedText !== state.initialText) scheduleDocumentSave();
            }
            $("editor-save-state").textContent = "All changes synchronised";
          }
        } else if (messageType === 1) {
          const update = decoding.readVarUint8Array(decoder);
          applyAwarenessUpdate(state.awareness, update, socket);
        }
      } catch (error) {
        $("editor-save-state").textContent = "Collaboration message error";
      }
    };
    socket.onclose = () => {
      if (generation !== state.editorGeneration || !state.shouldReconnect) return;
      $("editor-save-state").textContent = "Reconnecting to collaboration…";
      const delay = Math.min(15000, 700 * (2 ** Math.min(state.reconnectAttempt++, 5)));
      state.reconnectTimer = setTimeout(connect, delay);
    };
    socket.onerror = () => {
      try { socket.close(); } catch {}
    };
  }
  connect();

  $("editor-content").oninput = (event) => {
    if (!state.text || state.applyingRemote) return;
    const next = event.target.value;
    updateDocumentPreview();
    const old = state.text.toString();
    let prefix = 0;
    while (prefix < old.length && prefix < next.length && old[prefix] === next[prefix]) prefix += 1;
    let suffix = 0;
    while (suffix < old.length - prefix && suffix < next.length - prefix &&
      old[old.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix += 1;
    state.doc.transact(() => {
      const removeCount = old.length - prefix - suffix;
      if (removeCount) state.text.delete(prefix, removeCount);
      const inserted = next.slice(prefix, next.length - suffix);
      if (inserted) state.text.insert(prefix, inserted);
    });
  };
  $("editor-document-title").oninput = () => scheduleDocumentSave();
  $("editor-summary").oninput = () => scheduleDocumentSave();
}

function renderPresence() {
  if (!state.awareness) return;
  const people = [...state.awareness.getStates().values()].map((item) => item.user).filter(Boolean);
  $("editor-presence").innerHTML = people.map((person) =>
    '<span class="presence-chip"><i style="background:' + esc(person.color || "#7ab9f3") + '"></i>' + esc(person.name || "Official") + "</span>"
  ).join("");
}

function scheduleDocumentSave() {
  if (!state.activeDocument || !state.text) return;
  $("editor-save-state").textContent = "Unsaved changes";
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => saveDocument(false), 2200);
}

async function saveDocument(manual) {
  if (!state.activeDocument || !state.text) return false;
  clearTimeout(state.saveTimer);
  const id = state.activeDocument.id;
  const generation = state.editorGeneration;
  const content = { text: state.text.toString() };
  const title = $("editor-document-title").value.trim();
  const summary = $("editor-summary").value.trim();
  if (!title) { notify("Document title is required.", "error"); return false; }
  try {
    $("editor-save-state").textContent = "Saving…";
    await api("/api/v1/government/documents/" + encodeURIComponent(id), {
      method: "PATCH",
      body: json({ title, summary, content, changeNote: manual ? "Manual save" : "Autosave" })
    });
    if (generation !== state.editorGeneration) return false;
    state.savedText = content.text;
    state.activeDocument.title = title;
    state.activeDocument.summary = summary;
    state.activeDocument.content = content;
    $("editor-title").textContent = title;
    $("editor-save-state").textContent = "Saved just now";
    if (manual) notify("Document saved.", "success");
    loadDocumentSubresources(id);
    loadDocuments();
    return true;
  } catch (error) {
    $("editor-save-state").textContent = "Save failed — changes remain in the live editor";
    notify(error.message, "error");
    return false;
  }
}

async function documentAction(action, decision) {
  if (!state.activeDocument) return;
  try {
    const saved = await saveDocument(false);
    if (!saved) throw new Error("The document could not be saved. The workflow action was not submitted.");
    const body = action === "approve" ? { decision } : action === "publish" ? { isPublic: true } : {};
    await api("/api/v1/government/documents/" + encodeURIComponent(state.activeDocument.id) + "/" + action, {
      method: "POST", body: json(body)
    });
    const refreshed = await api("/api/v1/government/documents/" + encodeURIComponent(state.activeDocument.id));
    const permissions = await api("/api/v1/government/documents/" + encodeURIComponent(state.activeDocument.id) + "/access");
    state.activeDocument = { ...refreshed.document, ...permissions };
    renderEditor();
    if (state.activeDocument.canEdit) connectCollaboration(state.activeDocument);
    await loadDocuments();
    notify("Document " + action + " completed.", "success");
  } catch (error) { notify(error.message, "error"); }
}

async function deleteDocument() {
  if (!state.activeDocument) return;
  const documentId = state.activeDocument.id;
  if (!confirm("Delete this draft? This cannot be undone.")) return;
  try {
    await api("/api/v1/government/documents/" + encodeURIComponent(documentId), { method: "DELETE" });
    closeEditor();
    await loadDocuments();
    notify("Draft deleted.", "success");
  } catch (error) { notify(error.message, "error"); }
}

async function postComment(event) {
  event.preventDefault();
  const input = $("editor-comment");
  const comment = input.value.trim();
  if (!comment) return;
  try {
    await api("/api/v1/government/documents/" + encodeURIComponent(state.activeDocument.id) + "/comments", {
      method: "POST", body: json({ comment })
    });
    input.value = "";
    loadDocumentSubresources(state.activeDocument.id);
  } catch (error) { notify(error.message, "error"); }
}

function closeCollaboration() {
  state.shouldReconnect = false;
  clearTimeout(state.reconnectTimer);
  clearTimeout(state.saveTimer);
  if (state.socket) {
    try { state.socket.close(1000, "Editor closed"); } catch {}
    state.socket = null;
  }
  if (state.awareness) {
    try { state.awareness.destroy(); } catch {}
    state.awareness = null;
  }
  if (state.doc) {
    try { state.doc.destroy(); } catch {}
    state.doc = null;
  }
  state.text = null;
}

function closeEditor() {
  closeCollaboration();
  $("editor").classList.remove("visible");
  state.activeDocument = null;
  loadDocuments();
}

async function boot() {
  $("auth-link").href = "/auth/discord?next=%2Fgovernment%2F";
  const me = await api("/api/v1/me").catch(() => null);
  state.user = me && me.authenticated ? me : null;
  state.verified = Boolean(me?.verified);
  if (state.user) {
    $("auth-link").textContent = "Sign out";
    $("auth-link").href = "#";
    $("auth-link").onclick = async (event) => {
      event.preventDefault();
      await api("/auth/logout", { method: "POST" }).catch(() => {});
      location.reload();
    };
  }
  if (state.verified) {
    try {
      const access = await api("/api/v1/government/access");
      state.platformAdmin = Boolean(access.platformAdmin);
      state.platformOwner = Boolean(access.platformOwner);
      state.platformPermissions = Array.isArray(access.platformPermissions) ? access.platformPermissions.map(String) : [];
      $("account-label").textContent = me.account?.roblox_username || "Verified official";
      $("account-state").textContent = "VERIFIED";
    } catch (error) {
      $("account-label").textContent = "Account access limited";
      $("account-state").textContent = error.message;
    }
  } else {
    $("account-label").textContent = state.user ? "Roblox verification required" : "Not signed in";
    $("account-state").textContent = "Sign in and verify to use government features";
  }

  try { await loadAgencies(); } catch (error) { notify(error.message, "error"); }
  await loadDocuments();
  renderMain();
  if (!state.verified) {
    $("access-banner").innerHTML = state.user
      ? '<strong>Roblox verification required.</strong> Verify your linked account before applying or managing government records. <a href="/verify/">Verify account</a>'
      : '<strong>Public government records are available.</strong> Sign in with Discord and verify your Roblox account to apply or access agency administration. <a href="/auth/discord?next=%2Fgovernment%2F">Sign in</a>';
    $("access-banner").classList.add("visible");
  }
}

document.addEventListener("click", (event) => {
  const tab = event.target.closest("[data-tab]");
  if (tab && tab.dataset.tab) setTab(tab.dataset.tab);
});
$("editor").addEventListener("click", (event) => {
  if (event.target === $("editor")) closeEditor();
});
$("modal").addEventListener("click", (event) => {
  if (event.target === $("modal")) closeModal();
});
boot().catch((error) => notify(error.message, "error"));

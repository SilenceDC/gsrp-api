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
  agencies: [],
  agencyRoles: [],
  agencyMembers: [],
  selectedAgency: "",
  documents: [],
  applicationQuestions: [],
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

function renderOverview() {
  const published = state.documents.filter((doc) => doc.document_status === "published").length;
  const draft = state.documents.filter((doc) => ["draft", "under_review"].includes(doc.document_status)).length;
  return '<div class="page-heading"><div><div class="eyebrow">GSRP GOVERNMENT</div><h1>Government workspace</h1><p>Agencies, legislation, applications and official records in one place.</p></div>' +
    '<button class="button button-primary" data-action="new-document">＋ New document</button></div>' +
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

function agencyPermissionGroup(title, permissions) {
  return '<fieldset class="permission-group"><legend>' + esc(title) + '</legend><div class="permission-options">' +
    permissions.map(([key, label]) => '<label class="permission-option"><input type="checkbox" name="permissions" value="' + esc(key) + '"><span><strong>' + esc(label) + '</strong><small>' + esc(key) + '</small></span></label>').join("") +
    '</div></fieldset>';
}
function permissionLabel(permission) {
  const labels = {"agency.members.read":"View roster","agency.members.manage":"Manage members","agency.roles.manage":"Manage roles","documents.read":"View documents","documents.create":"Create documents","documents.edit":"Edit drafts","documents.submit":"Submit documents","documents.approve":"Approve documents","documents.publish":"Publish documents","applications.manage":"Configure applications","applications.review":"Review applications","personnel.read":"View personnel records","personnel.read_self":"View own records","personnel.write":"Create promotions and infractions","personnel.appeals.review":"Review appeals"};
  return labels[permission] || permission;
}
function renderAgencies() {
  const agency = selectedAgency();
  let admin = "";
  if (state.platformAdmin) {
    admin = '<section class="panel"><div class="panel-heading"><div><h2>Create an agency</h2><p>Agencies are configurable; no department list is hardcoded.</p></div></div>' +
      '<form id="create-agency-form" class="form-grid"><label>Agency name<input class="field" name="name" required maxlength="80" placeholder="Georgia State Patrol"></label>' +
      '<label>Agency code<input class="field" name="code" required maxlength="24" pattern="[a-z0-9][a-z0-9_-]{1,23}" placeholder="gsp"></label>' +
      '<label>Agency type<input class="field" name="agencyType" maxlength="40" value="law_enforcement"></label>' +
      '<label>Visibility<select class="field" name="visibility"><option value="private">Private</option><option value="invite_only">Invite only</option><option value="public">Public</option></select></label>' +
      '<div class="form-actions full"><button class="button button-primary">Create agency</button></div></form></section>';
  }
  if (!agency) return '<div class="page-heading"><div><div class="eyebrow">ORGANISATION</div><h1>Agency workspace</h1><p>Manage your roster, rank structure and personnel permissions.</p></div></div>' + admin +
    '<div class="empty-state"><strong>No agencies are configured</strong><span>A platform administrator must create the first agency.</span></div>';
  return '<div class="page-heading agency-page-heading"><div><div class="eyebrow">AGENCY WORKSPACE</div><h1>' + esc(agency.name) + '</h1><p>Keep members, rank levels, and personnel actions together.</p></div><select id="agency-selector" class="field agency-select">' + agencyOptions() + '</select></div>' + admin +
    '<section class="panel agency-roster-panel"><div class="panel-heading"><div><h2>Agency roster</h2><p>Members are grouped by their assigned rank. Rank visibility is limited to this agency workspace.</p></div><span class="pill" id="roster-status">Loading roster…</span></div>' +
    '<div class="agency-stat-grid"><div class="agency-stat"><span>Active members</span><strong id="agency-active-count">—</strong></div><div class="agency-stat"><span>Other status</span><strong id="agency-other-count">—</strong></div><div class="agency-stat"><span>Rank roles</span><strong id="agency-role-count">—</strong></div></div>' +
    '<div id="agency-members" class="agency-roster-groups"><div class="loading">Loading roster…</div></div></section>' +
    '<div class="agency-management-grid"><section class="panel"><div class="panel-heading"><div><h2>Rank structure</h2><p>Set the hierarchy and choose what each role can do.</p></div></div><div id="agency-roles" class="agency-role-list"><div class="loading">Loading roles…</div></div>' +
    '<form id="create-role-form" class="agency-role-form"><strong>Add an agency role</strong><div class="form-grid"><label>Role name<input class="field" name="name" required maxlength="60" placeholder="Sergeant"></label><label>Role key<input class="field" name="key" required maxlength="40" pattern="[a-z0-9][a-z0-9_-]{1,39}" placeholder="sergeant"></label><label>Rank level<input class="field" type="number" name="level" min="0" max="99" value="10" required><small>Higher numbers appear higher in the roster.</small></label></div>' +
    agencyPermissionGroup("Agency access", [["agency.members.read","View agency roster"],["agency.members.manage","Add, update and remove members"],["agency.roles.manage","Create agency roles"]]) +
    agencyPermissionGroup("Personnel", [["personnel.read","View all personnel records"],["personnel.read_self","View own personnel records"],["personnel.write","Create promotions, infractions and records"],["personnel.appeals.review","Review appeals"]]) +
    agencyPermissionGroup("Applications", [["applications.manage","Configure application form"],["applications.review","Review applicants"]]) +
    agencyPermissionGroup("Documents", [["documents.read","View agency documents"],["documents.create","Create documents"],["documents.edit","Edit drafts"],["documents.submit","Submit for approval"],["documents.approve","Approve documents"],["documents.publish","Publish documents"]]) +
    '<div class="form-actions"><button class="button button-primary">Create role</button></div></form></section>' +
    '<section class="panel"><div class="panel-heading"><div><h2>Add a member</h2><p>Verified Discord accounts can be assigned a rank and roster details.</p></div></div>' +
    '<form id="add-member-form" class="compact-form"><label>Discord ID<input class="field" name="discordId" required inputmode="numeric" pattern="[0-9]{17,20}" placeholder="Verified Discord user ID"></label><label>Agency rank<select class="field" name="roleId" id="member-role-select" required><option value="">Loading roles…</option></select></label><label>Callsign<input class="field" name="callsign" maxlength="40" placeholder="e.g. 5F-403"></label><label>Badge number<input class="field" name="badgeNumber" maxlength="40" placeholder="Optional"></label><button class="button button-secondary">Add to roster</button></form></section></div>';
}

function renderApplications() {
  const agency = selectedAgency();
  if (!agency) return '<div class="page-heading"><div><div class="eyebrow">RECRUITMENT</div><h1>Applications</h1><p>Configurable agency application forms and review workflows.</p></div></div><div class="empty-state"><strong>Select an agency first</strong></div>';
  return '<div class="page-heading"><div><div class="eyebrow">RECRUITMENT</div><h1>Applications</h1><p>Application form for ' + esc(agency.name) + '.</p></div><select id="agency-selector" class="field agency-select">' + agencyOptions() + '</select></div>' +
    '<div class="two-col"><section class="panel"><div class="panel-heading"><div><h2>Application form</h2><p>Set the questions applicants must complete.</p></div></div><div id="application-form-status" class="loading">Loading form…</div></section>' +
    '<section class="panel"><div class="panel-heading"><div><h2>Submitted applications</h2><p>Review and update submitted applications.</p></div></div><div id="application-review-list" class="stack"><div class="loading">Loading applications…</div></div></section></div>' +
    '<section class="panel"><div class="panel-heading"><div><h2>My applications</h2><p>Track submissions and agency decisions.</p></div></div><div id="my-applications" class="stack"><div class="loading">Loading your applications…</div></div></section>';
}

function renderPersonnel() {
  const agency = selectedAgency();
  if (!agency) return '<div class="page-heading"><div><div class="eyebrow">RECORDS</div><h1>Personnel</h1><p>Auditable agency personnel history.</p></div></div><div class="empty-state"><strong>Select an agency first</strong></div>';
  return '<div class="page-heading"><div><div class="eyebrow">RECORDS & OVERSIGHT</div><h1>Personnel records</h1><p>Promotions, demotions, infractions, commendations and official actions for ' + esc(agency.name) + '.</p></div><select id="agency-selector" class="field agency-select">' + agencyOptions() + '</select></div>' +
    '<section class="panel"><div class="panel-heading"><div><h2>Record a personnel action</h2><p>Promotions and demotions can update the member’s assigned agency rank.</p></div></div>' +
    '<form id="personnel-form" class="form-grid"><label>Target Discord ID<input class="field" name="targetDiscordId" list="personnel-roster-options" required inputmode="numeric" placeholder="Select a roster suggestion or enter Discord ID"><datalist id="personnel-roster-options"></datalist><small>Roster suggestions appear when you have permission to view the agency roster.</small></label>' +
    '<label>Action type<select class="field" name="actionType" id="personnel-action-type"><option value="promotion">Promotion</option><option value="demotion">Demotion</option><option value="infraction">Infraction</option><option value="commendation">Commendation</option><option value="termination">Termination</option><option value="note">Note</option></select></label>' +
    '<div id="personnel-rank-fields" class="personnel-rank-fields full"><label>Assign agency rank<select class="field" name="newRankRoleId" id="personnel-new-rank-role"><option value="">Record action without changing roster role</option></select><small>Selecting a roster role saves its name in the record and updates the member’s current rank.</small></label><label>Previous rank, if not already in roster<input class="field" name="previousRank" maxlength="80"></label><label>New rank label for record<input class="field" name="newRank" maxlength="80" placeholder="Optional manual rank text"></label></div>' +
    '<label class="full">Reason<textarea class="field" name="reason" required rows="3" maxlength="2000"></textarea></label>' +
    '<label class="full">Evidence links (one URL per line)<textarea class="field" name="evidence" rows="2" placeholder="https://..."></textarea></label>' +
    '<div class="form-actions full"><button class="button button-primary">Create personnel record</button></div></form></section>' +
    '<section class="panel"><div class="panel-heading"><div><h2>Personnel history</h2><p>Latest 200 records for this agency.</p></div></div><div id="personnel-list" class="stack"><div class="loading">Loading records…</div></div></section>';
}
function syncPersonnelRankControls() {
  const action = $("personnel-action-type");
  const fields = $("personnel-rank-fields");
  if (action && fields) fields.hidden = !["promotion", "demotion"].includes(action.value);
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
  const selector = $("agency-selector");
  if (selector) selector.addEventListener("change", () => {
    state.selectedAgency = selector.value;
    renderMain();
  });
  const createAgency = $("create-agency-form");
  if (createAgency) createAgency.addEventListener("submit", createAgencySubmit);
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
    $("agency-roles").innerHTML = state.agencyRoles.length ? state.agencyRoles.map(role => {
      const permissions = (role.permissions || []).map(permission => '<span class="permission-chip">' + esc(permissionLabel(String(permission))) + '</span>').join("");
      return '<article class="agency-role-card"><div class="agency-role-title"><div><strong>' + esc(role.name) + '</strong><small>' + esc(role.key) + '</small></div><span class="rank-level">LEVEL ' + esc(role.level) + '</span></div><div class="role-permission-chips">' + (permissions || '<span class="permission-chip muted">No permissions assigned</span>') + '</div></article>';
    }).join("") : '<div class="empty-state"><strong>No roles configured</strong><span>Add rank roles below to start building your agency roster.</span></div>';
    $("member-role-select").innerHTML = state.agencyRoles.map(role => '<option value="' + esc(role.id) + '">' + esc(role.name) + ' · level ' + esc(role.level) + '</option>').join("") || '<option value="">Create a role first</option>';
    const canManageMembers = Boolean(roles.canManageMembers);
    const createRoleForm = $("create-role-form");
    const addMemberForm = $("add-member-form");
    if (createRoleForm) createRoleForm.hidden = !roles.canManageRoles;
    if (addMemberForm) addMemberForm.hidden = !canManageMembers;
    const grouped = state.agencyRoles.map(role => ({role,members:state.agencyMembers.filter(member => String(member.role_id) === String(role.id))})).filter(group => group.members.length);
    const ungrouped = state.agencyMembers.filter(member => !state.agencyRoles.some(role => String(role.id) === String(member.role_id)));
    const groups = grouped.map(group => ({title:group.role.name,level:group.role.level,members:group.members}));
    if (ungrouped.length) groups.push({title:"Unassigned or legacy rank",level:null,members:ungrouped});
    $("agency-members").innerHTML = groups.length ? groups.map(group =>
      '<section class="roster-rank-group"><div class="roster-group-heading"><div><strong>' + esc(group.title) + '</strong>' + (group.level === null ? "" : '<small>Rank level ' + esc(group.level) + '</small>') + '</div><span>' + group.members.length + (group.members.length === 1 ? ' member' : ' members') + '</span></div><div class="roster-member-list">' +
      group.members.map(member => {
        const primary = member.callsign || member.badge_number || member.discord_id;
        const joined = member.joined_at ? new Date(member.joined_at).toLocaleDateString() : "Date unavailable";
        const status = String(member.membership_status || "active");
        const controls = canManageMembers
          ? '<div class="roster-controls"><label>Rank<select class="field" data-member-role="' + esc(member.discord_id) + '">' + state.agencyRoles.map(role => '<option value="' + esc(role.id) + '"' + (String(role.id) === String(member.role_id) ? " selected" : "") + '>' + esc(role.name) + '</option>').join("") + '</select></label><label>Callsign<input class="field" data-member-callsign="' + esc(member.discord_id) + '" maxlength="40" value="' + esc(member.callsign || "") + '" placeholder="Callsign"></label><label>Badge<input class="field" data-member-badge="' + esc(member.discord_id) + '" maxlength="40" value="' + esc(member.badge_number || "") + '" placeholder="Badge"></label><label>Status<select class="field" data-member-status="' + esc(member.discord_id) + '"><option value="active"' + (status === "active" ? " selected" : "") + '>Active</option><option value="suspended"' + (status === "suspended" ? " selected" : "") + '>Suspended</option><option value="pending"' + (status === "pending" ? " selected" : "") + '>Pending</option></select></label><div class="inline-actions"><button class="button button-small" data-member-save="' + esc(member.discord_id) + '">Save changes</button><button class="button button-small" data-member-remove="' + esc(member.discord_id) + '">Remove</button></div></div>'
          : "";
        return '<article class="roster-member"><div class="roster-member-main"><span class="roster-avatar" aria-hidden="true">' + esc(String(primary).slice(0,1).toUpperCase()) + '</span><div><strong>' + esc(primary) + '</strong><small>' + esc(member.badge_number ? 'Badge ' + member.badge_number + ' · ' : '') + esc(member.discord_id) + '</small><small>Member since ' + esc(joined) + '</small></div><span class="member-status status-' + esc(status) + '">' + esc(status) + '</span></div>' + controls + '</article>';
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
  return '<form id="submit-application-form" class="compact-form"><strong>Apply to this agency</strong>' + fields +
    '<button class="button button-primary">Submit application</button></form>';
}

async function loadApplications() {
  const agencyId = state.selectedAgency;
  const formEl = $("application-form-status");
  const listEl = $("application-review-list");
  let form = null;
  let canManage = false;
  try {
    const formResult = await api("/api/v1/government/agencies/" + encodeURIComponent(agencyId) + "/application-form");
    form = formResult.form;
    canManage = Boolean(formResult.canManage);
  } catch (error) {
    formEl.innerHTML = '<div class="empty-state">' + esc(error.message) + "</div>";
  }

  let formHtml = "";
  if (canManage) {
    const questions = Array.isArray(form?.questions) ? form.questions : [];
    formHtml += '<form id="application-config" class="compact-form"><strong>Configure this application form</strong>' +
      '<input class="field" name="title" value="' + esc(form?.title || "Agency application") + '" required>' +
      '<textarea class="field" name="description" rows="2" placeholder="Instructions for applicants">' + esc(form?.description || "") + '</textarea>' +
      '<textarea class="field" name="questions" rows="5" placeholder="One question per line">' + esc(questions.map((q) => q.label).join("\n")) + '</textarea>' +
      '<label class="toggle"><input type="checkbox" name="isOpen"' + (Number(form?.is_open) === 1 ? " checked" : "") + '> Accept applications</label>' +
      '<button class="button button-secondary">Save form</button></form>';
  }

  if (form && Number(form.is_open) === 1) {
    formHtml += '<div class="form-status">' + statusPill("open") + "<strong>" + esc(form.title) + "</strong><p>" + esc(form.description) + '</p></div>' +
      (state.verified ? renderApplicantForm(form) :
        '<div class="empty-state"><strong>Sign in and verify to apply</strong><span>Application submissions require a verified Roblox account.</span></div>');
  } else if (!canManage) {
    formHtml += '<div class="empty-state"><strong>Applications are closed</strong><span>This agency is not currently accepting applications.</span></div>';
  }
  if (!canManage && !form && !formHtml) {
    formHtml = '<div class="empty-state"><strong>No application form is available</strong></div>';
  }
  formEl.innerHTML = formHtml;

  loadMyApplications();
  const configForm = $("application-config");
  if (configForm) configForm.addEventListener("submit", saveApplicationForm);
  const submitForm = $("submit-application-form");
  if (submitForm) submitForm.addEventListener("submit", submitApplication);

  try {
    const applications = await api("/api/v1/government/applications?agencyId=" + encodeURIComponent(agencyId));
    listEl.innerHTML = applications.applications.length ? applications.applications.map((app) => {
      let answers = {};
      try { answers = JSON.parse(String(app.answers_json || "{}")); } catch {}
      return '<div class="application-row"><div class="application-head"><strong>' + esc(app.applicant_roblox_username || app.applicant_discord_id) + "</strong>" + statusPill(app.application_status) + '</div><div class="answer-list">' +
        Object.entries(answers).map(([key, value]) => "<p><b>" + esc(key) + ":</b> " + esc(value) + "</p>").join("") +
        '</div><small>' + esc(app.applicant_discord_id) + " · " + new Date(app.submitted_at).toLocaleString() + "</small>" +
        '<textarea class="field" data-review-note="' + esc(app.id) + '" rows="2" placeholder="Review note">' + esc(app.review_note || "") + "</textarea>" +
        '<div class="inline-actions"><select class="field" data-review-status="' + esc(app.id) + '"><option value="under_review">Under review</option><option value="accepted">Accept</option><option value="rejected">Reject</option></select><button class="button button-small" data-review-application="' + esc(app.id) + '">Save review</button></div></div>';
    }).join("") : '<div class="empty-state"><strong>No applications yet</strong><span>New submissions will appear here.</span></div>';
    listEl.querySelectorAll("[data-review-application]").forEach((button) => button.addEventListener("click", async () => {
      const id = button.dataset.reviewApplication;
      try {
        await api("/api/v1/government/applications/" + encodeURIComponent(id), {
          method: "PATCH",
          body: json({ status: listEl.querySelector('[data-review-status="' + id + '"]').value, note: listEl.querySelector('[data-review-note="' + id + '"]').value })
        });
        notify("Application review saved.", "success");
        loadApplications();
      } catch (error) { notify(error.message, "error"); }
    }));
  } catch (error) {
    listEl.innerHTML = '<div class="empty-state"><strong>Review access restricted</strong><span>' + esc(error.message) + "</span></div>";
  }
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
      '<div class="record-row"><div><strong>' + esc(app.agency_name) + '</strong><small>Submitted ' + new Date(app.submitted_at).toLocaleString() + '</small>' +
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
    await api("/api/v1/government/agencies/" + encodeURIComponent(state.selectedAgency) + "/applications", {
      method: "POST",
      body: json({ answers })
    });
    event.currentTarget.reset();
    notify("Application submitted to the agency.", "success");
    loadMyApplications();
  } catch (error) { notify(error.message, "error"); }
}

async function saveApplicationForm(event) {
  event.preventDefault();
  const data = new FormData(event.currentTarget);
  const questions = String(data.get("questions") || "").split(/\r?\n/).map(x => x.trim()).filter(Boolean).map((label, index) => ({
    id: "question_" + (index + 1), label, type: "long_text", required: true
  }));
  try {
    await api("/api/v1/government/agencies/" + encodeURIComponent(state.selectedAgency) + "/application-form", {
      method: "PUT",
      body: json({ title: data.get("title"), description: data.get("description"), questions, isOpen: data.get("isOpen") === "on" })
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
    await api("/api/v1/government/agencies/" + encodeURIComponent(state.selectedAgency) + "/personnel", {
      method: "POST",
      body: json({
        targetDiscordId: data.get("targetDiscordId"),
        actionType,
        previousRank: data.get("previousRank"),
        newRank: data.get("newRank"),
        newRankRoleId: ["promotion", "demotion"].includes(actionType) ? data.get("newRankRoleId") : "",
        reason: data.get("reason"),
        evidence
      })
    });
    event.currentTarget.reset();
    syncPersonnelRankControls();
    notify("Personnel record created.", "success");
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
    const rosterOptions = $("personnel-roster-options");
    if (rosterOptions) rosterOptions.innerHTML = members.filter(member => member.membership_status === "active").map(member => {
      const label = [member.callsign || member.badge_number || "Official", member.role_name || "No rank", member.discord_id].join(" · ");
      return '<option value="' + esc(member.discord_id) + '" label="' + esc(label) + '"></option>';
    }).join("");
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
      return '<div class="record-row personnel-record"><div><strong>' + esc(record.action_type.replaceAll("_", " ")) + " · " + esc(record.target_discord_id) + '</strong><p>' + esc(record.reason) + '</p><small>' + esc(record.previous_rank || "—") + " → " + esc(record.new_rank || "—") + " · " + new Date(record.created_at).toLocaleString() + '</small>' +
        (record.appeal_note ? '<p><b>Appeal:</b> ' + esc(record.appeal_note) + '</p>' : "") +
        (record.appeal_review_note ? '<p><b>Decision:</b> ' + esc(record.appeal_review_note) + '</p>' : "") + appealAction + reviewAction + '</div><div class="record-meta"><span>' + esc(record.appeal_status) + '</span><small>By ' + esc(record.created_by_discord_id) + "</small></div></div>";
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
        await api("/api/v1/government/personnel/records/" + encodeURIComponent(id) + "/appeal/review", {
          method: "PATCH", body: json({ decision: button.dataset.decision, note })
        });
        notify("Personnel appeal decision saved.", "success");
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
  $("editor-content").value = docText(doc.content);
  $("editor-save-state").textContent = "Connecting…";
  $("editor-presence").innerHTML = "";
  $("editor-comments").innerHTML = '<div class="loading">Loading comments…</div>';
  $("editor-versions").innerHTML = '<div class="loading">Loading versions…</div>';
  $("editor-close").onclick = closeEditor;
  $("editor-content").readOnly = !doc.canEdit;
  $("editor-document-title").readOnly = !doc.canEdit;
  $("editor-summary").readOnly = !doc.canEdit;
  $("editor-save").classList.toggle("hidden", !doc.canEdit);
  $("editor-submit").classList.toggle("hidden", !doc.canSubmit);
  $("editor-approve").classList.toggle("hidden", !doc.canApprove);
  $("editor-reject").classList.toggle("hidden", !doc.canApprove);
  $("editor-publish").classList.toggle("hidden", !doc.canPublish);
  $("editor-save-state").textContent = doc.canEdit ? "Connecting…" : "Read-only official record";
  $("editor-save").onclick = () => saveDocument(true);
  $("editor-submit").onclick = () => documentAction("submit");
  $("editor-approve").onclick = () => documentAction("approve", "approved");
  $("editor-reject").onclick = () => documentAction("approve", "rejected");
  $("editor-publish").onclick = () => documentAction("publish");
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

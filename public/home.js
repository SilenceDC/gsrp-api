document.getElementById("year").textContent = String(new Date().getFullYear());

async function pageFetch(path, timeoutMs = 8000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(path, {
      headers: { accept: "application/json" },
      cache: "no-store",
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeout);
  }
}

const departmentCategories = {
  law_enforcement: "Law Enforcement",
  fire_rescue: "Fire & Rescue",
  medical: "EMS",
  security: "Security",
  federal: "Federal Services",
  government: "Government",
  other: "Other Departments"
};
const departmentCategoryOrder = [
  "Law Enforcement", "Fire & Rescue", "EMS", "Security",
  "Federal Services", "Government", "Other Departments"
];

function makeDepartmentCard(agency, category) {
  const card = document.createElement("article");
  card.className = "department-card";
  const title = document.createElement("strong");
  title.textContent = agency.name;
  const meta = document.createElement("small");
  meta.textContent = category;
  const actions = document.createElement("div");
  actions.className = "department-card-actions";
  const portal = document.createElement("a");
  portal.href = "/government/";
  portal.textContent = "Department info";
  actions.append(portal);
  if (agency.discord_invite_url) {
    const invite = document.createElement("a");
    invite.href = agency.discord_invite_url;
    invite.target = "_blank";
    invite.rel = "noopener noreferrer";
    invite.className = "primary";
    invite.textContent = "Join Discord";
    actions.append(invite);
  }
  card.append(title, meta, actions);
  return card;
}

let departmentLoadId = 0;
async function loadDepartments() {
  const host = document.getElementById("department-grid");
  if (!host) return;
  const requestId = ++departmentLoadId;
  try {
    const response = await pageFetch("/api/v1/government/agencies", 10000);
    if (!response.ok) throw new Error("Department request failed.");
    const data = await response.json();
    if (!data || data.ok === false || !Array.isArray(data.agencies)) {
      throw new Error("Department data is unavailable.");
    }
    if (requestId !== departmentLoadId) return;
    const departments = data.agencies.filter(agency => agency && agency.agency_status !== "archived");
    host.replaceChildren();
    if (!departments.length) {
      const empty = document.createElement("div");
      empty.className = "department-empty";
      empty.textContent = "No departments are currently listed. Check back soon.";
      host.append(empty);
      return;
    }
    const grouped = new Map();
    for (const agency of departments) {
      const category = departmentCategories[agency.agency_type] || "Other Departments";
      if (!grouped.has(category)) grouped.set(category, []);
      grouped.get(category).push(agency);
    }
    for (const category of departmentCategoryOrder) {
      const entries = grouped.get(category) || [];
      if (!entries.length) continue;
      const heading = document.createElement("h3");
      heading.className = "department-category-heading";
      heading.textContent = category;
      host.append(heading);
      for (const agency of entries) host.append(makeDepartmentCard(agency, category));
    }
  } catch {
    if (requestId !== departmentLoadId) return;
    const empty = document.createElement("div");
    empty.className = "department-empty";
    empty.textContent = "Departments are temporarily unavailable. The page will retry shortly.";
    host.replaceChildren(empty);
  }
}

loadDepartments();
window.addEventListener("focus", loadDepartments);
window.setInterval(() => {
  if (!document.hidden) loadDepartments();
}, 60000);

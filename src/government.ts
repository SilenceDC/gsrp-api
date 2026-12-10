import { createClient } from "@libsql/client/web";

type GovernmentEnv = {
  TURSO_DATABASE_URL?: string;
  TURSO_AUTH_TOKEN?: string;
  PLATFORM_ADMIN_DISCORD_IDS?: string;
};
type Db = ReturnType<typeof createClient>;

const response = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff"
    }
  });

const now = () => new Date().toISOString();
const id = () => crypto.randomUUID();
const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try { return asObject(await request.json()); } catch { return null; }
}

function isPlatformAdmin(env: GovernmentEnv, discordId: string): boolean {
  return (env.PLATFORM_ADMIN_DISCORD_IDS ?? "")
    .split(",").map(value => value.trim()).filter(Boolean).includes(discordId);
}

async function verified(db: Db, discordId: string): Promise<boolean> {
  const result = await db.execute({
    sql: "SELECT discord_id FROM verified_accounts WHERE discord_id = ? LIMIT 1",
    args: [discordId]
  });
  return result.rows.length > 0;
}

async function ensureUser(db: Db, discordId: string): Promise<string> {
  const userId = `discord:${discordId}`;
  const timestamp = now();
  await db.execute({
    sql: "INSERT OR IGNORE INTO users (id, username, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    args: [userId, `discord_${discordId}`, `Discord ${discordId}`, timestamp, timestamp]
  });
  await db.execute({
    sql: "INSERT OR IGNORE INTO auth_identities (id, user_id, provider, provider_subject, created_at) VALUES (?, ?, 'discord', ?, ?)",
    args: [id(), userId, discordId, timestamp]
  });
  return userId;
}

async function ensurePlatformAdmin(db: Db, discordId: string): Promise<void> {
  const userId = await ensureUser(db, discordId);
  await db.execute({
    sql: "INSERT OR IGNORE INTO platform_roles (id, role_key, name, description) VALUES ('platform-admin', 'platform_admin', 'Platform administrator', 'Full GSRP government platform access')"
  });
  await db.execute({
    sql: "INSERT OR IGNORE INTO user_platform_roles (user_id, role_id, granted_by) VALUES (?, 'platform-admin', ?)",
    args: [userId, userId]
  });
}

async function hasPlatformRole(db: Db, discordId: string): Promise<boolean> {
  const result = await db.execute({
    sql: "SELECT upr.user_id FROM user_platform_roles upr JOIN platform_roles pr ON pr.id = upr.role_id JOIN users u ON u.id = upr.user_id WHERE pr.role_key = 'platform_admin' AND u.id = ? LIMIT 1",
    args: [`discord:${discordId}`]
  });
  return result.rows.length > 0;
}

async function hasAgencyPermission(db: Db, discordId: string, agencyId: string, permission: string): Promise<boolean> {
  const result = await db.execute({
    sql: `SELECT ar.permissions_json
      FROM agency_memberships am
      JOIN agency_roles ar ON ar.id = am.agency_role_id
      JOIN agencies a ON a.id = am.agency_id
      WHERE am.agency_id = ? AND am.user_id = ? AND am.membership_status = 'active' AND a.agency_status = 'active'
      LIMIT 1`,
    args: [agencyId, `discord:${discordId}`]
  });
  if (!result.rows.length) return false;
  try {
    const permissions = JSON.parse(String(result.rows[0].permissions_json ?? "[]")) as unknown;
    if (!Array.isArray(permissions)) return false;
    return permissions.includes("*") || permissions.includes(permission) ||
      permissions.includes(permission.split(".")[0] + ".*");
  } catch { return false; }
}

async function hasPlatformAdminAccess(db: Db, env: GovernmentEnv, discordId: string): Promise<boolean> {
  if (isPlatformAdmin(env, discordId)) {
    await ensurePlatformAdmin(db, discordId);
    return true;
  }
  return hasPlatformRole(db, discordId);
}

async function ensureAgencyAccess(
  db: Db, env: GovernmentEnv, discordId: string, agencyId: string, permission: string
): Promise<boolean> {
  if (await hasPlatformAdminAccess(db, env, discordId)) return true;
  return hasAgencyPermission(db, discordId, agencyId, permission);
}

async function audit(
  db: Db, discordId: string, action: string, entityType: string, entityId: string, details: Record<string, unknown> = {}
): Promise<void> {
  const actorId = await ensureUser(db, discordId);
  await db.execute({
    sql: "INSERT INTO audit_logs (id, actor_user_id, action, entity_type, entity_id, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    args: [id(), actorId, action, entityType, entityId, JSON.stringify(details), now()]
  });
}

function parseJsonArray(value: unknown, maxItems: number): unknown[] | null {
  if (!Array.isArray(value) || value.length > maxItems) return null;
  return value;
}

async function listAgencies(db: Db, env: GovernmentEnv, discordId: string | null): Promise<Response> {
  if (discordId && await hasPlatformAdminAccess(db, env, discordId)) {
    const result = await db.execute("SELECT id, code, name, agency_type, visibility, agency_status, created_at FROM agencies ORDER BY name");
    return response({ ok: true, agencies: result.rows });
  }
  if (!discordId) {
    const result = await db.execute({
      sql: "SELECT a.id, a.code, a.name, a.agency_type FROM agencies a WHERE a.agency_status = 'active' AND (a.visibility = 'public' OR EXISTS (SELECT 1 FROM agency_application_forms f WHERE f.agency_id = a.id AND f.is_open = 1)) ORDER BY a.name"
    });
    return response({ ok: true, agencies: result.rows });
  }
  const result = await db.execute({
    sql: `SELECT DISTINCT a.id, a.code, a.name, a.agency_type, a.visibility, a.agency_status, ar.name AS role_name
      FROM agencies a
      LEFT JOIN agency_memberships am ON am.agency_id = a.id AND am.user_id = ? AND am.membership_status = 'active'
      LEFT JOIN agency_roles ar ON ar.id = am.agency_role_id
      WHERE a.agency_status = 'active'
        AND (a.visibility = 'public'
          OR EXISTS (SELECT 1 FROM agency_application_forms f WHERE f.agency_id = a.id AND f.is_open = 1)
          OR am.id IS NOT NULL)
      ORDER BY a.name`,
    args: [`discord:${discordId}`]
  });
  return response({ ok: true, agencies: result.rows });
}

async function createAgency(db: Db, env: GovernmentEnv, discordId: string, body: Record<string, unknown>): Promise<Response> {
  if (!(await hasPlatformAdminAccess(db, env, discordId))) return response({ ok: false, error: "Platform administrator permission required." }, 403);
  const name = String(body.name ?? "").trim();
  const code = String(body.code ?? "").trim().toLowerCase();
  const agencyType = String(body.agencyType ?? "government").trim();
  const visibility = String(body.visibility ?? "private");
  if (name.length < 2 || name.length > 80 || !/^[a-z0-9][a-z0-9_-]{1,23}$/.test(code)) {
    return response({ ok: false, error: "Agency name or code is invalid. Codes must be 2–24 lowercase letters, numbers, hyphens or underscores." }, 400);
  }
  if (!["public", "private", "invite_only"].includes(visibility)) return response({ ok: false, error: "Invalid agency visibility." }, 400);
  const agencyId = id();
  const userId = await ensureUser(db, discordId);
  try {
    await db.execute({
      sql: "INSERT INTO agencies (id, code, name, agency_type, visibility, agency_status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)",
      args: [agencyId, code, name, agencyType.slice(0, 40), visibility, now(), now()]
    });
    const roles = [
      { key: "agency_admin", name: "Agency Administrator", level: 100, permissions: ["*"] },
      { key: "supervisor", name: "Supervisor", level: 60, permissions: ["agency.members.read", "documents.read", "documents.create", "documents.edit", "documents.submit", "documents.approve", "applications.review", "applications.manage", "personnel.read", "personnel.write", "personnel.appeals.review"] },
      { key: "member", name: "Member", level: 10, permissions: ["documents.read", "personnel.read_self"] }
    ];
    let adminRoleId = "";
    for (const role of roles) {
      const roleId = id();
      await db.execute({
        sql: "INSERT INTO agency_roles (id, agency_id, role_key, name, permission_level, permissions_json) VALUES (?, ?, ?, ?, ?, ?)",
        args: [roleId, agencyId, role.key, role.name, role.level, JSON.stringify(role.permissions)]
      });
      if (role.key === "agency_admin") adminRoleId = roleId;
    }
    await db.execute({
      sql: "INSERT INTO agency_memberships (id, agency_id, user_id, agency_role_id, membership_status, joined_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)",
      args: [id(), agencyId, userId, adminRoleId, now(), now(), now()]
    });
    await audit(db, discordId, "agency.created", "agency", agencyId, { code, name });
    return response({ ok: true, agency: { id: agencyId, code, name, agencyType, visibility } }, 201);
  } catch (error) {
    return response({ ok: false, error: error instanceof Error && error.message.includes("UNIQUE") ? "That agency code is already in use." : "Could not create agency." }, 500);
  }
}

async function agencyRoles(request: Request, db: Db, env: GovernmentEnv, discordId: string, agencyId: string): Promise<Response> {
  if (request.method === "GET") {
    const platformAdmin = await hasPlatformAdminAccess(db, env, discordId);
    const viewer = await db.execute({
      sql: `SELECT ar.permissions_json FROM agency_memberships am
        JOIN agency_roles ar ON ar.id = am.agency_role_id
        JOIN agencies a ON a.id = am.agency_id
        WHERE am.agency_id = ? AND am.user_id = ? AND am.membership_status = 'active' AND a.agency_status = 'active'
        LIMIT 1`,
      args: [agencyId, `discord:${discordId}`]
    });
    let viewerPermissions: string[] = [];
    try {
      const parsed = JSON.parse(String(viewer.rows[0]?.permissions_json ?? "[]")) as unknown;
      if (Array.isArray(parsed)) viewerPermissions = parsed.map(String);
    } catch {}
    const can = (permission: string) => platformAdmin || viewerPermissions.includes("*") ||
      viewerPermissions.includes(permission) || viewerPermissions.includes(permission.split(".")[0] + ".*");
    if (!can("agency.members.read")) return response({ ok: false, error: "You do not have permission to view agency roles." }, 403);
    const result = await db.execute({
      sql: "SELECT id, role_key, name, permission_level, permissions_json FROM agency_roles WHERE agency_id = ? ORDER BY permission_level DESC, name",
      args: [agencyId]
    });
    return response({
      ok: true,
      canManageRoles: can("agency.roles.manage"),
      canManageMembers: can("agency.members.manage"),
      canWritePersonnel: can("personnel.write"),
      roles: result.rows.map(row => {
        let permissions: unknown[] = [];
        try { permissions = JSON.parse(String(row.permissions_json ?? "[]")) as unknown[]; } catch {}
        return { id: row.id, key: row.role_key, name: row.name, level: row.permission_level, permissions };
      })
    });
  }
  if (request.method !== "POST") return response({ ok: false, error: "Method not allowed." }, 405);
  if (!(await ensureAgencyAccess(db, env, discordId, agencyId, "agency.roles.manage"))) {
    return response({ ok: false, error: "You do not have permission to manage agency roles." }, 403);
  }
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid role data." }, 400);
  const name = String(body.name ?? "").trim();
  const key = String(body.key ?? "").trim().toLowerCase();
  const permissions = parseJsonArray(body.permissions, 40);
  if (name.length < 2 || name.length > 60 || !/^[a-z0-9][a-z0-9_-]{1,39}$/.test(key) || !permissions) {
    return response({ ok: false, error: "Role name, key or permissions are invalid." }, 400);
  }
  const allowedPermissions = new Set([
    "agency.members.read", "agency.members.manage", "agency.roles.manage",
    "documents.read", "documents.create", "documents.edit", "documents.submit", "documents.approve", "documents.publish",
    "applications.manage", "applications.review", "personnel.read", "personnel.read_self", "personnel.write", "personnel.appeals.review"
  ]);
  if (permissions.some(value => value !== "*" && !allowedPermissions.has(String(value)))) {
    return response({ ok: false, error: "One or more role permissions are not supported." }, 400);
  }
  if (permissions.includes("*") && !(await hasPlatformAdminAccess(db, env, discordId))) {
    return response({ ok: false, error: "Only a platform administrator can grant unrestricted agency permissions." }, 403);
  }
  const roleId = id();
  try {
    await db.execute({
      sql: "INSERT INTO agency_roles (id, agency_id, role_key, name, permission_level, permissions_json) VALUES (?, ?, ?, ?, ?, ?)",
      args: [roleId, agencyId, key, name, Math.max(0, Math.min(99, Number(body.level) || 0)), JSON.stringify(permissions.map(String))]
    });
    await audit(db, discordId, "agency.role.created", "agency", agencyId, { roleId, key, permissions });
    return response({ ok: true, role: { id: roleId, key, name, permissions } }, 201);
  } catch {
    return response({ ok: false, error: "Could not create role. The role key may already be in use." }, 409);
  }
}

async function agencyMembers(request: Request, db: Db, env: GovernmentEnv, discordId: string, agencyId: string): Promise<Response> {
  if (request.method === "GET") {
    const allowed = await ensureAgencyAccess(db, env, discordId, agencyId, "agency.members.read");
    if (!allowed) return response({ ok: false, error: "You do not have permission to view this agency's members." }, 403);
    const result = await db.execute({
      sql: `SELECT am.id, am.user_id, substr(am.user_id, 9) AS discord_id, am.callsign, am.badge_number, am.membership_status, am.joined_at, am.created_at,
        ar.id AS role_id, ar.role_key, ar.name AS role_name, ar.permission_level AS role_level
        FROM agency_memberships am LEFT JOIN agency_roles ar ON ar.id = am.agency_role_id
        WHERE am.agency_id = ? ORDER BY am.created_at`,
      args: [agencyId]
    });
    return response({ ok: true, members: result.rows });
  }
  if (request.method !== "POST") return response({ ok: false, error: "Method not allowed." }, 405);
  const allowed = await ensureAgencyAccess(db, env, discordId, agencyId, "agency.members.manage");
  if (!allowed) return response({ ok: false, error: "You do not have permission to manage agency memberships." }, 403);
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid member data." }, 400);
  const target = String(body.discordId ?? "").trim();
  const roleId = String(body.roleId ?? "").trim();
  if (!/^\d{17,20}$/.test(target) || !roleId) return response({ ok: false, error: "A valid Discord ID and agency role are required." }, 400);
  if (!(await verified(db, target))) return response({ ok: false, error: "The selected member must link and verify their Roblox account first." }, 400);
  const role = await db.execute({ sql: "SELECT id FROM agency_roles WHERE id = ? AND agency_id = ?", args: [roleId, agencyId] });
  if (!role.rows.length) return response({ ok: false, error: "That role does not belong to this agency." }, 400);
  const userId = await ensureUser(db, target);
  const callsign = String(body.callsign ?? "").trim().slice(0, 40);
  const badgeNumber = String(body.badgeNumber ?? "").trim().slice(0, 40);
  await db.execute({
    sql: `INSERT INTO agency_memberships (id, agency_id, user_id, agency_role_id, membership_status, joined_at, created_at, updated_at, callsign, badge_number)
      VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
      ON CONFLICT(agency_id, user_id) DO UPDATE SET agency_role_id = excluded.agency_role_id,
      callsign = CASE WHEN excluded.callsign <> '' THEN excluded.callsign ELSE agency_memberships.callsign END,
      badge_number = CASE WHEN excluded.badge_number <> '' THEN excluded.badge_number ELSE agency_memberships.badge_number END,
      membership_status = 'active', updated_at = excluded.updated_at`,
    args: [id(), agencyId, userId, roleId, now(), now(), now(), callsign, badgeNumber]
  });
  await audit(db, discordId, "agency.member.added_or_updated", "agency", agencyId, { targetDiscordId: target, roleId });
  return response({ ok: true, discordId: target, roleId }, 201);
}

async function updateAgencyMember(
  request: Request, db: Db, env: GovernmentEnv, discordId: string, agencyId: string, target: string
): Promise<Response> {
  if (!(await ensureAgencyAccess(db, env, discordId, agencyId, "agency.members.manage"))) {
    return response({ ok: false, error: "You do not have permission to manage agency memberships." }, 403);
  }
  if (!/^\d{17,20}$/.test(target)) return response({ ok: false, error: "Invalid Discord user ID." }, 400);
  const existing = await db.execute({
    sql: "SELECT id, user_id FROM agency_memberships WHERE agency_id = ? AND user_id = ?",
    args: [agencyId, "discord:" + target]
  });
  if (!existing.rows.length) return response({ ok: false, error: "Agency membership not found." }, 404);

  if (request.method === "DELETE") {
    await db.execute({
      sql: "UPDATE agency_memberships SET membership_status = 'removed', updated_at = ? WHERE id = ?",
      args: [now(), existing.rows[0].id]
    });
    await audit(db, discordId, "agency.member.removed", "agency", agencyId, { targetDiscordId: target });
    return response({ ok: true, discordId: target, membershipStatus: "removed" });
  }
  if (request.method !== "PATCH") return response({ ok: false, error: "Method not allowed." }, 405);
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid membership update." }, 400);
  const roleId = body.roleId === undefined ? null : String(body.roleId);
  if (roleId) {
    const role = await db.execute({
      sql: "SELECT id FROM agency_roles WHERE id = ? AND agency_id = ?",
      args: [roleId, agencyId]
    });
    if (!role.rows.length) return response({ ok: false, error: "That role does not belong to this agency." }, 400);
  }
  const status = body.membershipStatus === undefined ? "active" : String(body.membershipStatus);
  if (!["active", "suspended", "removed", "pending"].includes(status)) return response({ ok: false, error: "Invalid membership status." }, 400);
  await db.execute({
    sql: `UPDATE agency_memberships SET
      agency_role_id = COALESCE(?, agency_role_id),
      callsign = CASE WHEN ? IS NULL THEN callsign ELSE ? END,
      badge_number = CASE WHEN ? IS NULL THEN badge_number ELSE ? END,
      membership_status = ?, updated_at = ?
      WHERE id = ?`,
    args: [
      roleId,
      body.callsign === undefined ? null : String(body.callsign).slice(0, 40),
      String(body.callsign ?? "").slice(0, 40),
      body.badgeNumber === undefined ? null : String(body.badgeNumber).slice(0, 40),
      String(body.badgeNumber ?? "").slice(0, 40),
      status, now(), existing.rows[0].id
    ]
  });
  await audit(db, discordId, "agency.member.updated", "agency", agencyId, { targetDiscordId: target, roleId, status });
  return response({ ok: true, discordId: target, roleId, membershipStatus: status });
}

async function applicationForm(request: Request, db: Db, env: GovernmentEnv, discordId: string | null, agencyId: string): Promise<Response> {
  if (request.method === "GET") {
    const canManage = Boolean(discordId && await ensureAgencyAccess(db, env, discordId, agencyId, "applications.manage"));
    const result = await db.execute({
      sql: "SELECT id, agency_id, title, description, questions_json, is_open, updated_at FROM agency_application_forms WHERE agency_id = ?",
      args: [agencyId]
    });
    if (!result.rows.length) return response({ ok: true, form: null, canManage });
    const form = result.rows[0];
    if (Number(form.is_open) !== 1 && !canManage) return response({ ok: true, form: null, canManage: false });
    let questions: unknown[] = [];
    try { questions = JSON.parse(String(form.questions_json)) as unknown[]; } catch {}
    return response({ ok: true, form: { ...form, questions }, canManage });
  }
  if (request.method !== "PUT" || !discordId) return response({ ok: false, error: "Sign in and use PUT to configure this form." }, 401);
  const allowed = await ensureAgencyAccess(db, env, discordId, agencyId, "applications.manage");
  if (!allowed) return response({ ok: false, error: "You do not have permission to configure applications." }, 403);
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid application form." }, 400);
  const title = String(body.title ?? "Agency application").trim().slice(0, 100);
  const description = String(body.description ?? "").trim().slice(0, 1000);
  const raw = parseJsonArray(body.questions, 30);
  if (!raw) return response({ ok: false, error: "A form must contain at most 30 questions." }, 400);
  const questions = raw.map((entry, index) => {
    const item = asObject(entry);
    return {
      id: String(item.id ?? `question_${index + 1}`).slice(0, 50).replace(/[^a-zA-Z0-9_-]/g, "_"),
      label: String(item.label ?? "").trim().slice(0, 200),
      type: ["short_text", "long_text", "yes_no", "choice"].includes(String(item.type)) ? String(item.type) : "short_text",
      required: item.required === true,
      options: Array.isArray(item.options) ? item.options.slice(0, 20).map(value => String(value).slice(0, 100)) : []
    };
  });
  if (questions.some(q => !q.label)) return response({ ok: false, error: "Every application question needs a label." }, 400);
  await db.execute({
    sql: `INSERT INTO agency_application_forms (id, agency_id, title, description, questions_json, is_open, updated_by_discord_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agency_id) DO UPDATE SET title = excluded.title, description = excluded.description,
      questions_json = excluded.questions_json, is_open = excluded.is_open,
      updated_by_discord_id = excluded.updated_by_discord_id, updated_at = excluded.updated_at`,
    args: [id(), agencyId, title, description, JSON.stringify(questions), body.isOpen === true ? 1 : 0, discordId, now()]
  });
  await audit(db, discordId, "application_form.updated", "agency", agencyId, { isOpen: body.isOpen === true, questionCount: questions.length });
  return response({ ok: true, title, description, questions, isOpen: body.isOpen === true });
}

async function submitApplication(request: Request, db: Db, discordId: string, agencyId: string): Promise<Response> {
  if (!(await verified(db, discordId))) return response({ ok: false, error: "Verify your Roblox account before applying." }, 403);
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid application." }, 400);
  const formResult = await db.execute({
    sql: "SELECT questions_json, is_open FROM agency_application_forms WHERE agency_id = ?",
    args: [agencyId]
  });
  if (!formResult.rows.length || Number(formResult.rows[0].is_open) !== 1) return response({ ok: false, error: "Applications are currently closed for this agency." }, 409);
  const questions = JSON.parse(String(formResult.rows[0].questions_json)) as Array<{
    id: string; label: string; required: boolean; type?: string; options?: string[];
  }>;
  const submittedAnswers = asObject(body.answers);
  const answers: Record<string, string> = {};
  for (const question of questions) {
    const raw = submittedAnswers[question.id];
    const value = typeof raw === "string" ? raw.trim() : "";
    if (question.required && !value) {
      return response({ ok: false, error: `Please answer: ${question.label}` }, 400);
    }
    if (value.length > 2000) return response({ ok: false, error: `Your answer to "${question.label}" is too long.` }, 400);
    if (question.type === "choice" && value && !(question.options ?? []).includes(value)) {
      return response({ ok: false, error: `Choose a valid option for "${question.label}".` }, 400);
    }
    if (question.type === "yes_no" && value && !["Yes", "No"].includes(value)) {
      return response({ ok: false, error: `Choose Yes or No for "${question.label}".` }, 400);
    }
    answers[question.id] = value;
  }
  if (JSON.stringify(answers).length > 16000) return response({ ok: false, error: "Application answers are too large." }, 413);
  const existingApplication = await db.execute({
    sql: "SELECT id FROM agency_applications WHERE agency_id = ? AND applicant_discord_id = ? AND application_status IN ('submitted', 'under_review') LIMIT 1",
    args: [agencyId, discordId]
  });
  if (existingApplication.rows.length) return response({ ok: false, error: "You already have an application awaiting review for this agency." }, 409);
  const account = await db.execute({ sql: "SELECT roblox_username FROM verified_accounts WHERE discord_id = ?", args: [discordId] });
  const applicationId = id();
  await db.execute({
    sql: "INSERT INTO agency_applications (id, agency_id, applicant_discord_id, applicant_roblox_username, answers_json, application_status, submitted_at, updated_at) VALUES (?, ?, ?, ?, ?, 'submitted', ?, ?)",
    args: [applicationId, agencyId, discordId, String(account.rows[0]?.roblox_username ?? ""), JSON.stringify(answers), now(), now()]
  });
  return response({ ok: true, applicationId, message: "Application submitted." }, 201);
}

async function withdrawApplication(db: Db, discordId: string, applicationId: string): Promise<Response> {
  const result = await db.execute({
    sql: "SELECT applicant_discord_id, application_status FROM agency_applications WHERE id = ?",
    args: [applicationId]
  });
  if (!result.rows.length) return response({ ok: false, error: "Application not found." }, 404);
  if (String(result.rows[0].applicant_discord_id) !== discordId) return response({ ok: false, error: "You can only withdraw your own application." }, 403);
  if (!["submitted", "under_review"].includes(String(result.rows[0].application_status))) {
    return response({ ok: false, error: "Only applications awaiting review can be withdrawn." }, 409);
  }
  await db.execute({
    sql: "UPDATE agency_applications SET application_status = 'withdrawn', updated_at = ? WHERE id = ?",
    args: [now(), applicationId]
  });
  await audit(db, discordId, "application.withdrawn", "application", applicationId);
  return response({ ok: true, id: applicationId, status: "withdrawn" });
}

async function listMyApplications(db: Db, discordId: string): Promise<Response> {
  const result = await db.execute({
    sql: `SELECT app.id, app.agency_id, a.name AS agency_name, app.application_status,
      app.review_note, app.submitted_at, app.updated_at
      FROM agency_applications app JOIN agencies a ON a.id = app.agency_id
      WHERE app.applicant_discord_id = ? ORDER BY app.submitted_at DESC LIMIT 100`,
    args: [discordId]
  });
  return response({ ok: true, applications: result.rows });
}

async function listApplications(request: Request, db: Db, env: GovernmentEnv, discordId: string): Promise<Response> {
  const agencyId = new URL(request.url).searchParams.get("agencyId") ?? "";
  if (!agencyId) return response({ ok: false, error: "agencyId is required." }, 400);
  const allowed = await ensureAgencyAccess(db, env, discordId, agencyId, "applications.review");
  if (!allowed) return response({ ok: false, error: "You do not have permission to review applications." }, 403);
  const result = await db.execute({
    sql: `SELECT id, agency_id, applicant_discord_id, applicant_roblox_username, application_status,
      reviewer_discord_id, review_note, answers_json, submitted_at, updated_at
      FROM agency_applications WHERE agency_id = ? ORDER BY submitted_at DESC LIMIT 200`,
    args: [agencyId]
  });
  return response({ ok: true, applications: result.rows });
}

async function reviewApplication(request: Request, db: Db, env: GovernmentEnv, discordId: string, applicationId: string): Promise<Response> {
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid application review." }, 400);
  const lookup = await db.execute({
    sql: "SELECT agency_id, applicant_discord_id, application_status FROM agency_applications WHERE id = ?",
    args: [applicationId]
  });
  if (!lookup.rows.length) return response({ ok: false, error: "Application not found." }, 404);
  const agencyId = String(lookup.rows[0].agency_id);
  if (String(lookup.rows[0].applicant_discord_id) === discordId) return response({ ok: false, error: "Applicants cannot review their own applications." }, 403);
  if (!(await ensureAgencyAccess(db, env, discordId, agencyId, "applications.review"))) return response({ ok: false, error: "You do not have permission to review this application." }, 403);
  if (!["submitted", "under_review"].includes(String(lookup.rows[0].application_status))) return response({ ok: false, error: "This application has already received a final decision." }, 409);
  const status = String(body.status ?? "");
  if (!["under_review", "accepted", "rejected"].includes(status)) return response({ ok: false, error: "Invalid application status." }, 400);
  const note = String(body.note ?? "").trim().slice(0, 2000);
  await db.execute({
    sql: "UPDATE agency_applications SET application_status = ?, reviewer_discord_id = ?, review_note = ?, updated_at = ? WHERE id = ?",
    args: [status, discordId, note, now(), applicationId]
  });
  await audit(db, discordId, "application.reviewed", "application", applicationId, { agencyId, status });
  return response({ ok: true, id: applicationId, status });
}

async function listPersonnel(request: Request, db: Db, env: GovernmentEnv, discordId: string, agencyId: string): Promise<Response> {
  const target = new URL(request.url).searchParams.get("targetDiscordId");
  const own = target === discordId;
  const allowed = await ensureAgencyAccess(db, env, discordId, agencyId, own ? "personnel.read_self" : "personnel.read");
  if (!allowed) return response({ ok: false, error: "You do not have permission to view these personnel records." }, 403);
  const result = await db.execute({
    sql: `SELECT id, agency_id, target_discord_id, action_type, previous_rank, new_rank, reason,
      evidence_json, created_by_discord_id, created_at, appeal_status, appeal_note, appealed_at,
      appeal_reviewed_by, appeal_review_note, appeal_reviewed_at
      FROM agency_personnel_actions WHERE agency_id = ? ${target ? "AND target_discord_id = ?" : ""}
      ORDER BY created_at DESC LIMIT 200`,
    args: target ? [agencyId, target] : [agencyId]
  });
  return response({ ok: true, records: result.rows });
}

async function appealPersonnelAction(request: Request, db: Db, discordId: string, recordId: string): Promise<Response> {
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Appeal details are required." }, 400);
  const note = String(body.note ?? "").trim();
  if (!note || note.length > 2000) return response({ ok: false, error: "Appeal must be between 1 and 2000 characters." }, 400);
  const lookup = await db.execute({
    sql: "SELECT target_discord_id, appeal_status FROM agency_personnel_actions WHERE id = ?",
    args: [recordId]
  });
  if (!lookup.rows.length) return response({ ok: false, error: "Personnel record not found." }, 404);
  if (String(lookup.rows[0].target_discord_id) !== discordId) return response({ ok: false, error: "Only the official named in this record may appeal it." }, 403);
  if (String(lookup.rows[0].appeal_status) !== "not_appealed") return response({ ok: false, error: "This record already has an appeal decision or pending appeal." }, 409);
  await db.execute({
    sql: "UPDATE agency_personnel_actions SET appeal_status = 'pending', appeal_note = ?, appealed_at = ? WHERE id = ?",
    args: [note, now(), recordId]
  });
  await audit(db, discordId, "personnel.appeal.submitted", "personnel_action", recordId);
  return response({ ok: true, id: recordId, appealStatus: "pending" }, 201);
}

async function reviewPersonnelAppeal(request: Request, db: Db, env: GovernmentEnv, discordId: string, recordId: string): Promise<Response> {
  const lookup = await db.execute({
    sql: "SELECT agency_id, appeal_status, target_discord_id, created_by_discord_id, action_type FROM agency_personnel_actions WHERE id = ?",
    args: [recordId]
  });
  if (!lookup.rows.length) return response({ ok: false, error: "Personnel record not found." }, 404);
  const agencyId = String(lookup.rows[0].agency_id);
  if (String(lookup.rows[0].target_discord_id) === discordId || String(lookup.rows[0].created_by_discord_id) === discordId) {
    return response({ ok: false, error: "The subject and original record creator cannot review this appeal." }, 403);
  }
  if (!(await ensureAgencyAccess(db, env, discordId, agencyId, "personnel.appeals.review"))) {
    return response({ ok: false, error: "You do not have permission to review personnel appeals." }, 403);
  }
  if (String(lookup.rows[0].appeal_status) !== "pending") return response({ ok: false, error: "There is no pending appeal for this record." }, 409);
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid appeal decision." }, 400);
  const decision = String(body.decision ?? "");
  if (!["upheld", "overturned"].includes(decision)) return response({ ok: false, error: "Appeal decision must be upheld or overturned." }, 400);
  const timestamp = now();
  const note = String(body.note ?? "").trim().slice(0, 2000);
  await db.execute({
    sql: "UPDATE agency_personnel_actions SET appeal_status = ?, appeal_reviewed_by = ?, appeal_review_note = ?, appeal_reviewed_at = ? WHERE id = ?",
    args: [decision, discordId, note, timestamp, recordId]
  });
  if (decision === "overturned" && String(lookup.rows[0].action_type) === "termination") {
    await db.execute({
      sql: "UPDATE agency_memberships SET membership_status = 'active', updated_at = ? WHERE agency_id = ? AND user_id = ?",
      args: [timestamp, agencyId, "discord:" + String(lookup.rows[0].target_discord_id)]
    });
  }
  await audit(db, discordId, "personnel.appeal.reviewed", "personnel_action", recordId, { decision });
  return response({ ok: true, id: recordId, appealStatus: decision });
}

async function createPersonnelAction(request: Request, db: Db, env: GovernmentEnv, discordId: string, agencyId: string): Promise<Response> {
  if (!(await ensureAgencyAccess(db, env, discordId, agencyId, "personnel.write"))) return response({ ok: false, error: "You do not have permission to create personnel records." }, 403);
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid personnel record." }, 400);
  const target = String(body.targetDiscordId ?? "");
  const actionType = String(body.actionType ?? "");
  const reason = String(body.reason ?? "").trim();
  if (!/^\d{17,20}$/.test(target) || !["promotion", "demotion", "infraction", "commendation", "termination", "note"].includes(actionType) || !reason || reason.length > 2000) {
    return response({ ok: false, error: "A valid target, action type and reason are required." }, 400);
  }
  if (!(await verified(db, target))) return response({ ok: false, error: "The target must have a verified Roblox account." }, 400);
  const member = await db.execute({
    sql: `SELECT am.id, am.agency_role_id, ar.name AS role_name
      FROM agency_memberships am LEFT JOIN agency_roles ar ON ar.id = am.agency_role_id
      WHERE am.agency_id = ? AND am.user_id = ? AND am.membership_status = 'active'`,
    args: [agencyId, "discord:" + target]
  });
  if (!member.rows.length && actionType !== "termination") return response({ ok: false, error: "The target must be an active member of this agency." }, 400);

  const newRankRoleId = String(body.newRankRoleId ?? "").trim();
  if (newRankRoleId && !["promotion", "demotion"].includes(actionType)) {
    return response({ ok: false, error: "A roster role can only be assigned as part of a promotion or demotion." }, 400);
  }
  let previousRank = String(body.previousRank ?? "").slice(0, 80);
  let newRank = String(body.newRank ?? "").slice(0, 80);
  if (newRankRoleId) {
    if (!member.rows.length) return response({ ok: false, error: "The target must be an active agency member before changing their rank." }, 400);
    const role = await db.execute({
      sql: "SELECT id, name FROM agency_roles WHERE id = ? AND agency_id = ?",
      args: [newRankRoleId, agencyId]
    });
    if (!role.rows.length) return response({ ok: false, error: "The selected rank does not belong to this agency." }, 400);
    previousRank = String(member.rows[0].role_name ?? previousRank).slice(0, 80);
    newRank = String(role.rows[0].name).slice(0, 80);
  }

  const evidence = parseJsonArray(body.evidence, 10) ?? [];
  const recordId = id();
  await db.execute({
    sql: `INSERT INTO agency_personnel_actions
      (id, agency_id, target_discord_id, action_type, previous_rank, new_rank, reason, evidence_json, created_by_discord_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [recordId, agencyId, target, actionType, previousRank, newRank, reason, JSON.stringify(evidence), discordId, now()]
  });
  if (newRankRoleId) {
    await db.execute({
      sql: "UPDATE agency_memberships SET agency_role_id = ?, updated_at = ? WHERE id = ?",
      args: [newRankRoleId, now(), member.rows[0].id]
    });
  }
  if (actionType === "termination") {
    await db.execute({
      sql: "UPDATE agency_memberships SET membership_status = 'removed', updated_at = ? WHERE agency_id = ? AND user_id = ?",
      args: [now(), agencyId, "discord:" + target]
    });
  }
  await audit(db, discordId, "personnel.action.created", "personnel_action", recordId, { agencyId, target, actionType, previousRank, newRank });
  return response({ ok: true, id: recordId, previousRank, newRank }, 201);
}

async function createDocument(request: Request, db: Db, env: GovernmentEnv, discordId: string, body: Record<string, unknown>): Promise<Response> {
  const agencyId = body.agencyId ? String(body.agencyId) : "";
  if (agencyId) {
    if (!(await ensureAgencyAccess(db, env, discordId, agencyId, "documents.create"))) return response({ ok: false, error: "You do not have permission to create documents for this agency." }, 403);
  } else if (!(await hasPlatformAdminAccess(db, env, discordId))) {
    return response({ ok: false, error: "Only a platform administrator can create a government-wide document." }, 403);
  }
  const title = String(body.title ?? "").trim();
  const type = String(body.documentType ?? "official_document");
  const allowedTypes = ["bill", "law", "executive_order", "policy", "official_document"];
  if (title.length < 3 || title.length > 180 || !allowedTypes.includes(type)) return response({ ok: false, error: "Document title or type is invalid." }, 400);
  const content = body.content ?? {};
  const contentJson = typeof content === "string" ? JSON.stringify({ text: content }) : JSON.stringify(content);
  if (contentJson.length > 200000) return response({ ok: false, error: "Document content is too large." }, 413);
  const documentId = id(), timestamp = now();
  await db.execute({
    sql: `INSERT INTO government_documents
      (id, agency_id, document_type, document_number, title, summary, content_json, document_status, is_public, created_by_discord_id, updated_by_discord_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', 0, ?, ?, ?, ?)`,
    args: [documentId, agencyId || null, type, String(body.documentNumber ?? "").trim() || null, title, String(body.summary ?? "").trim().slice(0, 2000), contentJson, discordId, discordId, timestamp, timestamp]
  });
  await db.execute({
    sql: "INSERT INTO government_document_versions (id, document_id, version_number, title, summary, content_json, changed_by_discord_id, change_note, created_at) VALUES (?, ?, 1, ?, ?, ?, ?, 'Initial version', ?)",
    args: [id(), documentId, title, String(body.summary ?? "").trim().slice(0, 2000), contentJson, discordId, timestamp]
  });
  await audit(db, discordId, "document.created", "government_document", documentId, { agencyId: agencyId || null, type });
  return response({ ok: true, document: { id: documentId, agencyId: agencyId || null, documentType: type, title, status: "draft", updatedAt: timestamp } }, 201);
}

async function documentPermission(db: Db, env: GovernmentEnv, discordId: string, documentId: string, permission: string) {
  const result = await db.execute({ sql: "SELECT id, agency_id, document_status, is_public FROM government_documents WHERE id = ?", args: [documentId] });
  if (!result.rows.length) return { document: null, allowed: false };
  const doc = result.rows[0];
  const agencyId = doc.agency_id ? String(doc.agency_id) : "";
  const allowed = agencyId
    ? await ensureAgencyAccess(db, env, discordId, agencyId, permission)
    : await hasPlatformAdminAccess(db, env, discordId);
  return { document: doc, allowed };
}

async function readDocument(request: Request, db: Db, env: GovernmentEnv, discordId: string | null, documentId: string): Promise<Response> {
  const result = await db.execute({
    sql: "SELECT id, agency_id, document_type, document_number, title, summary, content_json, document_status, is_public, created_by_discord_id, updated_by_discord_id, created_at, updated_at, published_at FROM government_documents WHERE id = ?",
    args: [documentId]
  });
  if (!result.rows.length) return response({ ok: false, error: "Document not found." }, 404);
  const doc = result.rows[0];
  const publicPublished = String(doc.document_status) === "published" && Number(doc.is_public) === 1;
  if (!publicPublished) {
    if (!discordId) return response({ ok: false, error: "Sign in to view this document." }, 401);
    const permission = await documentPermission(db, env, discordId, documentId, "documents.read");
    if (!permission.allowed && !(await hasPlatformAdminAccess(db, env, discordId))) return response({ ok: false, error: "You do not have permission to view this document." }, 403);
  }
  let content: unknown = {};
  try { content = JSON.parse(String(doc.content_json)); } catch {}
  return response({ ok: true, document: { ...doc, content } });
}

async function documentAccess(db: Db, env: GovernmentEnv, discordId: string | null, documentId: string): Promise<Response> {
  const result = await db.execute({
    sql: "SELECT id, agency_id, document_status, is_public FROM government_documents WHERE id = ?",
    args: [documentId]
  });
  if (!result.rows.length) return response({ ok: false, error: "Document not found." }, 404);
  const doc = result.rows[0];
  const status = String(doc.document_status);
  const publicPublished = status === "published" && Number(doc.is_public) === 1;
  let admin = false;
  let canRead = publicPublished;
  let canEdit = false;
  let canSubmit = false;
  let canApprove = false;
  let canPublish = false;
  if (discordId) {
    admin = await hasPlatformAdminAccess(db, env, discordId);
    const agencyId = doc.agency_id ? String(doc.agency_id) : "";
    if (admin) {
      canRead = true;
      canEdit = ["draft", "rejected"].includes(status);
      canSubmit = ["draft", "rejected"].includes(status);
      canApprove = status === "under_review";
      canPublish = status === "approved";
    } else if (agencyId) {
      canRead = canRead || await hasAgencyPermission(db, discordId, agencyId, "documents.read");
      canEdit = ["draft", "rejected"].includes(status) &&
        await hasAgencyPermission(db, discordId, agencyId, "documents.edit");
      canSubmit = ["draft", "rejected"].includes(status) &&
        await hasAgencyPermission(db, discordId, agencyId, "documents.submit");
      canApprove = status === "under_review" &&
        await hasAgencyPermission(db, discordId, agencyId, "documents.approve");
      canPublish = status === "approved" &&
        await hasAgencyPermission(db, discordId, agencyId, "documents.publish");
    }
  }
  return response({ ok: true, canRead, canEdit, canSubmit, canApprove, canPublish, public: publicPublished });
}

async function updateDocument(request: Request, db: Db, env: GovernmentEnv, discordId: string, documentId: string): Promise<Response> {
  const permission = await documentPermission(db, env, discordId, documentId, "documents.edit");
  if (!permission.document) return response({ ok: false, error: "Document not found." }, 404);
  if (!permission.allowed) return response({ ok: false, error: "You do not have permission to edit this document." }, 403);
  if (!["draft", "rejected"].includes(String(permission.document.document_status))) return response({ ok: false, error: "Documents are locked while under review, approved, published or archived." }, 409);
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid document update." }, 400);
  const current = await db.execute({ sql: "SELECT title, summary, content_json FROM government_documents WHERE id = ?", args: [documentId] });
  const previous = current.rows[0];
  const title = body.title === undefined ? String(previous.title) : String(body.title).trim();
  const summary = body.summary === undefined ? String(previous.summary) : String(body.summary).trim().slice(0, 2000);
  const contentJson = body.content === undefined ? String(previous.content_json) :
    (typeof body.content === "string" ? JSON.stringify({ text: body.content }) : JSON.stringify(body.content));
  if (title.length < 3 || title.length > 180 || contentJson.length > 200000) return response({ ok: false, error: "Document title or content is invalid or too large." }, 400);
  if (title === String(previous.title) && summary === String(previous.summary) && contentJson === String(previous.content_json)) {
    return response({ ok: true, id: documentId, unchanged: true });
  }
  const versionResult = await db.execute({ sql: "SELECT COALESCE(MAX(version_number), 0) AS latest FROM government_document_versions WHERE document_id = ?", args: [documentId] });
  const versionNumber = Number(versionResult.rows[0]?.latest ?? 0) + 1;
  const timestamp = now();
  await db.execute({
    sql: "INSERT INTO government_document_versions (id, document_id, version_number, title, summary, content_json, changed_by_discord_id, change_note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    args: [id(), documentId, versionNumber, title, summary, contentJson, discordId, String(body.changeNote ?? "Saved changes").slice(0, 300), timestamp]
  });
  await db.execute({
    sql: "UPDATE government_documents SET title = ?, summary = ?, content_json = ?, document_status = CASE WHEN document_status = 'rejected' THEN 'draft' ELSE document_status END, updated_by_discord_id = ?, updated_at = ? WHERE id = ?",
    args: [title, summary, contentJson, discordId, timestamp, documentId]
  });
  await audit(db, discordId, "document.updated", "government_document", documentId, { version: versionNumber });
  return response({ ok: true, id: documentId, version: versionNumber, updatedAt: timestamp });
}

async function documentWorkflow(request: Request, db: Db, env: GovernmentEnv, discordId: string, documentId: string, action: string): Promise<Response> {
  const permissionName = action === "submit" ? "documents.submit" : action === "approve" ? "documents.approve" : "documents.publish";
  const permission = await documentPermission(db, env, discordId, documentId, permissionName);
  if (!permission.document) return response({ ok: false, error: "Document not found." }, 404);
  if (!permission.allowed) return response({ ok: false, error: "You do not have permission to perform this document action." }, 403);
  const body = await readJson(request) ?? {};
  const timestamp = now();
  if (action === "submit") {
    if (!["draft", "rejected"].includes(String(permission.document.document_status))) return response({ ok: false, error: "Only draft or rejected documents can be submitted for review." }, 409);
    await db.execute({ sql: "UPDATE government_documents SET document_status = 'under_review', updated_by_discord_id = ?, updated_at = ? WHERE id = ?", args: [discordId, timestamp, documentId] });
  } else if (action === "approve") {
    if (String(permission.document.document_status) !== "under_review") return response({ ok: false, error: "Only documents under review can be approved." }, 409);
    const author = await db.execute({ sql: "SELECT created_by_discord_id FROM government_documents WHERE id = ?", args: [documentId] });
    if (String(author.rows[0]?.created_by_discord_id) === discordId) return response({ ok: false, error: "The document creator cannot approve their own document." }, 409);
    const decision = String(body.decision ?? "approved");
    if (!["approved", "rejected"].includes(decision)) return response({ ok: false, error: "Decision must be approved or rejected." }, 400);
    await db.execute({
      sql: `INSERT INTO government_document_approvals (id, document_id, approver_discord_id, decision, note, decided_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(document_id, approver_discord_id) DO UPDATE SET decision = excluded.decision, note = excluded.note, decided_at = excluded.decided_at`,
      args: [id(), documentId, discordId, decision, String(body.note ?? "").slice(0, 2000), timestamp]
    });
    await db.execute({ sql: "UPDATE government_documents SET document_status = ?, updated_by_discord_id = ?, updated_at = ? WHERE id = ?", args: [decision === "approved" ? "approved" : "rejected", discordId, timestamp, documentId] });
  } else if (action === "publish") {
    const current = String(permission.document.document_status);
    const approvals = await db.execute({ sql: "SELECT COUNT(*) AS count FROM government_document_approvals a JOIN government_documents d ON d.id = a.document_id WHERE a.document_id = ? AND a.decision = 'approved' AND a.approver_discord_id <> d.created_by_discord_id", args: [documentId] });
    if (current !== "approved" || Number(approvals.rows[0]?.count ?? 0) < 1) return response({ ok: false, error: "A document must be approved before it can be published." }, 409);
    await db.execute({ sql: "UPDATE government_documents SET document_status = 'published', is_public = ?, published_at = ?, updated_by_discord_id = ?, updated_at = ? WHERE id = ?", args: [body.isPublic === false ? 0 : 1, timestamp, discordId, timestamp, documentId] });
  }
  await audit(db, discordId, `document.${action}`, "government_document", documentId, { isPublic: body.isPublic !== false });
  return response({ ok: true, id: documentId, action });
}

async function readDocumentVersion(
  db: Db, env: GovernmentEnv, discordId: string | null, documentId: string, versionNumber: number
): Promise<Response> {
  const permission = discordId
    ? await documentPermission(db, env, discordId, documentId, "documents.read")
    : { document: null, allowed: false };
  if (!permission.document) {
    const doc = await db.execute({
      sql: "SELECT document_status, is_public FROM government_documents WHERE id = ?",
      args: [documentId]
    });
    if (!doc.rows.length) return response({ ok: false, error: "Document not found." }, 404);
    if (String(doc.rows[0].document_status) !== "published" || Number(doc.rows[0].is_public) !== 1) {
      return response({ ok: false, error: "Sign in to view this document version." }, 401);
    }
  } else if (!permission.allowed && !(String(permission.document.document_status) === "published" && Number(permission.document.is_public) === 1)) {
    return response({ ok: false, error: "You do not have permission to view this document version." }, 403);
  }
  const version = await db.execute({
    sql: "SELECT version_number, title, summary, content_json, changed_by_discord_id, change_note, created_at FROM government_document_versions WHERE document_id = ? AND version_number = ?",
    args: [documentId, versionNumber]
  });
  if (!version.rows.length) return response({ ok: false, error: "Document version not found." }, 404);
  let content: unknown = {};
  try { content = JSON.parse(String(version.rows[0].content_json)); } catch {}
  return response({ ok: true, version: { ...version.rows[0], content } });
}

async function restoreDocumentVersion(
  db: Db, env: GovernmentEnv, discordId: string, documentId: string, versionNumber: number
): Promise<Response> {
  const permission = await documentPermission(db, env, discordId, documentId, "documents.edit");
  if (!permission.document) return response({ ok: false, error: "Document not found." }, 404);
  if (!permission.allowed) return response({ ok: false, error: "You do not have permission to restore this document." }, 403);
  if (!["draft", "rejected"].includes(String(permission.document.document_status))) {
    return response({ ok: false, error: "Only draft or rejected documents can be restored." }, 409);
  }
  const source = await db.execute({
    sql: "SELECT title, summary, content_json FROM government_document_versions WHERE document_id = ? AND version_number = ?",
    args: [documentId, versionNumber]
  });
  if (!source.rows.length) return response({ ok: false, error: "Document version not found." }, 404);
  const latest = await db.execute({
    sql: "SELECT COALESCE(MAX(version_number), 0) AS latest FROM government_document_versions WHERE document_id = ?",
    args: [documentId]
  });
  const nextVersion = Number(latest.rows[0]?.latest ?? 0) + 1;
  const snapshot = source.rows[0];
  const timestamp = now();
  await db.execute({
    sql: "INSERT INTO government_document_versions (id, document_id, version_number, title, summary, content_json, changed_by_discord_id, change_note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    args: [id(), documentId, nextVersion, snapshot.title, snapshot.summary, snapshot.content_json, discordId, `Restored version ${versionNumber}`, timestamp]
  });
  await db.execute({
    sql: "UPDATE government_documents SET title = ?, summary = ?, content_json = ?, updated_by_discord_id = ?, updated_at = ? WHERE id = ?",
    args: [snapshot.title, snapshot.summary, snapshot.content_json, discordId, timestamp, documentId]
  });
  await audit(db, discordId, "document.version.restored", "government_document", documentId, { sourceVersion: versionNumber, newVersion: nextVersion });
  return response({ ok: true, documentId, restoredFrom: versionNumber, version: nextVersion });
}

async function documentSubresource(request: Request, db: Db, env: GovernmentEnv, discordId: string | null, documentId: string, resource: string): Promise<Response> {
  const permission = discordId ? await documentPermission(db, env, discordId, documentId, "documents.read") : { document: null, allowed: false };
  if (!permission.document) {
    const doc = await db.execute({ sql: "SELECT document_status, is_public FROM government_documents WHERE id = ?", args: [documentId] });
    if (!doc.rows.length) return response({ ok: false, error: "Document not found." }, 404);
    if (String(doc.rows[0].document_status) !== "published" || Number(doc.rows[0].is_public) !== 1) return response({ ok: false, error: "Sign in to view this document." }, 401);
  } else if (!permission.allowed && !(String(permission.document.document_status) === "published" && Number(permission.document.is_public) === 1)) {
    return response({ ok: false, error: "You do not have permission to view this document." }, 403);
  }
  if (resource === "versions" && request.method === "GET") {
    const result = await db.execute({ sql: "SELECT version_number, title, summary, changed_by_discord_id, change_note, created_at FROM government_document_versions WHERE document_id = ? ORDER BY version_number DESC LIMIT 100", args: [documentId] });
    return response({ ok: true, versions: result.rows });
  }
  if (resource === "comments" && request.method === "GET") {
    const result = await db.execute({ sql: "SELECT id, author_discord_id, comment_text, created_at FROM government_document_comments WHERE document_id = ? ORDER BY created_at ASC LIMIT 200", args: [documentId] });
    return response({ ok: true, comments: result.rows });
  }
  if (resource === "comments" && request.method === "POST") {
    if (!discordId) return response({ ok: false, error: "Sign in to comment." }, 401);
    const body = await readJson(request);
    const comment = String(body?.comment ?? "").trim();
    if (!comment || comment.length > 3000) return response({ ok: false, error: "Comment must be between 1 and 3000 characters." }, 400);
    const commentId = id();
    await db.execute({ sql: "INSERT INTO government_document_comments (id, document_id, author_discord_id, comment_text, created_at) VALUES (?, ?, ?, ?, ?)", args: [commentId, documentId, discordId, comment, now()] });
    return response({ ok: true, id: commentId }, 201);
  }
  return response({ ok: false, error: "Method not allowed." }, 405);
}

async function handleAuthenticated(
  request: Request, db: Db, env: GovernmentEnv, discordId: string, pathname: string
): Promise<Response | null> {
  if (pathname === "/api/v1/government/access" && request.method === "GET") {
    return response({ ok: true, discordId, verified: true, platformAdmin: await hasPlatformAdminAccess(db, env, discordId) });
  }
  if (pathname === "/api/v1/government/agencies" && request.method === "GET") return listAgencies(db, env, discordId);
  if (pathname === "/api/v1/government/agencies" && request.method === "POST") {
    const body = await readJson(request);
    return body ? createAgency(db, env, discordId, body) : response({ ok: false, error: "Invalid agency data." }, 400);
  }

  let match = pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/roles$/);
  if (match) return agencyRoles(request, db, env, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/members\/([0-9]{17,20})$/);
  if (match) return updateAgencyMember(request, db, env, discordId, match[1], match[2]);
  match = pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/members$/);
  if (match) return agencyMembers(request, db, env, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/application-form$/);
  if (match) return applicationForm(request, db, env, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/applications$/);
  if (match && request.method === "POST") return submitApplication(request, db, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/personnel\/records\/([A-Za-z0-9_-]{1,80})\/appeal$/);
  if (match && request.method === "POST") return appealPersonnelAction(request, db, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/personnel\/records\/([A-Za-z0-9_-]{1,80})\/appeal\/review$/);
  if (match && request.method === "PATCH") return reviewPersonnelAppeal(request, db, env, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/personnel$/);
  if (match) {
    if (request.method === "GET") return listPersonnel(request, db, env, discordId, match[1]);
    if (request.method === "POST") return createPersonnelAction(request, db, env, discordId, match[1]);
    return response({ ok: false, error: "Method not allowed." }, 405);
  }
  if (pathname === "/api/v1/government/applications" && request.method === "GET") return listApplications(request, db, env, discordId);
  if (pathname === "/api/v1/government/my-applications" && request.method === "GET") return listMyApplications(db, discordId);
  match = pathname.match(/^\/api\/v1\/government\/applications\/([A-Za-z0-9_-]{1,80})\/withdraw$/);
  if (match && request.method === "POST") return withdrawApplication(db, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/applications\/([A-Za-z0-9_-]{1,80})$/);
  if (match && request.method === "PATCH") return reviewApplication(request, db, env, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/access$/);
  if (match && request.method === "GET") return documentAccess(db, env, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})$/);
  if (match) {
    if (request.method === "GET") return readDocument(request, db, env, discordId, match[1]);
    if (request.method === "PATCH") return updateDocument(request, db, env, discordId, match[1]);
    return response({ ok: false, error: "Method not allowed." }, 405);
  }
  match = pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/(submit|approve|publish)$/);
  if (match && request.method === "POST") return documentWorkflow(request, db, env, discordId, match[1], match[2]);
  match = pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/versions\/([0-9]+)$/);
  if (match && request.method === "GET") return readDocumentVersion(db, env, discordId, match[1], Number(match[2]));
  match = pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/versions\/([0-9]+)\/restore$/);
  if (match && request.method === "POST") return restoreDocumentVersion(db, env, discordId, match[1], Number(match[2]));
  match = pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/(versions|comments)$/);
  if (match) return documentSubresource(request, db, env, discordId, match[1], match[2]);
  if (pathname === "/api/v1/government/documents" && request.method === "POST") {
    const body = await readJson(request);
    return body ? createDocument(request, db, env, discordId, body) : response({ ok: false, error: "Invalid document." }, 400);
  }
  return null;
}

export async function handleGovernmentApi(
  request: Request, env: GovernmentEnv, discordId: string | null
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/v1/government/")) return null;
  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) return response({ ok: false, error: "Government storage is not configured." }, 503);
  const db = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
  try {
    if (url.pathname === "/api/v1/government/documents" && request.method === "GET") {
      const result = await db.execute({
        sql: "SELECT id, agency_id, document_type, document_number, title, summary, document_status, is_public, updated_at, published_at FROM government_documents WHERE document_status = 'published' AND is_public = 1 ORDER BY published_at DESC LIMIT 100"
      });
      if (!discordId) return response({ ok: true, documents: result.rows });
      if (!(await verified(db, discordId))) return response({ ok: true, documents: result.rows });
      if (await hasPlatformAdminAccess(db, env, discordId)) {
        const all = await db.execute({
          sql: "SELECT id, agency_id, document_type, document_number, title, summary, document_status, is_public, updated_at, published_at FROM government_documents ORDER BY updated_at DESC LIMIT 200"
        });
        return response({ ok: true, documents: all.rows });
      }
      const agencies = await db.execute({
        sql: `SELECT am.agency_id, ar.permissions_json
          FROM agency_memberships am
          JOIN agency_roles ar ON ar.id = am.agency_role_id
          WHERE am.user_id = ? AND am.membership_status = 'active'`,
        args: [`discord:${discordId}`]
      });
      const agencyIds = agencies.rows.filter(row => {
        try {
          const values = JSON.parse(String(row.permissions_json ?? "[]")) as unknown;
          return Array.isArray(values) && (values.includes("*") || values.includes("documents.read"));
        } catch { return false; }
      }).map(row => String(row.agency_id));
      let documents = [...result.rows];
      if (agencyIds.length) {
        const placeholders = agencyIds.map(() => "?").join(",");
        const privateDocs = await db.execute({
          sql: `SELECT id, agency_id, document_type, document_number, title, summary, document_status, is_public, updated_at, published_at FROM government_documents WHERE agency_id IN (${placeholders}) ORDER BY updated_at DESC LIMIT 100`,
          args: agencyIds
        });
        documents = [...documents, ...privateDocs.rows];
      }
      return response({ ok: true, documents });
    }
    if (!discordId) {
      if (url.pathname === "/api/v1/government/agencies" && request.method === "GET") return listAgencies(db, env, null);
      const applicationFormMatch = url.pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/application-form$/);
      if (applicationFormMatch && request.method === "GET") return applicationForm(request, db, env, null, applicationFormMatch[1]);
      let publicMatch = url.pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/access$/);
      if (publicMatch && request.method === "GET") return documentAccess(db, env, null, publicMatch[1]);
      publicMatch = url.pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})$/);
      if (publicMatch && request.method === "GET") return readDocument(request, db, env, null, publicMatch[1]);
      publicMatch = url.pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/versions\/([0-9]+)$/);
      if (publicMatch && request.method === "GET") return readDocumentVersion(db, env, null, publicMatch[1], Number(publicMatch[2]));
      publicMatch = url.pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/(versions|comments)$/);
      if (publicMatch && request.method === "GET") return documentSubresource(request, db, env, null, publicMatch[1], publicMatch[2]);
      return response({ ok: false, error: "Sign in with Discord to access this government feature." }, 401);
    }
    if (!(await verified(db, discordId))) {
      if (request.method === "GET" && url.pathname === "/api/v1/government/agencies") return listAgencies(db, env, null);
      let publicMatch = url.pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/access$/);
      if (publicMatch && request.method === "GET") return documentAccess(db, env, null, publicMatch[1]);
      publicMatch = url.pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})$/);
      if (publicMatch && request.method === "GET") return readDocument(request, db, env, null, publicMatch[1]);
      publicMatch = url.pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/application-form$/);
      if (publicMatch && request.method === "GET") return applicationForm(request, db, env, null, publicMatch[1]);
      publicMatch = url.pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/(versions|comments)$/);
      if (publicMatch && request.method === "GET") return documentSubresource(request, db, env, null, publicMatch[1], publicMatch[2]);
      return response({ ok: false, error: "Verify your Roblox account before accessing government administration." }, 403);
    }
    return await handleAuthenticated(request, db, env, discordId, url.pathname) ??
      response({ ok: false, error: "Government API route not found." }, 404);
  } catch (error) {
    return response({ ok: false, error: error instanceof Error ? error.message : "Government request failed." }, 500);
  } finally { db.close(); }
}

export async function authorizeDocumentCollaboration(
  env: GovernmentEnv, discordId: string, documentId: string
): Promise<{ allowed: true } | { allowed: false; status: number; error: string }> {
  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) {
    return { allowed: false, status: 503, error: "Document storage is unavailable." };
  }
  const db = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
  try {
    if (!(await verified(db, discordId))) return { allowed: false, status: 403, error: "Verify your Roblox account before editing government documents." };
    const result = await db.execute({ sql: "SELECT agency_id, document_status FROM government_documents WHERE id = ?", args: [documentId] });
    if (!result.rows.length) return { allowed: false, status: 404, error: "Document not found." };
    if (!["draft", "rejected"].includes(String(result.rows[0].document_status))) {
      return { allowed: false, status: 409, error: "Documents can only be edited while in draft or rejected status." };
    }
    if (await hasPlatformAdminAccess(db, env, discordId)) return { allowed: true };
    const agencyId = result.rows[0].agency_id ? String(result.rows[0].agency_id) : "";
    if (!agencyId || !(await hasAgencyPermission(db, discordId, agencyId, "documents.edit"))) {
      return { allowed: false, status: 403, error: "You do not have permission to edit this document." };
    }
    return { allowed: true };
  } catch {
    return { allowed: false, status: 503, error: "Could not verify document permissions. Please retry." };
  } finally { db.close(); }
}

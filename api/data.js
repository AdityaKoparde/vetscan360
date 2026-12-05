// VETSCAN 360 — pets, reports and vet registrations on Supabase
// ------------------------------------------------------------------
// POST /api/data
//   Authorization: Bearer <Firebase ID token>
//   body: { "op": "pets.list" } etc.
// → { ok: true, items: [...] } or { ok: true, item: {...} }
//
// Supabase is the primary store for everything a person creates in the app:
// pets, screening reports and vet registrations. Firestore is kept in step from
// the browser as the backup (js/store.js writes both), so either database can
// answer on its own. Device readings have their own path — /api/readings — and
// the collar writes those straight to Supabase with the publishable key.
//
// Why a server function instead of the browser talking to Supabase directly:
// accounts are still Firebase, so a browser cannot present a Supabase session
// and RLS has no `auth.uid()` to compare against. The token is verified here,
// every query is scoped to the verified uid, and the service key never leaves
// this function. The tables grant neither `anon` nor `authenticated` anything
// (supabase/schema.sql), so this function is the only way in.
//
// Accounts themselves (email + password) stay in Firebase Auth. Two auth
// providers cannot share a password, so there is nothing to mirror: the uid
// this function verifies is the same uid both databases file the data under.
//
// Environment (Vercel → Settings → Environment Variables):
//   SUPABASE_URL               https://<project>.supabase.co
//   SUPABASE_SERVICE_ROLE_KEY  Settings → API Keys → SECRET key (`sb_secret_…`)
//   FIREBASE_WEB_API_KEY       Firebase → Project settings → General → Web API key
//
// Reasons a call can fail, in `reason`:
//   method · not-configured · auth · body · op · arg · not-found · forbidden
//   · upstream · network
// The provider's own error text is never returned to the browser.
// ------------------------------------------------------------------

const TIMEOUT_MS = 8000;
const MAX_BODY = 4 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;

/* The fields a person may change on an animal, and on a report. Anything else
   in the body is ignored, so a crafted request cannot rewrite owner_uid or a
   vet verdict it has no right to. Mirrors firestore.rules. */
const PET_FIELDS = ["name", "breed", "sex", "deviceId", "archived"];
const REPORT_HIDE_FIELDS = ["vetHidden"];
const REPORT_VET_FIELDS = ["status", "vetName", "note", "vetAt"];
const APPLICATION_HIDE_FIELDS = ["vetHidden"];

class Fail extends Error {
  constructor(status, reason) {
    super(reason);
    this.status = status;
    this.reason = reason;
  }
}

const bearer = (req) => {
  const match = /^Bearer\s+(.+)$/i.exec(String(req?.headers?.authorization ?? "").trim());
  return match ? match[1].trim() : "";
};

const enc = (value) => encodeURIComponent(String(value));

/* Vercel parses a JSON body for us; a bare Node request only has a stream. */
function readBody(req) {
  const raw = req?.body;
  if (raw && typeof raw === "object" && !Buffer.isBuffer(raw)) return raw;
  const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw ?? "");
  if (!text.trim()) return {};
  if (text.length > MAX_BODY) throw new Fail(413, "body");
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    throw new Fail(400, "body");
  }
}

function idArg(value) {
  const id = String(value ?? "").trim();
  if (!ID_RE.test(id)) throw new Fail(400, "arg");
  return id;
}

/* Google validates the token and hands back the account it belongs to. */
async function verifyToken(idToken, firebaseKey) {
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken }),
    }
  );
  if (!res.ok) return "";
  const data = await res.json().catch(() => null);
  return String(data?.users?.[0]?.localId || "");
}

/* One request to PostgREST. `apikey` only: a secret key (sb_secret_…) is not a
   JWT, and sending it as `Authorization: Bearer …` gets it rejected as an
   invalid JWT. The gateway resolves this header to service_role, which is what
   reaches the tables — they grant the public roles nothing at all. */
async function rest(ctx, path, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res;
  try {
    res = await fetch(`${ctx.url}/rest/v1/${path}`, {
      ...init,
      headers: {
        apikey: ctx.key,
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(init.headers || {}),
      },
      signal: controller.signal,
    });
  } catch {
    throw new Fail(502, "network");
  } finally {
    clearTimeout(timer);
  }
  return res;
}

async function rowsOf(res) {
  const rows = await res.json().catch(() => null);
  if (!res.ok) throw new Fail(502, "upstream");
  return Array.isArray(rows) ? rows : [];
}

async function selectData(ctx, table, query) {
  const res = await rest(ctx, `${table}?select=data&${query}`, { method: "GET" });
  return (await rowsOf(res)).map((row) => row?.data).filter(Boolean);
}

async function selectRows(ctx, table, query) {
  const res = await rest(ctx, `${table}?${query}`, { method: "GET" });
  return rowsOf(res);
}

/* The row shape each table keeps. `data` holds the record exactly as the app
   built it, so nothing is lost in translation; the extra columns exist only so
   the database can filter and sort without reading every JSON document.

   `uid` is the owner to file the row under. A vet acting on somebody else's
   report passes none: the row then keeps the owner it already carries instead
   of being re-filed under an empty string, which used to drop the report out of
   the owner's own history the moment a vet hid it or recorded a verdict. */
function rowFor(table, record, uid) {
  const id = idArg(record?.id);
  const ownerUid = uid || String(record?.ownerUid || record?.ownerKey || "");
  const createdAt = record?.createdAt ? new Date(record.createdAt) : new Date();
  const created_at = Number.isNaN(createdAt.getTime()) ? new Date().toISOString() : createdAt.toISOString();
  const data = { ...record, id };
  if (table === "pets") {
    return { id, owner_uid: ownerUid, data, created_at, archived: !!record.archived };
  }
  if (table === "reports") {
    return {
      id,
      owner_uid: ownerUid,
      pet_id: record?.petId ? String(record.petId).slice(0, 64) : null,
      status: ["confirmed", "visit"].includes(record?.status) ? record.status : "pending",
      data,
      created_at,
    };
  }
  return {
    id,
    owner_uid: ownerUid,
    status: ["approved", "rejected"].includes(record?.status) ? record.status : "pending",
    data,
    created_at,
  };
}

/* Insert or replace by primary key. `merge-duplicates` keeps a replayed write
   from the browser's outbox idempotent. */
async function upsertData(ctx, table, record, uid) {
  const row = rowFor(table, record, uid);
  const res = await rest(ctx, `${table}?on_conflict=id`, {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=representation" },
    body: JSON.stringify(row),
  });
  const saved = await rowsOf(res);
  return saved[0]?.data ?? row.data;
}

async function readOne(ctx, table, id, uid) {
  const scope = uid ? `&owner_uid=eq.${enc(uid)}` : "";
  const data = await selectData(ctx, table, `id=eq.${enc(id)}${scope}&limit=1`);
  return data[0] ?? null;
}

/* Read, merge, write. The merge runs on the server so two devices editing
   different fields of one animal cannot clobber each other's change. When the
   caller is not the owner (a vet hiding or confirming a report) the row's own
   owner is carried over untouched. */
async function mergeData(ctx, table, id, patch, uid) {
  const scope = uid ? `&owner_uid=eq.${enc(uid)}` : "";
  const res = await rest(ctx, `${table}?select=data,owner_uid&id=eq.${enc(id)}${scope}&limit=1`, { method: "GET" });
  const row = (await rowsOf(res))[0];
  if (!row?.data) throw new Fail(404, "not-found");
  const owner = uid || String(row.owner_uid || row.data.ownerUid || row.data.ownerKey || "");
  return upsertData(ctx, table, { ...row.data, ...patch }, owner);
}

async function isAdmin(ctx) {
  const rows = await selectRows(ctx, "admins", `id=eq.${enc(ctx.uid)}&select=id&limit=1`);
  return rows.length > 0;
}

async function isApprovedVet(ctx) {
  const rows = await selectRows(
    ctx,
    "applications",
    `id=eq.${enc(ctx.uid)}&select=status&limit=1`
  );
  return rows[0]?.status === "approved";
}

async function gate(ctx, kind) {
  if (kind === "vet" && !(await isApprovedVet(ctx)) && !(await isAdmin(ctx))) {
    throw new Fail(403, "forbidden");
  }
  if (kind === "admin" && !(await isAdmin(ctx))) {
    throw new Fail(403, "forbidden");
  }
}

/* Only the keys a caller is allowed to change are copied out of the body. */
function pick(source, keys) {
  const out = {};
  for (const key of keys) if (source && source[key] !== undefined) out[key] = source[key];
  return out;
}

/* ============================================================
   The operations the browser may ask for. Every one is scoped to
   the uid the token was verified for; none trusts an owner id
   sent in the body.
   ============================================================ */
const OPS = {
  /* ---- pets ---- */
  "pets.list": async (args, ctx) => ({
    items: await selectData(ctx, "pets", `owner_uid=eq.${enc(ctx.uid)}&order=created_at.asc`),
  }),

  "pets.upsert": async (args, ctx) => {
    const pet = args.pet && typeof args.pet === "object" ? args.pet : null;
    if (!pet) throw new Fail(400, "arg");
    return { item: await upsertData(ctx, "pets", { ...pet, ownerKey: ctx.uid, ownerUid: ctx.uid }, ctx.uid) };
  },

  "pets.update": async (args, ctx) => {
    const id = idArg(args.id);
    const patch = pick(args.changes, PET_FIELDS);
    if (!Object.keys(patch).length) throw new Fail(400, "arg");
    /* Archiving is a flag, not free text: "yes", "false" and 0 all made an
       animal vanish from a truthiness test in the panel. */
    if (patch.archived !== undefined) patch.archived = patch.archived === true || patch.archived === "true";
    return { item: await mergeData(ctx, "pets", id, patch, ctx.uid) };
  },

  /* ---- reports ---- */
  "reports.upsert": async (args, ctx) => {
    const report = args.report && typeof args.report === "object" ? args.report : null;
    if (!report || !report.petId) throw new Fail(400, "arg");
    const record = { ...report, ownerKey: ctx.uid, ownerUid: ctx.uid, status: "pending", vetHidden: false };
    return { item: await upsertData(ctx, "reports", record, ctx.uid) };
  },

  "reports.listMine": async (args, ctx) => ({
    items: await selectData(ctx, "reports", `owner_uid=eq.${enc(ctx.uid)}&order=created_at.desc`),
  }),

  "reports.listAll": async (args, ctx) => {
    await gate(ctx, "vet");
    return { items: await selectData(ctx, "reports", "order=created_at.desc&limit=500") };
  },

  "reports.get": async (args, ctx) => {
    const id = idArg(args.id);
    const found = await readOne(ctx, "reports", id, "");
    if (!found) throw new Fail(404, "not-found");
    if (found.ownerUid !== ctx.uid && !(await isApprovedVet(ctx)) && !(await isAdmin(ctx))) {
      throw new Fail(403, "forbidden");
    }
    return { item: found };
  },

  /* Soft-hiding is queue housekeeping: the person who clicks × is an approved
     vet, and the report belongs to somebody else. Scoping the read-merge-write
     to the caller's uid turned every one of those into a 404, so the hide never
     reached the primary store and the card came straight back on the next
     render. The owner may still hide their own report. */
  "reports.hide": async (args, ctx) => {
    const id = idArg(args.id);
    const patch = pick(args.changes, REPORT_HIDE_FIELDS);
    if (patch.vetHidden === undefined) throw new Fail(400, "arg");
    /* A flag, not free text: "false" and 0 both looked hidden to a truthiness
       test in the panel. */
    patch.vetHidden = patch.vetHidden === true || patch.vetHidden === "true";
    const found = await readOne(ctx, "reports", id, "");
    if (!found) throw new Fail(404, "not-found");
    if (found.ownerUid !== ctx.uid) await gate(ctx, "vet");
    return { item: await mergeData(ctx, "reports", id, patch, "") };
  },

  "reports.vetAct": async (args, ctx) => {
    await gate(ctx, "vet");
    const id = idArg(args.id);
    const patch = pick(args.changes, REPORT_VET_FIELDS);
    if (!["confirmed", "visit"].includes(patch.status)) throw new Fail(400, "arg");
    return { item: await mergeData(ctx, "reports", id, { ...patch, vetAt: new Date().toISOString() }, "") };
  },

  /* ---- vet registrations ---- */
  "applications.upsert": async (args, ctx) => {
    const id = idArg(args.application?.id ?? ctx.uid);
    if (id !== ctx.uid) throw new Fail(403, "forbidden");
    const existing = await readOne(ctx, "applications", id, ctx.uid);
    /* An applicant may file and re-file their own paperwork while it is
       pending. Once a human has decided, only an admin touches it. */
    if (existing && existing.status && existing.status !== "pending") {
      throw new Fail(403, "forbidden");
    }
    const record = { ...(args.application || {}), id, status: "pending" };
    return { item: await upsertData(ctx, "applications", record, ctx.uid) };
  },

  "applications.get": async (args, ctx) => ({
    item: await readOne(ctx, "applications", ctx.uid, ctx.uid),
  }),

  "applications.list": async (args, ctx) => {
    await gate(ctx, "admin");
    return { items: await selectData(ctx, "applications", "order=created_at.desc&limit=500") };
  },

  "applications.setStatus": async (args, ctx) => {
    await gate(ctx, "admin");
    const id = idArg(args.id);
    const status = String(args.status || "");
    if (!["approved", "rejected"].includes(status)) throw new Fail(400, "arg");
    return {
      item: await mergeData(
        ctx,
        "applications",
        id,
        { status, reviewer: String(args.reviewer || "Panel admin").slice(0, 120), reviewedAt: new Date().toISOString() },
        ""
      ),
    };
  },

  /* Taking a registration out of the queue is a soft hide, not a delete: the
     paperwork and the decision stay in both databases, and the applicant's own
     status still answers the vet gate. `applications.delete` below is the
     destructive version and stays available to an admin. */
  "applications.hide": async (args, ctx) => {
    await gate(ctx, "admin");
    const id = idArg(args.id);
    const patch = pick(args.changes, APPLICATION_HIDE_FIELDS);
    if (patch.vetHidden === undefined) throw new Fail(400, "arg");
    patch.vetHidden = patch.vetHidden === true || patch.vetHidden === "true";
    return { item: await mergeData(ctx, "applications", id, patch, "") };
  },

  "applications.delete": async (args, ctx) => {
    await gate(ctx, "admin");
    const id = idArg(args.id);
    const res = await rest(ctx, `applications?id=eq.${enc(id)}`, { method: "DELETE" });
    if (!res.ok) throw new Fail(502, "upstream");
    return { deleted: true };
  },
};

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(405).json({ ok: false, reason: "method" });
    return;
  }

  const supabaseUrl = String(process.env.SUPABASE_URL || "").replace(/\/+$/, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  const firebaseKey = process.env.FIREBASE_WEB_API_KEY || "";
  if (!supabaseUrl || !serviceKey || !firebaseKey) {
    res.status(503).json({ ok: false, reason: "not-configured" });
    return;
  }

  const idToken = bearer(req);
  if (!idToken) {
    res.status(401).json({ ok: false, reason: "auth" });
    return;
  }

  let uid = "";
  try {
    uid = await verifyToken(idToken, firebaseKey);
  } catch {
    res.status(502).json({ ok: false, reason: "network" });
    return;
  }
  if (!uid) {
    res.status(401).json({ ok: false, reason: "auth" });
    return;
  }

  try {
    const body = readBody(req);
    const op = String(body.op || "");
    const spec = OPS[op];
    if (!spec) {
      res.status(400).json({ ok: false, reason: "op" });
      return;
    }
    const result = await spec(body, { uid, url: supabaseUrl, key: serviceKey });
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof Fail) {
      res.status(err.status).json({ ok: false, reason: err.reason });
      return;
    }
    res.status(502).json({ ok: false, reason: "upstream" });
  }
}

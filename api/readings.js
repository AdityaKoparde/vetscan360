// VETSCAN 360 — the device feed, served from Supabase
// ------------------------------------------------------------------
// GET /api/readings?pet=PET-A&device=CAN360-01&limit=25
//   Authorization: Bearer <Firebase ID token>
// → { ok: true, readings: [{ id, temp, species, deviceId, petId, ts }] }
//
// `pet` and `device` scope the query to one animal's readings. They matter:
// without them the browser used to pull the newest rows of EVERY collar and
// filter them itself, so with a few collars the pet's own row could fall out
// of the window and the panel wrongly reported "another animal's device".
// They are matched against the table's normalised `pet_key` / `device_key`
// columns, so the filter agrees with js/pets.js about casing and padding.
//
// Why this lives on the server: the collar writes rows with the public
// publishable key, and the table is readable only by a signed-in owner
// (supabase/schema.sql
// grants the public roles INSERT and nothing else). The app's accounts are
// still Firebase, so a browser cannot present a Supabase session — the token is
// verified here instead, and the query runs with the service role, which never
// leaves this function.
//
// Environment (Vercel → Settings → Environment Variables):
//   SUPABASE_URL               https://<project>.supabase.co
//   SUPABASE_SERVICE_ROLE_KEY  Supabase → Settings → API Keys → SECRET key
//                              (`sb_secret_…`, or the legacy `service_role` JWT).
//                              Server-side only: never in the browser, the
//                              firmware sketch, or a commit.
//   FIREBASE_WEB_API_KEY       Firebase → Project settings → General → Web API key
//                              (the same public key js/config.js already ships)
//
// When it cannot answer, the reply says why in `reason`:
//   method · not-configured · auth · upstream · network
// The provider's own error text is never returned to the browser.
// ------------------------------------------------------------------

const COLUMNS = "id,temp,species,device_id,pet_id,ts";
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 200;
const TIMEOUT_MS = 8000;

const bearer = (req) => {
  const match = /^Bearer\s+(.+)$/i.exec(String(req?.headers?.authorization ?? "").trim());
  return match ? match[1].trim() : "";
};

/* Vercel fills req.query; a bare Node request only has req.url. */
function queryValue(req, name) {
  const raw = req?.query?.[name]
    ?? new URL(String(req?.url || "/"), "http://localhost").searchParams.get(name);
  return raw === null || raw === undefined ? "" : String(raw);
}

/* A limit from the query string, floored, positive and capped. */
function limitFrom(req) {
  const raw = queryValue(req, "limit");
  const n = raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(n))) : DEFAULT_LIMIT;
}

/* A filter value has to survive PostgREST's or=(...) grammar, which splits on
   commas and parentheses *before* it decodes anything — and encodeURIComponent
   leaves ( ) * ' alone. Escaping those keeps a crafted `pet` from injecting
   filter syntax into a query that runs as the service role, while still
   sending an id exactly as stored: a device id of "CAN360 01" mangled into
   "CAN36001" would match nothing and report "no reading" for ever. */
const encodeValue = (value) =>
  encodeURIComponent(value).replace(
    /[()*'!~]/g,
    (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase()
  );

/* An id from the request, or "" when it is absent or longer than any id can
   be (the schema caps pet_id at 64 and device_id at 32). Oversized values are
   dropped rather than truncated, so a filter can never be shortened into
   matching something else. */
function idParam(req, name) {
  const raw = queryValue(req, name).trim();
  return raw.length > 64 ? "" : raw;
}

/* A reading belongs to a pet when its pet_id matches or its device does
   (js/pets.js readingBelongsToPet), so ask for exactly those two.

   Both are compared on the table's normalised key columns — `device_key` is
   the device id upper cased and space-trimmed, `pet_key` the pet id trimmed —
   because that is how the browser compares them. The raw columns would only
   match rows whose casing happened to agree with the animal's record: the
   collar sends whatever DEVICE_ID the sketch holds, so a sketch reading
   "can360-01" would store rows this filter never returned.

   `eq` on the key, not `ilike` on the raw column: the key is indexed, so the
   query stays an index scan, and `ilike` would quietly treat `_` in a device id
   as a single-character wildcard. */
function scopeFilter(petId, deviceId) {
  const clauses = [];
  if (petId) clauses.push(["pet_key", "eq", petId]);
  if (deviceId) clauses.push(["device_key", "eq", deviceId.toUpperCase()]);
  if (!clauses.length) return "";
  const clause = ([column, op, value]) => `${column}.${op}.${encodeValue(value)}`;
  if (clauses.length === 1) {
    const [column, op, value] = clauses[0];
    return `&${column}=${op}.${encodeValue(value)}`;
  }
  return `&or=(${clauses.map(clause).join(",")})`;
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

/* A Supabase row → the shape js/store.js and js/pets.js already understand.
   Anything without a usable temperature or timestamp is dropped, so one bad
   row cannot poison the feed. */
function toReading(row) {
  const temp = Number(row?.temp);
  if (!Number.isFinite(temp)) return null;
  const at = Date.parse(String(row?.ts ?? ""));
  if (Number.isNaN(at)) return null;
  return {
    id: String(row.id ?? ""),
    temp,
    species: String(row.species ?? "").trim().toLowerCase(),
    deviceId: String(row.device_id ?? "").trim().toUpperCase(),
    petId: row.pet_id ? String(row.pet_id) : null,
    ts: at,
  };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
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

  const limit = limitFrom(req);
  const petId = idParam(req, "pet");
  const deviceId = idParam(req, "device");
  const url = `${supabaseUrl}/rest/v1/readings?select=${COLUMNS}&order=ts.desc&limit=${limit}`
    + scopeFilter(petId, deviceId);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let upstream;
  try {
    upstream = await fetch(url, {
      /* `apikey` only. A secret key (sb_secret_…) is not a JWT, and sending it
         as `Authorization: Bearer …` gets it parsed as a token and rejected as
         an invalid JWT. The gateway resolves this header to service_role, which
         is what bypasses the insert-only policy for this read. */
      headers: {
        apikey: serviceKey,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
  } catch {
    res.status(502).json({ ok: false, reason: "network" });
    return;
  } finally {
    clearTimeout(timer);
  }

  if (!upstream.ok) {
    res.status(502).json({ ok: false, reason: "upstream" });
    return;
  }

  let rows = null;
  try {
    rows = await upstream.json();
  } catch {
    rows = null;
  }
  if (!Array.isArray(rows)) {
    res.status(502).json({ ok: false, reason: "upstream" });
    return;
  }

  const readings = rows.map(toReading).filter(Boolean);
  res.status(200).json({ ok: true, readings });
}

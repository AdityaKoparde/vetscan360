const COLUMNS = "id,temp,species,device_id,pet_id,ts";
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 200;
const TIMEOUT_MS = 8000;

const bearer = (req) => {
  const match = /^Bearer\s+(.+)$/i.exec(String(req?.headers?.authorization ?? "").trim());
  return match ? match[1].trim() : "";
};

function queryValue(req, name) {
  const raw = req?.query?.[name]
    ?? new URL(String(req?.url || "/"), "http://localhost").searchParams.get(name);
  return raw === null || raw === undefined ? "" : String(raw);
}

function limitFrom(req) {
  const raw = queryValue(req, "limit");
  const n = raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(n))) : DEFAULT_LIMIT;
}

const encodeValue = (value) =>
  encodeURIComponent(value).replace(
    /[()*'!~]/g,
    (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase()
  );

function idParam(req, name) {
  const raw = queryValue(req, name).trim();
  return raw.length > 64 ? "" : raw;
}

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
// Guard test for the device feed — run: node tests/readings.mjs
// ------------------------------------------------------------------
// Readings moved to Supabase, where the collar's key may INSERT and nothing
// else. Three things must never regress:
//   • a request without a valid Firebase token gets no data;
//   • the public anon key never appears in the read path or the reply;
//   • a read is scoped to one animal's rows, not the newest of every collar;
//   • the collar can only write a plausible reading (supabase/schema.sql).
// The handler is called for real with a stubbed fetch.
import { readFileSync } from "node:fs";
import handler from "../api/readings.js";
import { readingBelongsToPet } from "../js/pets.js";

let pass = 0, fail = 0;
const ok = (cond, msg) => { cond ? (pass++, console.log("  ✓ " + msg)) : (fail++, console.log("  ✗ " + msg)); };

const ENV = {
  SUPABASE_URL: "https://demo.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-key",
  FIREBASE_WEB_API_KEY: "web-api-key",
};
const setEnv = (patch) => {
  for (const [k, v] of Object.entries({ ...ENV, ...patch })) {
    if (v === null) delete process.env[k]; else process.env[k] = v;
  }
};

/* ---- harness: capture both outgoing calls, answer with whatever we want ---- */
let calls = [];
let tokenAccepted = true;
let supabaseReply = null;
const jsonReply = (rows, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => rows });

global.fetch = async (url, init = {}) => {
  const href = String(url);
  calls.push({ url: href, init });
  if (href.includes("identitytoolkit")) {
    return tokenAccepted
      ? jsonReply({ users: [{ localId: "uid-1" }] })
      : jsonReply({ error: { code: 400, message: "INVALID_ID_TOKEN" } }, 400);
  }
  return supabaseReply ?? jsonReply([]);
};

function call({ method = "GET", token = "firebase-token", url = "/api/readings", query } = {}) {
  const state = { status: 0, body: null, headers: {} };
  const res = {
    setHeader(k, v) { state.headers[String(k).toLowerCase()] = v; return res; },
    status(code) { state.status = code; return res; },
    json(payload) { state.body = payload; return res; },
  };
  const req = {
    method,
    url,
    query,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  };
  return handler(req, res).then(() => state);
}

const ROWS = [
  { id: "r1", temp: 38.6, species: "COW", device_id: "can360-01", pet_id: "PET-A", ts: "2026-12-04T10:00:00.000Z" },
  { id: "r2", temp: "39.10", species: "dog", device_id: "CAN360-02", pet_id: null, ts: "2026-12-04T10:05:00+00:00" },
  { id: "bad-temp", temp: "not-a-number", species: "cow", device_id: "CAN360-03", pet_id: null, ts: "2026-12-04T10:06:00Z" },
  { id: "bad-ts", temp: 38, species: "cow", device_id: "CAN360-03", pet_id: null, ts: "yesterday" },
];

console.log("\n— access —");
{
  setEnv({}); calls = [];
  const r = await call({ token: "" });
  ok(r.status === 401, `no token → 401 (got ${r.status})`);
  ok(r.body?.reason === "auth", "the refusal names auth");
  ok(calls.length === 0, "no provider is called without a token");
}
{
  setEnv({}); tokenAccepted = false; calls = [];
  const r = await call();
  ok(r.status === 401, `a rejected token → 401 (got ${r.status})`);
  ok(calls.length === 1 && calls[0].url.includes("identitytoolkit"), "the token is checked with Google");
  ok(!calls.some((c) => c.url.includes("rest/v1")), "the database is never queried with a bad token");
  tokenAccepted = true;
}
{
  setEnv({ SUPABASE_SERVICE_ROLE_KEY: null }); calls = [];
  const r = await call();
  ok(r.status === 503, `missing keys → 503 (got ${r.status})`);
  ok(r.body?.reason === "not-configured", "the refusal names configuration");
  ok(calls.length === 0, "nothing is called when the function is not configured");
}
{
  setEnv({}); calls = [];
  const r = await call({ method: "POST" });
  ok(r.status === 405, `POST → 405 (got ${r.status})`);
  ok(r.headers.allow === "GET", "the reply advertises GET");
}

console.log("\n— query —");
{
  setEnv({}); calls = []; supabaseReply = jsonReply(ROWS);
  const r = await call({ query: { limit: "999" } });
  const db = calls.find((c) => c.url.includes("rest/v1/readings"));
  ok(r.status === 200, `a signed-in read succeeds (got ${r.status})`);
  ok(db?.url.includes("limit=200"), "an oversized limit is capped at 200");
  ok(db?.url.includes("order=ts.desc"), "rows come back newest first");
  ok(db?.init?.headers?.apikey === "service-role-key", "the query uses the service key");
  ok(db?.init?.headers?.Authorization === undefined, "the key is not repeated as a bearer — a sb_secret_ key is not a JWT");
  ok(!JSON.stringify(calls.map((c) => c.url)).includes("firebase-token"), "the user's token never reaches the database");
}
{
  setEnv({}); calls = []; supabaseReply = jsonReply([]);
  const dbLimit = (query) => { calls = []; return call({ query }).then(() => calls.find((c) => c.url.includes("rest/v1/readings"))?.url || ""); };
  ok((await dbLimit({ limit: "abc" })).includes("limit=25"), "a junk limit falls back to 25");
  ok((await dbLimit({ limit: "0" })).includes("limit=1"), "a zero limit is raised to 1");
  ok((await dbLimit(undefined)).includes("limit=25"), "a missing limit falls back to 25");
}
{
  setEnv({}); calls = []; supabaseReply = jsonReply([]);
  await call({ url: "/api/readings?limit=7" });
  const db = calls.find((c) => c.url.includes("rest/v1/readings"));
  ok(db?.url.includes("limit=7"), "the limit is read from the URL when req.query is absent");
}

console.log("\n— scope —");
{
  setEnv({}); calls = []; supabaseReply = jsonReply(ROWS);
  await call({ query: { pet: "PET-A", device: "CAN360-01" } });
  const db = calls.find((c) => c.url.includes("rest/v1/readings"));
  ok(
    db?.url.includes("or=(pet_key.eq.PET-A,device_key.eq.CAN360-01)"),
    "the query asks for this pet id or this device, not the whole feed"
  );
  ok(db?.url.includes("order=ts.desc") && db?.url.includes("limit=25"), "the order and limit still apply");
}
{
  setEnv({}); calls = []; supabaseReply = jsonReply([]);
  await call({ query: { device: "can360-01" } });
  const db = calls.find((c) => c.url.includes("rest/v1/readings"));
  ok(db?.url.includes("device_key=eq.CAN360-01"), "a collar alone filters on the device key, compared as stored");
  ok(!db?.url.includes("or="), "one condition needs no or=()");
}
{
  setEnv({}); calls = []; supabaseReply = jsonReply([]);
  await call({ query: { pet: "PET-A" } });
  const db = calls.find((c) => c.url.includes("rest/v1/readings"));
  ok(db?.url.includes("pet_key=eq.PET-A"), "a pet alone filters on the pet key");
}
{
  setEnv({}); calls = []; supabaseReply = jsonReply([]);
  await call();
  const db = calls.find((c) => c.url.includes("rest/v1/readings"));
  ok(
    !db?.url.includes("pet_key.eq") && !db?.url.includes("device_id.ilike") && !db?.url.includes("or="),
    "an unscoped read still returns the feed"
  );
}
{
  setEnv({}); calls = []; supabaseReply = jsonReply([]);
  await call({ query: { device: "CAN360 01" } });
  const db = calls.find((c) => c.url.includes("rest/v1/readings"));
  ok(
    db?.url.includes("device_key=eq.CAN360%2001"),
    "a device id with a space is sent as stored, not mangled into a near miss"
  );
}
{
  setEnv({}); calls = []; supabaseReply = jsonReply([]);
  await call({ query: { pet: "P".repeat(80), device: "CAN360-01" } });
  const db = calls.find((c) => c.url.includes("rest/v1/readings"));
  ok(!db?.url.includes("pet_key=eq"), "an over-long pet id is dropped, not truncated");
  ok(db?.url.includes("device_key=eq.CAN360-01"), "the usable half of the filter survives");
}
{
  setEnv({}); calls = []; supabaseReply = jsonReply([]);
  await call({ query: { pet: "PET-A)or(pet_id.not.is.null", device: "X,*" } });
  const db = calls.find((c) => c.url.includes("rest/v1/readings"));
  ok(!db?.url.includes(")or("), "a crafted pet id cannot close the or=() group");
  ok(db?.url.includes("pet_key.eq.PET-A%29"), "...it is escaped instead");
  ok(!db?.url.includes("X,*") && db?.url.includes("X%2C"), "a crafted device id cannot add rows");
}

console.log("\n— superset —");
/* The promise the server filter has to keep: every row the browser would
   accept must have come back from the query. A row js/pets.js
   readingBelongsToPet accepts but the filter never fetched is a permanent
   "no reading from this animal" on the panel.

   The filter is taken from a real handler call, and its match set is modelled
   from the schema's own normalised keys. Both halves are pinned to the files:
   schema.sql must define device_key and pet_key with these exact expressions,
   and api/readings.js must filter on those names, so the model below cannot
   drift away from what actually runs. */
{
  const sql = readFileSync(new URL("../supabase/schema.sql", import.meta.url), "utf8");
  ok(
    /device_key\s+text\s+generated always as \(upper\(btrim\(device_id\)\)\) stored/i.test(sql),
    "the schema normalises device ids in a stored key column"
  );
  ok(
    /pet_key\s+text\s+generated always as \(btrim\(pet_id\)\) stored/i.test(sql),
    "the schema normalises pet ids in a stored key column"
  );
  ok(
    /readings_device_key_ts_idx\s+on public\.readings \(device_key, ts desc\)/i.test(sql),
    "the device key is indexed, so eq stays an index scan"
  );
  ok(
    /readings_pet_key_ts_idx\s+on public\.readings \(pet_key, ts desc\)/i.test(sql),
    "the pet key is indexed too"
  );
}

/* Postgres' btrim, for spaces — the trimming the generated columns apply. */
const btrim = (s) => String(s).replace(/^ +| +$/g, "");
const deviceKey = (s) => btrim(s).toUpperCase();
const petKey = (s) => btrim(s);

/* What the two filter shapes the handler emits actually match:
     &device_key=eq.X                 (an animal with no pet id)
     &or=(pet_key.eq.X,device_key.eq.Y)
   PostgREST splits or=() on commas and parentheses *before* decoding, which is
   why the handler escapes those characters; splitting first here follows the
   same order of operations. */
function matcherFor(url) {
  const conditions = [];
  const add = (column, raw) => conditions.push([column, decodeURIComponent(String(raw))]);
  const group = /[?&]or=\(([^)]*)\)/.exec(url);
  if (group) {
    for (const part of group[1].split(",")) {
      const clause = /^(\w+)\.eq\.(.*)$/.exec(part);
      if (clause) add(clause[1], clause[2]);
    }
  }
  for (const m of url.matchAll(/[?&](pet_key|device_key)=eq\.([^&]*)/g)) add(m[1], m[2]);
  return (row) => conditions.some(([column, value]) => (
    column === "device_key"
      ? deviceKey(row.device_id ?? "") === value
      : row.pet_id != null && petKey(row.pet_id) === value
  ));
}

/* The query the handler builds for one animal's scope. */
async function scopedUrl(scope) {
  calls = []; supabaseReply = jsonReply([]);
  await call({ query: { pet: scope.id, device: scope.deviceId } });
  return calls.find((c) => c.url.includes("rest/v1/readings"))?.url || "";
}

/* A row exactly as /api/readings hands it to the browser. */
const asReading = (row) => ({
  temp: 38.6,
  species: "cow",
  deviceId: String(row.device_id ?? "").trim().toUpperCase(),
  petId: row.pet_id ? String(row.pet_id) : null,
  ts: Date.parse("2026-12-04T11:55:00.000Z"),
});

{
  const NOW = Date.parse("2026-12-04T12:00:00.000Z");
  const pets = [
    { id: "PET-A", species: "cow", deviceId: "CAN360 01" },
    { id: "PET-B", species: "cow", deviceId: "CAN360_01" },
  ];
  const rows = [
    { label: "the collar's own casing", device_id: "CAN360 01", pet_id: null },
    { label: "a lower-case collar", device_id: "can360 01", pet_id: null },
    { label: "a mixed-case collar", device_id: "Can360 01", pet_id: null },
    { label: "a space-padded device id", device_id: "  CAN360 01  ", pet_id: null },
    { label: "an underscore device", device_id: "CAN360_01", pet_id: null },
    { label: "a lower-case underscore device", device_id: "can360_01", pet_id: null },
    { label: "a padded underscore device", device_id: " CAN360_01 ", pet_id: null },
    { label: "two spaces in the middle", device_id: "CAN360  01", pet_id: null },
    { label: "a row that names its pet", device_id: "OTHER-99", pet_id: "PET-A" },
    { label: "a space-padded pet id", device_id: "OTHER-99", pet_id: " PET-A " },
    { label: "a pet id in the wrong case", device_id: "OTHER-99", pet_id: "pet-a" },
    { label: "another animal's row", device_id: "CAN360 02", pet_id: "PET-Z" },
    { label: "an empty pet id from a collar", device_id: "can360_01", pet_id: "" },
  ];

  const dropped = [];
  const rawWouldDrop = [];
  let accepted = 0;
  for (const pet of pets) {
    const matches = matcherFor(await scopedUrl(pet));
    for (const row of rows) {
      if (!readingBelongsToPet(asReading(row), pet, { now: NOW }).ok) continue;
      accepted++;
      if (!matches(row)) dropped.push(`${pet.deviceId} ← ${row.label}`);
      // The filter this replaced compared the raw column, so it only matched
      // rows stored in the same casing and padding as the animal's record.
      const rawMatched = row.device_id === pet.deviceId || (row.pet_id != null && row.pet_id === pet.id);
      if (!rawMatched) rawWouldDrop.push(`${pet.deviceId} ← ${row.label}`);
    }
  }

  ok(accepted === 10, `the matrix holds ${accepted} rows the browser would accept (expected 10)`);
  ok(
    dropped.length === 0,
    `the server filter returns every row the browser accepts${dropped.length ? " — missing: " + dropped.join("; ") : ""}`
  );
  ok(rawWouldDrop.length > 0, "a raw device_id=eq filter would have dropped some of them, so this check can fail");
}
{
  const url = await scopedUrl({ id: "", deviceId: "CAN360_01" });
  ok(url.includes("device_key=eq.CAN360_01") && !url.includes("or="), "a collar with no pet id filters on the device key alone");
  const matches = matcherFor(url);
  ok(matches({ device_id: "can360_01", pet_id: null }), "...and still matches a row the collar stored in lower case");
  ok(matches({ device_id: " CAN360_01 ", pet_id: null }), "...or with space around it");
  ok(!matches({ device_id: "CAN360-01", pet_id: null }), "...without matching a different collar's id");
}

console.log("\n— shape —");
{
  setEnv({}); calls = []; supabaseReply = jsonReply(ROWS);
  const r = await call();
  const list = r.body?.readings || [];
  ok(list.length === 2, `rows without a temperature or timestamp are dropped (got ${list.length})`);
  const [first, second] = list;
  ok(first.temp === 38.6 && typeof first.temp === "number", "temp is a number");
  ok(first.species === "cow", "species is lower cased");
  ok(first.deviceId === "CAN360-01", "device_id becomes deviceId, upper cased");
  ok(first.petId === "PET-A", "pet_id becomes petId");
  ok(first.ts === Date.parse("2026-12-04T10:00:00.000Z"), "ts is epoch milliseconds");
  ok(second.temp === 39.1, "a numeric string temp is converted");
  ok(second.petId === null, "an empty pet_id stays null");
  ok(!JSON.stringify(r.body).includes("service-role-key"), "the reply never leaks the service key");
  ok(r.headers["cache-control"].includes("no-store"), "the personal feed is not cached");
}

console.log("\n— failure —");
{
  setEnv({}); calls = []; supabaseReply = jsonReply({ message: "boom" }, 500);
  const r = await call();
  ok(r.status === 502, `a database error → 502 (got ${r.status})`);
  ok(r.body?.reason === "upstream", "the refusal names upstream");
  ok(!JSON.stringify(r.body).includes("boom"), "the provider message is not passed through");
}
{
  setEnv({}); calls = []; supabaseReply = jsonReply({ not: "an array" });
  const r = await call();
  ok(r.status === 502, `a non-array body → 502 (got ${r.status})`);
}
{
  setEnv({}); calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, init) => {
    if (String(url).includes("rest/v1")) throw new Error("ECONNRESET");
    return realFetch(url, init);
  };
  const r = await call();
  global.fetch = realFetch;
  ok(r.status === 502 && r.body?.reason === "network", "a network failure answers network");
}

console.log("\n— schema —");
{
  const sql = readFileSync(new URL("../supabase/schema.sql", import.meta.url), "utf8");
  ok(/create table if not exists public\.readings/i.test(sql), "readings table is created");
  ok(/temp >= 20 and temp <= 50/i.test(sql), "the 20–50 °C guard is in the table");
  ok(/enable row level security/i.test(sql), "row level security is on");
  ok(/for insert[\s\S]*?to anon, authenticated/i.test(sql), "the collar may insert");
  ok(/revoke all on public\.readings from anon, authenticated/i.test(sql), "public roles are stripped of read");
  ok(!/for select\s+to anon/i.test(sql), "there is no open select policy");
  ok(/default now\(\)/i.test(sql), "the database stamps ts, so the collar needs no clock");
}

console.log("\n— client —");
{
  const store = readFileSync(new URL("../js/store.js", import.meta.url), "utf8");
  ok(store.includes("/api/readings?${params}"), "the app builds the feed request as a query");
  ok(store.includes('params.set("pet", scope.petId)'), "the pet id is sent, so the server can filter");
  ok(store.includes('params.set("device", scope.deviceId)'), "the device id is sent too");
  ok(store.includes("petId: scope.id"), "getLatestReading scopes the request to the animal in hand");
  ok(store.includes("petId: pet.id, deviceId: pet.deviceId"), "listPetReadings scopes it as well");
  ok(
    store.includes('READINGS_SOURCE === "supabase" && USE_FIREBASE'),
    "the offline demo still reads this browser instead of a backend it has not got"
  );
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;

// VETSCAN 360 — tests for the primary/backup store.
//
// Two things are pinned here:
//   1. /api/data (api/data.js), called for real with a stubbed fetch: it must
//      demand a verified Firebase token, scope every query to that uid, refuse
//      to let a caller promote itself to vet/admin, and talk to Supabase with
//      the `apikey` header only.
//   2. The wiring in js/store.js and js/config.js: Supabase is asked first,
//      Firestore is written alongside, and a failed primary write is queued so
//      the record still ends up in both databases.
//
// Run: node tests/data.mjs
// ------------------------------------------------------------------

import { readFileSync } from "node:fs";
import handler from "../api/data.js";
import { sbCall, queueOp, flushOutbox, pendingOps, supabasePrimary } from "../js/remote.js";

const UID = "uid-owner-1";

let pass = 0;
let fail = 0;
const ok = (cond, name) => {
  if (cond) { pass += 1; return; }
  fail += 1;
  console.error("  ✗ " + name);
};

/* ---- stubbed network ------------------------------------------------ */

const calls = [];
let server = {};
let failWith = null; // "network" | number

const json = (body) => ({ ok: true, status: 200, json: async () => body });

global.fetch = async (url, init = {}) => {
  const href = String(url);
  calls.push({ url: href, init });
  if (href.includes("identitytoolkit")) {
    return json({ users: [{ localId: UID }] });
  }
  if (failWith === "network") throw new Error("offline");
  if (typeof failWith === "number") return { ok: false, status: failWith, json: async () => ({}) };

  const method = init.method || "GET";
  if (href.includes("/rest/v1/admins")) return json(server.admin ? [{ id: UID }] : []);
  if (href.includes("/rest/v1/applications?") && href.includes("select=status")) {
    return json(server.vet ? [{ status: "approved" }] : [{ status: "pending" }]);
  }
  if (method === "GET") return json(server.get ? server.get(href) : []);
  if (method === "DELETE") return json([]);
  if (method === "POST") {
    const row = JSON.parse(init.body || "{}");
    return json([row]);
  }
  return json([]);
};

/* ---- request/response helpers --------------------------------------- */

function res() {
  const state = { status: 0, body: null, headers: {} };
  state.setHeader = (k, v) => { state.headers[k.toLowerCase()] = v; return state; };
  state.status = (code) => { state.status = code; return state; };
  state.json = (payload) => { state.body = payload; return state; };
  return state;
}

async function call(body, { method = "POST", token = "good-token", env = true } = {}) {
  process.env.SUPABASE_URL = env ? "https://demo.supabase.co" : "";
  process.env.SUPABASE_SERVICE_ROLE_KEY = env ? "sb_secret_demo" : "";
  process.env.FIREBASE_WEB_API_KEY = env ? "fb-demo" : "";
  calls.length = 0;
  const out = res();
  await handler(
    { method, headers: token ? { authorization: `Bearer ${token}` } : {}, body },
    out
  );
  return out;
}

const supabaseCalls = () => calls.filter((c) => !c.url.includes("identitytoolkit"));
const lastSupabase = () => supabaseCalls().at(-1) || { url: "", init: {} };

/* ---- 1. guards ------------------------------------------------------ */

console.log("api/data — guards");

{
  const r = await call({ op: "pets.list" }, { method: "GET" });
  ok(r.status === 405 && r.body.reason === "method", "GET is refused with 405");
}
{
  const r = await call({ op: "pets.list" }, { env: false });
  ok(r.status === 503 && r.body.reason === "not-configured", "missing env → 503 not-configured");
}
{
  const r = await call({ op: "pets.list" }, { token: "" });
  ok(r.status === 401 && r.body.reason === "auth", "no token → 401 auth");
}
{
  const r = await call({ op: "nope.nope" });
  ok(r.status === 400 && r.body.reason === "op", "unknown op → 400 op");
}
{
  const r = await call({ op: "pets.update", id: "PET-1&owner_uid=eq.evil", changes: { name: "x" } });
  ok(r.status === 400 && r.body.reason === "arg", "an id that would inject query syntax → 400 arg");
}
{
  failWith = "network";
  const r = await call({ op: "pets.list" });
  failWith = null;
  ok(r.status === 502 && r.body.reason === "network", "unreachable network → 502 network");
}
{
  failWith = 500;
  const r = await call({ op: "pets.list" });
  failWith = null;
  ok(r.status === 502 && r.body.reason === "upstream", "Supabase 500 → 502 upstream");
}

/* ---- 2. headers and scoping ----------------------------------------- */

console.log("api/data — headers and scoping");

{
  server = { get: () => [{ data: { id: "PET-1", name: "Daisy" } }] };
  const r = await call({ op: "pets.list" });
  const { url, init } = lastSupabase();
  ok(r.status === 200 && Array.isArray(r.body.items) && r.body.items.length === 1, "pets.list returns stored records");
  ok(url.includes("/rest/v1/pets?") && url.includes("select=data"), "pets.list selects the data column");
  ok(url.includes(`owner_uid=eq.${UID}`), "pets.list is scoped to the verified uid");
  ok(url.includes("order=created_at.asc"), "pets.list asks for oldest first");
  ok(init.headers.apikey === "sb_secret_demo", "the secret key travels on apikey");
  ok(init.headers.Authorization === undefined, "the secret key is never sent as a bearer token");
  ok(!/Authorization:\s*`Bearer/.test(readFileSync(new URL("../api/data.js", import.meta.url), "utf8")),
    "api/data.js builds no Authorization header for Supabase");
}

{
  server = {};
  const r = await call({ op: "pets.upsert", pet: { id: "PET-9", name: "Moo", ownerUid: "someone-else", ownerKey: "someone-else" } });
  const { url, init } = lastSupabase();
  const row = JSON.parse(init.body);
  ok(r.status === 200 && r.body.item.id === "PET-9", "pets.upsert echoes the saved animal");
  ok(/on_conflict=id/.test(url), "pets.upsert is idempotent on the id");
  ok(/merge-duplicates/.test(init.headers.Prefer), "a replayed write merges instead of failing");
  ok(row.owner_uid === UID, "the owner column is the verified uid, not the one in the body");
  ok(row.data.ownerKey === UID && row.data.ownerUid === UID, "owner fields inside the record are rewritten too");
}

{
  server = { get: () => [{ data: { id: "PET-2", name: "Old", species: "cow" } }] };
  const r = await call({ op: "pets.update", id: "PET-2", changes: { name: "New", ownerUid: "evil", archived: "yes" } });
  const row = JSON.parse(lastSupabase().init.body);
  ok(r.status === 200, "pets.update answers 200");
  ok(row.data.name === "New" && row.data.species === "cow", "the change merges into the stored record");
  ok(row.data.ownerUid !== "evil", "ownerUid cannot be smuggled in through changes");
  ok(row.data.archived === false, "a truthy string is not accepted as an archive flag");
  server = { get: () => [{ data: { id: "PET-3", name: "Old" } }] };
  const arch = await call({ op: "pets.update", id: "PET-3", changes: { archived: true } });
  ok(JSON.parse(lastSupabase().init.body).data.archived === true && arch.status === 200,
    "a real archive flag archives the animal");
}
{
  server = {};
  const r = await call({ op: "pets.update", id: "PET-404", changes: { name: "New" } });
  ok(r.status === 404 && r.body.reason === "not-found", "updating a missing animal → 404");
}

/* ---- 3. reports ----------------------------------------------------- */

console.log("api/data — reports");

{
  server = {};
  const r = await call({ op: "reports.upsert", report: { id: "VC-1", petId: "PET-1", status: "confirmed", vetHidden: true } });
  const row = JSON.parse(lastSupabase().init.body);
  ok(r.status === 200, "reports.upsert answers 200");
  ok(row.status === "pending", "a new report is always filed pending");
  ok(row.data.vetHidden === false, "a new report is never pre-hidden");
  ok(row.pet_id === "PET-1", "the report is filed under its animal");
  ok(row.owner_uid === UID, "the report is filed under the verified uid");
}
{
  server = {};
  const r = await call({ op: "reports.upsert", report: { id: "VC-2", status: "pending" } });
  ok(r.status === 400 && r.body.reason === "arg", "a report without an animal is refused");
}
{
  server = { vet: false, admin: false };
  const r = await call({ op: "reports.listAll" });
  ok(r.status === 403 && r.body.reason === "forbidden", "a plain owner cannot read the whole queue");
}
{
  server = { vet: true, get: () => [{ data: { id: "VC-3" } }] };
  const r = await call({ op: "reports.listAll" });
  ok(r.status === 200 && r.body.items.length === 1, "an approved vet reads the queue");
  ok(!lastSupabase().url.includes("owner_uid=eq."), "the vet queue is not scoped to one owner");
}
{
  server = { admin: false, vet: false, get: () => [{ data: { id: "VC-4", ownerUid: "someone-else" } }] };
  const r = await call({ op: "reports.get", id: "VC-4" });
  ok(r.status === 403 && r.body.reason === "forbidden", "another owner's report is not readable");
}
{
  server = { get: () => [{ data: { id: "VC-5", ownerUid: UID, status: "pending" } }] };
  const r = await call({ op: "reports.hide", id: "VC-5", changes: { vetHidden: true, status: "confirmed" } });
  const row = JSON.parse(lastSupabase().init.body);
  ok(r.status === 200, "the owner can hide their own report");
  ok(row.data.vetHidden === true, "hiding keeps the flag it was asked for");
  ok(row.data.status === "pending", "hiding cannot also confirm a report");
}
{
  /* The vet who hides a report is never its owner: the read-merge-write used to
     be scoped to the caller, so every hide of someone else's report was a 404
     and the card came straight back on the next render. */
  server = { vet: true, get: () => [{ data: { id: "VC-8", ownerUid: "someone-else", status: "pending" } }] };
  const r = await call({ op: "reports.hide", id: "VC-8", changes: { vetHidden: true } });
  const row = JSON.parse(lastSupabase().init.body);
  ok(r.status === 200, "an approved vet hides another owner's report");
  ok(row.data.vetHidden === true, "the hide reaches the primary store");
  ok(row.owner_uid === "someone-else" && row.data.ownerUid === "someone-else",
    "hiding keeps the report filed under its real owner");
}
{
  server = { vet: false, admin: false, get: () => [{ data: { id: "VC-9", ownerUid: "someone-else" } }] };
  const r = await call({ op: "reports.hide", id: "VC-9", changes: { vetHidden: true } });
  ok(r.status === 403 && r.body.reason === "forbidden", "a plain owner cannot hide someone else's report");
}
{
  server = { vet: false };
  const r = await call({ op: "reports.vetAct", id: "VC-6", changes: { status: "confirmed" } });
  ok(r.status === 403, "only a vet may record a verdict");
}
{
  server = { vet: true, get: () => [{ data: { id: "VC-7", ownerUid: "x", status: "pending" } }] };
  const r = await call({ op: "reports.vetAct", id: "VC-7", changes: { status: "confirmed", vetName: "Dr Rao", note: "ok", petId: "PET-EVIL" } });
  const row = JSON.parse(lastSupabase().init.body);
  ok(r.status === 200, "a vet records a verdict");
  ok(row.data.status === "confirmed" && row.data.vetName === "Dr Rao", "the verdict is stored");
  ok(row.data.petId === undefined, "a verdict cannot re-file the report under another animal");
  ok(typeof row.data.vetAt === "string", "the verdict is timestamped");
}

/* ---- 4. vet registrations ------------------------------------------- */

console.log("api/data — vet registrations");

{
  server = {};
  const r = await call({ op: "applications.upsert", application: { id: UID, name: "Dr A" } });
  const row = JSON.parse(lastSupabase().init.body);
  ok(r.status === 200, "an applicant files their own paperwork");
  ok(row.status === "pending", "a self-filed registration is pending");
  ok(row.owner_uid === UID, "the registration belongs to the verified uid");
}
{
  server = {};
  const r = await call({ op: "applications.upsert", application: { id: "uid-victim" } });
  ok(r.status === 403, "nobody can file paperwork as another uid");
}
{
  server = { admin: false };
  const r = await call({ op: "applications.list" });
  ok(r.status === 403 && r.body.reason === "forbidden", "the approval queue is admin-only");
}
{
  server = { admin: true, get: () => [{ data: { id: "uid-2", status: "pending" } }] };
  const r = await call({ op: "applications.setStatus", id: "uid-2", status: "approved" });
  const row = JSON.parse(lastSupabase().init.body);
  ok(r.status === 200 && row.status === "approved", "an admin approves a registration");
  ok(typeof row.data.reviewer === "string", "the reviewer is recorded");
}
{
  server = { admin: true };
  const r = await call({ op: "applications.setStatus", id: "uid-2", status: "self-approved" });
  ok(r.status === 400 && r.body.reason === "arg", "an unknown verdict is refused");
}
{
  server = { admin: true, get: () => [{ data: { id: "uid-3", ownerUid: "uid-3", status: "pending" } }] };
  const r = await call({ op: "applications.hide", id: "uid-3", changes: { vetHidden: true } });
  const row = JSON.parse(lastSupabase().init.body);
  ok(r.status === 200 && row.data.vetHidden === true, "an admin hides a registration from the queue");
  ok(row.status === "pending" && row.owner_uid === "uid-3",
    "hiding keeps the decision and the applicant's record");
}
{
  server = { admin: false, vet: true };
  const r = await call({ op: "applications.hide", id: "uid-4", changes: { vetHidden: true } });
  ok(r.status === 403 && r.body.reason === "forbidden", "only an admin may hide a registration");
}

/* ---- 5. wiring in the browser --------------------------------------- */

console.log("wiring — Supabase primary, Firestore backup");

const store = readFileSync(new URL("../js/store.js", import.meta.url), "utf8");
const config = readFileSync(new URL("../js/config.js", import.meta.url), "utf8");
const remote = readFileSync(new URL("../js/remote.js", import.meta.url), "utf8");
const schema = readFileSync(new URL("../supabase/schema.sql", import.meta.url), "utf8");

ok(/export const DATA_SOURCE = "supabase"/.test(config), "the forward switch says Supabase first");
{
  const primary = store.indexOf('sb("pets.upsert"');
  const backup = store.indexOf('f.doc(f.db, "pets", pet.id)');
  ok(primary > 0 && backup > primary, "a new animal reaches Supabase before Firestore");
}
{
  const primary = store.indexOf('sb("reports.upsert"');
  const backup = store.indexOf('f.doc(f.db, "reports", id)');
  ok(primary > 0 && backup > primary, "a report reaches Supabase before Firestore");
}
ok(/async function mirrorRef/.test(store) && /setDoc\(ref, record/.test(store),
  "the backup is written under the record's own id, with no unauthorised lookup");
ok(/mirrorUpdate\("pets"/.test(store),
  "a pet edited from the primary is copied to the backup too");
ok(/queueOp\("pets.upsert"/.test(store), "a failed primary write is queued for replay");
ok(/queueOp\("reports.upsert"/.test(store), "a failed primary report write is queued too");
ok(/sb\("reports\.hide"/.test(store), "the vet panel hides a report instead of deleting it");
ok(/sb\("applications\.hide"/.test(store), "a registration is hidden, never deleted outright");
ok(!/applications\.delete/.test(store), "the panel no longer calls the destructive delete");
ok(/queueOp\("reports\.hide"/.test(store) && /queueOp\("applications\.hide"/.test(store),
  "a hide that the primary refused is queued for replay");
ok(/!a\.vetHidden/.test(store), "hidden registrations are kept out of the approval queue");
ok(/flushOutbox\(token\)/.test(store), "a successful call replays what was missed");
ok(/const items = \(await sb\("reports.listMine"\)\)\.items/.test(store), "reports are read from Supabase first");
ok(/fromBackup\(\)/.test(store), "Firestore is still read when the primary cannot answer");
ok(/if \(!remote\.length\)/.test(store), "an empty primary pulls the backup's records up");
ok(/function mirror\(/.test(store), "every primary write is copied into Firestore");
ok(/LS_OUTBOX/.test(remote) && /localStorage/.test(remote), "the outbox survives a reload");
ok(/MAX_OUTBOX/.test(remote), "the outbox is bounded");
ok(/DATA_SOURCE === "supabase"/.test(remote), "one flag switches primary and backup");
ok(/Authorization: `Bearer \$\{token\}`/.test(remote), "the browser authenticates with its Firebase token");
ok(!/sb_secret|service_role/.test(remote + store), "no database secret is shipped to the browser");

/* ---- 6. schema ------------------------------------------------------ */

console.log("schema — the four app tables are locked down");

for (const table of ["pets", "reports", "applications", "admins"]) {
  ok(new RegExp(`create table if not exists public\\.${table}`).test(schema), `public.${table} exists`);
  ok(new RegExp(`alter table public\\.${table}\\s+enable row level security`).test(schema),
    `public.${table} has RLS on`);
  ok(new RegExp(`revoke all on public\\.${table}\\s+from anon, authenticated`).test(schema),
    `public.${table} grants the public roles nothing`);
}
ok(/data\s+jsonb not null/.test(schema), "records are stored whole in a jsonb column");
ok(/pets_owner_created_idx/.test(schema) && /reports_owner_created_idx/.test(schema),
  "the queries the app makes are indexed");
ok(!/create policy[^;]*on public\.(pets|reports|applications)/.test(schema),
  "no policy opens the app tables to a browser key");

/* ---- 7. the outbox (js/remote.js, running for real) ------------------ */

console.log("remote.js — the outbox that keeps both databases in step");

const ls = {
  data: new Map(),
  getItem(k) { return this.data.has(k) ? this.data.get(k) : null; },
  setItem(k, v) { this.data.set(k, String(v)); },
  removeItem(k) { this.data.delete(k); },
};
global.localStorage = ls;

const realFetch = global.fetch;
let remoteReplies = [];
let remoteCalls = [];
global.fetch = async (url, init = {}) => {
  remoteCalls.push({ url: String(url), init });
  const next = remoteReplies.shift();
  if (next === "offline") throw new Error("offline");
  return { ok: next?.ok !== false, status: next?.status ?? 200, json: async () => next?.body ?? { ok: true } };
};

ok(supabasePrimary() === true, "the app is configured with Supabase first");

{
  remoteReplies = [{ ok: true, body: { ok: true, items: [{ id: "PET-1" }] } }];
  const data = await sbCall("tkn", "pets.list");
  const sent = remoteCalls.at(-1);
  ok(sent.url === "/api/data", "the browser calls the API route, not Supabase directly");
  ok(sent.init.headers.Authorization === "Bearer tkn", "the account token travels in the header");
  ok(JSON.parse(sent.init.body).op === "pets.list", "the operation travels in the body");
  ok(data.items[0].id === "PET-1", "the answer is handed back to the store");
}
{
  remoteReplies = ["offline"];
  let caught = null;
  try { await sbCall("tkn", "pets.list"); } catch (e) { caught = e; }
  ok(caught && caught.reason === "network", "an unreachable API is reported as a network failure");
}
{
  remoteReplies = [{ ok: false, status: 403, body: { ok: false, reason: "forbidden" } }];
  let caught = null;
  try { await sbCall("tkn", "reports.listAll"); } catch (e) { caught = e; }
  ok(caught && caught.reason === "forbidden", "a refusal is reported instead of looking like success");
}
{
  ls.data.clear();
  queueOp("pets.upsert", { pet: { id: "PET-7" } });
  queueOp("pets.upsert", { pet: { id: "PET-7" } });
  ok(pendingOps() === 1, "the same change queued twice is kept once");

  remoteReplies = [{ ok: true, body: { ok: true } }];
  const sent = await flushOutbox("tkn");
  ok(sent === 1 && pendingOps() === 0, "a replay clears the queue once the primary answers");
}
{
  ls.data.clear();
  queueOp("reports.upsert", { report: { id: "VC-9" } });
  remoteReplies = ["offline"];
  const sent = await flushOutbox("tkn");
  ok(sent === 0 && pendingOps() === 1, "a replay that fails keeps the change for next time");
  ok(await flushOutbox("") === 0 && pendingOps() === 1, "a signed-out replay sends nothing");
}
{
  ls.data.clear();
  queueOp("reports.hide", { id: "VC-STALE", changes: { vetHidden: true } });
  remoteReplies = [{ ok: false, status: 403, body: { ok: false, reason: "forbidden" } }];
  const sent = await flushOutbox("tkn");
  ok(sent === 0 && pendingOps() === 0, "a refused change is dropped instead of blocking the queue");
}
{
  ls.data.clear();
  queueOp("reports.hide", { id: "VC-TRANSIENT", changes: { vetHidden: true } });
  remoteReplies = [{ ok: false, status: 503, body: { ok: false, reason: "upstream" } }];
  await flushOutbox("tkn");
  ok(pendingOps() === 1, "a provider error keeps the change for the next replay");
  ls.data.clear();
}
{
  ls.data.clear();
  for (let i = 0; i < 45; i += 1) queueOp("pets.upsert", { pet: { id: `PET-${i}` } });
  ok(pendingOps() <= 40, "the queue is bounded so a long outage cannot fill the browser");
  ls.data.clear();
}

global.fetch = realFetch;

/* ---- result --------------------------------------------------------- */

console.log(`\n${pass} checks passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

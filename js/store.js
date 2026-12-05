// VETSCAN 360 — storage layer
// USE_FIREBASE=false → localStorage (works offline, zero setup)
// USE_FIREBASE=true  → Firestore (multi-device, vet confirms from another browser)
// Both expose the same API, so flipping the flag changes nothing else.
//
// Every report and every device reading belongs to ONE pet. The matching rules
// live in js/pets.js; nothing here hands out a reading without proving it
// belongs to the animal being screened.
// ------------------------------------------------------------------

import { USE_FIREBASE, READINGS_SOURCE, DATA_SOURCE, firebaseConfig, ADMIN_EMAIL } from "./config.js";
import { normalizeSpecies, pickReadingForPet, readingBelongsToPet, tsMillis } from "./pets.js";
import { sbCall, queueOp, flushOutbox, supabasePrimary } from "./remote.js";

const LS_KEY = "vetscan360.reports";
const LS_READINGS = "vetscan360.readings";
const LS_PETS = "vetscan360.pets";
const LOCAL_OWNER = "local";

const readLS = (k, fallback) => {
  try { return JSON.parse(localStorage.getItem(k)) ?? fallback; }
  catch { return fallback; }
};
const writeLS = (k, v) => localStorage.setItem(k, JSON.stringify(v));

let fb = null; // { db, auth, au, ...firestore module }

async function fbInit() {
  if (fb || !USE_FIREBASE) return fb;
  const appMod = await import("https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js");
  const fsMod  = await import("https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js");
  const auMod  = await import("https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js");
  const app = appMod.initializeApp(firebaseConfig);
  fb = { db: fsMod.getFirestore(app), auth: auMod.getAuth(app), au: auMod, ...fsMod };
  return fb;
}

export const isLive = () => USE_FIREBASE;

/* ============================================================
   Two databases, one record
   ------------------------------------------------------------
   Supabase is the primary store for pets, reports and vet
   registrations. Every write goes there first and is copied into
   Firestore; if Supabase cannot be reached the write goes to
   Firestore and is queued in js/remote.js, then replayed on the
   next successful call. Reads ask Supabase first and fall back to
   Firestore, so the app keeps working while either is down and
   both end up holding every record.
   ============================================================ */
const sbOn = () => supabasePrimary();

/* One call to /api/data, plus a replay of anything Supabase missed. */
async function sb(op, args = {}) {
  const token = (await firebaseIdToken()) || "";
  if (!token) throw new Error("Sign in to reach the primary store.");
  const data = await sbCall(token, op, args);
  flushOutbox(token).catch(() => {});
  return data;
}

/* Copy one record into Firestore. Best effort on purpose: the primary already
   has it, so a failure here is a delayed copy, never a lost record. */
async function mirror(collectionName, record, docId = "") {
  try {
    const f = await fbInit();
    if (docId) {
      await f.setDoc(f.doc(f.db, collectionName, String(docId)), record, { merge: true });
      return;
    }
    const doc = await findDocByField(f, collectionName, "id", record.id);
    if (doc) await f.setDoc(doc.ref, record, { merge: true });
    else await f.addDoc(f.collection(f.db, collectionName), record);
  } catch { /* the backup lags; Supabase still has the record */ }
}

/* Firestore reports store createdAt as a server timestamp, a copy made from
   Supabase has an ISO string — sort both by real time, not by shape. */
const newestFirst = (a, b) => (tsMillis(b?.createdAt) ?? 0) - (tsMillis(a?.createdAt) ?? 0);

/* Pets, reports and lookups all carry this one key, so a single equality
   filter scopes them — no full-collection scans, no composite indexes. */
export const ownerKey = (u = getUser()) => u?.uid || u?.email || LOCAL_OWNER;

/* A document is found by its own `id` field (the app's human-readable code),
   never by loading the collection and filtering in the browser. */
async function findDocByField(f, collectionName, field, value) {
  const snap = await f.getDocs(
    f.query(f.collection(f.db, collectionName), f.where(field, "==", value), f.limit(1))
  );
  return snap.empty ? null : snap.docs[0];
}

/* ============================================================
   Pets — the record a screening and a reading hang off.
   Signed out: kept in this browser. Signed in: in the pets
   collection under ownerKey = uid, so every device sees them.
   ============================================================ */
const newPetId = () =>
  "PET-" + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 6).toUpperCase();

const cleanText = (v, max) => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, max);

function petRecord(pet) {
  return {
    id: pet.id,
    ownerKey: pet.ownerKey,
    ownerUid: pet.ownerUid || null,
    ownerEmail: pet.ownerEmail || null,
    name: pet.name,
    species: pet.species,
    breed: pet.breed || "",
    sex: pet.sex || "unknown",
    deviceId: pet.deviceId || "",
    createdAt: pet.createdAt,
    archived: !!pet.archived,
  };
}

/** Add an animal. Its species can never be changed silently later. */
export async function createPet({ name, species, breed = "", sex = "unknown", deviceId = "" } = {}) {
  const clean = cleanText(name, 40);
  if (!clean) throw new Error("Give the animal a name — its reports and readings are filed under it.");
  const sp = normalizeSpecies(species);
  if (!sp) throw new Error("Choose the species: cow (cattle), dog or cat.");

  const u = getUser();
  const pet = petRecord({
    id: newPetId(),
    ownerKey: ownerKey(u),
    ownerUid: u?.uid || null,
    ownerEmail: u?.email || null,
    name: clean,
    species: sp,
    breed: cleanText(breed, 40),
    sex: ["male", "female", "unknown"].includes(sex) ? sex : "unknown",
    deviceId: cleanText(deviceId, 32).toUpperCase(),
    createdAt: new Date().toISOString(),
  });

  if (USE_FIREBASE && u?.uid) {
    if (sbOn()) {
      try {
        await sb("pets.upsert", { pet });
        await mirror("pets", pet);
        return pet;
      } catch { /* Firestore keeps it and the outbox replays it below */ }
      const f = await fbInit();
      await f.addDoc(f.collection(f.db, "pets"), pet);
      queueOp("pets.upsert", { pet });
      return pet;
    }
    const f = await fbInit();
    await f.addDoc(f.collection(f.db, "pets"), pet);
    return pet;
  }
  const all = readLS(LS_PETS, []);
  all.unshift(pet);
  writeLS(LS_PETS, all);
  return pet;
}

/* Local animals are kept too: someone can screen before signing in, and those
   records must not disappear the moment they sign in. Remote wins on a clash. */
function mergePets(remote, local) {
  const byId = new Map();
  for (const pet of local) byId.set(pet.id, pet);
  for (const pet of remote) byId.set(pet.id, pet);
  return [...byId.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

/** Every animal this account can screen, oldest first. */
export async function listPets() {
  const local = readLS(LS_PETS, []).filter((p) => !p.archived);
  const u = getUser();
  if (USE_FIREBASE && u?.uid) {
    const fromBackup = async () => {
      const f = await fbInit();
      const snap = await f.getDocs(
        f.query(f.collection(f.db, "pets"), f.where("ownerKey", "==", u.uid))
      );
      return snap.docs.map((d) => d.data()).filter((p) => !p.archived);
    };

    if (sbOn()) {
      try {
        const remote = ((await sb("pets.list")).items || []).filter((p) => !p.archived);
        /* First load after switching databases: the animals filed while
           Firestore was the only store are pushed up here, so a change of
           primary never looks like losing everything. */
        if (!remote.length) {
          const backup = await fromBackup().catch(() => []);
          for (const pet of backup.slice(0, 50)) await sb("pets.upsert", { pet }).catch(() => {});
          if (backup.length) return mergePets(backup, local);
        }
        return mergePets(remote, local);
      } catch { /* Supabase down: answer from the backup below */ }
    }
    try {
      return mergePets(await fromBackup(), local);
    } catch {
      return local; // offline, or rules not deployed yet: local animals still work
    }
  }
  return local;
}

/** One animal by its id, or null. */
export async function getPet(id) {
  const key = String(id ?? "").trim();
  if (!key) return null;
  const all = await listPets();
  return all.find((p) => p.id === key) || null;
}

/** Edit the fields a person may change. A pet's species is fixed on purpose. */
export async function updatePet(id, patch = {}) {
  const changes = {};
  if (patch.name !== undefined) {
    const name = cleanText(patch.name, 40);
    if (!name) throw new Error("The animal needs a name.");
    changes.name = name;
  }
  if (patch.deviceId !== undefined) changes.deviceId = cleanText(patch.deviceId, 32).toUpperCase();
  if (patch.breed !== undefined) changes.breed = cleanText(patch.breed, 40);
  if (patch.sex !== undefined) {
    changes.sex = ["male", "female", "unknown"].includes(patch.sex) ? patch.sex : "unknown";
  }
  if (!Object.keys(changes).length) return;

  const u = getUser();
  if (USE_FIREBASE && u?.uid) {
    if (sbOn()) {
      try {
        await sb("pets.update", { id, changes });
        const f = await fbInit();
        const doc = await findDocByField(f, "pets", "id", id);
        if (doc) await f.updateDoc(doc.ref, changes);
        return;
      } catch { /* Supabase down: backup and replay below */ }
    }
    try {
      const f = await fbInit();
      const doc = await findDocByField(f, "pets", "id", id);
      if (doc) {
        await f.updateDoc(doc.ref, changes);
        if (sbOn()) queueOp("pets.update", { id, changes });
        return;
      }
    } catch { /* fall through to this browser's copy */ }
  }
  const all = readLS(LS_PETS, []);
  const pet = all.find((p) => p.id === id);
  if (pet) { Object.assign(pet, changes); writeLS(LS_PETS, all); }
}

/** Archive an animal. Its reports and readings stay readable. */
export async function deletePet(id) {
  const u = getUser();
  if (USE_FIREBASE && u?.uid) {
    if (sbOn()) {
      try {
        await sb("pets.update", { id, changes: { archived: true } });
      } catch { /* Supabase down: archive in the backup and replay */ }
    }
    try {
      const f = await fbInit();
      const doc = await findDocByField(f, "pets", "id", id);
      if (doc) await f.updateDoc(doc.ref, { archived: true });
      if (sbOn()) queueOp("pets.update", { id, changes: { archived: true } });
    } catch { /* still archive the local copy */ }
  }
  const all = readLS(LS_PETS, []);
  const pet = all.find((p) => p.id === id);
  if (pet) { pet.archived = true; writeLS(LS_PETS, all); }
}

/* ============================================================
   Reports
   ============================================================ */

/** Save a screening report against one animal. Returns {id, record}. */
export async function saveReport(report) {
  if (!report || !report.petId) {
    throw new Error("A report must belong to an animal. Choose or add the animal first.");
  }
  const id = report.id || ("VC-" + Date.now().toString(36).toUpperCase());
  const u = getUser();
  const record = {
    ...report,
    id,
    ownerKey: ownerKey(u),
    ownerUid: u?.uid || null,
    ownerEmail: u?.email || null,
    vetHidden: false,
    status: "pending",
    createdAt: new Date().toISOString(),
  };

  if (USE_FIREBASE) {
    if (sbOn()) {
      try {
        await sb("reports.upsert", { report: record });
        await mirror("reports", record);
        return { id, record };
      } catch { /* Firestore keeps it and the outbox replays it */ }
      const f = await fbInit();
      await f.addDoc(f.collection(f.db, "reports"), { ...record, createdAt: f.serverTimestamp() });
      queueOp("reports.upsert", { report: record });
      return { id, record };
    }
    const f = await fbInit();
    await f.addDoc(f.collection(f.db, "reports"), { ...record, createdAt: f.serverTimestamp() });
    return { id, record };
  }
  const all = readLS(LS_KEY, []);
  all.unshift(record);
  writeLS(LS_KEY, all);
  return { id, record };
}

/** All reports, newest first (the vet queue needs every owner's reports). */
export async function listReports() {
  if (USE_FIREBASE) {
    const fromBackup = async () => {
      const f = await fbInit();
      const snap = await f.getDocs(f.collection(f.db, "reports"));
      return snap.docs.map((d) => d.data()).sort(newestFirst);
    };
    if (sbOn()) {
      try { return (await sb("reports.listAll")).items || []; }
      catch { /* not an approved vet yet, or Supabase is down */ }
    }
    return fromBackup();
  }
  return readLS(LS_KEY, []);
}

/** Reports visible in the Vet panel queue (excludes vet-dismissed items). */
export async function listVetReports() {
  const all = await listReports();
  return all.filter((r) => !r.vetHidden);
}

/** Reports belonging to the currently signed-in user, newest first. */
export async function listMyReports() {
  const u = getUser();
  if (!u) return [];
  if (USE_FIREBASE) {
    const fromBackup = async () => {
      const f = await fbInit();
      const found = new Map();
      const queries = [f.query(f.collection(f.db, "reports"), f.where("ownerKey", "==", ownerKey(u)))];
      if (u.uid) queries.push(f.query(f.collection(f.db, "reports"), f.where("ownerUid", "==", u.uid)));
      for (const q of queries) {
        const snap = await f.getDocs(q);
        snap.docs.forEach((d) => { const r = d.data(); found.set(r.id || d.id, r); });
      }
      return [...found.values()].sort(newestFirst);
    };

    if (sbOn()) {
      try {
        const items = (await sb("reports.listMine")).items || [];
        if (items.length) return items;
        /* Empty on the primary: push up the reports filed before the switch. */
        const backup = await fromBackup().catch(() => []);
        for (const report of backup.slice(0, 50)) await sb("reports.upsert", { report }).catch(() => {});
        return backup;
      } catch { /* Supabase down: answer from the backup */ }
    }
    try {
      return await fromBackup();
    } catch { /* fall through to this browser's copy */ }
  }
  const all = readLS(LS_KEY, []);
  return all.filter((r) =>
    (u.uid && r.ownerUid === u.uid) ||
    (u.email && r.ownerEmail === u.email)
  );
}

/** One animal's timeline, newest first. */
export async function listPetReports(petId) {
  const key = String(petId ?? "").trim();
  if (!key) return [];
  const all = await listMyReports();
  return all.filter((r) => r.petId === key);
}

/** Look a report up by its shared code. */
export async function getReport(id) {
  const key = String(id ?? "").trim();
  if (!key) return null;
  if (USE_FIREBASE) {
    if (sbOn()) {
      try { return (await sb("reports.get", { id: key })).item || null; }
      catch { /* not the owner, or Supabase is down: try the backup */ }
    }
    try {
      const f = await fbInit();
      const doc = await findDocByField(f, "reports", "id", key);
      return doc ? doc.data() : null;
    } catch { /* fall through */ }
  }
  return readLS(LS_KEY, []).find((r) => r.id === key) || null;
}

/** Vet action: confirm or request an in-person visit. */
export async function vetAct(id, { status, vetName, note }) {
  if (!["confirmed", "visit"].includes(status)) throw new Error("Unknown vet decision.");
  const patch = { status, vetName, note: String(note ?? "").slice(0, 500) };
  if (USE_FIREBASE) {
    if (sbOn()) {
      try {
        await sb("reports.vetAct", { id, changes: patch });
        const f = await fbInit();
        const doc = await findDocByField(f, "reports", "id", id);
        if (doc) await f.updateDoc(doc.ref, { ...patch, vetAt: f.serverTimestamp() });
        return;
      } catch { /* the mirror is retried through the backup below */ }
    }
    const f = await fbInit();
    const doc = await findDocByField(f, "reports", "id", id);
    if (!doc) throw new Error("Report not found");
    await f.updateDoc(doc.ref, { ...patch, vetAt: f.serverTimestamp() });
    return;
  }
  const all = readLS(LS_KEY, []);
  const r = all.find((x) => x.id === id);
  if (!r) throw new Error("Report not found");
  Object.assign(r, patch, { vetAt: new Date().toISOString() });
  writeLS(LS_KEY, all);
}

/**
 * Soft-hide a report from the vet panel queue, keeping the owner's history whole.
 *
 * Both databases must agree: the queue is read from Supabase first, so a hide
 * that only reached the Firestore copy came straight back. A failure now queues
 * the change for replay instead of throwing out of the click handler (which
 * left the × button dead and the card in place).
 * Returns true when at least one store accepted it.
 */
export async function deleteReport(id) {
  const key = String(id ?? "").trim();
  if (!key) return false;
  if (USE_FIREBASE) {
    let primary = false;
    if (sbOn()) {
      try {
        await sb("reports.hide", { id: key, changes: { vetHidden: true } });
        primary = true;
      } catch { /* Supabase down or refused: ask the backup, replay later */ }
    }
    let backup = false;
    try {
      const f = await fbInit();
      const doc = await findDocByField(f, "reports", "id", key);
      if (doc) {
        await f.updateDoc(doc.ref, { vetHidden: true });
        backup = true;
      }
    } catch { /* rules or network refused: the primary copy decides */ }
    if (!primary && sbOn()) queueOp("reports.hide", { id: key, changes: { vetHidden: true } });
    return primary || backup;
  }
  const all = readLS(LS_KEY, []);
  const target = all.find((x) => x.id === key);
  if (!target) return false;
  target.vetHidden = true;
  writeLS(LS_KEY, all);
  return true;
}

/* ============================================================
   Device readings (Tier 2 hardware)
   ============================================================ */

/* The signed-in account's Firebase token, or "" when there is none. */
async function firebaseIdToken() {
  if (!USE_FIREBASE) return "";
  try {
    const f = await fbInit();
    return (await f?.auth?.currentUser?.getIdToken?.()) || "";
  } catch { return ""; }
}

/* Readings live in Supabase, written by the collar with the public anon key.
   The table grants that key INSERT and nothing else, so this app reads through
   /api/readings: it checks the Firebase token above and queries with the
   service role, and no database key is ever shipped to the browser.

   `scope` ({petId, deviceId}) is the animal whose readings we want. It is sent
   to the server so the database picks the rows: pulling the newest rows of
   every collar and filtering here left the pet's own reading outside the
   window once a few collars were pushing. */
async function listReadingsFromSupabase(limit = 25, scope = null) {
  const token = await firebaseIdToken();
  if (!token) throw new Error("Sign in to read live readings.");
  const params = new URLSearchParams({ limit: String(limit) });
  if (scope?.petId) params.set("pet", scope.petId);
  if (scope?.deviceId) params.set("device", scope.deviceId);
  const res = await fetch(`/api/readings?${params}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`The readings feed answered ${res.status}.`);
  const data = await res.json();
  return Array.isArray(data?.readings) ? data.readings : [];
}

async function listReadings(limit = 25, scope = null) {
  // USE_FIREBASE=false is the offline demo: there is no backend to ask, and
  // the demo harness stores its readings in this browser.
  if (READINGS_SOURCE === "supabase" && USE_FIREBASE) return listReadingsFromSupabase(limit, scope);
  if (USE_FIREBASE) {
    const f = await fbInit();
    const q = f.query(f.collection(f.db, "readings"), f.orderBy("ts", "desc"), f.limit(limit));
    const snap = await f.getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  }
  return readLS(LS_READINGS, []).slice(0, limit);
}

/**
 * The newest reading that belongs to THIS pet and is recent enough to use.
 *
 * This replaces a version that returned the newest reading in the whole
 * database, which is how a cow's temperature reached a dog's screening. The
 * reading must now match the pet by petId or by the pet's device ID, its
 * species must agree, and it must be newer than the freshness window.
 *
 * Callers MUST check `ok`; a null `reading` with a `reason` is the normal,
 * expected answer when no device is attached.
 *
 * @returns {Promise<{ok: boolean, reading: object|null, reason: string, at: number|null, temp: number|null}>}
 */
export async function getLatestReading(opts = {}) {
  const pet = opts.pet || (opts.petId ? await getPet(opts.petId) : null);
  const scope = pet || (opts.petId || opts.deviceId
    ? { id: opts.petId || "", species: opts.species || null, deviceId: opts.deviceId || "" }
    : null);
  if (!scope) return { ok: false, reading: null, reason: "no-pet", at: null, temp: null };

  const readings = await listReadings(Number(opts.limit) || 25, {
    petId: scope.id || "",
    deviceId: scope.deviceId || "",
  });
  return pickReadingForPet(readings, scope, { maxAgeMinutes: opts.maxAgeMinutes });
}

/** Recent readings that belong to one animal, newest first. */
export async function listPetReadings(petId, limit = 50) {
  const pet = await getPet(petId);
  if (!pet) return [];
  let readings = [];
  try {
    readings = await listReadings(limit, { petId: pet.id, deviceId: pet.deviceId });
  } catch { return []; }
  return readings.filter((r) => readingBelongsToPet(r, pet, { maxAgeMinutes: 60 * 24 * 30 }).ok);
}

/**
 * Store a reading. Used by the demo harness and by anything replaying a device
 * payload. A temperature outside a living mammal's range is refused rather
 * than stored, so a sensor fault cannot poison a pet's history.
 */
export async function pushReading(reading) {
  const temp = Number(reading?.temp);
  if (!Number.isFinite(temp) || temp < 20 || temp > 50) {
    throw new Error("Reading rejected: a body temperature must be between 20 and 50 °C.");
  }
  const record = {
    temp: Math.round(temp * 100) / 100,
    species: normalizeSpecies(reading.species) || "",
    deviceId: cleanText(reading.deviceId || reading.device || "can360", 32).toUpperCase(),
    petId: reading.petId || null,
  };

  if (USE_FIREBASE) {
    const f = await fbInit();
    await f.addDoc(f.collection(f.db, "readings"), { ...record, ts: f.serverTimestamp() });
    return record;
  }
  const all = readLS(LS_READINGS, []);
  all.unshift({ ...record, ts: Date.now() });
  writeLS(LS_READINGS, all.slice(0, 50));
  return record;
}

/* ============================================================
   Accounts — screening works signed out; only SAVING needs one.
   USE_FIREBASE=false → local account book in this browser.
   USE_FIREBASE=true  → Firebase Auth (Email/Password).
   ============================================================ */
const LS_USER = "vetscan360.user";
const LS_ACCOUNTS = "vetscan360.accounts";

let authUser = null;
const authListeners = new Set();

const emitAuth = () =>
  authListeners.forEach((cb) => { try { cb(authUser); } catch { /* listener broke; ignore */ } });

export const getUser = () => authUser;

/** Subscribe to auth changes; fires immediately with the current user. */
export function onAuth(cb) { authListeners.add(cb); cb(authUser); return () => authListeners.delete(cb); }

function setAuthUser(u) {
  authUser = u;
  if (!USE_FIREBASE) writeLS(LS_USER, u); // Firebase keeps its own session
  emitAuth();
}

/* Passwords for local accounts are stored as SHA-256 (never in plain text). */
async function hashPw(pw, salt) {
  const data = new TextEncoder().encode(`${salt} ${pw}`);
  if (globalThis.crypto?.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", data);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  let h = 0; // last-resort demo fallback (non-secure context only)
  for (const ch of String(data)) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return `f${h}`;
}

const cleanEmail = (v) => String(v ?? "").trim().toLowerCase();

function validate(email, password) {
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("Enter a valid email address.");
  if (String(password ?? "").length < 6) throw new Error("Password must be at least 6 characters.");
}

/* Firebase Auth codes → something a user can act on. */
const fbAuthError = (e) => {
  const code = e?.code || "";
  return ({
    "auth/email-already-in-use": "That email already has an account. Sign in instead.",
    "auth/invalid-email": "Enter a valid email address.",
    "auth/weak-password": "Password must be at least 6 characters.",
    "auth/invalid-credential": "Email or password is wrong. Try again.",
    "auth/user-not-found": "No account with that email. Create one first.",
    "auth/wrong-password": "Password is wrong. Try again.",
    "auth/too-many-requests": "Too many attempts. Wait a moment and try again.",
    "auth/network-request-failed": "Network problem — check your connection and retry.",
    "auth/operation-not-allowed": "Email/password sign-in is not enabled yet: Firebase → Authentication → Sign-in method → Email/Password.",
    "auth/configuration-not-found": "Email/password sign-in is not enabled yet: Firebase → Authentication → Sign-in method → Email/Password.",
  })[code] || e?.message || "Something went wrong. Try again.";
};

/** Restore the session on page load (Firebase) or read the local one. */
export async function authInit() {
  if (USE_FIREBASE) {
    try {
      const f = await fbInit();
      f.au.onAuthStateChanged(f.auth, (u) => {
        authUser = u ? { email: u.email, uid: u.uid, via: "firebase" } : null;
        emitAuth();
      });
    } catch {
      authUser = null; // config/network problem — run signed out, app still works
      emitAuth();
    }
    return;
  }
  authUser = readLS(LS_USER, null);
  emitAuth();
}

export async function signIn(email, password) {
  const mail = cleanEmail(email);
  validate(mail, password);
  if (USE_FIREBASE) {
    try {
      const f = await fbInit();
      const cred = await f.au.signInWithEmailAndPassword(f.auth, mail, String(password));
      setAuthUser({ email: cred.user.email, uid: cred.user.uid, via: "firebase" });
      return getUser();
    } catch (e) { throw new Error(fbAuthError(e)); }
  }
  const acct = readLS(LS_ACCOUNTS, {})[mail];
  if (!acct) throw new Error("No account with that email. Create one first.");
  if (acct.hash !== (await hashPw(password, mail))) throw new Error("Password is wrong. Try again.");
  setAuthUser({ email: mail, via: "local" });
  return getUser();
}

export async function signUp(email, password) {
  const mail = cleanEmail(email);
  validate(mail, password);
  if (USE_FIREBASE) {
    try {
      const f = await fbInit();
      const cred = await f.au.createUserWithEmailAndPassword(f.auth, mail, String(password));
      setAuthUser({ email: cred.user.email, uid: cred.user.uid, via: "firebase" });
      return getUser();
    } catch (e) { throw new Error(fbAuthError(e)); }
  }
  const all = readLS(LS_ACCOUNTS, {});
  if (all[mail]) throw new Error("That email already has an account. Sign in instead.");
  all[mail] = { hash: await hashPw(password, mail), createdAt: new Date().toISOString() };
  writeLS(LS_ACCOUNTS, all);
  setAuthUser({ email: mail, via: "local" });
  return getUser();
}

export async function signOut() {
  if (USE_FIREBASE) {
    try { const f = await fbInit(); await f.au.signOut(f.auth); } catch { /* fall through */ }
  }
  setAuthUser(null);
}

/* Firestore stores serverTimestamp() as a {seconds} object, localStorage as an
   ISO string — render both the same way instead of showing "Invalid Date". */
const toDate = (v) => (v && typeof v === "object" && typeof v.seconds === "number")
  ? new Date(v.seconds * 1000)
  : new Date(v);

export function fmtDate(v) { const d = toDate(v); return isNaN(d) ? "" : d.toLocaleString(); }
export function fmtTime(v) { const d = toDate(v); return isNaN(d) ? "" : d.toLocaleTimeString(); }

/* ============================================================
   Vet registrations — never accepted automatically.
   A vet signs up, their licence documents are stored for review,
   the admins are emailed, and a human approves it from the Vet
   panel. Owners are not queued: their account is active at once.
   ============================================================ */
const LS_APPS = "vetscan360.applications";
const appDocId = (u) => u?.uid || u?.email || "";

export const adminEmailReady = () =>
  /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(ADMIN_EMAIL) && !ADMIN_EMAIL.startsWith("PASTE_");

/** Store a vet application (proof documents included) for admin review. */
export async function submitVetApplication(app) {
  const id = appDocId(getUser());
  if (!id) throw new Error("Sign in first, then submit your documents.");
  const record = { ...app, id, status: "pending", createdAt: new Date().toISOString() };
  if (USE_FIREBASE) {
    if (sbOn()) {
      try {
        await sb("applications.upsert", { application: record });
        await mirror("applications", record, id);
        return record;
      } catch { /* Firestore keeps it and the outbox replays it */ }
      const f = await fbInit();
      await f.setDoc(f.doc(f.db, "applications", id), record);
      queueOp("applications.upsert", { application: record });
      return record;
    }
    const f = await fbInit();
    await f.setDoc(f.doc(f.db, "applications", id), record);
    return record;
  }
  const all = readLS(LS_APPS, []);
  const i = all.findIndex((x) => x.id === id);
  if (i >= 0) all[i] = record; else all.unshift(record);
  writeLS(LS_APPS, all);
  return record;
}

/** The signed-in user's own application, if they registered as a vet. */
export async function getMyApplication() {
  const u = getUser();
  if (!u) return null;
  const id = appDocId(u);
  if (USE_FIREBASE) {
    if (sbOn()) {
      try { return (await sb("applications.get")).item || null; }
      catch { /* Supabase down: try the backup */ }
    }
    try {
      const f = await fbInit();
      const snap = await f.getDoc(f.doc(f.db, "applications", id));
      return snap.exists() ? snap.data() : null;
    } catch { return null; }
  }
  return readLS(LS_APPS, []).find((x) => x.id === id) || null;
}

/**
 * Everything waiting for a decision — the approval queue.
 * Readable by site admins only (firestore.rules); anyone else gets an empty
 * list instead of an unhandled permission error in the panel. Registrations
 * an admin has hidden are kept (both databases still hold them) but not listed.
 */
export async function listApplications() {
  if (USE_FIREBASE) {
    const fromBackup = async () => {
      const f = await fbInit();
      const snap = await f.getDocs(f.collection(f.db, "applications"));
      return snap.docs.map((d) => d.data())
        .filter((a) => !a.vetHidden)
        .sort((a, b) => (tsMillis(b?.createdAt) ?? 0) - (tsMillis(a?.createdAt) ?? 0));
    };
    if (sbOn()) {
      try {
        const items = (await sb("applications.list")).items || [];
        return items.filter((a) => !a.vetHidden);
      } catch { /* not an admin in Supabase yet, or it is down */ }
    }
    try { return await fromBackup(); } catch { return []; }
  }
  return readLS(LS_APPS, []).filter((a) => !a.vetHidden);
}

/** Approve or reject. Resolves {ok, error} instead of throwing into the UI. */
export async function setApplicationStatus(id, status, reviewer) {
  if (!["approved", "rejected"].includes(status)) return { ok: false, error: "Unknown decision." };
  const patch = { status, reviewer: reviewer || "Panel admin", reviewedAt: new Date().toISOString() };
  if (USE_FIREBASE) {
    if (sbOn()) {
      try {
        await sb("applications.setStatus", { id, status, reviewer: patch.reviewer });
        const f = await fbInit();
        await f.setDoc(f.doc(f.db, "applications", id), patch, { merge: true });
        return { ok: true };
      } catch { /* Supabase refused: the backup below decides */ }
    }
    try {
      const f = await fbInit();
      await f.updateDoc(f.doc(f.db, "applications", id), patch);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: "Only a site admin can approve registrations. " + (e?.message || "") };
    }
  }
  const all = readLS(LS_APPS, []);
  const a = all.find((x) => x.id === id);
  if (!a) return { ok: false, error: "Application not found." };
  Object.assign(a, patch);
  writeLS(LS_APPS, all);
  return { ok: true };
}

/**
 * Take a vet registration out of the approval queue.
 *
 * This is a soft hide, not a delete: the paperwork and the decision stay in
 * both databases, and the applicant's own record still answers the vet gate.
 * The queue simply stops listing it, so it can never be approved by accident.
 */
export async function deleteApplication(id) {
  const key = String(id ?? "").trim();
  if (!key) return false;
  if (USE_FIREBASE) {
    let primary = false;
    if (sbOn()) {
      try {
        await sb("applications.hide", { id: key, changes: { vetHidden: true } });
        primary = true;
      } catch { /* Supabase down or refused: ask the backup, replay later */ }
    }
    let backup = false;
    try {
      const f = await fbInit();
      await f.updateDoc(f.doc(f.db, "applications", key), { vetHidden: true });
      backup = true;
    } catch { /* rules or network refused: the primary copy decides */ }
    if (!primary && sbOn()) queueOp("applications.hide", { id: key, changes: { vetHidden: true } });
    return primary || backup;
  }
  const all = readLS(LS_APPS, []);
  const a = all.find((x) => x.id === key);
  if (!a) return false;
  a.vetHidden = true;
  writeLS(LS_APPS, all);
  return true;
}

/**
 * Email the site admins about a new vet registration.
 * Uses the free FormSubmit relay (no account, no cost). Set ADMIN_EMAIL in
 * js/config.js and click the one-time activation link it emails you; until
 * then the application still saves, only the email stays off.
 */
export async function notifyAdmins(subject, lines) {
  if (!adminEmailReady()) return { sent: false, reason: "no-admin-email" };
  try {
    const res = await fetch(`https://formsubmit.co/ajax/${encodeURIComponent(ADMIN_EMAIL)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ _subject: subject, message: lines.join("\n") }),
    });
    return { sent: res.ok, status: res.status };
  } catch { return { sent: false, reason: "network" }; }
}

// VETSCAN 360 — owner/farmer flow: animal → photo → readings → signs → report
import { SPECIES, CONDITIONS } from "./cards.js";
import { screen } from "./rules.js";
import { readingReasonText, speciesAgree } from "./pets.js";
import {
  saveReport, getReport, listMyReports, getLatestReading, isLive, getUser, onAuth,
  signIn, signUp, signOut, authInit, fmtDate, fmtTime, submitVetApplication,
  getMyApplication, notifyAdmins, createPet, listPets,
} from "./store.js";

const $ = (s) => document.querySelector(s);
const state = {
  species: null, pets: [], pet: null, photoData: null,
  tempC: null, hr: null, checked: new Set(), reading: null, lastOut: null,
};

/* Escape untrusted strings before they go near innerHTML. */
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
/* Photo comes from our own canvas, but a tampered store could hold anything. */
const safePhoto = (src) => typeof src === "string" && /^data:image\/(jpeg|png|webp|gif);base64,/.test(src) ? src : "";

/* ---------- step navigation ---------- */
function goto(step) {
  document.querySelectorAll(".step").forEach((el) => el.classList.remove("active"));
  $(`#step-${step}`).classList.add("active");
  window.scrollTo({ top: 0, behavior: "smooth" });
}
document.querySelectorAll("[data-goto]").forEach((b) =>
  b.addEventListener("click", () => goto(b.dataset.goto))
);

/* ---------- animal records ---------- */
function showPetErr(msg) {
  const el = $("#pet-err");
  if (!el) return;
  el.textContent = msg || "";
  el.hidden = !msg;
}

function showSaveErr(msg) {
  const el = $("#save-err");
  if (!el) return;
  el.textContent = msg || "";
  el.hidden = !msg;
}

/* Only animals of the chosen species can be screened, so a dog report can
   never be filed under a cow. */
function petsForSpecies() {
  return state.pets.filter((p) => speciesAgree(p.species, state.species));
}

function renderPetSelect() {
  const sel = $("#pet-select");
  if (!sel) return;
  const mine = petsForSpecies();
  sel.innerHTML = `<option value="">Choose an animal…</option>` + mine.map((p) =>
    `<option value="${esc(p.id)}">${esc(p.name)}${p.deviceId ? " · " + esc(p.deviceId) : ""}</option>`
  ).join("");
  sel.value = state.pet && mine.some((p) => p.id === state.pet.id) ? state.pet.id : "";
  if (!sel.value) state.pet = null;
}

function updatePetNote(note) {
  const el = $("#pet-note");
  if (!el) return;
  if (note) { el.textContent = note; return; }
  if (!state.pet) {
    el.textContent = petsForSpecies().length
      ? "Choose the animal this screening is for."
      : "No animal saved yet — add this one so its reports and device readings stay together.";
    return;
  }
  el.textContent = state.pet.deviceId
    ? `${state.pet.name} · device ${state.pet.deviceId}. Live readings are used only when they come from this device.`
    : `${state.pet.name} has no device linked. Type the temperature by hand, or add a device ID to read the ESP32.`;
}

async function loadPets() {
  try { state.pets = await listPets(); } catch { state.pets = []; }
  if (state.pet && !state.pets.some((p) => p.id === state.pet.id)) state.pet = null;
  renderPetSelect();
  updatePetNote();
}

$("#pet-select")?.addEventListener("change", (e) => {
  const id = e.target.value;
  state.pet = petsForSpecies().find((p) => p.id === id) || null;
  state.reading = null;
  showPetErr("");
  updatePetNote();
});

$("#pet-new")?.addEventListener("click", () => {
  const box = $("#pet-new-fields");
  const open = box.hidden;
  box.hidden = !open;
  $("#pet-new").setAttribute("aria-expanded", String(open));
  if (open) $("#pet-name").focus();
});

$("#pet-save")?.addEventListener("click", async () => {
  try {
    const pet = await createPet({
      name: $("#pet-name").value,
      species: state.species,
      deviceId: $("#pet-device").value,
    });
    state.pets.push(pet);
    state.pet = pet;
    $("#pet-name").value = "";
    $("#pet-device").value = "";
    $("#pet-new-fields").hidden = true;
    $("#pet-new").setAttribute("aria-expanded", "false");
    showPetErr("");
    renderPetSelect();
    updatePetNote(`Added ${pet.name}. Its reports and readings are filed under this animal.`);
    $("#pet-select").focus();
  } catch (err) {
    showPetErr(err.message);
  }
});

/* ---------- species ---------- */
async function selectSpecies(sp) {
  state.species = sp;
  state.pet = null;
  state.reading = null;
  state.checked = new Set();
  const s = SPECIES[sp];
  $("#species-chosen").textContent = s.label;
  $("#temp-hint").textContent = `Normal ${s.normalTemp[0]}–${s.normalTemp[1]} °C (${s.tempUnitNote})`;
  const save = $("#save-report");
  if (save) { save.disabled = false; save.textContent = "Save & Get Report ID"; }
  showSaveErr("");
  $("#share-row").hidden = true;
  $("#live-note").textContent = "";
  $("#pet-new-fields").hidden = true;
  $("#pet-new").setAttribute("aria-expanded", "false");
  buildSignChecklist();
  await loadPets();
  goto(2);
}
document.querySelectorAll("[data-species]").forEach((btn) =>
  btn.addEventListener("click", () => { selectSpecies(btn.dataset.species); })
);

/* ---------- photo ----------
   Two sources, one handler. "Take a Photo" clicks the input that carries
   `capture`, so a phone opens the camera; "Choose from Device" clicks a plain
   file input, which opens the gallery or a file picker. Keeping them apart is
   the whole point: one input with `capture` set never offers saved pictures.
   On a laptop or PC there is no camera to hand to, so both open a file picker
   and the photo can simply be picked from the device. */
function usePhotoFile(file) {
  if (!file) return;
  const err = $("#photo-err");
  if (err) { err.hidden = true; err.textContent = ""; }
  if (!/^image\//.test(file.type || "")) {
    if (err) { err.hidden = false; err.textContent = `"${file.name || "That file"}" is not an image. Choose a photo, or take one with the camera.`; }
    return;
  }
  // Downscale: keeps the stored image small enough for a database document.
  const img = new Image();
  const url = URL.createObjectURL(file);
  img.onload = () => {
    const max = 640;
    const scale = Math.min(1, max / Math.max(img.width, img.height));
    const c = document.createElement("canvas");
    c.width = Math.round(img.width * scale);
    c.height = Math.round(img.height * scale);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    state.photoData = c.toDataURL("image/jpeg", 0.6);
    $("#photo-preview").src = state.photoData;
    $("#photo-preview").width = c.width;
    $("#photo-preview").height = c.height;
    $("#photo-preview").hidden = false;
    $("#photo-empty").hidden = true;
    const cameraLabel = $("#photo-camera-label");
    if (cameraLabel) cameraLabel.textContent = "Retake Photo";
    URL.revokeObjectURL(url);
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    if (err) { err.hidden = false; err.textContent = "That picture could not be read. Try another photo."; }
  };
  img.src = url;
}

["#photo-input", "#photo-camera-input"].forEach((selector) => {
  const input = $(selector);
  if (!input) return;
  input.addEventListener("change", (e) => {
    usePhotoFile(e.target.files?.[0]);
    // Clearing lets the same picture be chosen again and still fire `change`.
    e.target.value = "";
  });
});

$("#photo-camera")?.addEventListener("click", () => $("#photo-camera-input")?.click());
$("#photo-choose")?.addEventListener("click", () => $("#photo-input")?.click());

/* ---------- vitals from the device ---------- */
/* A reading is only used for the animal it belongs to. If none matches, the
   owner is told why and types the value instead — never a silent wrong number. */
$("#use-live").addEventListener("click", async () => {
  const note = $("#live-note");
  if (!state.pet) {
    note.textContent = "Choose the animal first: a reading is only used for the animal it belongs to.";
    $("#pet-select").focus();
    return;
  }
  note.textContent = `Checking for a recent reading from ${state.pet.name}'s device…`;
  try {
    const pick = await getLatestReading({ pet: state.pet });
    if (!pick.ok) { note.textContent = readingReasonText(pick.reason, state.pet); return; }
    state.reading = pick.reading;
    state.tempC = pick.temp;
    $("#temp-input").value = pick.temp;
    note.textContent = `Reading from ${state.pet.name}'s device${pick.at ? " at " + new Date(pick.at).toLocaleTimeString() : ""}`;
  } catch {
    note.textContent = "Could not read the device feed. Sign in to read live readings, or type the value by hand.";
  }
});

/* ---------- sign checklist (photo evidence) ---------- */
function buildSignChecklist() {
  const mine = CONDITIONS.filter((c) => c.species === state.species);
  const seen = new Set();
  const items = [];
  mine.forEach((c) => c.signs.forEach((s) => {
    if (seen.has(s.id)) return;
    seen.add(s.id);
    items.push(s);
  }));
  $("#sign-list").innerHTML = items.map((s) => `
    <label class="check">
      <input type="checkbox" value="${s.id}">
      <span>${s.label}</span>
    </label>`).join("");
  $("#sign-list").querySelectorAll("input").forEach((cb) => {
    cb.addEventListener("change", () => {
      cb.checked ? state.checked.add(cb.value) : state.checked.delete(cb.value);
    });
  });
}

/* ---------- screening ---------- */
$("#run-screen").addEventListener("click", () => {
  showPetErr("");
  if (!state.pet) {
    showPetErr("Choose or add the animal first — every report belongs to one animal.");
    $("#pet-select").focus();
    return;
  }
  state.tempC = parseFloat($("#temp-input").value);
  state.hr = parseFloat($("#hr-input").value) || null;
  if (Number.isNaN(state.tempC)) state.tempC = null;

  const out = screen({
    species: state.species,
    tempC: state.tempC,
    hr: state.hr,
    checkedSigns: [...state.checked],
  });
  state.lastOut = out;
  renderReport(out);
  goto(4);
});

function severityBadge(sev) {
  const map = { high: "badge-high", moderate: "badge-mid", low: "badge-low" };
  const label = { high: "Likely match", moderate: "Possible match", low: "Monitor" };
  return `<span class="badge ${map[sev]}">${label[sev]}</span>`;
}

function renderReport(out) {
  $("#r-pet").textContent = state.pet
    ? `${state.pet.name}${state.pet.deviceId ? " · " + state.pet.deviceId : ""}`
    : "—";
  $("#r-species").textContent = out.speciesLabel;
  $("#r-temp").textContent = out.tempEvidence;
  $("#r-hr").textContent = out.hrEvidence || "Not provided";
  $("#r-time").textContent = new Date().toLocaleString();

  const notifiableNote = out.results.some((r) => r.notifiable)
    ? `<div class="alert alert-danger"><strong>Notifiable disease detected.</strong> Foot-and-mouth and Lumpy skin disease must be reported to your veterinary officer immediately — this is a legal requirement.</div>`
    : "";

  $("#r-results").innerHTML = out.results.length
    ? out.results.map((r) => `
      <article class="card result ${r.severity === "high" ? "result-high" : ""}">
        <header>
          <h2>${r.name}</h2>
          ${severityBadge(r.severity)}
          ${r.notifiable ? '<span class="badge badge-danger">Notifiable</span>' : ""}
        </header>
        <p class="muted">${r.summary} · confidence ${r.confidence}%</p>
        <h3>Why flagged</h3>
        <ul>${r.evidence.map((e) => `<li>${e}</li>`).join("")}</ul>
        <h3>Immediate precaution</h3>
        <p>${r.precaution}</p>
        <h3>See a vet if…</h3>
        <p>${r.seeVetIf}</p>
      </article>`).join("")
    : `<div class="card"><p><strong>No listed condition matches the observed evidence.</strong></p>
        <p class="muted">This does not mean the animal is healthy. If something looks wrong, it probably is — consult a veterinarian.</p></div>`;

  $("#r-flag").innerHTML = out.generalFlag
    ? `<div class="alert alert-warn">${out.generalFlag}</div>` : "";
  $("#r-disclaimer").textContent = out.disclaimer;
  $("#notifiable-slot").innerHTML = notifiableNote;
  $("#r-vet").innerHTML = `<span class="badge badge-pending">Awaiting vet review</span>`;
}

/* ---------- save & share (gated: saving needs an account) ---------- */
$("#save-report").addEventListener("click", () => {
  if (!getUser()) {           // everything else stays open to visitors
    openAuth("in", { save: true });
    return;
  }
  doSave();
});

async function doSave() {
  const btn = $("#save-report");
  if (!state.pet) {
    showSaveErr("Choose or add the animal first — a report must belong to one animal.");
    return;
  }
  showSaveErr("");
  btn.disabled = true;
  try {
    const findings = state.lastOut?.results || [];
    const payload = {
      petId: state.pet.id,
      petName: state.pet.name,
      petSpecies: state.pet.species,
      petDeviceId: state.pet.deviceId || "",
      species: state.species,
      photo: state.photoData,
      tempC: state.tempC,
      hr: state.hr,
      signs: [...state.checked],
      reading: state.reading
        ? {
            temp: state.reading.temp,
            deviceId: state.reading.deviceId || state.reading.device || "",
            ts: state.reading.ts ?? null,
          }
        : null,
      report: {
        petName: state.pet.name,
        tempEvidence: $("#r-temp").textContent,
        hrEvidence: $("#r-hr").textContent,
        results: findings.map((r) => r.name),
        findings: findings.map((r) => ({
          id: r.id, name: r.name, severity: r.severity, confidence: r.confidence,
          evidence: r.evidence, precaution: r.precaution, seeVetIf: r.seeVetIf,
          notifiable: !!r.notifiable,
        })),
        flag: state.lastOut?.generalFlag || null,
        disclaimer: state.lastOut?.disclaimer || "",
      },
    };
    const { id } = await saveReport(payload);
    $("#share-id").textContent = id;
    $("#share-row").hidden = false;
    btn.textContent = "Saved";
    await renderMyHistory(getUser());
  } catch (err) {
    btn.disabled = false;
    showSaveErr(err.message || "Could not save the report. Try again.");
  }
}

/* ---------- account pill + sign-in dialog ---------- */
const authDlg = $("#auth-dialog");
let authMode = "in";
let pendingSave = false;

function syncAuthForm() {
  const up = authMode === "up";
  const role = document.querySelector('input[name="role"]:checked')?.value || "owner";
  $("#auth-title").textContent = up
    ? (role === "vet" ? "Register as a veterinarian" : "Create your free account")
    : (pendingSave ? "Sign in to save this report" : "Sign in");
  $("#auth-lede").textContent = up
    ? (role === "vet"
        ? "Send your licence details and documents. A site admin checks them before your registration is accepted."
        : "An account keeps your reports and gives you a shareable ID for your vet. Screening itself never needs one.")
    : "Everything else works without an account. Signing in only saves your reports.";
  $("#auth-submit").textContent = up ? (role === "vet" ? "Submit for Verification" : "Create Account") : "Sign in";
  $("#auth-switch").textContent = up ? "I already have an account" : "Create account";
  $("#auth-pass").autocomplete = up ? "new-password" : "current-password";
  $("#role-pick").hidden = !up;
  $("#vet-fields").hidden = !(up && role === "vet");
}

function openAuth(mode, opts = {}) {
  authMode = mode;
  pendingSave = !!opts.save;
  $("#auth-err").hidden = true;
  $("#auth-err").textContent = "";
  $("#auth-pass").value = "";
  $("#auth-live").hidden = false;
  $("#auth-done").hidden = true;
  if (mode === "up") document.querySelector('input[name="role"][value="owner"]').checked = true;
  syncAuthForm();
  if (typeof authDlg.showModal === "function") authDlg.showModal();
  else authDlg.setAttribute("open", "");
  $("#auth-email").focus();
}

document.querySelectorAll('input[name="role"]').forEach((r) =>
  r.addEventListener("change", () => syncAuthForm())
);

function showAuthDone(title, text) {
  $("#auth-done-title").textContent = title;
  $("#auth-done-text").textContent = text;
  $("#auth-live").hidden = true;
  $("#auth-done").hidden = false;
  $("#auth-done-close").focus();
}
$("#auth-done-close").addEventListener("click", () => { pendingSave = false; authDlg.close(); });

/* Squeeze a proof photo down so two documents fit a Firestore document. */
function shrinkImage(file, max = 1000, quality = 0.6) {
  return new Promise((resolve, reject) => {
    if (!/^image\//.test(file.type)) { reject(new Error(`"${file.name}" is not an image. Upload a photo or screenshot.`)); return; }
    if (file.size > 8 * 1024 * 1024) { reject(new Error(`"${file.name}" is larger than 8 MB. Take a closer photo of the document.`)); return; }
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL("image/jpeg", quality));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(`Couldn't read "${file.name}". Try another image.`)); };
    img.src = url;
  });
}

const cleanEmailValue = (v) => String(v ?? "").trim().toLowerCase();

async function collectVetApplication() {
  const name = $("#vet-name").value.trim();
  const regNo = $("#vet-reg").value.trim();
  const clinic = $("#vet-clinic").value.trim();
  const city = $("#vet-city").value.trim();
  const phone = $("#vet-phone").value.trim();
  const f1 = $("#vet-doc1").files?.[0];
  const f2 = $("#vet-doc2").files?.[0];
  if (!name || !regNo || !clinic || !city) throw new Error("Fill in your name, council registration number, clinic and city.");
  if (!f1 || !f2) throw new Error("Upload both documents: your council registration / licence and your degree certificate.");
  const doc1 = await shrinkImage(f1);
  const doc2 = await shrinkImage(f2);
  return { role: "vet", name, regNo, clinic, city, phone, email: cleanEmailValue($("#auth-email").value), doc1, doc2 };
}

/* A vet account is created, but the registration is NEVER accepted outright:
   documents are queued for review and the site admins are emailed. */
async function registerVet() {
  const proof = await collectVetApplication();   // validates fields and photos first
  await signUp($("#auth-email").value, $("#auth-pass").value);

  let saved = true, saveErr = "";
  try { await submitVetApplication(proof); }
  catch (err) { saved = false; saveErr = err.message; }

  const mail = saved ? await notifyAdmins("VETSCAN 360: new vet registration to review", [
    `Name: ${proof.name}`,
    `Council registration number: ${proof.regNo}`,
    `Clinic: ${proof.clinic} (${proof.city})`,
    `Email: ${proof.email}`,
    `Phone: ${proof.phone || "not given"}`,
    "",
    "Documents uploaded. Open the Vet panel, section 'Vet Registration Applications', to check them and approve or reject.",
  ]) : { sent: false };

  await renderAuth(getUser());   // pill now reads "Vet application pending"

  if (!saved) {
    showAuthDone("Account created, but your documents were not saved",
      `${saveErr} Email the site admin with your council registration number and documents to finish verification.`);
    return;
  }
  showAuthDone("Application submitted for verification",
    mail.sent
      ? "The site admins have been emailed your details. You can sign in now; your status stays pending until an admin checks your documents in the Vet panel."
      : "Your documents are saved for admin review. You can sign in now; your status stays pending until an admin approves it in the Vet panel.");
}

$("#auth-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("#auth-submit");
  const errBox = $("#auth-err");
  btn.disabled = true;
  errBox.hidden = true;
  try {
    if (authMode === "in") {
      await signIn($("#auth-email").value, $("#auth-pass").value);
      authDlg.close();
      if (pendingSave) { pendingSave = false; doSave(); }   // continue the save that was interrupted
      return;
    }
    const role = document.querySelector('input[name="role"]:checked')?.value || "owner";
    if (role === "vet") { await registerVet(); return; }
    await signUp($("#auth-email").value, $("#auth-pass").value);
    authDlg.close();
    if (pendingSave) { pendingSave = false; doSave(); }
  } catch (err) {
    errBox.textContent = err.message;
    errBox.hidden = false;
  } finally {
    btn.disabled = false;
  }
});

$("#auth-switch").addEventListener("click", () => {
  authMode = authMode === "in" ? "up" : "in";
  $("#auth-err").hidden = true;
  syncAuthForm();
  $("#auth-pass").value = "";
  $("#auth-email").focus();
});
$("#auth-cancel").addEventListener("click", () => { pendingSave = false; authDlg.close(); });
authDlg.addEventListener("click", (e) => { if (e.target === authDlg) { pendingSave = false; authDlg.close(); } });
document.querySelectorAll("[data-auth]").forEach((b) =>
  b.addEventListener("click", () => openAuth(b.dataset.auth))
);
$("#auth-out").addEventListener("click", () => signOut());

/* ---------- one timeline per animal ---------- */
const STATUS_BADGE = {
  pending: ["badge-pending", "Awaiting vet review"],
  confirmed: ["badge-ok", "Reviewed by vet"],
  visit: ["badge-high", "Vet requests in-person visit"],
};

function flaggedText(r) {
  if (Array.isArray(r.report?.results)) {
    return r.report.results.length ? r.report.results.map(esc).join(", ") : "No listed condition matched";
  }
  if (Array.isArray(r.report?.findings)) {
    return r.report.findings.length ? r.report.findings.map((f) => esc(f.name)).join(", ") : "No listed condition matched";
  }
  return "No listed condition matched";
}

function reportLine(r) {
  const [cls, txt] = STATUS_BADGE[r.status] || STATUS_BADGE.pending;
  return `<li>
    <p><b>${esc(r.id)}</b> <span class="badge ${cls}">${txt}</span></p>
    <p class="muted">${r.tempC != null ? esc(r.tempC) + " °C · " : ""}${flaggedText(r)} · ${fmtDate(r.createdAt) || "recently"}</p>
    ${r.vetName ? `<p class="muted">${esc(r.vetName)}${r.note ? ` — “${esc(r.note)}”` : ""}</p>` : ""}
  </li>`;
}

function petCard(pet, reports) {
  const label = SPECIES[pet.species]?.label || pet.species;
  const temps = reports
    .map((r) => Number(r.tempC))
    .filter((n) => Number.isFinite(n))
    .reverse(); // oldest → newest
  const trend = temps.length >= 2
    ? `<p class="trend"><b>Temperature trend:</b> ${temps.map((t) => t + " °C").join(" → ")}</p>`
    : "";
  return `<article class="card pet-card">
    <h3>${esc(pet.name)} <span class="badge badge-ok">${esc(label)}</span></h3>
    <p class="muted">${pet.deviceId ? `Device ${esc(pet.deviceId)} · ` : ""}${reports.length} screening${reports.length === 1 ? "" : "s"}${temps.length ? ` · last ${temps[temps.length - 1]} °C` : ""}</p>
    ${trend}
    ${reports.length
      ? `<ol class="timeline">${reports.map(reportLine).join("")}</ol>`
      : `<p class="muted">No screenings recorded for ${esc(pet.name)} yet.</p>`}
  </article>`;
}

async function renderMyHistory(u) {
  const host = $("#my-history");
  if (!host) return;
  if (!u) { host.innerHTML = ""; return; }

  if (!state.pets.length) { try { state.pets = await listPets(); } catch { /* keep what we have */ } }
  const reports = await listMyReports().catch(() => []);

  const byPet = new Map();
  for (const r of reports) {
    const key = r.petId || "unassigned";
    if (!byPet.has(key)) byPet.set(key, []);
    byPet.get(key).push(r);
  }

  if (!state.pets.length && !reports.length) {
    host.innerHTML = `<div class="card"><p class="muted">No animals or screenings saved for <b>${esc(u.email)}</b> yet. Add an animal to start its record.</p></div>`;
    return;
  }

  const cards = state.pets.map((p) => petCard(p, byPet.get(p.id) || [])).join("");
  const orphans = byPet.get("unassigned") || [];
  const orphanCard = orphans.length
    ? `<article class="card pet-card"><h3>Earlier screenings</h3>
        <p class="muted">Saved before animals were recorded, so they are not in a pet's timeline.</p>
        <ol class="timeline">${orphans.map(reportLine).join("")}</ol></article>`
    : "";

  host.innerHTML = `<h3>Your Animals</h3><div class="pet-list">${cards}${orphanCard}</div>`;
}

let myApp = null;
async function renderAuth(u) {
  $("#auth-pill").dataset.state = u ? "in" : "out";
  $("#auth-note").hidden = !!u;
  document.querySelector('[data-auth="in"]').hidden = !!u;
  document.querySelector('[data-auth="up"]').hidden = !!u;
  $("#auth-out").hidden = !u;
  const as = $("#auth-as");

  if (state.species) await loadPets();   // signing in can reveal more animals

  if (!u) {
    as.hidden = true;
    as.removeAttribute("data-state");
    myApp = null;
    await renderMyHistory(null);
    return;
  }
  myApp = await getMyApplication();
  const tag = !myApp ? ""
    : myApp.status === "approved" ? "Verified vet"
    : myApp.status === "rejected" ? "Application not approved"
    : "Vet application pending";
  as.hidden = false;
  as.dataset.state = myApp ? myApp.status : "owner";
  as.textContent = tag ? `${tag} · ${u.email}` : u.email;
  await renderMyHistory(u);
}
onAuth((u) => { renderAuth(u); });
authInit();

/* ---------- report lookup ---------- */
$("#lookup").addEventListener("click", async () => {
  const id = $("#lookup-id").value.trim();
  const r = await getReport(id);
  const box = $("#lookup-out");
  if (!r) {
    box.innerHTML = `<div class="alert alert-warn">No report with ID <b>${esc(id)}</b>. Check the ID and try again — it looks like <code>VC-…</code>.</div>`;
    return;
  }
  const [cls, txt] = STATUS_BADGE[r.status] || STATUS_BADGE.pending;
  const photo = safePhoto(r.photo);
  box.innerHTML = `
    <div class="card">
      <p><b>ID:</b> ${esc(r.id)} · <b>${esc(r.petName || "Animal not recorded")}</b> · ${esc(SPECIES[r.species]?.label || r.species)}</p>
      <p><b>Status:</b> <span class="badge ${cls}">${txt}</span></p>
      ${r.vetName ? `<p><b>Vet:</b> ${esc(r.vetName)}${r.note ? ` — “${esc(r.note)}”` : ""}</p>` : ""}
      ${photo ? `<img class="vet-photo" src="${photo}" alt="Photo of the animal on this report">` : ""}
      <p class="muted">Filed ${fmtDate(r.createdAt) || "recently"}</p>
    </div>`;
});

/* ---------- boot ---------- */
$("#print-report").addEventListener("click", () => window.print());
// Brand mark returns home: on the Screen page it goes back to step 1
// without reloading (keeps the signed-in session and any typed values);
// from any other page it navigates to index.html.
$("#brand-home").addEventListener("click", (e) => {
  if (/\/(index\.html)?$/.test(location.pathname)) {
    e.preventDefault();
    history.replaceState(null, "", location.pathname + location.search);
    goto(1);
  }
});

// Deep links: #cow / #dog / #cat jump to step 2 for that species;
// #demo runs a sample cow screening so a report is one scan away on demo day.
window.addEventListener("DOMContentLoaded", async () => {
  const hash = location.hash.slice(1);
  if (hash === "demo") {
    await selectSpecies("cow");
    let demo = state.pets.find((p) => p.name === "Demo cow");
    if (!demo) {
      try { demo = await createPet({ name: "Demo cow", species: "cow" }); state.pets.push(demo); }
      catch (err) { showPetErr(err.message); demo = null; }
    }
    if (demo) {
      state.pet = demo;
      renderPetSelect();
      updatePetNote(`Using ${demo.name}.`);
    }
    $("#temp-input").value = "40.1";
    state.checked = new Set(["swollen-udder", "abnormal-milk"]);
    document.querySelectorAll("#sign-list input").forEach((cb) => { cb.checked = state.checked.has(cb.value); });
    $("#run-screen").click();
  } else if (SPECIES[hash]) {
    await selectSpecies(hash);
  } else {
    goto(1);
  }
});

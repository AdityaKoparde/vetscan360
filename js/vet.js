// VETSCAN 360 — Vet panel
import { DEMO } from "./config.js";
import { listVetReports, vetAct, fmtDate, listApplications, setApplicationStatus,
         deleteReport, deleteApplication, getUser, getMyApplication, authInit, isLive } from "./store.js";

const $ = (s) => document.querySelector(s);
/* Escape untrusted strings before they go near innerHTML. */
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
/* Photo comes from our own canvas, but a tampered store could hold anything. */
const safePhoto = (src) => typeof src === "string" && /^data:image\/(jpeg|png|webp|gif);base64,/.test(src) ? src : "";

function note(msg) {
  const el = $("#panel-note");
  if (!el) return;
  el.textContent = msg || "";
  el.hidden = !msg;
}

/* ---------- access ----------
   Two gates, never one:
   1. the demo passcode, and
   2. a VERIFIED vet account - the signed-in user must own an APPROVED
      registration in the applications collection. The seeded demo-day
      account (vet@vetscan360.test) is the single exemption, because it
      has no application record. */
const DEMO_VET_EMAIL = "vet@vetscan360.test";

/* vet.html never signs anyone in, so the session has to be restored here.
   Firebase answers asynchronously — wait briefly before reading it. */
let authReady = null;
async function currentVet() {
  if (!authReady) authReady = authInit().catch(() => null); // first call also loads the Firebase modules
  await authReady;
  if (!isLive()) return getUser();
  for (let i = 0; i < 50 && !getUser(); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  return getUser();
}

async function verifyVet() {
  const u = await currentVet();
  if (!u) return { ok: false, msg: "Sign in with your verified vet account first - register as a veterinarian from the Screen page, get approved, then come back." };
  const email = String(u.email || "").toLowerCase();
  if (email === DEMO_VET_EMAIL) return { ok: true, name: "Dr. (demo vet)" };
  const app = await getMyApplication();
  if (app && app.status === "approved") return { ok: true, name: app.name || email };
  if (app && app.status === "pending")
    return { ok: false, msg: "Your registration is still awaiting admin approval. A site admin must check your documents first." };
  if (app && app.status === "rejected")
    return { ok: false, msg: "Your registration was not approved. Contact the site admin if you believe this is wrong." };
  return { ok: false, msg: "No verified veterinarian registration for " + email + ". Register as a veterinarian and wait for approval." };
}

let vetName = "Dr. (demo vet)"; // recorded on every confirm / decision
$("#unlock").addEventListener("click", async () => {
  const ok = $("#passcode").value === DEMO.vetPasscode;
  if (!ok) {
    $("#lock-err").textContent = "Incorrect passcode. Check INSTALL.md for the demo passcode.";
    return;
  }
  const gate = await verifyVet();
  if (!gate.ok) {
    $("#lock-err").textContent = gate.msg;
    return;
  }
  vetName = gate.name;
  $("#lock-err").textContent = "";
  $("#lock").style.display = "none";
  $("#panel").hidden = false; // vet.html ships it hidden so it can never leak
  $("#panel").classList.add("active");
  note("");
  render();
  renderApps();
});

const STATUS = {
  pending:   { cls: "badge-pending", txt: "Awaiting review" },
  confirmed: { cls: "badge-ok",      txt: "Confirmed by vet" },
  visit:     { cls: "badge-high",    txt: "In-person visit requested" },
};

async function render() {
  const reports = await listVetReports();
  $("#vet-empty").hidden = reports.length > 0;

  $("#vet-list").innerHTML = reports.map((r) => {
    const st = STATUS[r.status] || STATUS.pending;
    const photo = safePhoto(r.photo);
    const findings = Array.isArray(r.report?.findings) ? r.report.findings : [];
    return `
    <article class="vet-item" data-id="${esc(r.id)}">
      <header>
        <div>
          <b>${esc(r.petName || "Animal not recorded")}</b> · ${esc(r.species || "").toUpperCase()} ·
          <span class="muted">${esc(r.id)} · ${fmtDate(r.createdAt) || "—"}</span>
        </div>
        <span class="badge ${st.cls}">${st.txt}</span>
        <button class="btn ghost" data-del type="button" style="min-height:28px;padding:2px 7px;line-height:1;font-size:1.05rem" aria-label="Remove report ${esc(r.id)} from the panel" title="Remove this report">×</button>
      </header>
      <p class="muted">Temp: ${esc(r.tempC ?? "—")} °C · HR: ${esc(r.hr ?? "—")} bpm · Signs ticked: ${Array.isArray(r.signs) ? r.signs.length : 0}</p>
      ${findings.length
        ? `<ul class="findings">${findings.map((f) => `<li><b>${esc(f.name)}</b> (${esc(f.severity)}, ${esc(f.confidence)}%) — ${esc((f.evidence || []).join("; "))}</li>`).join("")}</ul>`
        : `<p class="muted">Screened conditions: ${esc((r.report?.results || []).join(", ") || "none matched")}</p>`}
      ${photo ? `<img class="vet-photo" src="${photo}" alt="Photo of ${esc(r.petName || "the animal")}" loading="lazy">` : ""}
      ${r.vetName ? `<p><b>Your earlier verdict:</b> ${esc(r.vetName)} — ${esc(r.note || "(no note)")}</p>` : ""}
      <div class="vet-actions">
        <button class="btn primary"   data-act="confirmed">Confirm Screening</button>
        <button class="btn secondary" data-act="visit">Request In-Person Visit</button>
        <input class="note" placeholder="Note to owner (optional)" aria-label="Note to owner">
      </div>
    </article>`;
  }).join("");

  $("#vet-list").querySelectorAll("[data-act]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const card = btn.closest("[data-id]");
      const id = card.dataset.id;
      const noteText = card.querySelector(".note").value.trim();
      btn.disabled = true;
      try {
        await vetAct(id, { status: btn.dataset.act, vetName, note: noteText });
        note("");
      } catch (err) {
        note(err.message || "Could not save that decision.");
      } finally {
        btn.disabled = false;
      }
      render();
    });
  });

  $("#vet-list").querySelectorAll("[data-del]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const card = btn.closest("[data-id]");
      if (!confirm("Hide this report from the vet panel? The owner can still view it in their history.")) return;
      btn.disabled = true;
      try {
        const hidden = await deleteReport(card.dataset.id);
        note(hidden ? "" : "Could not hide that report — neither database accepted the change.");
      } catch (err) {
        note(err?.message || "Could not hide that report.");
      } finally {
        btn.disabled = false;
      }
      render();
    });
  });
}

/* ---------- vet registration applications (admin approval queue) ---------- */
const APP_STATUS = {
  pending:   { cls: "badge-pending", txt: "Awaiting your review" },
  approved:  { cls: "badge-ok",      txt: "Approved vet" },
  rejected:  { cls: "badge-high",    txt: "Rejected" },
};

async function renderApps() {
  const apps = await listApplications();
  $("#apps-empty").hidden = apps.length > 0;

  $("#apps-list").innerHTML = apps.map((a) => {
    const st = APP_STATUS[a.status] || APP_STATUS.pending;
    const d1 = safePhoto(a.doc1);
    const d2 = safePhoto(a.doc2);
    return `
    <article class="vet-item" data-app="${esc(a.id)}">
      <header>
        <div>
          <b>${esc(a.name)}</b> · ${esc(a.regNo)}
          <span class="muted">${esc(a.clinic)}, ${esc(a.city)} · ${esc(a.email)}</span>
        </div>
        <span class="badge ${st.cls}">${st.txt}</span>
        <button class="btn ghost" data-app-del type="button" style="min-height:28px;padding:2px 7px;line-height:1;font-size:1.05rem" aria-label="Remove the application from ${esc(a.email)}" title="Remove this application">×</button>
      </header>
      <p class="muted">Council registration: ${esc(a.regNo)} · Phone: ${esc(a.phone || "—")} · Submitted ${fmtDate(a.createdAt) || "—"}</p>
      <div class="docs">
        ${d1 ? `<figure><img src="${d1}" alt="Council registration document" loading="lazy"><figcaption>Council registration / licence</figcaption></figure>` : ""}
        ${d2 ? `<figure><img src="${d2}" alt="Degree certificate" loading="lazy"><figcaption>Degree certificate</figcaption></figure>` : ""}
      </div>
      ${a.reviewer ? `<p class="muted">${a.status === "approved" ? "Approved" : "Reviewed"} by ${esc(a.reviewer)} · ${fmtDate(a.reviewedAt) || ""}</p>` : ""}
      <div class="vet-actions">
        ${a.status === "pending" ? `
          <button class="btn primary"   data-app-act="approved">Approve Registration</button>
          <button class="btn secondary" data-app-act="rejected">Reject</button>` : ""}
        <a class="btn ghost" href="mailto:${esc(a.email)}?subject=VETSCAN%20360%20vet%20verification">Contact Applicant</a>
      </div>
    </article>`;
  }).join("");

  $("#apps-list").querySelectorAll("[data-app-act]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const card = btn.closest("[data-app]");
      btn.disabled = true;
      const res = await setApplicationStatus(card.dataset.app, btn.dataset.appAct, vetName);
      note(res.ok ? "" : (res.error || "Could not save that decision."));
      renderApps();
    });
  });

  $("#apps-list").querySelectorAll("[data-app-del]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const card = btn.closest("[data-app]");
      if (!confirm("Hide this application from the queue? The record and its decision stay in both databases, and it can no longer be approved from here.")) return;
      btn.disabled = true;
      try {
        const removed = await deleteApplication(card.dataset.app);
        note(removed ? "" : "Only a site admin can hide an application.");
      } catch (err) {
        note(err?.message || "Could not hide that application.");
      } finally {
        btn.disabled = false;
      }
      renderApps();
    });
  });
}

// VETSCAN 360 — optional AI photo check (client side)
// ------------------------------------------------------------------
// The photo goes to /api/vision, which asks Gemini to describe it. That server
// route only observes: a species guess, a confidence, and visible signs taken
// from the checklist the owner is already looking at.
//
// This file owns every decision, and the decisions are deliberately small:
//   • the species the owner picked is NEVER changed by the AI;
//   • a disagreement is only raised when the model is confident about what it
//     saw and it disagrees with that choice;
//   • a suggested sign is only OFFERED — it is ticked when the owner taps it,
//     through the same checkbox app.js already listens to;
//   • if the AI is missing, broken or unsure, the checklist works as before.
//
// Screening, scoring and every line of the report stay owned by rules.js.
// ------------------------------------------------------------------

import { SPECIES, CONDITIONS } from "./cards.js";
import { normalizeSpecies, speciesAgree } from "./pets.js";

/** Below this, a species guess is not strong enough to flag a disagreement. */
export const MIN_MISMATCH_CONFIDENCE = 0.6;

/**
 * Compare what the photo shows with what the owner chose.
 * Pure, exported, and the only place a mismatch verdict is decided.
 *
 * @param {{animal_visible?: boolean, species?: string, confidence?: number}|null} analysis
 * @param {'cow'|'dog'|'cat'|null} selectedSpecies
 * @returns {{state: 'none'|'no-animal'|'unsure'|'agree'|'mismatch', seen: string|null, confidence: number, text: string}}
 */
export function photoVerdict(analysis, selectedSpecies) {
  if (!analysis || typeof analysis !== "object") {
    return { state: "none", seen: null, confidence: 0, text: "" };
  }

  if (analysis.animal_visible === false || analysis.species === "none") {
    return {
      state: "no-animal",
      seen: null,
      confidence: 0,
      text: "The photo check could not find an animal in this picture. Take a closer photo in good light — you can still tick the signs yourself.",
    };
  }

  const seen = normalizeSpecies(analysis.species);
  const chosen = normalizeSpecies(selectedSpecies);
  const confidence = Number.isFinite(Number(analysis.confidence))
    ? Math.min(1, Math.max(0, Number(analysis.confidence)))
    : 0;

  if (!seen || analysis.species === "other") {
    return {
      state: "unsure",
      seen: null,
      confidence,
      text: "The photo check could not tell whether this is a cow, dog or cat. Check the animal type you chose, and tick the signs you can see.",
    };
  }

  const seenLabel = SPECIES[seen].label.split(" / ")[0].toLowerCase();
  const chosenLabel = chosen ? SPECIES[chosen].label.split(" / ")[0].toLowerCase() : "chosen animal type";

  if (chosen && speciesAgree(seen, chosen)) {
    return {
      state: "agree",
      seen,
      confidence,
      text: `The photo looks like a ${seenLabel}, the same animal type you chose. A guess from a photo is still only a guess — check the animal type yourself.`,
    };
  }

  if (confidence < MIN_MISMATCH_CONFIDENCE) {
    return {
      state: "unsure",
      seen,
      confidence,
      text: `The photo check thought this might be a ${seenLabel}, but it was not sure enough to say so. Your choice of ${chosenLabel} has been kept.`,
    };
  }

  return {
    state: "mismatch",
    seen,
    confidence,
    text: `The photo looks like a ${seenLabel}, but this screening is for a ${chosenLabel}. Nothing has been changed for you — if the photo is of a different animal, go back and choose the right one; if it is the right animal, check the photo and the choice.`,
  };
}

/* ---------------------------------------------------------------- UI ---- */

const $ = (sel) => document.querySelector(sel);

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** The signs this species' checklist is showing, as {id, label} pairs. */
function signOptions(species) {
  const seen = new Set();
  const out = [];
  for (const card of CONDITIONS.filter((c) => c.species === species)) {
    for (const sign of card.signs) {
      if (seen.has(sign.id)) continue;
      seen.add(sign.id);
      out.push({ id: sign.id, label: sign.label });
    }
  }
  return out.slice(0, 24);
}

function init() {
  const panel = $("#vision-panel");
  const runBtn = $("#vision-run");
  const badge = $("#vision-badge");
  const note = $("#vision-note");
  const out = $("#vision-out");
  const preview = $("#photo-preview");
  const signList = $("#sign-list");
  if (!panel || !runBtn || !badge || !note || !out || !preview || !signList) return;

  const defaultNote = note.textContent;
  let busy = false;
  let currentKey = "";

  const setBadge = (text, cls) => {
    badge.textContent = text;
    badge.className = `badge ${cls}`;
  };

  /* A failed check still tells the owner what to do next; the provider's own
     status code goes underneath so the person running the app can act on it. */
  function setFailure(badgeText, cls, message, detail) {
    setBadge(badgeText, cls);
    note.textContent = message;
    out.innerHTML = detail ? `<p class="muted">The AI service returned: ${esc(detail)}</p>` : "";
  }

  /* The photo the app keeps is the downscaled JPEG it puts in the preview. */
  function photoData() {
    const src = preview.getAttribute("src") || "";
    return /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(src) ? src : "";
  }

  /* The app writes the animal type it is screening into the breadcrumb, so read
     it there rather than reaching into state app.js does not export. */
  function currentSpecies() {
    const label = ($("#species-chosen")?.textContent || "").trim();
    return Object.keys(SPECIES).find((sp) => SPECIES[sp].label === label) || null;
  }

  function resetResult() {
    out.innerHTML = "";
    note.textContent = defaultNote;
  }

  function sync() {
    const image = photoData();
    const species = currentSpecies();
    const key = `${species || ""}|${image.length}`;
    if (key !== currentKey && !busy) {
      currentKey = key;
      resetResult();
      setBadge(image && species ? "Ready" : "Optional", image && species ? "badge-low" : "badge-pending");
    }
    runBtn.disabled = busy || !image || !species;
  }

  function addSignButton(button) {
    const id = button.dataset.addSign;
    const label = button.dataset.addLabel || "";
    const box = [...signList.querySelectorAll('input[type="checkbox"]')].find((cb) => cb.value === id);
    if (!box) return;
    if (!box.checked) {
      box.checked = true;
      // app.js's own listener records the tick in the screening state; this
      // module never writes that state directly.
      box.dispatchEvent(new Event("change", { bubbles: true }));
    }
    button.disabled = true;
    button.textContent = `Ticked: ${label}`;
    note.textContent = "You ticked that sign. Untick it if you cannot see it yourself — the report uses your ticks, not the AI's.";
  }

  function render(analysis, species) {
    const verdict = photoVerdict(analysis, species);
    const tone = verdict.state === "mismatch" ? "alert-warn"
      : verdict.state === "no-animal" ? "alert-warn"
      : "alert-info";
    const parts = [`<div class="alert ${tone}">${esc(verdict.text)}</div>`];

    if (analysis.summary) parts.push(`<p class="muted">${esc(analysis.summary)}</p>`);

    const offered = new Set(signOptions(species).map((o) => o.id));
    const suggested = (Array.isArray(analysis.signs) ? analysis.signs : [])
      .filter((s) => s && offered.has(String(s.id)));

    if (suggested.length) {
      parts.push('<p class="muted"><b>Signs the photo may show.</b> Tap one to tick it — only if you can see it yourself.</p>');
      parts.push('<div class="row">' + suggested.map((s) => {
        const label = String(s.label || s.id);
        const noteText = s.note ? ` — ${esc(s.note)}` : "";
        return `<button class="btn secondary" type="button" data-add-sign="${esc(s.id)}" data-add-label="${esc(label)}">+ ${esc(label)}<span class="muted">${noteText}</span></button>`;
      }).join("") + "</div>");
    } else if (verdict.state !== "no-animal") {
      parts.push('<p class="muted">The photo check did not name any of the listed signs. That does not mean none are there — look again yourself.</p>');
    }

    out.innerHTML = parts.join("");
    out.querySelectorAll("[data-add-sign]").forEach((button) =>
      button.addEventListener("click", () => addSignButton(button)));

    if (verdict.state === "mismatch") {
      setBadge("Different animal?", "badge-mid");
    } else if (verdict.state === "no-animal" || verdict.state === "unsure") {
      setBadge("Not sure", "badge-pending");
    } else {
      setBadge("Described", "badge-ok");
    }
    note.textContent = "AI description only: no diagnosis, no medicine, and the species you chose was not changed.";
  }

  async function run() {
    const image = photoData();
    const species = currentSpecies();
    if (busy || !image || !species) return;

    busy = true;
    runBtn.disabled = true;
    setBadge("Checking…", "badge-pending");
    note.textContent = "Sending the photo for a description…";

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);

    try {
      const response = await fetch("/api/vision", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ image, species, signs: signOptions(species) }),
        signal: controller.signal,
      });
      const data = await response.json().catch(() => null);

      if (response.ok && data?.ok && data.analysis) {
        render(data.analysis, species);
        return;
      }

      const reason = data?.reason;
      const detail = typeof data?.detail === "string" ? data.detail : "";
      if (reason || !response.ok) {
        console.warn("vision: photo check failed", response.status, reason || "(no reason)", detail || "");
      }

      if (response.status === 503 || reason === "not-configured") {
        setFailure("Off", "badge-low", "The AI photo check is not switched on for this app yet. Tick the signs you can see — screening works exactly the same without it.", "GEMINI_API_KEY is not set");
      } else if (reason === "blocked") {
        setFailure("Not described", "badge-pending", "The AI would not describe this photo. Try another photo, or tick the signs yourself.", "");
      } else if (response.status === 413) {
        setFailure("Too large", "badge-pending", "That photo is too large for the check. Try taking it again — the app shrinks it, so this usually means the file is unusual.", "");
      } else if (reason === "denied") {
        setFailure("Off", "badge-low", "The photo check could not sign in to the AI service. Whoever runs this app needs to check GEMINI_API_KEY.", detail);
      } else if (reason === "model") {
        setFailure("Failed", "badge-pending", "The photo check's AI model is not available. Whoever runs this app needs to check GEMINI_MODEL.", detail);
      } else if (reason === "rejected") {
        setFailure("Failed", "badge-pending", "The AI service refused this request. Try another photo — if it keeps happening, check the AI model set for this app.", detail);
      } else if (reason === "busy") {
        setFailure("Busy", "badge-pending", "The AI service is busy right now. Try again in a minute, or tick the signs yourself.", detail);
      } else if (response.status === 404) {
        setFailure("Off", "badge-low", "The photo check is not available on this copy of the app. Tick the signs you can see — screening works exactly the same without it.", "HTTP 404");
      } else {
        setFailure("Failed", "badge-pending", "The photo check did not answer. Tick the signs you can see — nothing else is affected.", detail || `HTTP ${response.status}`);
      }
    } catch (err) {
      setFailure("Failed", "badge-pending", err?.name === "AbortError"
        ? "The photo check took too long. Try again, or tick the signs yourself."
        : "Could not reach the photo check. Check the connection, or tick the signs yourself.", "");
    } finally {
      clearTimeout(timer);
      busy = false;
      runBtn.disabled = !image || !species;
    }
  }

  runBtn.addEventListener("click", run);

  // The app writes the downscaled photo into the preview after it reads the
  // file, so watch that element instead of racing app.js's own listener.
  new MutationObserver(sync).observe(preview, { attributes: true, attributeFilter: ["src", "hidden"] });

  // Choosing an animal type rebuilds the checklist; a previous description no
  // longer applies to it.
  document.querySelectorAll("[data-species]").forEach((button) =>
    button.addEventListener("click", () => { setTimeout(sync, 0); }));

  // Signs can be unticked and re-ticked by hand; keep the "add" buttons honest.
  signList.addEventListener("change", () => {
    out.querySelectorAll("[data-add-sign]").forEach((button) => {
      const box = [...signList.querySelectorAll('input[type="checkbox"]')].find((cb) => cb.value === button.dataset.addSign);
      if (!box || !box.checked) {
        button.disabled = false;
        button.textContent = `+ ${button.dataset.addLabel || button.dataset.addSign}`;
      }
    });
  });

  window.addEventListener("DOMContentLoaded", sync);
  sync();
}

if (typeof document !== "undefined") init();

import { SPECIES, CONDITIONS } from "./cards.js";
import { normalizeSpecies, speciesAgree } from "./pets.js";

export const MIN_MISMATCH_CONFIDENCE = 0.6;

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

const $ = (sel) => document.querySelector(sel);

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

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

  function setFailure(badgeText, cls, message, detail) {
    setBadge(badgeText, cls);
    note.textContent = message;
    out.innerHTML = detail ? `<p class="muted">The AI service returned: ${esc(detail)}</p>` : "";
  }

  function photoData() {
    const src = preview.getAttribute("src") || "";
    return /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(src) ? src : "";
  }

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

  new MutationObserver(sync).observe(preview, { attributes: true, attributeFilter: ["src", "hidden"] });

  document.querySelectorAll("[data-species]").forEach((button) =>
    button.addEventListener("click", () => { setTimeout(sync, 0); }));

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

import { SPECIES, CONDITIONS } from "./cards.js";

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function tempEvidence(species, tempC) {
  const [lo, hi] = SPECIES[species].normalTemp;
  if (tempC == null || Number.isNaN(tempC)) {
    return { points: 0, state: "unknown", text: "No temperature provided" };
  }
  if (tempC > hi + 1.5) return { points: 4, state: "high", text: `${tempC} °C — high fever (normal ${lo}–${hi} °C)` };
  if (tempC > hi)      return { points: 3, state: "high", text: `${tempC} °C — above normal (normal ${lo}–${hi} °C)` };
  if (tempC < lo - 0.5) return { points: 3, state: "low", text: `${tempC} °C — below normal (normal ${lo}–${hi} °C), possible cold stress/shock` };
  return { points: 0, state: "normal", text: `${tempC} °C — within normal range (${lo}–${hi} °C)` };
}

function hrEvidence(species, hr) {
  const [lo, hi] = SPECIES[species].normalHR;
  if (hr == null || Number.isNaN(hr)) return { points: 0, text: null };
  if (hr > hi) return { points: 1, text: `Heart rate ${hr} bpm — above normal (${lo}–${hi} bpm)` };
  if (hr < lo) return { points: 1, text: `Heart rate ${hr} bpm — below normal (${lo}–${hi} bpm)` };
  return { points: 0, text: `Heart rate ${hr} bpm — within normal range` };
}

/**
 * @param {object} input
 * @param {'cow'|'dog'|'cat'} input.species
 * @param {number|null} input.tempC
 * @param {number|null} input.hr
 * @param {string[]} input.checkedSigns  sign ids ticked from the photo checklist
 * @returns {Array} ranked results with evidence
 */
export function screen({ species, tempC = null, hr = null, checkedSigns = [] }) {
  const temp = tempEvidence(species, tempC);
  const hrEv = hrEvidence(species, hr);
  const checked = new Set(checkedSigns);

  const results = CONDITIONS.filter((c) => c.species === species).map((c) => {
    const matched = c.signs.filter((s) => checked.has(s.id));
    const signPoints = matched.reduce((sum, s) => sum + s.weight, 0);

    if (c.tempSensitivity === "low" && signPoints === 0) return null;

    const tempWeight = c.tempSensitivity === "high" ? temp.points
                     : c.tempSensitivity === "low"  ? Math.round(temp.points / 3)
                     : 0;
    const raw = signPoints + tempWeight;
    const maxPossible = c.signs.reduce((s, x) => s + x.weight, 0) + 4;

    let severity = "low";
    if (raw >= 6) severity = "high";
    else if (raw >= 3) severity = "moderate";
    else if (raw >= 1) severity = "low";
    else return null;

    const coverage = Math.round((raw / maxPossible) * 100);
    const confidence = clamp(Math.round(raw / maxPossible * 100), 5, 95);

    return {
      id: c.id,
      name: c.name,
      notifiable: c.notifiable,
      severity,
      summary: c.summary,
      score: raw,
      confidence,
      coverage,
      evidence: [
        temp.text,
        hrEv.text,
        ...matched.map((s) => `Photo shows: ${s.label}`),
      ].filter(Boolean),
      missingEvidence: c.signs.filter((s) => !checked.has(s.id)).map((s) => s.label),
      tempNote: c.tempNote,
      precaution: c.precaution,
      seeVetIf: c.seeVetIf,
    };
  });

  const ranked = results.filter(Boolean).sort((a, b) => b.score - a.score);

  const anyTempProblem = temp.state === "high" || temp.state === "low";

  const noPhotoEvidence = checked.size === 0;

  return {
    species,
    speciesLabel: SPECIES[species].label,
    tempEvidence: temp.text,
    hrEvidence: hrEv.text,
    results: ranked,
    generalFlag: anyTempProblem && noPhotoEvidence
      ? `Temperature is outside the normal range for ${SPECIES[species].label}, but no visible signs were provided to compare against. Screening on a single reading is weak evidence — this does NOT mean the animal is healthy. Add the photo checklist, and consult a veterinarian.`
      : null,
    noFindings: ranked.length === 0 && !anyTempProblem,
    disclaimer:
      "PRELIMINARY SCREENING ONLY. This is not a diagnosis and not a prescription. " +
      "A qualified veterinarian must confirm diagnosis and treatment. " +
      "Reference-table based, awaiting veterinary validation.",
  };
}
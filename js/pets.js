// VETSCAN 360 — pet identity and reading attribution.
//
// Pure functions only: no DOM, no storage, no imports. tests/smoke.mjs runs
// them under plain node, and js/store.js reuses the same rules so the browser
// and the test can never disagree about what "this reading belongs to this
// animal" means.
//
// Why this file exists: the first version of the app asked Firestore for the
// newest document in `readings` and used it for whatever species was on
// screen, so a cow's 40.1 °C could land on a dog's screening. A reading is
// now usable only when it can be tied to one pet, its species agrees, and it
// is recent enough to still describe that animal.
// ------------------------------------------------------------------

/** The species this app has reference ranges for. */
export const PET_SPECIES = ["cow", "dog", "cat"];

/**
 * Words that map onto one screening group. "cattle" covers cow and buffalo:
 * they share the bovine ranges, so a buffalo photo in a cow record is NOT a
 * mismatch and must never be flagged as one.
 */
const ALIASES = {
  cow: ["cow", "cattle", "buffalo", "calf", "bull", "ox", "bovine", "gaay", "गाय", "म्हैस", "ಹಸು"],
  dog: ["dog", "puppy", "canine", "kutta", "कुत्रा", "नाय", "ನಾಯಿ"],
  cat: ["cat", "kitten", "feline", "billi", "मांजर", "ಬೆಕ್ಕು"],
};

const SPECIES_LOOKUP = (() => {
  const map = new Map();
  for (const [group, words] of Object.entries(ALIASES)) {
    map.set(group, group);
    for (const word of words) map.set(word, group);
  }
  return map;
})();

/**
 * "COW", "cattle", "Buffalo" → "cow"; "nonsense" → null.
 * Hardware sends its own spelling, so normalise before comparing anything.
 */
export function normalizeSpecies(value) {
  if (value == null) return null;
  const key = String(value).trim().toLowerCase();
  if (!key) return null;
  if (SPECIES_LOOKUP.has(key)) return SPECIES_LOOKUP.get(key);
  // Tolerate payloads like "cow (Holstein)" or "2 - dog".
  const first = key.split(/[\s/(),-]+/).filter(Boolean)[0];
  return (first && SPECIES_LOOKUP.get(first)) || null;
}

/** True when both describe the same screening group (cow ≈ buffalo). */
export function speciesAgree(a, b) {
  const x = normalizeSpecies(a);
  const y = normalizeSpecies(b);
  return Boolean(x && y && x === y);
}

/** Firestore sends {seconds}, localStorage sends epoch ms, some code sends ISO. */
export function tsMillis(ts) {
  if (ts == null) return null;
  if (typeof ts === "number") return Number.isFinite(ts) ? ts : null;
  if (typeof ts === "object") {
    if (typeof ts.seconds === "number") return ts.seconds * 1000;
    if (typeof ts.toMillis === "function") return ts.toMillis();
    return null;
  }
  const ms = Date.parse(String(ts));
  return Number.isNaN(ms) ? null : ms;
}

/** A reading older than this does not describe the animal in front of you. */
export const DEFAULT_MAX_AGE_MIN = 15;

/**
 * Can this one reading be used for this one pet?
 * Order matters: wrong animal first, then wrong species, then stale, so the
 * message the owner sees names the real problem.
 *
 * @returns {{ok: boolean, reason: string, at?: number, temp?: number}}
 */
export function readingBelongsToPet(reading, pet, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const maxAgeMinutes = Number.isFinite(opts.maxAgeMinutes) ? opts.maxAgeMinutes : DEFAULT_MAX_AGE_MIN;

  if (!pet) return { ok: false, reason: "no-pet" };
  if (!reading) return { ok: false, reason: "no-reading" };

  const readingPetId = String(reading.petId ?? reading.pet ?? "").trim();
  const petId = String(pet.id ?? "").trim();
  const petDevice = String(pet.deviceId ?? "").trim().toLowerCase();
  const readingDevice = String(reading.deviceId ?? reading.device ?? "").trim().toLowerCase();

  // An explicit pet id is the strongest claim: if it names another animal, the
  // reading is refused even when the device id happens to match this one.
  if (readingPetId && petId && readingPetId !== petId) return { ok: false, reason: "other-pet" };

  const samePet = Boolean(readingPetId && petId && readingPetId === petId);
  const sameDevice = Boolean(readingDevice && petDevice && readingDevice === petDevice);
  if (!samePet && !sameDevice) return { ok: false, reason: "other-pet" };

  const readingSpecies = normalizeSpecies(reading.species);
  if (readingSpecies && pet.species && !speciesAgree(readingSpecies, pet.species)) {
    return { ok: false, reason: "species-mismatch" };
  }

  const at = tsMillis(reading.ts ?? reading.createdAt ?? reading.at);
  if (at == null) return { ok: false, reason: "no-timestamp" };
  if (now - at > maxAgeMinutes * 60000) return { ok: false, reason: "stale" };

  const temp = Number(reading.temp);
  if (!Number.isFinite(temp)) return { ok: false, reason: "no-temperature" };

  return { ok: true, reason: "ok", at, temp };
}

/**
 * Newest reading that belongs to this pet, or a reason why there is none.
 * @returns {{ok: boolean, reading: object|null, reason: string, at: number|null, temp: number|null}}
 */
export function pickReadingForPet(readings, pet, opts = {}) {
  const list = Array.isArray(readings) ? readings : [];
  if (!pet) return { ok: false, reading: null, reason: "no-pet", at: null, temp: null };

  const sorted = [...list].sort((a, b) => {
    const at = tsMillis(a?.ts ?? a?.createdAt ?? a?.at) ?? 0;
    const bt = tsMillis(b?.ts ?? b?.createdAt ?? b?.at) ?? 0;
    return bt - at;
  });

  const reasons = new Set();
  for (const reading of sorted) {
    const verdict = readingBelongsToPet(reading, pet, opts);
    if (verdict.ok) {
      return { ok: true, reading, reason: "ok", at: verdict.at, temp: verdict.temp };
    }
    reasons.add(verdict.reason);
  }

  const reason = ["species-mismatch", "stale", "other-pet", "no-timestamp", "no-temperature"]
    .find((r) => reasons.has(r))
    || (reasons.size ? [...reasons][0] : "no-reading");
  return { ok: false, reading: null, reason, at: null, temp: null };
}

/** Plain-language explanation of why a reading was not used. */
export function readingReasonText(reason, pet) {
  const who = pet?.name ? pet.name : "this animal";
  switch (reason) {
    case "no-pet":
      return "Choose the animal first: a reading is only used for the animal it belongs to.";
    case "other-pet":
      return `No recent reading from ${who}'s device. Another animal's device reported last, so it was ignored — check the device ID on the record.`;
    case "species-mismatch":
      return `The last reading came from a device set to a different species, so it was not used for ${who}. Fix the species on the device or on the animal's record and try again.`;
    case "stale":
      return `The last reading for ${who} is older than ${DEFAULT_MAX_AGE_MIN} minutes, so it was not used. Wake the device or type the value by hand.`;
    case "no-timestamp":
      return "That reading has no timestamp, so it cannot be trusted as current. Type the value by hand.";
    case "no-temperature":
      return "That reading has no usable temperature. Type the value by hand.";
    default:
      return `No reading has arrived for ${who} yet. Type the value by hand, or check that the device is powered and on Wi-Fi.`;
  }
}

// VETSCAN 360 — Reference data
// Reference temperature ranges: published veterinary normal values.
// ⚠️ UNVALIDATED: flagged on every report as "reference-table based,
//    awaiting veterinary validation" (no vet was available before Dec 1).
// ------------------------------------------------------------------

export const SPECIES = {
  cow: {
    id: "cow",
    label: "Cow / Cattle",
    normalTemp: [38.0, 39.2],   // °C rectal
    normalHR: [48, 84],         // bpm adult
    tempUnitNote: "rectal temperature",
  },
  dog: {
    id: "dog",
    label: "Dog",
    normalTemp: [38.3, 39.2],
    normalHR: [60, 160],
    tempUnitNote: "rectal / axillary temperature",
  },
  cat: {
    id: "cat",
    label: "Cat",
    normalTemp: [38.1, 39.2],
    normalHR: [120, 140],
    tempUnitNote: "rectal temperature",
  },
};

// The locked 9 cards: 3 species × 3 conditions.
// `signs` are the visible-sign checklist items (photo evidence).
// `weight` = evidence points each ticked sign contributes.
export const CONDITIONS = [
  // ---------------- DOG ----------------
  {
    id: "canine-parvovirus",
    species: "dog",
    name: "Canine Parvovirus",
    notifiable: false,
    summary: "Vomiting, diarrhoea, weakness.",
    signs: [
      { id: "vomiting", label: "Repeated vomiting", weight: 2 },
      { id: "bloody-diarrhoea", label: "Bloody or severe diarrhoea", weight: 3 },
      { id: "weakness", label: "Sudden weakness / refusing to stand", weight: 2 },
      { id: "appetite-loss", label: "Complete appetite loss", weight: 1 },
    ],
    tempSensitivity: "high",      // strong fever signal
    tempNote: "Fever often present early; collapse later.",
    precaution: "Isolate the dog from other animals. Do not withhold water. Do not give any human medicine.",
    seeVetIf: "Any bloody diarrhoea, repeated vomiting, or lethargy — same day. Parvo progresses within hours.",
  },
  {
    id: "canine-distemper",
    species: "dog",
    name: "Canine Distemper",
    notifiable: false,
    summary: "Fever, coughing, nasal discharge.",
    signs: [
      { id: "nasal-discharge", label: "Thick nasal discharge", weight: 2 },
      { id: "coughing", label: "Persistent coughing", weight: 2 },
      { id: "eye-discharge", label: "Eye discharge / crusting eyes", weight: 2 },
      { id: "fever-feel", label: "Feels hot, shivering", weight: 1 },
    ],
    tempSensitivity: "high",
    tempNote: "Fever typically 39.5 °C+.",
    precaution: "Keep warm, isolated, and hydrated. Clean eye/nose discharge with warm water.",
    seeVetIf: "Cough + discharge together, or any twitching/seizure — urgent, same day.",
  },
  {
    id: "canine-skin-infection",
    species: "dog",
    name: "Skin Infection (bacterial/fungal)",
    notifiable: false,
    summary: "Redness, itching, hair loss.",
    signs: [
      { id: "redness", label: "Red, inflamed patches", weight: 2 },
      { id: "itching", label: "Constant scratching/licking", weight: 2 },
      { id: "hair-loss", label: "Circular or patchy hair loss", weight: 2 },
      { id: "sores", label: "Sores, crusts or pus", weight: 2 },
    ],
    tempSensitivity: "low",       // usually normal temperature
    tempNote: "Temperature is usually normal — the photo carries this card.",
    precaution: "Keep the area clean and dry. Prevent licking with an e-collar if available. Bathe with a mild pet shampoo.",
    seeVetIf: "Spreading lesions, pus, or no improvement in 5 days. (Ringworm can spread to people.)",
  },

  // ---------------- CAT ----------------
  {
    id: "feline-calicivirus",
    species: "cat",
    name: "Feline Calicivirus",
    notifiable: false,
    summary: "Mouth ulcers, fever.",
    signs: [
      { id: "mouth-ulcers", label: "Ulcers on tongue/gums", weight: 3 },
      { id: "drooling", label: "Drooling or pawing at mouth", weight: 2 },
      { id: "appetite-loss", label: "Refusing to eat", weight: 2 },
      { id: "limping", label: "Sudden limping (joint form)", weight: 1 },
    ],
    tempSensitivity: "high",
    tempNote: "Fever commonly 39.5 °C+.",
    precaution: "Offer soft, strong-smelling food (warming helps). Force nothing. Keep nose/eyes clean.",
    seeVetIf: "Cannot eat for 24h, mouth ulcers, or limping — same day. Dehydration risk is fast in cats.",
  },
  {
    id: "feline-herpesvirus",
    species: "cat",
    name: "Feline Herpesvirus (rhinotracheitis)",
    notifiable: false,
    summary: "Sneezing, eye discharge.",
    signs: [
      { id: "sneezing", label: "Repeated sneezing fits", weight: 2 },
      { id: "eye-discharge", label: "Eye discharge / squinting", weight: 3 },
      { id: "nasal-discharge", label: "Nasal discharge", weight: 2 },
      { id: "fever-feel", label: "Feels hot, off food", weight: 1 },
    ],
    tempSensitivity: "high",
    tempNote: "Fever early in infection.",
    precaution: "Wipe eyes and nose with boiled-then-cooled warm water and cotton. Steam from a warm shower loosens congestion.",
    seeVetIf: "Eye ulcer/squinting that does not resolve, not eating for 24h, or breathing difficulty.",
  },
  {
    id: "feline-ringworm",
    species: "cat",
    name: "Ringworm (fungal)",
    notifiable: false,
    summary: "Circular skin lesions, hair loss.",
    signs: [
      { id: "circular-lesions", label: "Circular bare patches", weight: 3 },
      { id: "hair-loss", label: "Hair loss on face/ears/paws", weight: 2 },
      { id: "scaling", label: "Scaly / crusty skin", weight: 2 },
      { id: "itching-mild", label: "Mild itching", weight: 1 },
    ],
    tempSensitivity: "low",
    tempNote: "Temperature is usually normal.",
    precaution: "Wash hands after handling. Isolate from other pets. Disinfect brushes/bedding.",
    seeVetIf: "Lesions spreading, or any family member develops a circular rash — ringworm transfers to humans.",
  },

  // ---------------- COW ----------------
  {
    id: "bovine-mastitis",
    species: "cow",
    name: "Mastitis",
    notifiable: false,
    summary: "Swollen udder, abnormal milk.",
    signs: [
      { id: "swollen-udder", label: "Swollen / hard quarter of udder", weight: 3 },
      { id: "abnormal-milk", label: "Clots, flakes or discoloured milk", weight: 3 },
      { id: "udder-pain", label: "Flinching / kicking at touch", weight: 2 },
      { id: "appetite-loss", label: "Reduced appetite", weight: 1 },
    ],
    tempSensitivity: "high",
    tempNote: "Fever common in acute mastitis (39.5 °C+).",
    precaution: "Milk out the affected quarter frequently. Keep udder clean. Provide cool, clean water.",
    seeVetIf: "Hard painful udder, bloody or clotted milk, or the cow goes off feed — within hours (mastitis is the costliest dairy disease).",
  },
  {
    id: "bovine-foot-and-mouth",
    species: "cow",
    name: "Foot-and-Mouth Disease",
    notifiable: true,
    summary: "Mouth sores, lameness.",
    signs: [
      { id: "mouth-sores", label: "Blisters/sores on mouth or tongue", weight: 3 },
      { id: "lameness", label: "Sudden lameness / reluctance to walk", weight: 3 },
      { id: "drooling-rope", label: "Thick ropey saliva", weight: 2 },
      { id: "hoof-blisters", label: "Blisters between claws/hooves", weight: 2 },
    ],
    tempSensitivity: "high",
    tempNote: "Fever usually the first sign (40 °C+).",
    precaution: "⚠️ Isolate immediately. Do not move the animal. Do not sell milk/meat from this animal.",
    seeVetIf: "⚠️ NOTIFIABLE DISEASE — contact your veterinary officer / animal husbandry department IMMEDIATELY, even before the app result.",
  },
  {
    id: "bovine-lumpy-skin",
    species: "cow",
    name: "Lumpy Skin Disease",
    notifiable: true,
    summary: "Skin nodules, fever.",
    signs: [
      { id: "skin-nodules", label: "Firm round nodules on skin", weight: 3 },
      { id: "fever-feel", label: "Fever, reduced yield", weight: 2 },
      { id: "limb-swelling", label: "Swollen limbs / udder", weight: 2 },
      { id: "eye-discharge", label: "Eye/nose discharge", weight: 1 },
    ],
    tempSensitivity: "high",
    tempNote: "Fever typically 40 °C+ at onset.",
    precaution: "⚠️ Isolate. Protect from flies (flies spread it). Disinfect housing. Do not slaughter.",
    seeVetIf: "⚠️ NOTIFIABLE DISEASE — report to your veterinary officer IMMEDIATELY. Mortality can reach 10–20%.",
  },
];

export const SEVERITY = {
  high: { label: "Likely match", tone: "high" },
  moderate: { label: "Possible match", tone: "moderate" },
  low: { label: "Monitor", tone: "low" },
};

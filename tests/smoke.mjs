// Smoke test for the rules engine and pet matching — run: node tests/smoke.mjs
// Verifies the 9 cards, severity tiers, notifiable flags, and that one
// animal's sensor reading can never be used for another animal.
import { CONDITIONS, SPECIES } from "../js/cards.js";
import { screen } from "../js/rules.js";
import { normalizeSpecies, speciesAgree, pickReadingForPet, readingBelongsToPet } from "../js/pets.js";

let pass = 0, fail = 0;
const ok = (cond, msg) => { cond ? (pass++, console.log("  ✓ " + msg)) : (fail++, console.log("  ✗ " + msg)); };

console.log("\n— structure —");
ok(CONDITIONS.length === 9, `9 condition cards (got ${CONDITIONS.length})`);
for (const sp of ["cow", "dog", "cat"]) {
  const n = CONDITIONS.filter((c) => c.species === sp).length;
  ok(n === 3, `exactly 3 cards for ${sp} (got ${n})`);
  ok(SPECIES[sp].normalTemp[0] < SPECIES[sp].normalTemp[1], `${sp} temp range valid`);
}
ok(CONDITIONS.filter((c) => c.notifiable).length === 2, "exactly 2 notifiable cards (FMD + LSD)");

console.log("\n— clear cow (normal temp, no signs) —");
const clear = screen({ species: "cow", tempC: 38.6, checkedSigns: [] });
ok(clear.results.length === 0, "no cards flagged");
ok(clear.noFindings === true, "noFindings = true");
ok(clear.disclaimer.includes("not a diagnosis"), "disclaimer present");

console.log("\n— cow with fever + udder signs → mastitis should lead —");
const mastitis = screen({ species: "cow", tempC: 40.1, checkedSigns: ["swollen-udder", "abnormal-milk"] });
ok(mastitis.results.length > 0, "at least one card flagged");
ok(mastitis.results[0].id === "bovine-mastitis", `top result is mastitis (got ${mastitis.results[0].id})`);
ok(mastitis.results[0].severity === "high", `severity high (got ${mastitis.results[0].severity})`);
ok(mastitis.results[0].evidence.some((e) => e.includes("above normal")), "temperature evidence included");
ok(mastitis.results[0].precaution.length > 10, "precaution present");
ok(mastitis.results[0].seeVetIf.length > 10, "seeVetIf present");

console.log("\n— cow with mouth sores + lameness → notifiable flag —");
const fmd = screen({ species: "cow", tempC: 40.5, checkedSigns: ["mouth-sores", "lameness"] });
const top = fmd.results[0];
ok(top.id === "bovine-foot-and-mouth", `FMD leads (got ${top.id})`);
ok(top.notifiable === true, "FMD marked notifiable");

console.log("\n— dog skin infection (normal temp, photo signs only) —");
const skin = screen({ species: "dog", tempC: 38.7, checkedSigns: ["redness", "itching", "hair-loss"] });
ok(skin.results.some((r) => r.id === "canine-skin-infection"), "skin infection flagged on photo evidence alone");

console.log("\n— cross-species contamination —");
const catOnly = screen({ species: "cat", tempC: 38.5, checkedSigns: ["vomiting", "bloody-diarrhoea"] });
ok(!catOnly.results.some((r) => r.species === "dog"), "no dog cards leak into a cat screening");

console.log("\n— abnormal vitals, no photo evidence —");
const flagged = screen({ species: "cat", tempC: 41.5, checkedSigns: [] });
ok(flagged.generalFlag !== null, "general flag raised when vitals are abnormal but no photo evidence given");
ok(flagged.results.every((r) => r.evidence.some((e) => e.includes("°C"))),
   "any card shown on vitals alone still cites the temperature as its evidence");

console.log("\n— fever alone must NOT flag photo-only cards —");
const feverOnly = screen({ species: "dog", tempC: 41.0, checkedSigns: [] });
ok(!feverOnly.results.some((r) => r.id === "canine-skin-infection"),
   "skin infection stays hidden without photo evidence (regression test)");
ok(feverOnly.results.some((r) => r.id === "canine-distemper" || r.id === "canine-parvovirus"),
   "temperature-sensitive cards still respond to fever");

console.log("\n— photo-only card with NORMAL temp still flags —");
const skinNormal = screen({ species: "cat", tempC: 38.6, checkedSigns: ["circular-lesions", "hair-loss"] });
ok(skinNormal.results.some((r) => r.id === "feline-ringworm"),
   "ringworm flags on photo evidence alone at normal temperature");

console.log("\n— species names from people and hardware —");
ok(normalizeSpecies("COW") === "cow", "hardware spelling COW normalises to cow");
ok(normalizeSpecies("buffalo") === "cow", "buffalo is screened in the cattle group");
ok(normalizeSpecies("cattle") === "cow", "cattle normalises to cow");
ok(normalizeSpecies("Kutta") === "dog", "local-language dog name normalises");
ok(normalizeSpecies("tractor") === null, "unknown words normalise to null");
ok(speciesAgree("buffalo", "cow") === true, "a buffalo is not a mismatch for a cow record");
ok(speciesAgree("cat", "dog") === false, "cat and dog never agree");

console.log("\n— a reading only reaches its own animal —");
const now = Date.now();
const dog = { id: "PET-DOG", name: "Sheru", species: "dog", deviceId: "CAN360-02" };
const cow = { id: "PET-COW", name: "Lakshmi", species: "cow", deviceId: "CAN360-01" };
const cowReading = { temp: 40.1, species: "cow", deviceId: "CAN360-01", ts: now };
const dogReading = { temp: 38.6, species: "dog", deviceId: "CAN360-02", ts: now - 1000 };

ok(pickReadingForPet([cowReading, dogReading], dog).temp === 38.6,
   "the dog gets the dog's reading, never the cow's");
ok(pickReadingForPet([cowReading, dogReading], cow).temp === 40.1, "the cow gets the cow's reading");
ok(pickReadingForPet([cowReading], dog).ok === false, "a lone cow reading is refused for a dog");
ok(pickReadingForPet([cowReading], dog).reason === "other-pet", "refusal names the other animal's device");

console.log("\n— a device set to the wrong species is refused —");
const mislabelled = { temp: 40.1, species: "cow", deviceId: "CAN360-02", ts: now };
ok(pickReadingForPet([mislabelled], dog).ok === false, "cow-tagged reading on the dog's device is refused");
ok(pickReadingForPet([mislabelled], dog).reason === "species-mismatch", "refusal names the species mismatch");

console.log("\n— readings that cannot be trusted as current —");
ok(pickReadingForPet([{ ...dogReading, ts: now - 60 * 60000 }], dog).reason === "stale",
   "a reading an hour old is stale");
ok(pickReadingForPet([{ temp: 38.6, species: "dog", deviceId: "CAN360-02" }], dog).reason === "no-timestamp",
   "an untimestamped reading is refused (this is the firmware bug that hid every reading)");
ok(pickReadingForPet([], dog).reason === "no-reading", "no readings at all is reported plainly");
ok(pickReadingForPet([dogReading], null).reason === "no-pet", "no pet chosen means no reading");

console.log("\n— older payload shapes still work —");
const legacy = { temp: 38.5, species: "DOG", device: "can360-02", ts: now - 2000 };
ok(pickReadingForPet([legacy], dog).ok === true, "legacy `device` field and uppercase species still match");

console.log("\n— a pet's own readings, newest first —");
const twoForDog = [
  { ...dogReading, temp: 39.4, ts: now },
  { ...dogReading, temp: 38.9, ts: now - 5000 },
];
ok(pickReadingForPet(twoForDog, dog).temp === 39.4, "the newest reading wins");
ok(readingBelongsToPet({ ...dogReading, petId: "PET-DOG" }, dog).ok === true, "a reading tagged with the pet id matches");
ok(readingBelongsToPet({ ...dogReading, petId: "PET-COW" }, dog).reason === "other-pet",
   "a reading tagged with another pet id is refused even on the same device");

console.log(`\n${fail === 0 ? "ALL PASS" : "FAILURES"}: ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);

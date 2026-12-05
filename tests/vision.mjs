// Guard test for the Gemini photo check — run: node tests/vision.mjs
// ------------------------------------------------------------------
// Two kinds of change by Google have already broken this route once:
//   • a retired model id — gemini-2.5-flash was shut down on 1 December 2026;
//   • a removed generation parameter — Gemini 3.x dropped temperature/topP/topK
//     and replaced thinkingBudget with thinkingLevel.
// This suite builds a real request with the real handler, a stubbed fetch and
// a stubbed key, then fails if the request would be refused for either reason.
import handler from "../api/vision.js";

let pass = 0, fail = 0;
const ok = (cond, msg) => { cond ? (pass++, console.log("  ✓ " + msg)) : (fail++, console.log("  ✗ " + msg)); };

/* Model ids Google has shut down, and the families that are gone as a whole.
   A new family, the -latest alias or any current id passes; anything here
   fails, so pinning a retired model can never ship again. */
const RETIRED_MODELS = [
  "gemini-1.5-pro", "gemini-1.5-flash", "gemini-1.5-flash-8b",
  "gemini-2.0-flash", "gemini-2.0-flash-001", "gemini-2.0-flash-lite", "gemini-2.0-flash-lite-001",
  "gemini-2.5-flash", "gemini-2.5-pro",
  "gemini-2.5-flash-preview-05-20", "gemini-2.5-flash-preview-09-2025",
  "gemini-2.5-flash-lite-preview-09-2025", "gemini-2.5-pro-preview-05-06",
  "gemini-3-pro-preview", "gemini-3.1-flash-lite-preview",
];
const RETIRED_FAMILY = /^gemini-(1\.5|2\.0|2\.5)-/;
const isRetired = (id) => RETIRED_MODELS.includes(id) || RETIRED_FAMILY.test(id);

/* Parameters Gemini 3.x no longer accepts, plus the one that replaced them. */
const REMOVED_PARAMS = ["temperature", "topP", "top_p", "topK", "top_k", "thinkingBudget", "thinking_budget", "thinkingConfig", "candidateCount"];
const ALLOWED_GENERATION_KEYS = ["maxOutputTokens", "responseMimeType", "responseSchema"];

const IMAGE = "data:image/jpeg;base64," + "A".repeat(2000);
const OFFERED = [{ id: "s1", label: "drooling" }, { id: "s2", label: "skin lumps" }];

/* ---- harness: capture the outgoing request, answer with whatever we want ---- */
let sentUrl = "", sentBody = null, nextResponse = null;
global.fetch = async (url, init) => {
  sentUrl = String(url);
  sentBody = JSON.parse(init.body);
  return nextResponse;
};

function call(body = { image: IMAGE, species: "cow", signs: OFFERED }) {
  const state = { status: 0, body: null };
  const res = {
    setHeader() {},
    status(code) { state.status = code; return res; },
    json(payload) { state.body = payload; return res; },
  };
  const req = { method: "POST", body, headers: { host: "app.test", origin: "https://app.test" } };
  return handler(req, res).then(() => state);
}

const gemini = (obj) => ({
  ok: true,
  status: 200,
  json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] }),
});
const geminiError = (http, status) => ({
  ok: false,
  status: http,
  json: async () => ({ error: { code: http, status, message: "provider detail" } }),
});

const GOOD = {
  animal_visible: true, species: "cow", confidence: 0.9,
  signs: [{ id: "s1", note: "near the mouth" }, { id: "not-offered", note: "x" }],
  summary: "A brown cow standing in a field.",
};

// The handler logs provider failures on purpose; keep this run's output clean.
const realError = console.error;
console.error = () => {};
process.env.GEMINI_API_KEY = "test-key";
delete process.env.GEMINI_MODEL;

nextResponse = gemini(GOOD);
await call();
console.error = realError;

const model = sentUrl.slice(sentUrl.lastIndexOf("/models/") + 8, sentUrl.lastIndexOf(":generateContent"));

console.log("\n— the model the handler asks for —");
ok(!!model, `a model id is in the request URL (got "${model}")`);
ok(isRetired(model) === false, `the model is not one Google has retired (got "${model}")`);
ok(model.endsWith("-latest"), `the default is a -latest alias, not a pinned id (got "${model}")`);
ok(!/-(preview|exp|experimental)/.test(model), `the default is not a preview model (got "${model}")`);
ok(isRetired("gemini-2.5-flash") && isRetired("gemini-2.0-flash") && isRetired("gemini-1.5-pro"),
   "the guard itself still catches the ids that have already been shut down");
ok(isRetired("gemini-flash-lite-latest") === false && isRetired("gemini-3.5-flash-lite") === false,
   "the guard does not reject current models");

console.log("\n— the parameters the handler sends —");
const generation = sentBody.generationConfig || {};
const raw = JSON.stringify(sentBody);
for (const param of REMOVED_PARAMS) {
  ok(!raw.includes(param), `no ${param} in the request body`);
}
const extra = Object.keys(generation).filter((k) => !ALLOWED_GENERATION_KEYS.includes(k));
ok(extra.length === 0, `generationConfig holds only supported keys (unexpected: ${extra.join(", ") || "none"})`);
ok(generation.responseMimeType === "application/json", "JSON mode is still requested");
ok(generation.maxOutputTokens > 0, "an output limit is still set");
const schema = generation.responseSchema || {};
ok(["animal_visible", "species", "confidence", "signs", "summary"].every((k) => (schema.required || []).includes(k)),
   "the response schema still asks for every field the panel reads");
ok(sentBody.contents?.[0]?.role === "user", "the request ends on a user turn (Gemini 3.x rejects a trailing model turn)");
ok(sentBody.contents?.[0]?.parts?.[1]?.inline_data?.data?.length === 2000, "the photo is still sent inline");

console.log("\n— a good answer still reaches the panel —");
nextResponse = gemini(GOOD);
let state = await call();
ok(state.status === 200 && state.body.ok === true, "200 with ok:true");
ok(state.body.analysis.species === "cow" && state.body.analysis.confidence === 0.9, "species and confidence pass through");
ok(state.body.analysis.signs.length === 1 && state.body.analysis.signs[0].id === "s1",
   "only signs the owner was offered come back");
ok(state.body.analysis.signs[0].label === "drooling", "the owner's own label is kept");

console.log("\n— a retired model or a bad request is reported, not swallowed —");
nextResponse = geminiError(404, "NOT_FOUND");
state = await call();
ok(state.status === 502 && state.body.reason === "model" && state.body.detail === "NOT_FOUND",
   "a missing model says so (reason: model)");
nextResponse = geminiError(400, "INVALID_ARGUMENT");
state = await call();
ok(state.status === 502 && state.body.reason === "rejected" && state.body.detail === "INVALID_ARGUMENT",
   "a refused request says so (reason: rejected)");
nextResponse = geminiError(403, "PERMISSION_DENIED");
state = await call();
ok(state.body.reason === "denied", "a bad key says so (reason: denied)");
ok(!JSON.stringify(state.body).includes("provider detail"), "the provider's message never reaches the browser");

console.log("\n— overrides and guards —");
process.env.GEMINI_MODEL = "gemini-pinned-flash";
nextResponse = gemini(GOOD);
state = await call();
ok(sentUrl.includes("/models/gemini-pinned-flash:"), "GEMINI_MODEL still overrides the default");
delete process.env.GEMINI_MODEL;
delete process.env.GEMINI_API_KEY;
state = await call();
ok(state.status === 503 && state.body.reason === "not-configured", "no key is reported as not-configured");

console.log(`\n${fail === 0 ? "ALL PASS" : "FAILURES"}: ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);

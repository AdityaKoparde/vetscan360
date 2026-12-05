const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models";
const DEFAULT_MODEL = "gemini-flash-lite-latest";
const TIMEOUT_MS = 20000;
const MAX_IMAGE_CHARS = 3_500_000;
const MAX_SIGNS = 24;
const DATA_URL = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/;
const SPECIES_ALIASES = {
  cow: "cow", cattle: "cow", buffalo: "cow", calf: "cow",
  dog: "dog", cat: "cat",
};
const normalizeSpecies = (value) => SPECIES_ALIASES[String(value ?? "").trim().toLowerCase()] || null;

const FAILURE_BY_STATUS = {
  INVALID_ARGUMENT: "rejected",
  FAILED_PRECONDITION: "rejected",
  UNAUTHENTICATED: "denied",
  PERMISSION_DENIED: "denied",
  NOT_FOUND: "model",
  RESOURCE_EXHAUSTED: "busy",
};

const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    animal_visible: { type: "boolean" },
    species: { type: "string", enum: ["cow", "dog", "cat", "other", "none"] },
    confidence: { type: "number" },
    signs: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          note: { type: "string" },
        },
        required: ["id", "note"],
      },
    },
    summary: { type: "string" },
  },
  required: ["animal_visible", "species", "confidence", "signs", "summary"],
};

function buildPrompt(species, signs) {
  const wanted = species ? `The owner says this is a ${species}.` : "The owner has not chosen an animal type.";
  return [
    "You describe one photo for an animal health screening app used by farmers and pet owners in India.",
    wanted,
    "Report only what is clearly visible in this photo. Never guess to be helpful.",
    "",
    "Rules:",
    "- animal_visible: true only if an animal is clearly the subject of the photo.",
    '- species: "cow" for cattle/buffalo/calves, "dog", "cat", "other" for any other animal, "none" if no animal is visible.',
    "- confidence: 0 to 1, how sure you are of that species from this photo alone.",
    "- signs: ONLY ids from the ALLOWED SIGNS list below, and only when that sign is clearly visible. An empty list is a normal, correct answer.",
    "- note: four to eight words saying where or how clearly you see it.",
    "- summary: one or two plain sentences describing the animal and what the photo shows. Say plainly when the photo is too dark, too far away or blurry to judge.",
    "",
    "You must not diagnose, name a disease, rate severity, or mention any medicine or treatment. Description only.",
    "",
    `ALLOWED SIGNS: ${JSON.stringify(signs)}`,
  ].join("\n");
}

function sameOrigin(req) {
  const host = String(req.headers.host || "").trim().toLowerCase();
  const source = String(req.headers.origin || req.headers.referer || "").trim();
  if (!host || !source) return false;
  try {
    return new URL(source).host.toLowerCase() === host;
  } catch {
    return false;
  }
}

function cleanSigns(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, MAX_SIGNS)) {
    const id = String(item?.id ?? "").trim();
    const label = String(item?.label ?? "").trim().slice(0, 80);
    if (!id || id.length > 40 || !label || out.some((s) => s.id === id)) continue;
    out.push({ id, label });
  }
  return out;
}

function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body); } catch { return null; }
  }
  return null;
}

function clampConfidence(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const scaled = n > 1 ? n / 100 : n;
  return Math.min(1, Math.max(0, scaled));
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(405).json({ ok: false, reason: "method" });
    return;
  }
  if (!sameOrigin(req)) {
    res.status(403).json({ ok: false, reason: "origin" });
    return;
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    res.status(503).json({ ok: false, reason: "not-configured" });
    return;
  }

  const body = readBody(req);
  if (!body || typeof body !== "object") {
    res.status(400).json({ ok: false, reason: "body" });
    return;
  }

  const match = DATA_URL.exec(String(body.image ?? ""));
  if (!match) {
    res.status(400).json({ ok: false, reason: "image" });
    return;
  }
  const mimeType = match[1];
  const imageData = match[2].replace(/\s+/g, "");
  if (imageData.length < 1024 || imageData.length > MAX_IMAGE_CHARS) {
    res.status(413).json({ ok: false, reason: "image-size" });
    return;
  }

  const species = normalizeSpecies(body.species);
  if (!species) {
    res.status(400).json({ ok: false, reason: "species" });
    return;
  }

  const offered = cleanSigns(body.signs);
  const offeredById = new Map(offered.map((s) => [s.id, s.label]));
  const model = process.env.GEMINI_MODEL || DEFAULT_MODEL;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let upstream;
  try {
    upstream = await fetch(`${GEMINI_URL}/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{
          role: "user",
          parts: [
            { text: buildPrompt(species, offered) },
            { inline_data: { mime_type: mimeType, data: imageData } },
          ],
        }],
        generationConfig: {
          maxOutputTokens: 1024,
          responseMimeType: "application/json",
          responseSchema: RESPONSE_SCHEMA,
        },
      }),
    });
  } catch (err) {
    const timedOut = err?.name === "AbortError";
    res.status(timedOut ? 504 : 502).json({ ok: false, reason: timedOut ? "timeout" : "network" });
    return;
  } finally {
    clearTimeout(timer);
  }

  if (!upstream.ok) {
    const failure = await upstream.json().catch(() => null);
    const status = String(failure?.error?.status || "").toUpperCase();
    console.error("vision: upstream refused the request", {
      http: upstream.status,
      status: status || "(none)",
      model,
      message: String(failure?.error?.message || "").slice(0, 300),
    });
    res.status(502).json({
      ok: false,
      reason: FAILURE_BY_STATUS[status] || (upstream.status === 429 ? "busy" : "upstream"),
      detail: status || `HTTP_${upstream.status}`,
    });
    return;
  }

  const payload = await upstream.json().catch(() => null);
  const candidate = payload?.candidates?.[0];
  const blocked = payload?.promptFeedback?.blockReason || candidate?.finishReason === "SAFETY";
  const text = (candidate?.content?.parts || [])
    .map((part) => part?.text)
    .filter(Boolean)
    .join("")
    .trim();

  if (blocked && !text) {
    res.status(200).json({ ok: false, reason: "blocked" });
    return;
  }
  if (!text) {
    res.status(502).json({ ok: false, reason: "empty" });
    return;
  }

  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    res.status(502).json({ ok: false, reason: "unreadable" });
    return;
  }

  const inspection = {
    animal_visible: raw?.animal_visible !== false,
    species: ["cow", "dog", "cat", "other", "none"].includes(raw?.species) ? raw.species : "other",
    confidence: clampConfidence(raw?.confidence),
    signs: [],
    summary: String(raw?.summary ?? "").replace(/\s+/g, " ").trim().slice(0, 400),
  };

  if (Array.isArray(raw?.signs)) {
    for (const item of raw.signs.slice(0, MAX_SIGNS)) {
      const id = String(item?.id ?? "").trim();
      if (!offeredById.has(id)) continue;
      if (inspection.signs.some((s) => s.id === id)) continue;
      inspection.signs.push({
        id,
        label: offeredById.get(id),
        note: String(item?.note ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
      });
    }
  }

  res.status(200).json({ ok: true, analysis: inspection });
}
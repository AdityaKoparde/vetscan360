# VETSCAN 360

**Preliminary animal health screening for cattle, dogs and cats.**

VETSCAN 360 helps an owner or farmer run a structured two-minute screening on one
animal — photo, temperature, visible signs — and produces a report that a
registered veterinarian can review and confirm. The screening itself is a
transparent, reference-table rules engine: every result shows the evidence behind
it, what evidence is missing, and when to call a vet.

> **Safety boundary.** This is preliminary screening only. It is not a diagnosis
> and not a prescription. A qualified veterinarian confirms diagnosis and
> treatment. The reference ranges are published veterinary values but are still
> awaiting formal veterinary validation, and every report says so.

---

## Contents

- [Features](#features)
- [How screening works](#how-screening-works)
- [Architecture](#architecture)
- [Repository layout](#repository-layout)
- [Getting started](#getting-started)
- [Configuration](#configuration)
- [Deployment](#deployment)
- [Data model and failover](#data-model-and-failover)
- [Security model](#security-model)
- [Collar hardware](#collar-hardware)
- [Tests](#tests)
- [Troubleshooting](#troubleshooting)
- [Known limitations](#known-limitations)
- [Documentation](#documentation)
- [License](#license)

---

## Features

**Owner / farmer flow (`index.html`)**

- Species-first screening for cow/cattle, dog and cat; deep links `#cow`,
  `#dog`, `#cat`, and `#demo` for a pre-filled sample report.
- Animal records: every report and every device reading is filed against one
  animal, so a reading from one collar can never land on another animal's
  screening.
- Photo capture with two distinct paths — **Take a Photo** (camera on a phone)
  and **Choose from Device** (gallery or file picker) — downscaled to a 640 px
  JPEG and stored with the report as evidence.
- Optional AI photo check that *describes* the photo and *offers* signs; it never
  changes the selected species and never diagnoses.
- Vitals by hand or **Use Live Reading from Device**, which accepts a collar
  reading only when it matches the animal, the species, and is less than 15
  minutes old — otherwise it explains exactly why it was rejected.
- Weighted visible-sign checklist, ranked results with severity, notifiable
  disease warnings (foot-and-mouth, lumpy skin disease), precautions, referral
  criteria and the standing disclaimer.
- Report ID (`VC-…`), print view, lookup of any report by ID, and a history of
  the signed-in owner's own reports.
- Works fully offline against `localStorage`; signing in adds saving and sharing.

**Veterinary workflow (`vet.html`)**

- Two independent gates: a panel passcode and a verified vet account whose
  registration is `approved`.
- Review queue of reports with the owner's photo and evidence; a vet can confirm,
  add a note, request an in-person visit, or hide a report from the queue.
- Vet registration review: licence and degree documents are uploaded at sign-up
  and a site admin approves or rejects each application. Vets are never accepted
  automatically.

## How screening works

The engine (`js/rules.js`, `js/cards.js`) is deliberately simple and auditable:

1. **Temperature evidence** is scored against published normal ranges for the
   species (fever, above normal, below normal, normal).
2. **Visible signs** ticked from the photo checklist add weighted points per
   condition — the photo is the evidence.
3. A card with low temperature sensitivity (skin and fungal conditions) is never
   flagged on temperature alone.
4. Results are ranked into **Likely match**, **Possible match** and **Monitor**
   tiers, each carrying its matched evidence, its missing evidence and its
   referral criteria.
5. If the vitals are abnormal but no visible signs were supplied, the report
   says so plainly instead of implying the animal is healthy.

Nine conditions are covered: three per species. The notifiable ones are marked
and tell the owner to contact the veterinary officer before anything else.

**The AI is optional and fenced off.** `js/vision.js` owns every decision. The
model may report what it sees and suggest checklist items; it cannot change the
species (a disagreement is only raised at ≥ 60 % confidence), tick a sign, score
a condition or write a line of the report. If the AI is absent, slow or unsure,
the checklist behaves exactly as before.

## Architecture

```
Browser (static ES modules, no build step)
  ├── index.html / js/app.js      owner flow
  ├── vet.html   / js/vet.js      vet panel
  ├── js/store.js                 storage layer: Supabase → Firestore → localStorage
  ├── js/remote.js                /api/data client + offline outbox
  └── Firebase Auth (accounts, ID tokens)

Vercel serverless functions (api/)
  ├── POST /api/data       pets, reports, vet registrations  → Supabase (primary)
  ├── GET  /api/readings   device feed for one animal        → Supabase
  └── POST /api/vision     Gemini photo description          → Google AI

Data
  ├── Supabase   primary store (pets, reports, applications, readings, admins)
  ├── Firestore  backup store, written alongside Supabase
  └── ESP32 collar → Supabase REST with the public publishable key
```

The browser never holds a database key. Every privileged call is a server
function that verifies the caller's Firebase ID token, scopes the query to that
uid, and connects with the Supabase secret key. The collar's publishable key can
insert a reading and nothing else.

**Stack:** vanilla HTML/CSS/ES modules · Firebase Auth · Supabase (Postgres +
RLS) · Firestore · Vercel Functions · Google Gemini (optional) · ESP32/Arduino.

## Repository layout

```
index.html                   owner/farmer screening flow
vet.html                     veterinary panel
css/styles.css, css/pets.css design system and page styles
js/app.js                    screening flow, photo handling, report rendering
js/rules.js                  screening engine (evidence → ranked results)
js/cards.js                  reference ranges and the 9 condition cards
js/pets.js                   species aliases, reading ↔ animal matching
js/store.js                  storage layer and dual-write policy
js/remote.js                 /api/data client and localStorage outbox
js/vision.js                 AI photo check decisions
js/vet.js                    vet panel: queue, approvals, verdicts
api/data.js                  primary store endpoint (POST)
api/readings.js              device feed endpoint (GET)
api/vision.js                Gemini photo description endpoint (POST)
supabase/schema.sql          tables, constraints, indexes, RLS, grants
firestore.rules              Firestore security rules
firmware/can360_vitals/      ESP32 collar sketch
tests/                       plain-Node guard suites, run by `npm test`
.env.example                 environment template for local runs and Vercel
INSTALL.md                   step-by-step setup: Arduino, Supabase, Vercel
```

## Getting started

**Requirements:** Node.js 18+ (only for the tests and the local API contract),
any static file server. There is no bundler and no build step.

```bash
# from the project root
npm start                # serves the site on http://localhost:4173
# or
npx serve .
# or
python -m http.server 8000
```

Open the printed URL. With zero configuration the whole screening flow runs
offline against `localStorage` — no keys, no database, no account.

> A plain static server has no `/api/*` routes. Locally, the app therefore falls
> back to Firestore (when signed in) or `localStorage`; the Supabase-first path
> only exists on a deployment. That fallback is intentional and is what makes the
> app demo-safe.

To exercise the real storage path locally you need the API functions running with
the variables from `.env.example` (Vercel CLI: `vercel dev`).

## Configuration

### Feature flags — `js/config.js`

| Export | Values | Meaning |
| --- | --- | --- |
| `USE_FIREBASE` | `true` / `false` | `true` uses Firebase; `false` keeps everything in `localStorage` (fully offline demo). |
| `READINGS_SOURCE` | `"supabase"` / `"firebase"` | Where the collar feed is read from. `"firebase"` is the rollback to the old Firestore collection. |
| `DATA_SOURCE` | `"supabase"` / `"firebase"` | `"supabase"` writes pets, reports and registrations to Supabase first and mirrors Firestore; `"firebase"` is the pre-Supabase behaviour. |

`js/config.js` also holds the public Firebase web config, the demo vet passcode
and `ADMIN_EMAIL`. Everything in it ships to the browser, so no secret belongs
there.

### Environment variables — server only

Copy `.env.example` and fill it in; `.env` is git-ignored. On Vercel, set the same
names under **Settings → Environment Variables** (Production, and Preview if you
use preview builds), then redeploy — an edited variable never reaches a build
that already exists.

| Variable | Required | Read by | Purpose |
| --- | --- | --- | --- |
| `SUPABASE_URL` | Yes | `api/data.js`, `api/readings.js` | Project API URL, `https://<ref>.supabase.co`. |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | `api/data.js`, `api/readings.js` | Supabase secret key (`sb_secret_…`) or legacy `service_role` JWT. |
| `FIREBASE_WEB_API_KEY` | Yes | all API routes | Verifies the signed-in user's Firebase ID token. |
| `GEMINI_API_KEY` | Optional | `api/vision.js` | Enables the AI photo check; without it the card simply reports it is off. |
| `GEMINI_MODEL` | Optional | `api/vision.js` | Defaults to `gemini-flash-lite-latest`. |

Never put the Supabase **publishable** key (`sb_publishable_…`) on Vercel: it
belongs on the collar. Never put the secret key in `js/config.js`, the firmware,
or a commit.

## Deployment

The site is static files plus three serverless functions, which is exactly what
Vercel hosts. Full step-by-step instructions, with verification commands and
failure tables, are in [`INSTALL.md`](INSTALL.md).

1. **Supabase** — create a project, open **SQL Editor**, paste and run
   [`supabase/schema.sql`](supabase/schema.sql). It is idempotent and creates
   `readings`, `pets`, `reports`, `applications` and `admins`, with constraints,
   indexes and row-level security.
2. **Firebase** — enable Email/Password Auth and Firestore, then paste
   [`firestore.rules`](firestore.rules) in the console (or deploy with the
   Firebase CLI). Add the first admin by hand: collection `admins`, document id =
   that user's uid, `{ role: "admin" }`.
3. **Vercel** — import the repository and set the variables above. No build
   command, no framework preset: static output plus `/api`.
4. **Admin access to the primary store** — once, in Supabase's SQL Editor:
   `insert into public.admins (id, role) values ('<firebase-uid>', 'admin') on conflict (id) do nothing;`
5. **Verify** — add an animal and save a screening; the row must appear in
   Supabase `pets`/`reports` *and* in Firestore. `INSTALL.md` §4.4 lists the
   symptoms and causes if one side stays empty.

Rollback is a one-line change: `DATA_SOURCE = "firebase"` (or
`READINGS_SOURCE = "firebase"`) in `js/config.js`, then redeploy. Nothing is
deleted from either database.

## Data model and failover

Supabase is the **primary** store; Firestore is written **alongside** it as the
**backup**. Each app table keeps the record exactly as the app built it in a
`data jsonb` column, plus the few columns the database filters and sorts on, so
adding a field needs no migration and no field is lost in translation. Both
databases file every record under the same Firebase uid.

| Situation | Behaviour |
| --- | --- |
| Both available | Write Supabase, then copy the record into Firestore. Reads answer from Supabase. |
| Supabase unreachable | Write Firestore, queue the change, show the record normally; the queue replays on the next successful call. |
| Firestore unavailable | The record is already in Supabase, which is primary; the backup copy catches up later. |
| Signed out | Nothing remote: records stay in this browser. |
| Not deployed (`npm start`) | No `/api/data`, so reads and writes fall back to Firestore — the pre-Supabase behaviour. |

The replay queue is `localStorage["vetscan360.outbox"]`, capped at 40 entries and
idempotent by record id. The first load after switching primaries copies
previously filed Firestore records up to Supabase automatically.

Accounts are **not** mirrored: email and password stay in Firebase Auth, since
two providers cannot share a password. Both databases simply use the same uid.

## Security model

- The browser holds no database key; the collar holds only the publishable key.
- `/api/data` and `/api/readings` verify a Firebase ID token on every request and
  scope every query to the verified uid. Nothing is trusted from the body.
- Supabase RLS is enabled on all app tables and `anon`/`authenticated` are
  revoked entirely: `/api/data` with the secret key is the only way in.
- Field whitelists on the server prevent a crafted request from promoting itself
  to vet/admin or rewriting a verdict it does not own; mirrored in
  `firestore.rules`.
- Vet access requires an approved application record (or the seeded demo account
  used for presentations); admin actions require an `admins` row.
- The collar's writes are constrained by the table itself: 20–50 °C, known
  species, bounded id lengths, and no read policy at all.
- Provider error text is logged server-side and never returned to the browser;
  the client only receives a coarse reason code.

## Collar hardware

`firmware/can360_vitals/can360_vitals.ino` targets an ESP32 Dev Module and is
flashed from the Arduino IDE (setup in `INSTALL.md` §1).

| Part | Pin |
| --- | --- |
| DS18B20 temperature sensor | GPIO4 (4.7 kΩ pull-up to 3.3 V) |
| SSD1306 0.96" OLED, I²C 0x3C | SDA GPIO21, SCL GPIO22 |
| Passive buzzer | GPIO27 |

Every 15 seconds the collar reads the temperature, shows it on the OLED, beeps if
it is outside the normal range, and POSTs `{ temp, species, device_id, pet_id? }`
to Supabase with the publishable key on the `apikey` header. The database stamps
the row, so the collar needs no clock. If Wi-Fi or the POST fails, the OLED and
buzzer keep working — that is the built-in fallback, and the app reports "no
reading" rather than inventing one. Set `CLOUD_PUSH = false` for an offline demo.

## Tests

```bash
npm test
```

| Suite | Covers |
| --- | --- |
| `tests/smoke.mjs` | The 9 cards, severity tiers, notifiable flags, disclaimer, and reading ↔ animal matching. |
| `tests/vision.mjs` | The Gemini route contract: a retired model id or a removed generation parameter fails the build. |
| `tests/readings.mjs` | The device feed: token required, key never leaked, query scoped to one animal. |
| `tests/data.mjs` | `/api/data` authorization and scoping, plus the Supabase-first / Firestore-mirror / outbox wiring. |

The API suites call the real handlers with a stubbed `fetch`, so they run without
keys, accounts or a network. The suites are plain Node scripts (no test
framework) and are safe to delete from a source-only upload — `npm test` would
then need its script trimmed to match.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| App works, but Supabase's `pets` table stays empty | `/api/data` not deployed, or a Vercel variable is blank — reads silently fall back to Firestore. |
| `502` on pets/reports | `supabase/schema.sql` was never run (tables missing). |
| Vet queue empty for a registered vet | That account's `applications` row is not `approved` in Supabase. |
| "Only a site admin can approve registrations" | The uid is missing from `public.admins` (see Deployment step 4). |
| AI card says the check is off | `GEMINI_API_KEY` is missing, or the deployment predates it. |
| Collar serial shows `POST 401` | Wrong/truncated key, or the secret key was flashed instead of the publishable one. |
| Collar serial shows `POST 404` | `SUPABASE_URL` wrong, or `schema.sql` was never run. |
| No reading appears for an animal | Device id on the record does not match `DEVICE_ID`, the reading is stale (> 15 min), or the species disagrees. |

`INSTALL.md` §3.5 and §4.4 carry the full request-by-request checks and the
`EXPLAIN` plan to confirm the scoped query is index-backed.

## Known limitations

- Reference ranges and condition weights are published values, not
  vet-validated; the app states that on every report.
- No trained computer-vision model. The photo is evidence for the checklist, and
  the optional AI only describes what it sees.
- Accounts live in Firebase only; there is no Supabase Auth migration.
- A free Supabase project pauses after seven days without a request — data is
  kept, and a collar pushing every 15 seconds keeps it awake.
- The Supabase-first path and both photo buttons require a real deployment and a
  real device to confirm end-to-end; local static previews cannot exercise them.

## Documentation

- [`INSTALL.md`](INSTALL.md) — Arduino/ESP32 setup, Supabase project, Vercel
  variables, dual-backend verification and rollback.
- [`supabase/schema.sql`](supabase/schema.sql) — schema, constraints, indexes, RLS.
- [`firestore.rules`](firestore.rules) — Firestore security rules.
- [`.env.example`](.env.example) — every server variable, with its source.

## License

MIT — see [`LICENSE`](LICENSE).

VETSCAN 360 was built as an IDT project (2026–27), VTU · CSBS, full software by Aditya B
Koparde.
